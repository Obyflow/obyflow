import { describe, it, expect, afterEach, vi } from "vitest";
import { SqliteStore } from "../storage/sqlite-store.js";
import { investigateTrace, findMostSevereTraceInWindow } from "./investigate.js";
import type { Event } from "../event-model/event.schema.js";
import * as redactionModule from "../evidence/redact.js";

function makeEvent(overrides: Partial<Event>): Event {
  return {
    id: overrides.id ?? Math.random().toString(36).slice(2),
    type: overrides.type ?? "trace",
    trace_id: overrides.trace_id ?? null,
    request_id: overrides.request_id ?? null,
    service: overrides.service ?? "checkout-service",
    host: overrides.host ?? null,
    container: overrides.container ?? null,
    deployment_id: overrides.deployment_id ?? null,
    timestamp: overrides.timestamp ?? new Date().toISOString(),
    duration_ms: overrides.duration_ms ?? null,
    attributes: overrides.attributes ?? {},
    severity: overrides.severity ?? null,
    resource_attributes: overrides.resource_attributes,
  };
}

describe("investigateTrace", () => {
  let store: SqliteStore;

  afterEach(() => {
    store?.close();
  });

  it("returns an empty-shaped investigation when the trace has no events", () => {
    store = new SqliteStore(":memory:");
    const result = investigateTrace(store, "missing-trace");
    expect(result.trace.events).toHaveLength(0);
    expect(result.evidence.evidence).toHaveLength(0);
    expect(result.confidence.tier).toBe("LOW");
    expect(result.confidence.score).toBe(0);
  });

  it("assembles trace, anomalies, evidence, and confidence for a simple trace", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();
    store.insert(
      makeEvent({
        id: "e1",
        type: "trace",
        trace_id: "t1",
        service: "checkout-service",
        timestamp: new Date(base).toISOString(),
        duration_ms: 120,
      }),
    );
    store.insert(
      makeEvent({
        id: "e2",
        type: "error",
        trace_id: "t1",
        service: "checkout-service",
        severity: "error",
        timestamp: new Date(base + 50).toISOString(),
      }),
    );

    const result = investigateTrace(store, "t1");

    expect(result.trace.trace_id).toBe("t1");
    expect(result.trace.events.map((e) => e.id).sort()).toEqual(["e1", "e2"]);
    expect(result.evidence.trace_id).toBe("t1");
    expect(result.evidence.evidence.length).toBeGreaterThan(0);
    expect(result.evidence.evidence[0].severity).toBe("error");
    expect(["HIGH", "MEDIUM", "LOW"]).toContain(result.confidence.tier);
  });

  it("runs anomaly detection per correlated service using the baseline lookback window", () => {
    store = new SqliteStore(":memory:");
    const windowMs = 60 * 1000;
    const baselineBuckets = 3;
    const base = Date.now();

    for (let i = baselineBuckets; i >= 1; i -= 1) {
      store.insert(
        makeEvent({
          id: `baseline-${i}`,
          type: "trace",
          trace_id: null,
          service: "checkout-service",
          timestamp: new Date(base - i * windowMs).toISOString(),
          duration_ms: 100,
        }),
      );
    }

    store.insert(
      makeEvent({
        id: "spike",
        type: "trace",
        trace_id: "t1",
        service: "checkout-service",
        timestamp: new Date(base).toISOString(),
        duration_ms: 9000,
      }),
    );

    const result = investigateTrace(store, "t1", {
      anomalyOptions: {
        windowMs,
        baselineBuckets,
        minBaselineBuckets: 2,
      },
    });

    const latencyAnomaly = result.anomalies.find(
      (a) => a.metric === "duration_ms" && a.service === "checkout-service",
    );
    expect(latencyAnomaly).toBeDefined();
    expect(latencyAnomaly?.is_anomalous).toBe(true);
    expect(latencyAnomaly?.insufficient_data).toBe(false);
  });

  it("detects changes before masking sensitive resource values", () => {
    store = new SqliteStore(":memory:", { enabled: true, fields: ["token"], applied_at: "evidence" });
    const base = Date.now();
    store.insertMany([
      makeEvent({ id: "old", timestamp: new Date(base - 60_000).toISOString(),
        resource_attributes: { dependency_versions: { jsonwebtoken: "8.5.1" }, feature_flags: { token_refresh_v2: "off" } } }),
      makeEvent({ id: "new", trace_id: "t1", timestamp: new Date(base).toISOString(),
        resource_attributes: { dependency_versions: { jsonwebtoken: "9.0.0" }, feature_flags: { token_refresh_v2: "on" } } }),
    ]);
    const result = investigateTrace(store, "t1", { recordIncident: false });
    const changes = result.evidence.what_changed;
    for (const [type, key] of [["dependency", "jsonwebtoken"], ["feature_flag", "token_refresh_v2"]]) {
      const change = changes.find((item) => item.type === type);
      const masked = JSON.stringify({ [key!]: "[REDACTED]" });
      expect(change).toMatchObject({ from_value: masked, to_value: masked, to_deployment_id: masked });
      expect(change?.reason).toContain("[REDACTED]");
      expect(change?.reason).not.toContain("8.5.1");
      expect(change?.reason).not.toContain("9.0.0");
    }
  });

  it("detects separate metric series and masks only emitted labels", () => {
    const redaction = { enabled: true, fields: ["username"], applied_at: "evidence" as const };
    store = new SqliteStore(":memory:", redaction);
    const windowMs = 60_000;
    const base = Math.floor(Date.now() / windowMs) * windowMs + 10_000;
    const points = [1000, 900, 1100, 910];
    for (let index = 0; index < points.length; index++) {
      for (const [series, name, value] of [["spike", "private-spike-name", index === 3 ? 100 : 10], ["normal", "private-normal-name", points[index]!]] as const) {
        store.insert(makeEvent({ id: `${series}-${index}`, type: "metric",
          trace_id: index === 3 ? "t1" : null,
          timestamp: new Date(base - (3 - index) * windowMs).toISOString(),
          attributes: { name, value },
        }));
      }
    }
    store.insert(makeEvent({ id: "after-spike", trace_id: "t1", type: "error", severity: "error",
      timestamp: new Date(base + 100).toISOString() }));
    const result = investigateTrace(store, "t1", {
      evidenceOptions: { redactionConfig: redaction },
      anomalyOptions: { windowMs, baselineBuckets: 3, minBaselineBuckets: 3 },
      recordIncident: false,
    });
    const metrics = result.anomalies.filter((item) => item.metric.startsWith("metric:"));
    expect(metrics).toHaveLength(2);
    expect(metrics.every((item) => item.metric === "metric:[REDACTED]")).toBe(true);
    expect(metrics.filter((item) => item.is_anomalous)).toMatchObject([{ current_value: 100 }]);
    expect(result.evidence.anomalies).toEqual(result.anomalies);
    expect(result.evidence.evidence.find((item) => item.id === "spike-3")?.reason)
      .toContain("anomalous metric:[REDACTED]");
    expect(result.evidence.evidence.find((item) => item.id === "normal-3")?.reason)
      .not.toContain("anomalous metric:");
    const metricEdges = result.evidence.evidence_graph.edges.filter((edge) =>
      edge.type === "CAUSED" && edge.reason.includes("metric:"));
    expect(metricEdges).toMatchObject([{ from: "spike-3", to: "after-spike" }]);
    expect(metricEdges[0]?.reason).toContain("metric:[REDACTED]");
    const unredacted = investigateTrace(store, "t1", {
      evidenceOptions: { redactionConfig: { ...redaction, enabled: false } },
      anomalyOptions: { windowMs, baselineBuckets: 3, minBaselineBuckets: 3 },
      recordIncident: false,
    });
    expect(result.confidence).toEqual(unredacted.confidence);
    expect(unredacted.anomalies.filter((item) => item.metric.startsWith("metric:") && item.is_anomalous))
      .toMatchObject([{ metric: "metric:private-spike-name" }]);
    const display = JSON.stringify({ anomalies: result.anomalies, evidence: result.evidence });
    expect(display).not.toContain("private-spike-name");
    expect(display).not.toContain("private-normal-name");
  });

  it("redacts only relevant historical chain diagnostics, once per event", () => {
    const redaction = { enabled: true, fields: ["token"], applied_at: "evidence" as const };
    store = new SqliteStore(":memory:", redaction);
    const base = Date.now();
    const old = new Date(base - 60_000).toISOString();
    const step = { type: "chain" as const, timestamp: old, duration_ms: 20,
      attributes: { chain_name: "lookup", status: "success" } };
    store.insertMany([
      ...Array.from({ length: 3 }, (_, index) => makeEvent({ ...step, id: `history-chain-${index}` })),
      makeEvent({ id: "history-tool", type: "tool_call", timestamp: old, duration_ms: 20, attributes: { tool_name: "fetch" } }),
      makeEvent({ id: "history-llm", type: "llm_call", timestamp: old, duration_ms: 20, attributes: { model: "local" } }),
      makeEvent({ id: "history-log", type: "log", timestamp: old, attributes: { message: "token=private-log" } }),
      makeEvent({ id: "history-metric", type: "metric", timestamp: old, attributes: { name: "queue", value: 1 } }),
      makeEvent({ ...step, id: "current-chain", trace_id: "t1", timestamp: new Date(base).toISOString(), duration_ms: 1000 }),
    ]);
    const spy = vi.spyOn(redactionModule, "redactEvent");
    try {
      const result = investigateTrace(store, "t1", { evidenceOptions: { redactionConfig: redaction }, recordIncident: false });
      const historical = spy.mock.calls.map(([event]) => event.id).filter((id) => id.startsWith("history-")).sort();
      expect(historical).toEqual(["history-chain-0", "history-chain-1", "history-chain-2", "history-llm", "history-tool"]);
      expect(result.evidence.chain_step_diagnosis.signals).toEqual(expect.arrayContaining([
        expect.objectContaining({ event_id: "current-chain", type: "step_duration_regression" }),
      ]));
    } finally {
      spy.mockRestore();
    }
  });

  it("respects an explicit baselineLookbackMs override", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();

    store.insert(
      makeEvent({
        id: "too-far",
        type: "trace",
        trace_id: null,
        service: "checkout-service",
        timestamp: new Date(base - 10 * 60 * 60 * 1000).toISOString(),
        duration_ms: 50,
      }),
    );
    store.insert(
      makeEvent({
        id: "t1-event",
        type: "trace",
        trace_id: "t1",
        service: "checkout-service",
        timestamp: new Date(base).toISOString(),
        duration_ms: 50,
      }),
    );

    const result = investigateTrace(store, "t1", { baselineLookbackMs: 1000 });
    const latencyAnomaly = result.anomalies.find(
      (a) => a.metric === "duration_ms" && a.service === "checkout-service",
    );
    expect(latencyAnomaly?.baseline.count).toBe(0);
  });

  it("records an incident unless recordIncident is false", () => {
    store = new SqliteStore(":memory:");
    store.insert(makeEvent({ id: "e1", type: "error", trace_id: "t1", severity: "error" }));

    investigateTrace(store, "t1", { recordIncident: false });
    expect(store.getRecentIncidents()).toHaveLength(0);

    investigateTrace(store, "t1");
    expect(store.getRecentIncidents()).toHaveLength(1);
  });

  it("passes evidenceOptions through to the evidence builder", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();
    for (let i = 0; i < 5; i += 1) {
      store.insert(
        makeEvent({
          id: `e${i}`,
          type: "trace",
          trace_id: "t1",
          service: "checkout-service",
          timestamp: new Date(base + i).toISOString(),
          duration_ms: i * 10,
        }),
      );
    }

    const result = investigateTrace(store, "t1", {
      evidenceOptions: { maxEvidenceItems: 2 },
    });
    expect(result.evidence.evidence).toHaveLength(2);
  });

  it("widens the correlation window when windowPaddingMs is increased", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();
    store.insert(
      makeEvent({
        id: "t1-event",
        type: "trace",
        trace_id: "t1",
        service: "checkout-service",
        timestamp: new Date(base).toISOString(),
      }),
    );
    store.insert(
      makeEvent({
        id: "nearby-log",
        type: "log",
        trace_id: null,
        service: "checkout-service",
        timestamp: new Date(base + 5000).toISOString(),
      }),
    );

    const narrow = investigateTrace(store, "t1", { windowPaddingMs: 100 });
    const wide = investigateTrace(store, "t1", { windowPaddingMs: 10000 });

    expect(narrow.trace.events.map((e) => e.id)).not.toContain("nearby-log");
    expect(wide.trace.events.map((e) => e.id)).toContain("nearby-log");
  });
});

