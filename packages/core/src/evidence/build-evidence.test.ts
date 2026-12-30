import { describe, it, expect } from "vitest";
import { buildEvidence } from "./build-evidence.js";
import { buildSpanTree, type CorrelatedTrace } from "../correlation/correlate.js";
import type { AnomalyResult } from "../anomaly/baseline.js";
import type { Event } from "../event-model/event.schema.js";

function makeEvent(overrides: Partial<Event>): Event {
  return {
    id: overrides.id ?? Math.random().toString(36).slice(2),
    type: overrides.type ?? "trace",
    trace_id: overrides.trace_id ?? "t1",
    request_id: overrides.request_id ?? null,
    service: overrides.service ?? "checkout-service",
    host: overrides.host ?? null,
    container: overrides.container ?? null,
    deployment_id: overrides.deployment_id ?? null,
    timestamp: overrides.timestamp ?? new Date().toISOString(),
    duration_ms: overrides.duration_ms ?? null,
    attributes: overrides.attributes ?? {},
    severity: overrides.severity ?? null,
  };
}

function makeTrace(events: Event[]): CorrelatedTrace {
  return {
    trace_id: "t1",
    services: Array.from(new Set(events.map((e) => e.service))),
    deployment_ids: [],
    window: { start: events[0]?.timestamp ?? "", end: events[0]?.timestamp ?? "" },
    events,
    nearby_context: [],
    logs: events.filter((e) => e.type === "log"),
    metrics: events.filter((e) => e.type === "metric"),
    errors: events.filter(
      (e) => e.severity === "error" || e.severity === "critical",
    ),
    chains: events.filter((e) => e.type === "chain"),
    tool_calls: events.filter((e) => e.type === "tool_call"),
    llm_calls: events.filter((e) => e.type === "llm_call"),
    embeddings: events.filter((e) => e.type === "embedding"),
    vector_ops: events.filter((e) => e.type === "vector_op"),
    span_tree: buildSpanTree(events),
    correlation_strategy: "time_window",
  };
}

