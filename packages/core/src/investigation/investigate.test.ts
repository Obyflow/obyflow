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

  it("ignores alternating releases until a new deployment and commit appear", () => {
    store = new SqliteStore(":memory:");
    const start = Date.UTC(2027, 0, 1);
    const releaseEvent = (index: number, deployment: string, commit: string): Event =>
      makeEvent({
        id: `release-${index}`,
        trace_id: `t${index}`,
        service: "api",
        deployment_id: deployment,
        resource_attributes: { git_sha: commit },
        timestamp: new Date(start + index * 10_000).toISOString(),
        duration_ms: 20,
        severity: "info",
      });

    store.insertMany(
      Array.from({ length: 40 }, (_, index) =>
        index % 2 === 0 ? releaseEvent(index, "v1", "aaa") : releaseEvent(index, "v2", "bbb"),
      ),
    );

    for (const traceId of ["t37", "t38"]) {
      expect(investigateTrace(store, traceId).evidence.what_changed).toEqual([]);
    }
    expect(store.getRecentIncidents()).toHaveLength(0);

    store.insert(releaseEvent(40, "v3", "ccc"));
    const { what_changed: changes } = investigateTrace(store, "t40").evidence;
    expect(changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "deployment", to_deployment_id: "v3" }),
        expect.objectContaining({ type: "commit", to_value: "ccc" }),
      ]),
    );
  });

  it.each([16_000, 30_000, 30_001])("checks overlapping releases after %i ms of silence", (silence) => {
    store = new SqliteStore(":memory:");
    const start = Date.UTC(2027, 0, 1);
    const versions = ["v1", "v2", "v1", "v2", "v1"];
    // The last v1 observation was at 4 s. Silence ends at the padded window start.
    const windowPaddingMs = 5_000;
    const times = [0, 2_000, 4_000, 6_000, 4_000 + silence + windowPaddingMs];
    store.insertMany(versions.map((version, index) =>
      makeEvent({
        id: `lull-${index}`,
        trace_id: `t${index}`,
        service: "api",
        deployment_id: version,
        resource_attributes: { git_sha: version },
        timestamp: new Date(start + times[index]).toISOString(),
      }),
    ));

    const changes = investigateTrace(store, "t4", { windowPaddingMs }).evidence.what_changed;
    if (silence <= 30_000) {
      expect(changes).toEqual([]);
      expect(store.getRecentIncidents()).toHaveLength(0);
    } else {
      expect(changes).toMatchObject([
        { type: "deployment", from_value: "v2", to_value: "v1" },
        { type: "commit", from_value: "v2", to_value: "v1" },
      ]);
    }
  });

  it("does not report redeploys when three releases are serving traffic together", () => {
    store = new SqliteStore(":memory:");
    const start = Date.UTC(2027, 0, 1);
    const versions = ["v1", "v2", "v3", "v1", "v2", "v3", "v1", "v2", "v3"];
    store.insertMany(versions.map((version, index) =>
      makeEvent({
        id: `overlap-${index}`,
        trace_id: `t${index}`,
        service: "api",
        deployment_id: version,
        resource_attributes: { git_sha: version },
        timestamp: new Date(start + index * 10_000).toISOString(),
      }),
    ));

    for (const traceId of ["t6", "t7", "t8"]) {
      expect(investigateTrace(store, traceId).evidence.what_changed).toEqual([]);
    }
    expect(store.getRecentIncidents()).toHaveLength(0);
  });

  it.each([
    {
      scenario: "soon after a fast rolling deployment finishes",
      versions: ["v1", "v2", "v1", "v2", "v2", "v2", "v2", "v1"],
      seconds: [0, 2, 4, 6, 8, 10, 12, 25],
      container: null,
    },
    {
      scenario: "onto a new container after a fast rolling deployment",
      versions: ["v1", "v2", "v1", "v2", "v2", "v2", "v2", "v1"],
      seconds: [0, 2, 4, 6, 8, 10, 12, 25],
      container: "new",
    },
    {
      scenario: "after a third release served alone",
      versions: ["v1", "v2", "v3", "v3", "v3", "v1", "v2", "v1"],
      seconds: [0, 30, 40, 110, 180, 195, 200, 240],
      container: null,
    },
  ])("reports a rollback $scenario", ({ versions, seconds, container }) => {
    store = new SqliteStore(":memory:");
    const start = Date.UTC(2027, 0, 1);
    store.insertMany(versions.map((version, index) =>
      makeEvent({
        id: `release-${index}`,
        trace_id: `t${index}`,
        service: "api",
        container: index === versions.length - 1 ? container : null,
        deployment_id: version,
        resource_attributes: { git_sha: version },
        timestamp: new Date(start + seconds[index]! * 1000).toISOString(),
      }),
    ));

    expect(investigateTrace(store, "t7").evidence.what_changed).toMatchObject([
      { type: "deployment", from_value: "v2", to_value: "v1" },
      { type: "commit", from_value: "v2", to_value: "v1" },
    ]);
  });

  it("reports a config rollback while the deployment stays the same", () => {
    store = new SqliteStore(":memory:");
    const start = Date.UTC(2027, 0, 1);
    const configs = ["a", "b", "a", "b", "b", "b", "b", "a"];
    const times = [0, 2_000, 4_000, 6_000, 8_000, 10_000, 12_000, 25_000];
    store.insertMany(configs.map((config, index) =>
      makeEvent({
        id: `config-${index}`,
        trace_id: `t${index}`,
        service: "api",
        deployment_id: "v1",
        resource_attributes: { config_hash: config },
        timestamp: new Date(start + times[index]).toISOString(),
      }),
    ));

    expect(investigateTrace(store, "t7").evidence.what_changed).toMatchObject([
      { type: "config", from_value: "b", to_value: "a" },
    ]);
  });

  it("reports a rollback after a rolling deployment has finished", () => {
    store = new SqliteStore(":memory:");
    const versions = ["v1", "v2", "v1", "v2", "v2", "v2", "v2", "v1"];
    store.insertMany(versions.map((version, index) =>
      makeEvent({
        id: `rollback-${index}`,
        trace_id: `t${index}`,
        service: "api",
        deployment_id: version,
        timestamp: new Date(Date.UTC(2027, 0, 1) + index * 10_000).toISOString(),
      }),
    ));

    expect(investigateTrace(store, "t7").evidence.what_changed).toMatchObject([
      { type: "deployment", from_value: "v2", to_value: "v1" },
    ]);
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

  it("does not redact historical chain events used only for diagnosis", () => {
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
      expect(historical).toEqual([]);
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

  it.each([false, true])("matches historical chain failures independently of display redaction (stored redaction: %s)", (storedRedaction) => {
    const redaction = { enabled: true, fields: ["chain_name"], applied_at: "evidence" as const };
    store = new SqliteStore(":memory:", redaction);
    const event = (traceId: string, chainName: string, minute: number) => makeEvent({
      id: `event-${traceId}`, trace_id: traceId, type: "chain", severity: "error",
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
      attributes: { chain_name: chainName, status: "error", run_id: traceId },
    });
    store.insertMany([
      event("old-different", "synthetic-private-chain-b", 0),
      event("old-matching", "synthetic-private-chain-a", 20),
      event("current", "synthetic-private-chain-a", 40),
    ]);
    const optionsFor = (enabled: boolean) => ({
      evidenceOptions: { redactionConfig: { ...redaction, enabled } },
      anomalyOptions: { minBaselineBuckets: 99 },
    });
    for (const id of ["old-different", "old-matching"]) {
      investigateTrace(store, id, optionsFor(storedRedaction));
      store.resolveIncident({ traceId: id, status: "resolved",
        notes: `chain_name=synthetic-private-notes-${id}`,
        appliedRecommendation: `chain_name=synthetic-private-fix-${id}` });
    }
    const plain = investigateTrace(store, "current", { ...optionsFor(false), recordIncident: false });
    const masked = investigateTrace(store, "current", { ...optionsFor(true), recordIncident: false });
    const rankings = (result: ReturnType<typeof investigateTrace>) =>
      result.evidence.similar_historical_incidents.map(({ trace_id, similarity }) => ({ trace_id, similarity }));
    expect(rankings(plain)).toEqual([
      { trace_id: "old-matching", similarity: 1 },
      { trace_id: "old-different", similarity: 0.333 },
    ]);
    expect(rankings(masked)).toEqual(rankings(plain));
    const [matching] = masked.evidence.similar_historical_incidents;
    expect(matching?.shared_tokens).toContain('err:checkout-service:chain:Chain step "[REDACTED]" failed');
    expect(matching?.resolution_notes).toContain("[REDACTED]");
    expect(matching?.applied_recommendation).toContain("[REDACTED]");
    expect(JSON.stringify(masked.evidence)).not.toContain("synthetic-private-");
  });

  it("respects chain-specific display redaction in shared tokens when global redaction is off", () => {
    const redaction = { enabled: true, fields: ["chain_name"], applied_at: "evidence" as const };
    store = new SqliteStore(":memory:", redaction);
    for (const [id, minute] of [["past", 0], ["current", 20]] as const) {
      store.insert(makeEvent({ id, trace_id: id, type: "chain", severity: "error",
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
        attributes: { chain_name: "synthetic-secret-step", status: "error", run_id: id } }));
    }
    const options = { evidenceOptions: { redactionConfig: { ...redaction, enabled: false },
      chainStepDiagnosisOptions: { redactionConfig: redaction } }, anomalyOptions: { minBaselineBuckets: 99 } };
    investigateTrace(store, "past", options);
    const current = investigateTrace(store, "current", { ...options, recordIncident: false });
    expect(current.evidence.similar_historical_incidents[0]?.similarity).toBe(1);
    expect(current.evidence.similar_historical_incidents[0]?.shared_tokens)
      .toContain('err:checkout-service:chain:Chain step "[REDACTED]" failed');
  });

  it("matches on a raw metric identity without exposing its name in shared tokens", () => {
    const redaction = { enabled: true, fields: ["username"], applied_at: "evidence" as const };
    store = new SqliteStore(":memory:", redaction);
    const base = Date.parse("2026-01-01T12:00:00.000Z");
    const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();
    const metric = (value: number): Partial<Event> => ({ type: "metric", attributes: { name: "synthetic-private-queue", value } });
    store.insertMany([
      ...[4, 5, 6, 5].map((value, index) => makeEvent({
        ...metric(value), id: `past-${index}`, timestamp: at(-10 * (index + 1)),
      })),
      makeEvent({ ...metric(500), id: "spike", trace_id: "current", timestamp: at(0) }),
    ]);
    store.recordIncident({ traceId: "matching-history", windowStart: at(-200), windowEnd: at(-199),
      services: ["checkout-service"], summary: "old metric spike", fingerprint: JSON.stringify({
        services: ["checkout-service"], anomaly_types: ["checkout-service:metric:synthetic-private-queue"],
        change_types: [], error_signatures: [],
      }) });
    const optionsFor = (enabled: boolean) => ({ recordIncident: false,
      evidenceOptions: { redactionConfig: { ...redaction, enabled } } });
    const plain = investigateTrace(store, "current", optionsFor(false));
    const masked = investigateTrace(store, "current", optionsFor(true));
    const plainMatch = plain.evidence.similar_historical_incidents[0];
    const maskedMatch = masked.evidence.similar_historical_incidents[0];
    expect(plainMatch?.similarity).toBe(1);
    expect(maskedMatch?.similarity).toBe(plainMatch?.similarity);
    expect(maskedMatch?.shared_tokens).toContain("anom:checkout-service:metric:[REDACTED]");
    expect(JSON.stringify(masked.evidence)).not.toContain("synthetic-private-queue");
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

  it("attributes a masked metric anomaly to its own trace only", () => {
    const redaction = { enabled: true, fields: ["username"], applied_at: "evidence" as const };
    store = new SqliteStore(":memory:", redaction);
    const base = Date.parse("2026-01-01T12:00:00.000Z");
    const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();
    const metric = (value: number): Partial<Event> => ({
      type: "metric", attributes: { name: "private-queue-name", value },
    });
    store.insertMany([
      ...[4, 5, 6, 5].map((value, index) => makeEvent({
        ...metric(value), id: "past-" + index, trace_id: "past-" + index, timestamp: at(-10 * (index + 1)),
      })),
      makeEvent({ ...metric(5), id: "healthy", trace_id: "healthy", timestamp: at(0) }),
      makeEvent({ ...metric(500), id: "bad", trace_id: "bad", timestamp: at(0) }),
    ]);
    const options = { evidenceOptions: { redactionConfig: redaction } };
    const healthy = investigateTrace(store, "healthy", options);
    expect(healthy.anomalies).toEqual(expect.arrayContaining([
      expect.objectContaining({ metric: "metric:[REDACTED]", is_anomalous: true }),
    ]));
    expect(healthy.evidence.evidence.map((item) => item.id)).toEqual(["healthy"]);
    expect(store.getRecentIncidents()).toHaveLength(0);
    const bad = investigateTrace(store, "bad", options);
    expect(bad.anomalies).toEqual(expect.arrayContaining([
      expect.objectContaining({ metric: "metric:[REDACTED]", is_anomalous: true }),
    ]));
    expect(bad.evidence.evidence.map((item) => item.id)).toEqual(["bad"]);
    expect(store.getRecentIncidents().map((incident) => incident.trace_id)).toEqual(["bad"]);
    expect(JSON.stringify({ anomalies: bad.anomalies, evidence: bad.evidence })).not.toContain("private-queue-name");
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

  it("does not report a latency anomaly when only the mix of fast and slow operations changes", () => {
    store = new SqliteStore(":memory:");
    const base = Date.parse("2027-01-01T10:00:00Z");
    let seq = 0;
    const add = (seconds: number, extra: Partial<Event> = {}) =>
      store.insert(
        makeEvent({
          id: `mix-${seq++}`,
          type: "trace",
          service: "api",
          duration_ms: 20,
          severity: "info",
          timestamp: new Date(base + seconds * 1000).toISOString(),
          ...extra,
        }),
      );

    for (let b = 0; b < 6; b += 1) {
      for (let i = 0; i < 10; i += 1) add(b * 300 + i);
      add(b * 300 + 20, { type: "llm_call", duration_ms: 2000 });
    }
    for (let i = 0; i < 3; i += 1) add(1800 + i);
    for (let i = 0; i < 10; i += 1) {
      add(1810 + i, { type: "llm_call", duration_ms: 2000, trace_id: i === 0 ? "x" : null });
    }

    const result = investigateTrace(store, "x");
    const latency = result.anomalies.filter((a) => a.metric === "duration_ms");
    expect(latency.length).toBeGreaterThan(0);
    expect(latency.every((a) => !a.is_anomalous)).toBe(true);
    expect(store.getRecentIncidents()).toHaveLength(0);
  });

  it("names the slow operation, attributes only its events, redacts labels, and matches legacy duration_ms incidents", () => {
    const redaction = { enabled: true, fields: ["model"], applied_at: "evidence" as const };
    store = new SqliteStore(":memory:", redaction);
    const base = Date.parse("2027-01-01T10:00:00Z");
    const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();

    for (let b = 0; b < 5; b += 1) {
      for (let i = 0; i < 5; i += 1) {
        store.insert(
          makeEvent({
            id: `http-${b}-${i}`,
            type: "trace",
            service: "api",
            attributes: { method: "GET", route: "/health" },
            duration_ms: 15,
            timestamp: at(b * 300 + i),
          }),
        );
      }
      store.insert(
        makeEvent({
          id: `llm-${b}`,
          type: "llm_call",
          service: "api",
          attributes: { provider: "openai", model: "private-gpt-model" },
          duration_ms: 500,
          timestamp: at(b * 300 + 20),
        }),
      );
    }

    store.insertMany([
      makeEvent({
        id: "curr-http",
        trace_id: "t-slow",
        type: "trace",
        service: "api",
        attributes: { method: "GET", route: "/health" },
        duration_ms: 15,
        timestamp: at(1500),
      }),
      makeEvent({
        id: "curr-llm",
        trace_id: "t-slow",
        type: "llm_call",
        service: "api",
        attributes: { provider: "openai", model: "private-gpt-model" },
        duration_ms: 4500,
        timestamp: at(1501),
      }),
      makeEvent({
        id: "curr-err",
        trace_id: "t-slow",
        type: "error",
        service: "api",
        severity: "error",
        timestamp: at(1502),
      }),
    ]);

    // Legacy incident recorded before per-operation latency baselining.
    store.recordIncident({
      traceId: "legacy-latency-incident",
      windowStart: at(-7200),
      windowEnd: at(-7190),
      services: ["api"],
      summary: "api: 0 error(s), 1 anomaly signal(s), 0 change(s)",
      fingerprint: JSON.stringify({
        services: ["api"],
        anomaly_types: ["api:duration_ms"],
        change_types: [],
        error_signatures: [],
      }),
    });

    const plain = investigateTrace(store, "t-slow", {
      recordIncident: false,
      evidenceOptions: { redactionConfig: { ...redaction, enabled: false } },
    });
    const plainSlow = plain.anomalies.find((a) => a.metric === "duration_ms" && a.is_anomalous);
    expect(plainSlow?.operation).toBe("llm_call:openai private-gpt-model");
    expect(plain.evidence.evidence.find((e) => e.id === "curr-http")?.reason).not.toContain(
      "anomalous duration_ms",
    );
    const plainEdge = plain.evidence.evidence_graph.edges.find((e) => e.type === "CAUSED");
    expect(plainEdge).toMatchObject({ from: "curr-llm", to: "curr-err" });
    expect(plainEdge?.reason).toContain("duration_ms (llm_call:openai private-gpt-model)");
    expect(
      plain.evidence.similar_historical_incidents.map((i) => i.trace_id),
    ).toContain("legacy-latency-incident");

    const masked = investigateTrace(store, "t-slow", {
      recordIncident: false,
      evidenceOptions: { redactionConfig: redaction },
    });
    expect(
      masked.anomalies.find((a) => a.metric === "duration_ms" && a.is_anomalous)?.operation,
    ).toBe("llm_call:openai [REDACTED]");
    expect(
      masked.evidence.evidence_graph.edges.find((e) => e.type === "CAUSED")?.reason,
    ).toContain("duration_ms (llm_call:openai [REDACTED])");
    const legacyMatch = masked.evidence.similar_historical_incidents.find(
      (i) => i.trace_id === "legacy-latency-incident",
    );
    expect(legacyMatch).toBeDefined();
    expect(legacyMatch?.shared_tokens).toContain("anom:api:duration_ms");
    expect(JSON.stringify({ anomalies: masked.anomalies, evidence: masked.evidence })).not.toContain(
      "private-gpt-model",
    );
  });

  it("attributes evidence items only to the anomalous route operation", () => {
    store = new SqliteStore(":memory:");
    const base = Date.parse("2027-01-01T10:00:00Z");
    const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();

    for (let b = 0; b < 5; b += 1) {
      store.insertMany([
        makeEvent({
          id: `h-${b}`,
          type: "trace",
          service: "api",
          attributes: { method: "GET", route: "/health" },
          duration_ms: 10,
          timestamp: at(b * 300),
        }),
        makeEvent({
          id: `c-${b}`,
          type: "trace",
          service: "api",
          attributes: { method: "POST", route: "/checkout" },
          duration_ms: 50,
          timestamp: at(b * 300 + 5),
        }),
      ]);
    }
    store.insertMany([
      makeEvent({
        id: "curr-health",
        trace_id: "t-route",
        type: "trace",
        service: "api",
        attributes: { method: "GET", route: "/health" },
        duration_ms: 10,
        timestamp: at(1500),
      }),
      makeEvent({
        id: "curr-checkout",
        trace_id: "t-route",
        type: "trace",
        service: "api",
        attributes: { method: "POST", route: "/checkout" },
        duration_ms: 900,
        timestamp: at(1501),
      }),
    ]);

    const result = investigateTrace(store, "t-route", { recordIncident: false });
    expect(result.evidence.evidence.find((e) => e.id === "curr-checkout")?.reason).toContain(
      "anomalous duration_ms (trace:POST /checkout) on api",
    );
    expect(result.evidence.evidence.find((e) => e.id === "curr-health")?.reason).not.toContain(
      "anomalous duration_ms",
    );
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
