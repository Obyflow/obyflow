import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SqliteStore } from "@obyflow/core";
import { createMcpServer } from "./mcp.js";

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
