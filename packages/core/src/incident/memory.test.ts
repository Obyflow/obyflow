import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteStore } from "../storage/sqlite-store.js";
import {
  computeFingerprint,
  fingerprintToTokens,
  jaccardSimilarity,
  findSimilarIncidents,
  recordIncidentFingerprint,
  shouldRecordIncident,
} from "./memory.js";
import type { EvidenceObject } from "../evidence/build-evidence.js";

function makeEvidence(overrides: Partial<EvidenceObject> = {}): EvidenceObject {
  return {
    trace_id: overrides.trace_id ?? "t1",
    generated_at: new Date().toISOString(),
    summary: overrides.summary ?? {
      services: ["checkout-service"],
      deployment_ids: [],
      window: { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T00:05:00.000Z" },
      event_count: 0,
      error_count: 0,
      chain_count: 0,
      tool_call_count: 0,
      llm_call_count: 0,
      embedding_count: 0,
      vector_op_count: 0,
    },
    anomalies: overrides.anomalies ?? [],
    evidence: overrides.evidence ?? [],
    redaction_applied: false,
    retrieval_diagnosis: { detected: false, layer: "retrieval", signals: [], summary: null },
    chain_step_diagnosis: {
      detected: false,
      layer: "chain_step",
      signals: [],
      step_tree: [],
      summary: null,
    },
    evidence_graph: { nodes: [], edges: [] },
    telemetry_health: { dropped_event_count: 0, recent_failures: [], gaps: [] },
    what_changed: overrides.what_changed ?? [],
    similar_historical_incidents: [],
  };
}

describe("computeFingerprint", () => {
  it("produces sorted, deduplicated tokens across services/anomalies/changes/errors", () => {
    const evidence = makeEvidence({
      summary: {
        services: ["b-service", "a-service"],
        deployment_ids: [],
        window: { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T00:05:00.000Z" },
        event_count: 2,
        error_count: 1,
        chain_count: 0,
        tool_call_count: 0,
        llm_call_count: 0,
        embedding_count: 0,
        vector_op_count: 0,
      },
      anomalies: [
        {
          service: "a-service",
          metric: "error_rate",
          is_anomalous: true,
        } as unknown as EvidenceObject["anomalies"][number],
      ],
      evidence: [
        {
          id: "e1",
          type: "error",
          service: "a-service",
          timestamp: "2026-01-01T00:01:00.000Z",
          duration_ms: null,
          severity: "error",
          relevance_score: 90,
          reason: "boom",
          attributes: {},
        },
      ],
    });
    const fingerprint = computeFingerprint(evidence);
    expect(fingerprint.services).toEqual(["a-service", "b-service"]);
    expect(fingerprint.anomaly_types).toEqual(["a-service:error_rate"]);
    expect(fingerprint.error_signatures).toEqual(["a-service:error:boom"]);
  });
});

describe("jaccardSimilarity", () => {
  it("returns 1 for identical token sets", () => {
    expect(jaccardSimilarity(["a", "b"], ["b", "a"])).toBe(1);
  });

  it("returns 0 for disjoint token sets", () => {
    expect(jaccardSimilarity(["a"], ["b"])).toBe(0);
  });

  it("returns a partial score for partially overlapping sets", () => {
    const score = jaccardSimilarity(["a", "b", "c"], ["a", "d"]);
    expect(score).toBeCloseTo(1 / 4);
  });
});

describe("findSimilarIncidents", () => {
  let store: SqliteStore;

  beforeEach(() => {
    store = new SqliteStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  it("finds a previously recorded incident with overlapping fingerprint tokens", () => {
    const past = makeEvidence({
      trace_id: "past-1",
      summary: {
        services: ["checkout-service"],
        deployment_ids: [],
        window: { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T00:05:00.000Z" },
        event_count: 1,
        error_count: 1,
        chain_count: 0,
        tool_call_count: 0,
        llm_call_count: 0,
        embedding_count: 0,
        vector_op_count: 0,
      },
      evidence: [
        {
          id: "e1",
          type: "error",
          service: "checkout-service",
          timestamp: "2026-01-01T00:01:00.000Z",
          duration_ms: null,
          severity: "error",
          relevance_score: 90,
          reason: "timeout calling payment gateway",
          attributes: {},
        },
      ],
    });
    const pastFingerprint = computeFingerprint(past);
    recordIncidentFingerprint(
      store,
      "past-1",
      past.summary.window,
      pastFingerprint,
      "checkout-service: 1 error(s)",
    );

    const current = makeEvidence({
      trace_id: "current-1",
      summary: {
        services: ["checkout-service"],
        deployment_ids: [],
        window: { start: "2026-02-01T00:00:00.000Z", end: "2026-02-01T00:05:00.000Z" },
        event_count: 1,
        error_count: 1,
        chain_count: 0,
        tool_call_count: 0,
        llm_call_count: 0,
        embedding_count: 0,
        vector_op_count: 0,
      },
      evidence: [
        {
          id: "e2",
          type: "error",
          service: "checkout-service",
          timestamp: "2026-02-01T00:01:00.000Z",
          duration_ms: null,
          severity: "error",
          relevance_score: 90,
          reason: "timeout calling payment gateway",
          attributes: {},
        },
      ],
    });
    const currentFingerprint = computeFingerprint(current);
    const similar = findSimilarIncidents(store, currentFingerprint, "current-1");
    expect(similar.length).toBe(1);
    expect(similar[0].trace_id).toBe("past-1");
    expect(similar[0].similarity).toBeGreaterThan(0);
  });

  it("excludes the incident's own trace_id from its own similarity results", () => {
    const evidence = makeEvidence({ trace_id: "self-1" });
    const fingerprint = computeFingerprint(evidence);
    recordIncidentFingerprint(store, "self-1", evidence.summary.window, fingerprint, "self");
    const similar = findSimilarIncidents(store, fingerprint, "self-1");
    expect(similar.length).toBe(0);
  });

  it("does not match incidents below the minimum similarity threshold", () => {
    const unrelated = makeEvidence({
      trace_id: "unrelated-1",
      summary: {
        services: ["totally-different-service"],
        deployment_ids: [],
        window: { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T00:05:00.000Z" },
        event_count: 0,
        error_count: 0,
        chain_count: 0,
        tool_call_count: 0,
        llm_call_count: 0,
        embedding_count: 0,
        vector_op_count: 0,
      },
    });
    recordIncidentFingerprint(
      store,
      "unrelated-1",
      unrelated.summary.window,
      computeFingerprint(unrelated),
      "unrelated",
    );

    const current = makeEvidence({ trace_id: "current-2" });
    const similar = findSimilarIncidents(store, computeFingerprint(current), "current-2");
    expect(similar.length).toBe(0);
  });
});

describe("shouldRecordIncident", () => {
  it("returns false for a clean trace with no errors, anomalies, or changes", () => {
    expect(shouldRecordIncident(makeEvidence())).toBe(false);
  });

  it("returns true when there is at least one error", () => {
    const evidence = makeEvidence({
      summary: {
        services: ["checkout-service"],
        deployment_ids: [],
        window: { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T00:05:00.000Z" },
        event_count: 1,
        error_count: 1,
        chain_count: 0,
        tool_call_count: 0,
        llm_call_count: 0,
        embedding_count: 0,
        vector_op_count: 0,
      },
    });
    expect(shouldRecordIncident(evidence)).toBe(true);
  });

  it("ignores a first-seen value but counts a real change", () => {
    const withCommit = (from: string | null) =>
      makeEvidence({
        what_changed: [
          {
            type: "commit",
            service: "checkout-service",
            from_deployment_id: null,
            to_deployment_id: "abc123",
            from_value: from,
            to_value: "abc123",
            detected_at: "2026-01-01T00:00:00.000Z",
            ms_before_incident_window: 0,
            correlated_anomaly_count: 0,
            relevance_score: 2,
            reason: "commit",
          },
        ],
      });
    expect(shouldRecordIncident(withCommit(null))).toBe(false);
    expect(shouldRecordIncident(withCommit("def456"))).toBe(true);
  });
});

describe("fingerprintToTokens", () => {
  it("prefixes each fingerprint category distinctly", () => {
    const tokens = fingerprintToTokens({
      services: ["svcA"],
      anomaly_types: ["svcA:error_rate"],
      change_types: ["svcA:deployment"],
      error_signatures: ["svcA:error:boom"],
    });
    expect(tokens).toEqual([
      "svc:svcA",
      "anom:svcA:error_rate",
      "chg:svcA:deployment",
      "err:svcA:error:boom",
    ]);
  });
});

describe("findSimilarIncidents dedup", () => {
  it("only returns one entry per trace_id even if duplicate rows exist", () => {
    const store = new SqliteStore(":memory:");
    const fingerprint = {
      services: ["svc-a"],
      anomaly_types: [],
      change_types: [],
      error_signatures: ["svc-a:error:boom"],
    };
    store.recordIncident({
      traceId: "trace-x",
      windowStart: "2026-01-01T00:00:00.000Z",
      windowEnd: "2026-01-01T00:05:00.000Z",
      services: fingerprint.services,
      fingerprint: JSON.stringify(fingerprint),
      summary: "s1",
    });

    const results = findSimilarIncidents(store, fingerprint, "trace-target");
    expect(results).toHaveLength(1);
    expect(results[0].trace_id).toBe("trace-x");
    store.close();
  });
});

describe("per-operation latency fingerprint compatibility", () => {
  it("matches legacy service:duration_ms incidents and prefers same-operation matches", () => {
    const store = new SqliteStore(":memory:");
    try {
      const window = { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T00:05:00.000Z" };
      // Legacy incident stored without operation qualifier.
      recordIncidentFingerprint(
        store,
        "legacy-1",
        window,
        {
          services: ["api"],
          anomaly_types: ["api:duration_ms"],
          change_types: [],
          error_signatures: [],
        },
        "legacy",
      );

      const sameOp = computeFingerprint(
        makeEvidence({
          summary: {
            services: ["api"],
            deployment_ids: [],
            window,
            event_count: 1,
            error_count: 0,
            chain_count: 0,
            tool_call_count: 0,
            llm_call_count: 1,
            embedding_count: 0,
            vector_op_count: 0,
          },
          anomalies: [
            {
              service: "api",
              metric: "duration_ms",
              operation: "llm_call:openai gpt-4o",
              is_anomalous: true,
            } as unknown as EvidenceObject["anomalies"][number],
          ],
        }),
      );
      expect(sameOp.anomaly_types).toEqual(["api:duration_ms:llm_call:openai gpt-4o"]);
      expect(fingerprintToTokens(sameOp)).toEqual([
        "svc:api",
        "anom:api:duration_ms",
        "anom:api:duration_ms:llm_call:openai gpt-4o",
      ]);

      recordIncidentFingerprint(store, "same-op-1", window, sameOp, "same op");
      recordIncidentFingerprint(
        store,
        "other-op-1",
        window,
        {
          services: ["api"],
          anomaly_types: ["api:duration_ms:trace:GET /health"],
          change_types: [],
          error_signatures: [],
        },
        "other op",
      );

      const similar = findSimilarIncidents(store, sameOp, "current-1", 5);
      expect(similar.map((s) => s.trace_id)).toEqual(["same-op-1", "legacy-1", "other-op-1"]);
      expect(similar[0]!.similarity).toBe(1);
      expect(similar[1]!.similarity).toBeGreaterThan(similar[2]!.similarity);
      expect(similar[1]!.shared_tokens).toEqual(["svc:api", "anom:api:duration_ms"]);
    } finally {
      store.close();
    }
  });
});
