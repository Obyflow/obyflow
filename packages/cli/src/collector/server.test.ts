import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { request, type Server } from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SqliteStore,
  DEFAULT_REDACTION_CONFIG,
  eventsToLogsRequest,
  eventsToTracesRequest,
  rowToEvent,
  type Event,
} from "@obyflow/core";
import { createCollectorServer, MAX_BODY_BYTES } from "./server.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";

const llmEvent: Event = {
  id: "e1",
  type: "llm_call",
  trace_id: TRACE,
  span_id: SPAN,
  parent_span_id: null,
  request_id: "r1",
  service: "api",
  host: null,
  container: null,
  deployment_id: "d1",
  timestamp: "2026-01-01T00:00:00.000Z",
  duration_ms: 12.5,
  severity: null,
  attributes: { model: "m", provider: "p", prompt_tokens: 3, completion_tokens: 4, password: "x" },
  resource_attributes: null,
};

const otelSpan = {
  traceId: TRACE,
  spanId: "1111111111111111",
  name: "GET /users/{id}",
  kind: 2,
  startTimeUnixNano: "1767225600000000000",
  endTimeUnixNano: "1767225600250000000",
  attributes: [
    { key: "http.request.method", value: { stringValue: "GET" } },
    { key: "url.path", value: { stringValue: "/users/1" } },
    { key: "http.response.status_code", value: { intValue: "500" } },
  ],
};

function otlp(spans: unknown[]) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: "java" } }] },
        scopeSpans: [{ spans }],
      },
    ],
  };
}

describe("collector", () => {
  let dir: string;
  let store: SqliteStore;
  let server: Server;
  let base: string;

  async function listen(token?: string, maxPending?: number) {
    server = createCollectorServer({ store, redaction: DEFAULT_REDACTION_CONFIG, token, maxPending });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-collector-"));
    store = new SqliteStore(join(dir, "obyflow.db"));
  });

  afterEach(() => {
    server.closeAllConnections();
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("round-trips Obyflow events, redacts them and ignores a repeated batch", async () => {
    await listen();
    const log: Event = {
      ...llmEvent,
      id: "e2",
      type: "log",
      severity: "warn",
      attributes: { message: "password=hunter2" },
    };
    for (let i = 0; i < 2; i += 1) {
      expect((await post("/v1/traces", eventsToTracesRequest([llmEvent]))).status).toBe(200);
      expect((await post("/v1/logs", eventsToLogsRequest([log]))).status).toBe(200);
    }
    const events = store.getByTraceId(TRACE).map(rowToEvent);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({
      ...llmEvent,
      attributes: { ...llmEvent.attributes, password: "[REDACTED]" },
    });
    expect(events[1]!.attributes).toEqual({ message: "password=[REDACTED]" });
  });

  it("maps a standard span and reports rejected records", async () => {
    await listen();
    const response = await post("/v1/traces", otlp([otelSpan, { name: "no ids" }, null]));
    expect(await response.json()).toMatchObject({ partialSuccess: { rejectedSpans: "2" } });
    const [saved] = store.getByTraceId(TRACE).map(rowToEvent);
    expect(saved).toMatchObject({
      service: "java",
      duration_ms: 250,
      severity: "error",
      attributes: { method: "GET", url: "/users/1", status_code: 500 },
    });
  });

  it("accepts gzip and rejects bad or oversized input", async () => {
    await listen();
    const gzipped = await fetch(`${base}/v1/traces`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body: gzipSync(JSON.stringify(otlp([otelSpan]))),
    });
    expect(gzipped.status).toBe(200);
    expect((await post("/v1/traces", "{")).status).toBe(400);
    expect((await post("/v1/traces", { resourceSpans: 1 })).status).toBe(400);
    expect((await post("/v1/traces", "x".repeat(MAX_BODY_BYTES + 1))).status).toBe(413);
    expect((await post("/v1/traces", "x", { "content-type": "application/x-protobuf" })).status).toBe(415);
    expect((await post("/v1/metrics", {})).status).toBe(404);
  });

  it.each([undefined, "secret"])("serves a minimal health response without authentication (token: %s)", async (token) => {
    await listen(token);
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ status: "ok" });
    expect(store.getByTraceId(TRACE)).toHaveLength(0);
  });

  it("serves health probes even when the collector queue is full", async () => {
    await listen("secret", 0);
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect((await post("/v1/traces", {}, { authorization: "Bearer secret" })).status).toBe(503);
  });

  it("ignores a query string for liveness without weakening route matching", async () => {
    await listen("secret");
    const response = await fetch(`${base}/healthz?probe=live&nonce=1`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect((await fetch(`${base}/healthz-extra?probe=live`)).status).toBe(401);
    expect((await post("/healthz?probe=live", {})).status).toBe(401);
  });

  it("does not occupy an ingestion slot while a health probe body is still open", async () => {
    await listen("secret", 1);
    const probe = request(`${base}/healthz`, {
      method: "GET",
      headers: { "content-length": "1" },
      agent: false,
    });
    const health = new Promise<number | undefined>((resolve, reject) => {
      probe.once("response", (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode));
        response.once("error", reject);
      });
      probe.once("error", reject);
    });
    // Send only headers, keeping the body open until after an ingestion request finishes.
    try {
      probe.flushHeaders();
      expect(await health).toBe(200);
      const ingest = await post("/v1/traces", otlp([otelSpan]), { authorization: "Bearer secret" });
      expect(ingest.status).toBe(200);
      expect(await ingest.json()).toEqual({});
      expect(store.getByTraceId(TRACE)).toHaveLength(1);
    } finally {
      probe.destroy();
    }
  });

  it("keeps authentication and existing route handling for non-health requests", async () => {
    await listen("secret");
    expect((await post("/v1/traces", {})).status).toBe(401);
    expect((await post("/v1/logs", {})).status).toBe(401);
    expect((await post("/healthz", {})).status).toBe(401);
    expect((await post("/healthz", {}, { authorization: "Bearer secret" })).status).toBe(404);
    expect((await fetch(`${base}/healthz/`)).status).toBe(401);
  });

  it("requires the bearer token when one is set", async () => {
    await listen("secret");
    expect((await post("/v1/traces", {})).status).toBe(401);
    expect((await post("/v1/traces", {}, { authorization: "Bearer secret" })).status).toBe(200);
  });

  it("returns a retryable error when the queue is full", async () => {
    await listen(undefined, 0);
    const response = await post("/v1/traces", {});
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("1");
  });
});
