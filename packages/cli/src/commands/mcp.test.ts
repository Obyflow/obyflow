import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SqliteStore, DEFAULT_REDACTION_CONFIG, type RedactionConfig } from "@obyflow/core";
import { createMcpServer } from "./mcp.js";
import { runCli } from "../cli.js";

async function connect(dbPath: string): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await createMcpServer(dbPath).connect(serverSide);
  await client.connect(clientSide);
  return client;
}

function textOf(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0]!.text;
}

describe("obyflow mcp", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function seed(): string {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-mcp-"));
    const dbPath = join(dir, "obyflow.db");
    const store = new SqliteStore(dbPath);
    store.insert({
      id: "e1",
      type: "error",
      trace_id: "t1",
      request_id: null,
      service: "checkout-api",
      host: null,
      container: null,
      deployment_id: null,
      timestamp: new Date().toISOString(),
      duration_ms: 3000,
      severity: "error",
      attributes: { message: "payment gateway timeout", password: "hunter2" },
    });
    store.close();
    return dbPath;
  }

  it("lists errors with sensitive fields redacted", async () => {
    const client = await connect(seed());
    const text = textOf(await client.callTool({ name: "list_errors", arguments: {} }));
    expect(text).toContain("payment gateway timeout");
    expect(text).not.toContain("hunter2");
  });

  it.each(["list_errors", "investigate_trace"] as const)(
    "keeps custom redaction in %s when pricing is invalid",
    async (name) => {
      dir = mkdtempSync(join(tmpdir(), "obyflow-cli-mcp-"));
      const dbPath = join(dir, "obyflow.db");
      const marker = "synthetic-customer@example.invalid";
      writeFileSync(join(dir, "obyflow.config.json"), JSON.stringify({
        project: { name: "test" }, storage: {}, llm: {},
        redaction: { enabled: true, fields: ["customerEmail"], applied_at: "evidence" },
        usage: { pricing: { custom: { inputUsdPerMillionTokens: "1", outputUsdPerMillionTokens: 1 } } },
      }));
      const store = new SqliteStore(dbPath, { enabled: false, fields: [], applied_at: "ingestion" });
      store.insert({
        id: "synthetic-error", type: "error", trace_id: "trace-private", request_id: null,
        service: "test", host: null, container: null, deployment_id: null,
        timestamp: new Date().toISOString(), duration_ms: null, severity: "error",
        attributes: { message: "synthetic failure", customerEmail: marker },
      });
      store.close();
      const before = readFileSync(dbPath);
      const client = await connect(dbPath);
      try {
        const result = await client.callTool({ name, arguments: name === "list_errors" ? {} : { trace_id: "trace-private" } });
        expect(result.isError).toBeFalsy();
        const text = textOf(result);
        expect(text).toContain("synthetic failure");
        expect(text.includes(marker)).toBe(false);
        expect(text).toContain("[REDACTED]");
        expect(readFileSync(dbPath).equals(before)).toBe(true);
      } finally {
        await client.close();
      }
    },
  );

  it("returns evidence for the worst trace in a window", async () => {
    const client = await connect(seed());
    const result = await client.callTool({ name: "investigate_trace", arguments: { since: "1h" } });
    const body = JSON.parse(textOf(result));
    expect(body.trace_id).toBe("t1");
    expect(body.events[0].attributes.message).toBe("payment gateway timeout");
  });

  it.each([true, false])("honors configured redaction throughout investigation evidence (enabled=%s)", async (enabled) => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-mcp-"));
    const dbPath = join(dir, "obyflow.db");
    const redaction: RedactionConfig = {
      enabled, fields: ["apiToken", "chain_name", "privateMarker"], applied_at: "evidence",
    };
    writeFileSync(join(dir, "obyflow.config.json"), JSON.stringify({
      project: { name: "test" }, storage: {}, llm: {}, redaction,
    }));
    const store = new SqliteStore(dbPath, redaction);
    const now = Date.now();
    const event = {
      request_id: null, service: "checkout-api", host: null, container: null,
      deployment_id: null, duration_ms: 25, severity: "error" as const,
    };
    store.insertMany([
      {
        ...event, id: "previous", type: "error", trace_id: "previous",
        timestamp: new Date(now - 60_000).toISOString(), attributes: {},
        resource_attributes: { feature_flags: { rollout: "old", api_token: "synthetic-old-secret" } },
      },
      {
        ...event, id: "current", type: "chain", trace_id: "current",
        timestamp: new Date(now).toISOString(),
        attributes: { framework: "custom", run_id: "run", chain_name: "synthetic-step-secret",
          status: "error", output_preview: "privateMarker=synthetic-preview-secret" },
        resource_attributes: { feature_flags: { rollout: "new", api_token: "synthetic-new-secret" } },
      },
      {
        ...event, id: "metric", type: "metric", trace_id: "current",
        timestamp: new Date(now).toISOString(),
        attributes: { name: "privateMarker=synthetic-metric-secret", value: 8 },
      },
    ]);
    store.recordTelemetryFailure({
      service: "checkout-api", operation: "write", timestamp: new Date(now).toISOString(),
      reason: "write failed: privateMarker=synthetic-failure-secret",
    });
    store.recordIncident({
      traceId: "older", windowStart: new Date(now - 90_000).toISOString(),
      windowEnd: new Date(now - 80_000).toISOString(), services: ["checkout-api"],
      fingerprint: JSON.stringify({ services: ["checkout-api"], anomaly_types: [],
        change_types: ["checkout-api:feature_flag"], error_signatures: [] }),
      summary: "older failure: privateMarker=synthetic-summary-secret",
    });
    store.resolveIncident({
      traceId: "older", status: "resolved", notes: "privateMarker=synthetic-notes-secret",
      appliedRecommendation: "privateMarker=synthetic-recommendation-secret",
    });
    store.close();
    const before = readFileSync(dbPath);

    const client = await connect(dbPath);
    const result = await client.callTool({ name: "investigate_trace", arguments: { trace_id: "current" } });
    expect(result.isError).toBeFalsy();
    const text = textOf(result);
    const body = JSON.parse(text);
    expect(body.evidence.redaction_applied).toBe(enabled);
    const secrets = ["old", "new", "step", "preview", "metric", "failure", "summary", "notes", "recommendation"];
    const visibleSecrets = secrets.filter((secret) => text.includes(`synthetic-${secret}-secret`));
    expect(visibleSecrets).toEqual(enabled ? [] : secrets);
    expect(body.evidence.what_changed).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "feature_flag",
        from_value: JSON.stringify({ api_token: enabled ? "[REDACTED]" : "synthetic-old-secret", rollout: "old" }),
        to_value: JSON.stringify({ api_token: enabled ? "[REDACTED]" : "synthetic-new-secret", rollout: "new" }),
      }),
    ]));
    expect(body.evidence.telemetry_health.recent_failures).toHaveLength(1);
    expect(body.evidence.telemetry_health.recent_failures[0].reason).toContain("write failed:");
    expect(body.evidence.chain_step_diagnosis.signals).toHaveLength(1);
    expect(body.evidence.similar_historical_incidents).toHaveLength(1);
    expect(text).toContain("checkout-api");
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    await client.close();
  });

  it("matches CLI-recorded incident history from MCP without revealing private chain labels", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-mcp-history-"));
    const dbPath = join(dir, "obyflow.db");
    const redaction: RedactionConfig = { enabled: true, fields: ["chain_name"], applied_at: "evidence" };
    writeFileSync(join(dir, "obyflow.config.json"), JSON.stringify({
      project: { name: "test" }, storage: {}, llm: {}, redaction,
    }));
    const store = new SqliteStore(dbPath, redaction);
    const now = Date.now();
    for (const [id, name, minute] of [["old-other", "synthetic-private-chain-b", -40],
      ["old-same", "synthetic-private-chain-a", -20], ["current", "synthetic-private-chain-a", 0]] as const) {
      store.insert({ id, trace_id: id, type: "chain", service: "checkout-api", request_id: null,
        host: null, container: null, deployment_id: null, duration_ms: 25, severity: "error",
        timestamp: new Date(now + minute * 60_000).toISOString(),
        attributes: { chain_name: name, status: "error", run_id: id } });
    }
    store.close();
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      for (const id of ["old-other", "old-same"]) {
        await runCli(["node", "obyflow", "investigate", id, "--db", dbPath, "--cwd", dir, "--no-llm"]);
        await runCli(["node", "obyflow", "incident", "resolve", id, "--status", "resolved", "--db", dbPath,
          "--notes", `chain_name=synthetic-private-notes-${id}`]);
      }
    } finally {
      output.mockRestore();
    }
    const before = readFileSync(dbPath);
    const client = await connect(dbPath);
    try {
      const result = await client.callTool({ name: "investigate_trace", arguments: { trace_id: "current" } });
      expect(result.isError).toBeFalsy();
      const text = textOf(result);
      const matches = JSON.parse(text).evidence.similar_historical_incidents;
      expect(matches.map(({ trace_id, similarity }: { trace_id: string; similarity: number }) => ({ trace_id, similarity })))
        .toEqual([{ trace_id: "old-same", similarity: 1 }, { trace_id: "old-other", similarity: 0.333 }]);
      expect(matches[0]?.shared_tokens).toContain('err:checkout-api:chain:Chain step "[REDACTED]" failed');
      expect(matches[0]?.resolution_notes).toContain("[REDACTED]");
      expect(text).not.toContain("synthetic-private-");
      expect(readFileSync(dbPath).equals(before)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("masks the exact #229 reproduction with default fields", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-mcp-"));
    const dbPath = join(dir, "obyflow.db");
    const redaction: RedactionConfig = { ...DEFAULT_REDACTION_CONFIG, applied_at: "evidence" };
    writeFileSync(join(dir, "obyflow.config.json"), JSON.stringify({
      project: { name: "test" }, storage: {}, llm: {}, redaction,
    }));
    const store = new SqliteStore(dbPath, redaction);
    store.insert({
      id: "exact", type: "error", trace_id: "exact", request_id: null,
      service: "checkout-api", host: null, container: null, deployment_id: null,
      timestamp: new Date().toISOString(), duration_ms: null, severity: "error",
      attributes: {}, resource_attributes: { feature_flags: { api_token: "abc123" } },
    });
    store.close();
    const before = readFileSync(dbPath);
    const client = await connect(dbPath);
    const response = await client.callTool({ name: "investigate_trace", arguments: { trace_id: "exact" } });
    const text = textOf(response);
    expect(response.isError).toBeFalsy();
    expect(text).not.toContain("abc123");
    expect(JSON.parse(text).evidence.what_changed).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "feature_flag", to_value: '{"api_token":"[REDACTED]"}' }),
    ]));
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    await client.close();
  });

  it("investigates the worst trace even when its errors are older than 500 newer errors", async () => {
    const dbPath = seed();
    const store = new SqliteStore(dbPath);
    const base = Date.now();
    const event = (id: string, traceId: string, offset: number) => ({
      id, type: "error" as const, trace_id: traceId, request_id: null,
      service: "checkout-api", host: null, container: null, deployment_id: null,
      timestamp: new Date(base + offset).toISOString(), duration_ms: null,
      severity: "error" as const, attributes: { message: "test error" },
    });
    store.insertMany([
      event("worst-1", "worst", -1000),
      event("worst-2", "worst", -1000),
      ...Array.from({ length: 500 }, (_, i) => event(`new-${i}`, `trace-${i}`, 0)),
    ]);
    store.close();

    const before = readFileSync(dbPath);
    const client = await connect(dbPath);
    const result = await client.callTool({ name: "investigate_trace", arguments: { since: "1h" } });
    expect(JSON.parse(textOf(result)).trace_id).toBe("worst");
    expect(readFileSync(dbPath).equals(before)).toBe(true);
  });

  it("reports latency percentiles", async () => {
    const dbPath = seed();
    const store = new SqliteStore(dbPath);
    store.insert({
      id: "e2",
      type: "trace",
      trace_id: "t2",
      request_id: null,
      service: "checkout-api",
      host: null,
      container: null,
      deployment_id: null,
      timestamp: new Date().toISOString(),
      duration_ms: 40,
      severity: "info",
      attributes: { method: "GET", url: "/orders/42" },
    });
    store.close();
    const client = await connect(dbPath);
    const result = await client.callTool({ name: "get_latency", arguments: { since: "1h" } });
    expect(JSON.parse(textOf(result))).toMatchObject([
      { operation: "GET /orders/:id", count: 1, p95: 40, low_sample: true },
    ]);
  });

  it("reports an unknown trace as an error", async () => {
    const client = await connect(seed());
    const result = await client.callTool({ name: "investigate_trace", arguments: { trace_id: "nope" } });
    expect(result.isError).toBe(true);
  });

  it("does not change the database when investigating", async () => {
    const dbPath = seed();
    const before = readFileSync(dbPath);
    const client = await connect(dbPath);
    for (const [name, args] of [
      ["list_errors", {}],
      ["investigate_trace", { trace_id: "t1" }],
      ["get_latency", {}],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
    }

    expect(readFileSync(dbPath).equals(before)).toBe(true);
    const store = new SqliteStore(dbPath);
    expect(store.getRecentIncidents()).toHaveLength(0);
    store.close();
  });

  it("does not create a database that is missing", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-mcp-"));
    const client = await connect(join(dir, "missing.db"));
    const result = await client.callTool({ name: "list_errors", arguments: {} });
    expect(result.isError).toBe(true);
  });

  it("lists events without a trace id apart from the trace, redacted and capped", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-mcp-"));
    const dbPath = join(dir, "obyflow.db");
    const store = new SqliteStore(dbPath, { enabled: false, fields: [], applied_at: "ingestion" });
    const now = Date.now();
    const event = {
      request_id: null, service: "checkout-api", host: null, container: null,
      deployment_id: null, duration_ms: null, timestamp: new Date(now).toISOString(),
    };
    store.insertMany([
      { ...event, id: "mine", type: "trace", trace_id: "t1", severity: null, attributes: {} },
      { ...event, id: "other", type: "error", trace_id: "t2", severity: "error", attributes: {} },
      ...Array.from({ length: 51 }, (_, i) => ({
        ...event, id: `log-${i}`, type: "log" as const, trace_id: null, severity: null,
        attributes: { message: "cache refreshed", password: "hunter2" },
      })),
    ]);
    store.close();

    const client = await connect(dbPath);
    const text = textOf(
      await client.callTool({ name: "investigate_trace", arguments: { trace_id: "t1" } }),
    );
    const body = JSON.parse(text);
    expect(body.total_events).toBe(1);
    expect(body.events.map((e: { id: string }) => e.id)).toEqual(["mine"]);
    expect(body.evidence.summary.error_count).toBe(0);
    expect(body.nearby_context).toHaveLength(50);
    expect(body.omitted_nearby_events).toBe(1);
    expect(body.nearby_context[0].attributes.message).toBe("cache refreshed");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain('"other"');
    await client.close();
  });
});