describe("findMostSevereTraceInWindow", () => {
  let store: SqliteStore;

  afterEach(() => {
    store?.close();
  });

  it("returns null when there are no errors", () => {
    store = new SqliteStore(":memory:");
    const result = findMostSevereTraceInWindow(store, new Date(0).toISOString());
    expect(result).toBeNull();
  });

  it("returns null when errors exist but none carry a trace_id", () => {
    store = new SqliteStore(":memory:");
    store.insert(
      makeEvent({
        id: "e1",
        type: "error",
        trace_id: null,
        severity: "error",
        timestamp: new Date().toISOString(),
      }),
    );
    const result = findMostSevereTraceInWindow(store, new Date(0).toISOString());
    expect(result).toBeNull();
  });

  it("picks the trace with the most errors in the window", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();

    store.insert(
      makeEvent({
        id: "e1",
        type: "error",
        trace_id: "t1",
        severity: "error",
        timestamp: new Date(base).toISOString(),
      }),
    );
    store.insert(
      makeEvent({
        id: "e2",
        type: "error",
        trace_id: "t1",
        severity: "critical",
        timestamp: new Date(base + 10).toISOString(),
      }),
    );
    store.insert(
      makeEvent({
        id: "e3",
        type: "error",
        trace_id: "t2",
        severity: "error",
        timestamp: new Date(base + 20).toISOString(),
      }),
    );

    const result = findMostSevereTraceInWindow(store, new Date(base - 1000).toISOString());
    expect(result).toBe("t1");
  });

  it("counts errors across the entire window, not just the newest 500", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();
    store.insertMany([
      ...Array.from({ length: 100 }, (_, i) => makeEvent({
        id: `old-${i}`,
        type: "error",
        trace_id: "worst",
        severity: i % 2 === 0 ? "error" : "critical",
        timestamp: new Date(base - 1000).toISOString(),
      })),
      ...Array.from({ length: 500 }, (_, i) => makeEvent({
        id: `new-${i}`,
        type: "error",
        trace_id: `new-trace-${i}`,
        severity: "error",
        timestamp: new Date(base).toISOString(),
      })),
    ]);
    expect(findMostSevereTraceInWindow(store, new Date(base - 2000).toISOString()))
      .toBe("worst");
  });

  it("breaks ties by newest matching error, then by trace id", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();
    const event = (id: string, traceId: string, offset: number) => makeEvent({
      id, type: "error", trace_id: traceId, severity: "error",
      timestamp: new Date(base + offset).toISOString(),
    });
    store.insertMany([
      event("z", "z-trace", 0),
      event("a", "a-trace", 0),
      event("older", "0-older", -1000),
    ]);
    expect(findMostSevereTraceInWindow(store, new Date(base - 2000).toISOString()))
      .toBe("a-trace");
  });

  it("filters by service when provided", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();

    store.insert(
      makeEvent({
        id: "e1",
        type: "error",
        trace_id: "t1",
        service: "checkout-service",
        severity: "error",
        timestamp: new Date(base).toISOString(),
      }),
    );
    store.insert(
      makeEvent({
        id: "e2",
        type: "error",
        trace_id: "t2",
        service: "payment-service",
        severity: "error",
        timestamp: new Date(base + 10).toISOString(),
      }),
    );
    store.insert(
      makeEvent({
        id: "e3",
        type: "error",
        trace_id: "t2",
        service: "payment-service",
        severity: "error",
        timestamp: new Date(base + 20).toISOString(),
      }),
    );

    const result = findMostSevereTraceInWindow(
      store,
      new Date(base - 1000).toISOString(),
      "checkout-service",
    );
    expect(result).toBe("t1");
  });

  it("matches numeric-looking service names as exact text", () => {
    store = new SqliteStore(":memory:");
    const timestamp = new Date().toISOString();
    const event = (id: string, service: string, traceId: string) => makeEvent({
      id, type: "error", trace_id: traceId, service, severity: "error", timestamp,
    });
    store.insertMany([
      event("e1", "001", "zero-padded"),
      event("e2", "1", "plain"),
      event("e3", "1", "plain"),
    ]);
    expect(findMostSevereTraceInWindow(store, timestamp, "001")).toBe("zero-padded");
    expect(findMostSevereTraceInWindow(store, timestamp, "1")).toBe("plain");
    expect(findMostSevereTraceInWindow(store, timestamp)).toBe("plain");
  });

  it("ignores errors before the since timestamp", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();

    store.insert(
      makeEvent({
        id: "old",
        type: "error",
        trace_id: "old-trace",
        severity: "error",
        timestamp: new Date(base - 10 * 60 * 1000).toISOString(),
      }),
    );
    store.insert(
      makeEvent({
        id: "recent",
        type: "error",
        trace_id: "recent-trace",
        severity: "error",
        timestamp: new Date(base).toISOString(),
      }),
    );

    const result = findMostSevereTraceInWindow(store, new Date(base - 1000).toISOString());
    expect(result).toBe("recent-trace");
  });
});
