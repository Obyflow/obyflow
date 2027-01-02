import { describe, it, expect } from "vitest";
import { detectWhatChanged } from "./what-changed.js";
import type { Event } from "../event-model/event.schema.js";
import type { CorrelatedTrace } from "../correlation/correlate.js";
import type { AnomalyResult } from "../anomaly/baseline.js";

function makeEvent(overrides: Partial<Event>): Event {
  return {
    id: overrides.id ?? Math.random().toString(36).slice(2),
    type: overrides.type ?? "trace",
    trace_id: overrides.trace_id ?? null,
    span_id: overrides.span_id ?? null,
    parent_span_id: overrides.parent_span_id ?? null,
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

function makeTrace(events: Event[], windowStart: string, windowEnd: string): CorrelatedTrace {
  return {
    trace_id: "t1",
    services: Array.from(new Set(events.map((e) => e.service))),
    deployment_ids: Array.from(
      new Set(events.map((e) => e.deployment_id).filter((d): d is string => !!d)),
    ),
    window: { start: windowStart, end: windowEnd },
    events,
    nearby_context: [],
    logs: [],
    metrics: [],
    errors: [],
    chains: [],
    tool_calls: [],
    llm_calls: [],
    embeddings: [],
    vector_ops: [],
    span_tree: [],
    correlation_strategy: "time_window",
  };
}

describe("detectWhatChanged", () => {
  it("returns no changes when deployment_id is unchanged", () => {
    const base = Date.now();
    const windowStart = new Date(base).toISOString();
    const windowEnd = new Date(base + 60000).toISOString();
    const historical = [
      makeEvent({
        service: "checkout-service",
        deployment_id: "dep-1",
        timestamp: new Date(base - 600000).toISOString(),
      }),
    ];
    const trace = makeTrace(
      [
        makeEvent({
          service: "checkout-service",
          deployment_id: "dep-1",
          timestamp: new Date(base + 1000).toISOString(),
        }),
      ],
      windowStart,
      windowEnd,
    );

    const changes = detectWhatChanged(trace, historical, []);
    expect(changes).toHaveLength(0);
  });

  it("detects a deployment change shortly before the incident window and ranks it above unrelated changes", () => {
    const base = Date.now();
    const windowStart = new Date(base).toISOString();
    const windowEnd = new Date(base + 60000).toISOString();

    const historical = [
      makeEvent({
        service: "checkout-service",
        deployment_id: "dep-1",
        timestamp: new Date(base - 120000).toISOString(),
      }),
      makeEvent({
        service: "notifications-service",
        deployment_id: "dep-a",
        timestamp: new Date(base - 6 * 24 * 60 * 60 * 1000).toISOString(),
      }),
    ];

    const trace = makeTrace(
      [
        makeEvent({
          service: "checkout-service",
          deployment_id: "dep-2",
          timestamp: new Date(base + 500).toISOString(),
        }),
        makeEvent({
          service: "notifications-service",
          deployment_id: "dep-b",
          timestamp: new Date(base + 500).toISOString(),
        }),
      ],
      windowStart,
      windowEnd,
    );

    const anomalies: AnomalyResult[] = [
      {
        service: "checkout-service",
        metric: "duration_ms",
        baseline: { mean: 100, stddev: 10, count: 12, method: "mean_stddev" as const },
        current_value: 900,
        current_count: 5,
        z_score: 5,
        is_anomalous: true,
        severity: "high",
        insufficient_data: false,
        low_sample_size: false,
      },
    ];

    const changes = detectWhatChanged(trace, historical, anomalies);
    expect(changes).toHaveLength(2);
    expect(changes[0]?.service).toBe("checkout-service");
    expect(changes[0]?.from_deployment_id).toBe("dep-1");
    expect(changes[0]?.to_deployment_id).toBe("dep-2");
    expect(changes[0]?.correlated_anomaly_count).toBe(1);
    expect(changes[0]?.relevance_score).toBeGreaterThan(changes[1]?.relevance_score ?? 0);
  });

  it("flags a service with no prior deployment on record", () => {
    const base = Date.now();
    const windowStart = new Date(base).toISOString();
    const windowEnd = new Date(base + 60000).toISOString();
    const trace = makeTrace(
      [
        makeEvent({
          service: "new-service",
          deployment_id: "dep-1",
          timestamp: new Date(base + 500).toISOString(),
        }),
      ],
      windowStart,
      windowEnd,
    );

    const changes = detectWhatChanged(trace, [], []);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.from_deployment_id).toBeNull();
    expect(changes[0]?.reason).toContain("no prior deployment on record");
  });
});

describe("concurrent releases", () => {
  function sample(seconds: number, version: string, container?: string) {
    return makeEvent({
      timestamp: new Date(1_800_000_000_000 + seconds * 1000).toISOString(),
      container,
      deployment_id: version,
      resource_attributes: {
        git_sha: version, config_hash: version, feature_flags: [version],
        model_version: version, dependency_versions: { lib: version },
      },
    });
  }

  function changes(history: Event[], current = sample(0, "a")) {
    return detectWhatChanged(makeTrace([current], current.timestamp, current.timestamp), history, []);
  }

  it("ignores interleaved values in unordered history across all change types", () => {
    expect(changes([sample(-2, "a"), sample(-4, "a"), sample(-1, "b"), sample(-3, "b")])).toEqual([]);
  });

  it("does not assume a shared host identifies a single replica", () => {
    const onHost = (seconds: number, version: string) => ({
      ...sample(seconds, version), host: "worker-1",
    });
    const history = [onHost(-4, "a"), onHost(-3, "b"), onHost(-2, "a"), onHost(-1, "b")];
    expect(changes(history, onHost(0, "a"))).toEqual([]);
  });

  it("keeps a quiet canary that still appears at its usual interval", () => {
    const history = [
      sample(-120, "a"), sample(-90, "b"), sample(-60, "a"),
      sample(-40, "b"), sample(-30, "b"), sample(-20, "b"), sample(-10, "b"),
    ];
    expect(changes(history)).toEqual([]);
  });

  it("keeps rollbacks after a single switch or expired overlap", () => {
    for (const history of [
      [sample(-4, "a"), sample(-3, "a"), sample(-2, "b"), sample(-1, "b")],
      [sample(-301, "a"), sample(-3, "b"), sample(-2, "a"), sample(-1, "b")],
      [sample(-3, "a"), sample(-3, "b"), sample(-2, "a"), sample(-1, "b")],
    ]) {
      const result = changes(history);
      expect(result.map((change) => change.type)).toEqual([
        "deployment", "commit", "config", "feature_flag", "model_version", "dependency",
      ]);
    }
  });

  it.each(["new", "b"])("compares a changed attribute value %s with its own concurrent deployment", (value) => {
    const history = [sample(-25, "a"), sample(-23, "b"), sample(-21, "a"), sample(-19, "b")];
    const current = sample(0, "a");
    current.resource_attributes = { ...current.resource_attributes, config_hash: value, dependency_versions: { lib: value } };

    const result = changes(history, current).filter((change) => change.type === "config" || change.type === "dependency");
    expect(result).toMatchObject([
      { type: "config", from_value: "a", to_value: value },
      { type: "dependency", from_value: '{"lib":"a"}', to_value: JSON.stringify({ lib: value }) },
    ]);
  });

  it("reports a rollback within an overlapping deployment even if its transient value matched another release", () => {
    const changed = sample(-3, "a");
    changed.resource_attributes = { git_sha: "a", config_hash: "b", dependency_versions: { lib: "b" } };
    const history = [
      sample(-10, "a"), sample(-8, "b"), sample(-5, "a"), sample(-4, "b"), changed, sample(-2, "b"),
    ];

    expect(changes(history).filter((change) => change.type === "config" || change.type === "dependency")).toMatchObject([
      { type: "config", from_value: "b", to_value: "a" },
      { type: "dependency", from_value: '{"lib":"b"}', to_value: '{"lib":"a"}' },
    ]);
  });

  it("keeps same-container attribute evidence even without that event's deployment ID", () => {
    const priorContainer = sample(-2, "a", "x");
    priorContainer.deployment_id = null;
    priorContainer.resource_attributes = { config_hash: "old", dependency_versions: { lib: "old" } };
    const history = [
      sample(-5, "a"), sample(-4, "b"), sample(-3, "a"), priorContainer, sample(-1, "b"),
    ];

    expect(changes(history, sample(0, "a", "x"))
      .filter((change) => change.type === "config" || change.type === "dependency")).toMatchObject([
        { type: "config", from_value: "old", to_value: "a" },
        { type: "dependency", from_value: '{"lib":"old"}', to_value: '{"lib":"a"}' },
      ]);
  });

  it("keeps the existing comparison when deployment identity is missing", () => {
    const withoutDeployment = (seconds: number, version: string) => ({
      ...sample(seconds, version),
      deployment_id: null,
    });
    const history = [withoutDeployment(-25, "a"), withoutDeployment(-23, "b"),
      withoutDeployment(-21, "a"), withoutDeployment(-19, "b")];
    const result = changes(history, withoutDeployment(0, "a"))
      .filter((change) => change.type === "config" || change.type === "dependency");
    expect(result).toMatchObject([
      { type: "config", from_value: "b", to_value: "a" },
      { type: "dependency", from_value: '{"lib":"b"}', to_value: '{"lib":"a"}' },
    ]);
  });

  it("keeps the existing comparison without a prior attribute observation on the current deployment", () => {
    const withoutAttributes = (seconds: number) => ({
      ...sample(seconds, "a"),
      resource_attributes: { git_sha: "a" },
    });
    const history = [withoutAttributes(-25), sample(-23, "b"), withoutAttributes(-21), sample(-19, "b")];
    const result = changes(history)
      .filter((change) => change.type === "config" || change.type === "dependency");
    expect(result).toMatchObject([
      { type: "config", from_value: "b", to_value: "a" },
      { type: "dependency", from_value: '{"lib":"b"}', to_value: '{"lib":"a"}' },
    ]);
  });

  it("compares with the same container even when another replica already runs the target", () => {
    const result = changes([
      sample(-4, "a", "x"), sample(-3, "b", "y"), sample(-2, "a", "x"), sample(-1, "b", "y"),
    ], sample(0, "b", "x"));
    expect(result[0]).toMatchObject({ type: "deployment", from_value: "a", to_value: "b" });
    expect(result.filter((change) => change.type === "config" || change.type === "dependency")).toMatchObject([
      { type: "config", from_value: "a", to_value: "b" },
      { type: "dependency", from_value: '{"lib":"a"}', to_value: '{"lib":"b"}' },
    ]);
  });
});