describe("buildEvidence", () => {
  it("summarizes the trace correctly", () => {
    const events = [
      makeEvent({ type: "trace", service: "checkout" }),
      makeEvent({ type: "error", service: "checkout", severity: "error" }),
      makeEvent({ type: "llm_call", service: "checkout" }),
    ];
    const trace = makeTrace(events);
    const result = buildEvidence(trace, []);
    expect(result.trace_id).toBe("t1");
    expect(result.summary.event_count).toBe(3);
    expect(result.summary.error_count).toBe(1);
    expect(result.summary.llm_call_count).toBe(1);
  });

  it("ranks error and critical events above normal events", () => {
    const events = [
      makeEvent({ type: "trace", service: "checkout", duration_ms: 50 }),
      makeEvent({
        type: "error",
        service: "checkout",
        severity: "critical",
      }),
    ];
    const trace = makeTrace(events);
    const result = buildEvidence(trace, []);
    expect(result.evidence[0].severity).toBe("critical");
  });

  it("caps the evidence list at maxEvidenceItems", () => {
    const events = Array.from({ length: 40 }, (_, i) =>
      makeEvent({ type: "trace", service: "checkout", duration_ms: i }),
    );
    const trace = makeTrace(events);
    const result = buildEvidence(trace, [], { maxEvidenceItems: 10 });
    expect(result.evidence).toHaveLength(10);
  });

  it("boosts events that contribute to an anomalous metric", () => {
    const events = [
      makeEvent({ type: "trace", service: "checkout", duration_ms: 9000 }),
      makeEvent({ type: "trace", service: "other", duration_ms: 20 }),
    ];
    const trace = makeTrace(events);
    const anomalies: AnomalyResult[] = [
      {
        metric: "duration_ms",
        service: "checkout",
        baseline: { mean: 100, stddev: 10, count: 12, method: "mean_stddev" as const },
        current_value: 9000,
        current_count: 1,
        z_score: 8,
        severity: "high",
        is_anomalous: true,
        insufficient_data: false,
        low_sample_size: false,
      },
    ];
    const result = buildEvidence(trace, anomalies);
    expect(result.evidence[0].service).toBe("checkout");
    expect(result.evidence[0].reason).toContain("anomalous duration_ms");
  });

  it("applies redaction to evidence attributes by default", () => {
    const events = [
      makeEvent({
        type: "log",
        severity: "error",
        attributes: { password: "hunter2", message: "login failed" },
      }),
    ];
    const trace = makeTrace(events);
    const result = buildEvidence(trace, []);
    expect(result.redaction_applied).toBe(true);
    expect(result.evidence[0].attributes["password"]).toBe("[REDACTED]");
    expect(result.evidence[0].attributes["message"]).toBe("login failed");
  });

  it("skips redaction when explicitly disabled", () => {
    const events = [
      makeEvent({
        type: "log",
        attributes: { password: "hunter2" },
      }),
    ];
    const trace = makeTrace(events);
    const result = buildEvidence(trace, [], {
      redactionConfig: {
        enabled: false,
        fields: [],
        applied_at: "evidence",
      },
    });
    expect(result.redaction_applied).toBe(false);
    expect(result.evidence[0].attributes["password"]).toBe("hunter2");
  });

  it("marks a vector_op with zero results as high relevance", () => {
    const events = [
      makeEvent({ type: "trace", service: "search", duration_ms: 50 }),
      makeEvent({
        type: "vector_op",
        service: "search",
        attributes: {
          operation: "query",
          db_provider: "pgvector",
          result_count: 0,
        },
      }),
    ];
    const trace = makeTrace(events);
    const result = buildEvidence(trace, []);
    const vectorOpEvidence = result.evidence.find((e) => e.type === "vector_op");
    expect(vectorOpEvidence?.reason).toBe("vector query returned zero results");
  });

  it("includes a retrieval diagnosis in the evidence object", () => {
    const events = [
      makeEvent({ type: "trace", service: "search", duration_ms: 20 }),
      makeEvent({
        type: "vector_op",
        service: "search",
        attributes: {
          operation: "query",
          db_provider: "pgvector",
          similarity_scores: [0.1, 0.2],
        },
      }),
    ];
    const trace = makeTrace(events);
    const result = buildEvidence(trace, []);
    expect(result.retrieval_diagnosis.detected).toBe(true);
    expect(result.retrieval_diagnosis.signals[0].type).toBe("low_similarity");
  });

  it("boosts the relevance score of a vector_op flagged by the retrieval diagnosis", () => {
    const events = [
      makeEvent({ type: "trace", service: "search", duration_ms: 20 }),
      makeEvent({
        type: "vector_op",
        service: "search",
        attributes: {
          operation: "query",
          db_provider: "pgvector",
          latency_ms: 2000,
        },
      }),
    ];
    const trace = makeTrace(events);
    const result = buildEvidence(trace, []);
    const vectorOpEvidence = result.evidence.find((e) => e.type === "vector_op");
    expect(vectorOpEvidence?.reason).toContain("vector query latency");
    expect(vectorOpEvidence?.relevance_score).toBeGreaterThan(30);
  });

  it("reports no retrieval diagnosis when there are no vector or embedding events", () => {
    const events = [makeEvent({ type: "trace", service: "checkout", duration_ms: 20 })];
    const trace = makeTrace(events);
    const result = buildEvidence(trace, []);
    expect(result.retrieval_diagnosis.detected).toBe(false);
    expect(result.retrieval_diagnosis.signals).toHaveLength(0);
  });

  it("respects custom retrievalDiagnosisOptions thresholds", () => {
    const events = [
      makeEvent({
        type: "embedding",
        service: "search",
        attributes: {
          model: "text-embedding-3-small",
          provider: "openai",
          latency_ms: 150,
        },
      }),
    ];
    const trace = makeTrace(events);
    const withDefaultThreshold = buildEvidence(trace, []);
    expect(withDefaultThreshold.retrieval_diagnosis.detected).toBe(false);
    const withCustomThreshold = buildEvidence(trace, [], {
      retrievalDiagnosisOptions: { embeddingLatencyMs: 100 },
    });
    expect(withCustomThreshold.retrieval_diagnosis.detected).toBe(true);
  });

  it("redacts secrets in chain_step_diagnosis signal details when redaction runs at evidence time", () => {
    const secretToken = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretpayload";
    const events = [
      makeEvent({
        type: "llm_call",
        service: "agent-service",
        severity: "error",
        attributes: {
          model: "claude-sonnet-5",
          provider: "anthropic",
          status: "error",
          error_message: `Upstream 401 for Authorization: Bearer ${secretToken} api_key=sk-secret-99999`,
        },
      }),
    ];
    const trace = makeTrace(events);
    const result = buildEvidence(trace, [], {
      redactionConfig: {
        enabled: true,
        fields: ["password", "token", "authorization", "creditcard", "ssn", "apikey"],
        applied_at: "evidence",
      },
    });
    const detailMessage = result.chain_step_diagnosis.signals[0]?.detail["message"];
    expect(typeof detailMessage).toBe("string");
    expect(detailMessage).toContain("[REDACTED]");
    expect(detailMessage).not.toContain(secretToken);
    expect(detailMessage).not.toContain("sk-secret-99999");
  });

  it("caps chain_step_diagnosis detail.message after redacting oversized LLM errors", () => {
    const secret = "sk-live-secret-value-123456789";
    const events = [
      makeEvent({
        type: "llm_call",
        service: "agent-service",
        severity: "error",
        attributes: {
          model: "claude-sonnet-5",
          provider: "anthropic",
          status: "error",
          error_message: `Upstream error api_key=${secret} ${"z".repeat(20_000)}`,
        },
      }),
    ];
    const trace = makeTrace(events);
    const result = buildEvidence(trace, [], {
      redactionConfig: {
        enabled: true,
        fields: ["password", "token", "authorization", "creditcard", "ssn", "apikey"],
        applied_at: "evidence",
      },
    });
    const detailMessage = result.chain_step_diagnosis.signals[0]?.detail["message"] as string;
    expect(detailMessage.length).toBeLessThanOrEqual(500);
    expect(detailMessage.endsWith("…")).toBe(true);
    expect(detailMessage).toContain("[REDACTED]");
    expect(detailMessage).not.toContain(secret);
  });
  it("preserves diagnoses and ranking when redaction hides matching attributes", () => {
    const slowKinds = [
      { type: "chain" as const, key: "chain_name", name: "secret-chain" },
      { type: "tool_call" as const, key: "tool_name", name: "secret-tool" },
      { type: "llm_call" as const, key: "model", name: "secret-model" },
    ];
    const history = slowKinds.flatMap(({ type, key, name }) =>
      Array.from({ length: 4 }, (_, i) => [
        makeEvent({ type, duration_ms: 10 + i, attributes: { [key]: name } }),
        makeEvent({ type, duration_ms: 9000 + i, attributes: { [key]: "unrelated" } }),
      ]).flat(),
    );
    const current = slowKinds.map(({ type, key, name }, i) =>
      makeEvent({
        id: `slow-${i}`, type, duration_ms: 800,
        attributes: { [key]: name, status: "success", run_id: `run-${i}`, ...(i ? { parent_run_id: "run-0" } : {}) },
      }),
    );
    const events = [
      ...current,
      makeEvent({ id: "empty", type: "chain", attributes: {
        chain_name: "retriever:secret", status: "success", output_preview: '{"result_count":0}',
      } }),
      makeEvent({ id: "timeout", type: "tool_call", attributes: {
        tool_name: "private-timeout", status: "error", error_message: "timeout",
      } }),
      makeEvent({ id: "failed", type: "llm_call", attributes: {
        model: "private-failure", status: "error", error_message: "private-error",
      } }),
      makeEvent({ id: "vector", type: "vector_op", attributes: {
        operation: "query", result_count: 0, similarity_scores: [0.1], latency_ms: 1000,
      } }),
    ];
    const trace = makeTrace(events);
    const plain = buildEvidence(trace, [], { redactionConfig: {
      enabled: false, fields: [], applied_at: "evidence",
    } }, history);
    expect(plain.chain_step_diagnosis.signals.map((s) => s.type).sort()).toEqual([
      "retriever_empty_results", "step_duration_regression", "step_duration_regression",
      "step_duration_regression", "step_failed", "tool_call_timeout",
    ]);
    const masked = buildEvidence(trace, [], { redactionConfig: {
      enabled: true, fields: ["name", "tool", "model", "output_preview", "error_message", "operation", "result_count", "similarity_scores", "latency_ms", "run_id"],
      applied_at: "evidence",
    } }, history);
    const signature = (result: typeof plain) => [
      ...result.chain_step_diagnosis.signals, ...result.retrieval_diagnosis.signals,
    ].map(({ type, event_id, severity }) => ({ type, event_id, severity }));
    expect(signature(masked)).toEqual(signature(plain));
    for (const field of ["name", "model", "tool"]) {
      const individuallyMasked = buildEvidence(trace, [], { redactionConfig: {
        enabled: true, fields: [field], applied_at: "evidence",
      } }, history);
      expect(signature(individuallyMasked)).toEqual(signature(plain));
    }
    expect(masked.evidence.map(({ id, relevance_score }) => ({ id, relevance_score })))
      .toEqual(plain.evidence.map(({ id, relevance_score }) => ({ id, relevance_score })));
    const diagnosis = masked.chain_step_diagnosis;
    expect(diagnosis.step_tree.find((node) => node.event_id === "slow-0")?.children).toHaveLength(2);
    expect(diagnosis.signals.every((signal) => signal.step_name === "[REDACTED]")).toBe(true);
    expect(diagnosis.signals.find((signal) => signal.event_id === "failed")?.detail.message).toBe("[REDACTED]");
    const output = JSON.stringify([diagnosis, masked.retrieval_diagnosis, masked.evidence]);
    for (const secret of ["secret-chain", "secret-tool", "secret-model", "retriever:secret", "private-timeout", "private-failure", "private-error"]) {
      expect(output).not.toContain(secret);
    }
    expect(masked.retrieval_diagnosis.signals.find((signal) => signal.type === "low_similarity")?.detail.top_similarity).toBe("[REDACTED]");
  });

});
