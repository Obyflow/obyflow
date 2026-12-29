import { describe, it, expect, afterEach } from "vitest";
import { SqliteStore } from "../storage/sqlite-store.js";
import { investigateTrace, findMostSevereTraceInWindow } from "./investigate.js";
import type { Event } from "../event-model/event.schema.js";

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
    resource_attributes: overrides.resource_attributes ?? null,
    severity: overrides.severity ?? null,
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

    expect(narrow.trace.nearby_context).toHaveLength(0);
    expect(wide.trace.nearby_context.map((e) => e.id)).toEqual(["nearby-log"]);
    expect(wide.trace.events.map((e) => e.id)).toEqual(["t1-event"]);
  });

  it("does not blame a healthy trace for a concurrent request's error", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();
    const resource_attributes = { git_sha: "abc123" };
    store.insertMany([
      makeEvent({
        id: "health",
        trace_id: "healthy",
        timestamp: new Date(base).toISOString(),
        duration_ms: 100,
        resource_attributes,
      }),
      makeEvent({
        id: "pay",
        trace_id: "failing",
        timestamp: new Date(base).toISOString(),
        duration_ms: 1,
        severity: "error",
        resource_attributes,
      }),
    ]);

    const healthy = investigateTrace(store, "healthy");
    expect(healthy.evidence.summary.event_count).toBe(1);
    expect(healthy.evidence.summary.error_count).toBe(0);
    expect(healthy.evidence.evidence.map((item) => item.id)).toEqual(["health"]);
    expect(store.getRecentIncidents()).toHaveLength(0);

    const failing = investigateTrace(store, "failing");
    expect(failing.evidence.summary.error_count).toBe(1);
    expect(store.getRecentIncidents().map((i) => i.trace_id)).toEqual(["failing"]);
  });

  describe("when the service has baseline history", () => {
    const base = Date.parse("2026-01-01T12:00:00.000Z");
    const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();
    const queueDepth = (value: number): Partial<Event> => ({
      type: "metric",
      attributes: { name: "queue_depth", value },
    });

    it("keeps a 1 ms change out of incidents even when another request spikes", () => {
      store = new SqliteStore(":memory:");
      store.insertMany([
        ...[-15, -10, -5].map((minute) =>
          makeEvent({ timestamp: at(minute), duration_ms: 100 }),
        ),
        makeEvent({ trace_id: "healthy", timestamp: at(0), duration_ms: 101 }),
      ]);
      const latency = (traceId: string) =>
        investigateTrace(store, traceId).anomalies.find((a) => a.metric === "duration_ms");

      expect(latency("healthy")).toMatchObject({ severity: "none", is_anomalous: false });
      expect(store.getRecentIncidents()).toHaveLength(0);

      store.insert(makeEvent({ trace_id: "slow", timestamp: at(0), duration_ms: 9000 }));
      expect(latency("healthy")?.is_anomalous).toBe(true);
      expect(store.getRecentIncidents()).toHaveLength(0);
      expect(latency("slow")?.severity).toBe("high");
      expect(store.getRecentIncidents().map((i) => i.trace_id)).toEqual(["slow"]);
    });

    it.each<{ metric: string; normal: Partial<Event>[]; healthy: Partial<Event>; bad: Partial<Event> }>([
      {
        metric: "error_rate",
        normal: [{}, {}, {}, {}],
        healthy: {},
        bad: { severity: "error" },
      },
      {
        metric: "duration_ms",
        normal: [98, 100, 102, 100].map((duration_ms) => ({ duration_ms })),
        healthy: { duration_ms: 101 },
        bad: { duration_ms: 9000 },
      },
      {
        metric: "metric:queue_depth",
        normal: [4, 5, 6, 5].map(queueDepth),
        healthy: queueDepth(5),
        bad: queueDepth(500),
      },
    ])("saves an incident for a $metric anomaly only when the trace is part of it", ({ metric, normal, healthy, bad }) => {
      store = new SqliteStore(":memory:");
      store.insertMany([
        ...normal.map((event, i) =>
          makeEvent({ ...event, trace_id: `past-${i}`, timestamp: at(-10 * (i + 1)) }),
        ),
        makeEvent({ ...healthy, trace_id: "healthy", timestamp: at(0) }),
        makeEvent({ ...bad, trace_id: "bad", timestamp: at(0) }),
      ]);
      const isAnomalous = (traceId: string) =>
        investigateTrace(store, traceId).anomalies.find((a) => a.metric === metric)?.is_anomalous;

      // The anomaly covers the whole service, so both traces report it.
      expect(isAnomalous("healthy")).toBe(true);
      expect(store.getRecentIncidents()).toHaveLength(0);

      expect(isAnomalous("bad")).toBe(true);
      expect(store.getRecentIncidents().map((i) => i.trace_id)).toEqual(["bad"]);
    });
  });

  it("does not let nearby context change the evidence, graph, confidence or incidents", () => {
    const investigate = (withNearby: boolean) => {
      const db = new SqliteStore(":memory:");
      try {
        const base = Date.parse("2026-01-01T00:00:00.000Z");
        db.insert(
          makeEvent({
            id: "mine",
            trace_id: "t1",
            timestamp: new Date(base).toISOString(),
            duration_ms: 5,
          }),
        );
        if (withNearby) {
          for (let i = 0; i < 12; i += 1) {
            db.insert(
              makeEvent({
                id: `log-${i}`,
                type: "log",
                severity: "error",
                deployment_id: "dep-9",
                timestamp: new Date(base + i).toISOString(),
              }),
            );
          }
        }
        const { trace, evidence, confidence } = investigateTrace(db, "t1");
        return {
          nearby: trace.nearby_context.length,
          summary: evidence.summary,
          evidence: evidence.evidence,
          graph: evidence.evidence_graph,
          changes: evidence.what_changed,
          confidence,
          incidents: db.getRecentIncidents().length,
        };
      } finally {
        db.close();
      }
    };

    const alone = investigate(false);
    const { nearby, ...rest } = investigate(true);
    expect(nearby).toBe(12);
    expect({ nearby: 0, ...rest }).toEqual(alone);
  });

  it("does not report a telemetry gap while the service was logging without a trace id", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();
    const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
    store.insertMany([
      makeEvent({ id: "first", trace_id: "t1", timestamp: at(0) }),
      makeEvent({ id: "log", type: "log", timestamp: at(20) }),
      makeEvent({ id: "last", trace_id: "t1", timestamp: at(40) }),
    ]);

    expect(investigateTrace(store, "t1").evidence.telemetry_health.gaps).toHaveLength(0);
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
