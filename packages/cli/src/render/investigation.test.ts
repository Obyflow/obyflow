import { describe, it, expect } from "vitest";
import { renderInvestigationReport } from "./investigation.js";
import type { Event, EvidenceObject, ConfidenceAssessment } from "@obyflow/core";

function makeEvidenceObject(overrides: Partial<EvidenceObject> = {}): EvidenceObject {
  return {
    trace_id: "t1",
    generated_at: new Date().toISOString(),
    summary: {
      services: ["search-service"],
      deployment_ids: [],
      window: { start: new Date().toISOString(), end: new Date().toISOString() },
      event_count: 1,
      error_count: 0,
      chain_count: 0,
      tool_call_count: 0,
      llm_call_count: 0,
      embedding_count: 0,
      vector_op_count: 1,
    },
    anomalies: [],
    evidence: [],
    redaction_applied: true,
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
    what_changed: [],
    similar_historical_incidents: [],
    ...overrides,
  };
}

function makeConfidence(overrides: Partial<ConfidenceAssessment> = {}): ConfidenceAssessment {
  return {
    tier: "LOW",
    score: 0,
    factors: {
      evidence_count: 0,
      max_anomaly_z_score: 0,
      anomalous_metric_count: 0,
      correlated_service_count: 1,
      deployment_correlated: false,
      trace_relationship_established: false,
    },
    reasons: ["insufficient corroborating evidence was found"],
    ...overrides,
  };
}

describe("renderInvestigationReport", () => {
  it("omits the retrieval layer section when no signals were detected", () => {
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject(),
      confidence: makeConfidence(),
      llmResult: null,
      llmNote: null,
    });
    expect(report).not.toContain("Retrieval Layer");
  });

  it("renders the retrieval layer section when signals were detected", () => {
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject({
        retrieval_diagnosis: {
          detected: true,
          layer: "retrieval",
          summary: "Retrieval layer likely contributes to this failure: empty result sets (1).",
          signals: [
            {
              type: "empty_results",
              event_id: "e1",
              service: "search-service",
              severity: "high",
              reason: "vector query returned zero results",
              detail: { result_count: 0 },
            },
          ],
        },
      }),
      confidence: makeConfidence({ tier: "MEDIUM", score: 2 }),
      llmResult: null,
      llmNote: null,
    });
    expect(report).toContain("Retrieval Layer");
    expect(report).toContain("empty_results");
  });

  it("omits the chain steps section when no signals were detected", () => {
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject(),
      confidence: makeConfidence(),
      llmResult: null,
      llmNote: null,
    });
    expect(report).not.toContain("Chain Steps");
  });

  it("renders the chain steps section when signals were detected", () => {
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject({
        chain_step_diagnosis: {
          detected: true,
          layer: "chain_step",
          summary: "Chain step layer likely contributes to this failure: tool call timeouts (1).",
          signals: [
            {
              type: "tool_call_timeout",
              event_id: "e1",
              run_id: "run-2",
              parent_run_id: "run-1",
              step_kind: "tool_call",
              step_name: "search_orders",
              service: "agent-service",
              severity: "high",
              reason: "Tool call `search_orders` timed out",
              detail: { duration_ms: 32000, timeout_ms: 30000 },
            },
          ],
          step_tree: [],
        },
      }),
      confidence: makeConfidence({ tier: "MEDIUM", score: 2 }),
      llmResult: null,
      llmNote: null,
    });
    expect(report).toContain("Chain Steps");
    expect(report).toContain("tool_call_timeout");
    expect(report).toContain("search_orders");
  });

  it("omits the evidence graph section when there are no edges", () => {
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject(),
      confidence: makeConfidence(),
      llmResult: null,
      llmNote: null,
    });
    expect(report).not.toContain("Evidence Graph");
  });

  it("renders the evidence graph section when edges are present", () => {
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject({
        evidence_graph: {
          nodes: [
            {
              id: "e1",
              type: "trace",
              service: "checkout-service",
              severity: null,
              timestamp: new Date().toISOString(),
              in_evidence: true,
            },
            {
              id: "e2",
              type: "error",
              service: "payments-service",
              severity: "error",
              timestamp: new Date().toISOString(),
              in_evidence: true,
            },
          ],
          edges: [
            {
              from: "e1",
              to: "e2",
              type: "CALLED",
              reason: "parent span invoked child span",
            },
          ],
        },
      }),
      confidence: makeConfidence({ tier: "MEDIUM", score: 2 }),
      llmResult: null,
      llmNote: null,
    });
    expect(report).toContain("Evidence Graph");
    expect(report).toContain("checkout-service");
    expect(report).toContain("payments-service");
    expect(report).toContain("CALLED");
  });

  it("omits the telemetry health section when there is nothing to report", () => {
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject(),
      confidence: makeConfidence(),
      llmResult: null,
      llmNote: null,
    });
    expect(report).not.toContain("Telemetry Health");
  });

  it("renders dropped events and detected gaps under telemetry health", () => {
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject({
        telemetry_health: {
          dropped_event_count: 2,
          recent_failures: [
            {
              id: "f1",
              timestamp: new Date().toISOString(),
              service: "search-service",
              operation: "vectordb.insert",
              reason: "disk full",
            },
            {
              id: "f2",
              timestamp: new Date().toISOString(),
              service: "search-service",
              operation: "vectordb.insert",
              reason: "db locked",
            },
          ],
          gaps: [
            {
              service: "search-service",
              start: "2026-01-01T00:00:00.000Z",
              end: "2026-01-01T00:05:00.000Z",
              duration_ms: 300000,
            },
          ],
        },
      }),
      confidence: makeConfidence(),
      llmResult: null,
      llmNote: null,
    });
    expect(report).toContain("Telemetry Health");
    expect(report).toContain("2 telemetry write failure");
    expect(report).toContain("disk full");
    expect(report).toContain("possible telemetry gap");
    expect(report).toContain("search-service");
  });

  it("shows a no-similar-incidents message when none are found", () => {
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject(),
      confidence: makeConfidence(),
      llmResult: null,
      llmNote: null,
    });
    expect(report).toContain("Similar Historical Incidents");
    expect(report).toContain("no similar prior incidents found");
  });

  it("renders similar historical incidents when the fingerprint index finds matches", () => {
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject({
        similar_historical_incidents: [
          {
            incident_id: "i1",
            trace_id: "t-old-1",
            window: {
              start: "2026-01-01T00:00:00.000Z",
              end: "2026-01-01T00:05:00.000Z",
            },
            similarity: 0.42,
            shared_tokens: ["svc:search-service", "anom:search-service:latency_ms"],
            summary: "search-service: 3 error(s), 1 anomaly signal(s), 1 change(s)",
            resolution_status: null,
            resolution_notes: null,
            applied_recommendation: null,
            resolved_at: null,
          },
        ],
      }),
      confidence: makeConfidence({ tier: "MEDIUM", score: 2 }),
      llmResult: null,
      llmNote: null,
    });
    expect(report).toContain("Similar Historical Incidents");
    expect(report).toContain("42% similar");
    expect(report).toContain("t-old-1".slice(0, 8));
    expect(report).toContain("svc:search-service");
    expect(report).toContain("search-service: 3 error(s)");
  });

  it("truncates similar incidents beyond the display limit", () => {
    const incidents = Array.from({ length: 7 }, (_, i) => ({
      incident_id: `i${i}`,
      trace_id: `t-old-${i}`,
      window: {
        start: "2026-01-01T00:00:00.000Z",
        end: "2026-01-01T00:05:00.000Z",
      },
      similarity: 0.2,
      shared_tokens: ["svc:search-service"],
      summary: null,
      resolution_status: null,
      resolution_notes: null,
      applied_recommendation: null,
      resolved_at: null,
    }));
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject({ similar_historical_incidents: incidents }),
      confidence: makeConfidence({ tier: "MEDIUM", score: 2 }),
      llmResult: null,
      llmNote: null,
    });
    expect(report).toContain("more incident(s)");
  });

  it("lists nearby context apart from the evidence, and only when there is any", () => {
    const input = {
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject(),
      confidence: makeConfidence(),
      llmResult: null,
      llmNote: null,
    };
    expect(renderInvestigationReport(input)).not.toContain("Nearby Context");

    const nearbyContext: Event[] = Array.from({ length: 12 }, (_, i) => ({
      id: `log-${i}`,
      type: "log",
      trace_id: null,
      request_id: null,
      service: "search-service",
      host: null,
      container: null,
      deployment_id: null,
      timestamp: new Date().toISOString(),
      duration_ms: null,
      attributes: { message: "cache refreshed" },
      severity: i === 11 ? "error" : null,
    }));
    const report = renderInvestigationReport({ ...input, nearbyContext });
    const section = report.slice(report.indexOf("Nearby Context"));
    expect(section).toContain("not part of this trace");
    expect(section).toContain("log-11");
    expect(section).toContain("2 more event(s)");
    expect(section).toContain("cache refreshed");
    expect(report).toContain("(no evidence collected)");
  });

  it("shows a short redacted snippet for each nearby event that has one", () => {
    const nearby = (id: string, overrides: Partial<Event>): Event => ({
      id,
      type: "log",
      trace_id: null,
      request_id: null,
      service: "search-service",
      host: null,
      container: null,
      deployment_id: null,
      timestamp: new Date().toISOString(),
      duration_ms: null,
      attributes: {},
      severity: null,
      ...overrides,
    });
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject(),
      confidence: makeConfidence(),
      llmResult: null,
      llmNote: null,
      nearbyContext: [
        nearby("secret", { attributes: { message: "login failed password=hunter2 pin=4321" } }),
        nearby("lines", { attributes: { message: "\u001b[31mfirst\u001b[39m\n  second" } }),
        nearby("control", { attributes: { message: "do\u0007ne\b\u0000 pass\u0007word=hunter2\u007f" } }),
        nearby("cut", { attributes: { message: `${"x".repeat(90)} token=abcdefghijklmnop` } }),
        nearby("metric", { type: "metric", attributes: { name: "queue_depth", value: 7 } }),
        nearby("empty", {}),
      ],
      redaction: { enabled: true, fields: ["password", "token", "pin"], applied_at: "evidence" },
    });

    expect(report).toContain("login failed password=[REDACTED] pin=[REDACTED]");
    expect(report).toContain("first second");
    expect(report).toContain("done password=[REDACTED]\n");
    expect(report).toContain("queue_depth = 7");
    expect(report).toContain(`${"x".repeat(90)} token=[R…`);
    for (const leaked of ["hunter2", "4321", "abc", "undefined"]) expect(report).not.toContain(leaked);
  });

  it("renders the operation name for per-operation latency anomalies in What Broke", () => {
    const report = renderInvestigationReport({
      title: "Investigation",
      traceId: "t1",
      evidenceObject: makeEvidenceObject({
        anomalies: [
          {
            service: "api",
            metric: "duration_ms",
            operation: "llm_call:openai gpt-4o",
            baseline: { mean: 500, stddev: 20, count: 6, method: "median_mad" },
            current_value: 4500,
            current_count: 3,
            z_score: 10,
            severity: "high",
            is_anomalous: true,
            insufficient_data: false,
            low_sample_size: false,
          },
          {
            service: "api",
            metric: "duration_ms",
            baseline: { mean: 100, stddev: 10, count: 6, method: "mean_stddev" },
            current_value: 500,
            current_count: 2,
            z_score: 4,
            severity: "high",
            is_anomalous: true,
            insufficient_data: false,
            low_sample_size: false,
          },
        ],
      }),
      confidence: makeConfidence(),
      llmResult: null,
      llmNote: null,
    });

    expect(report).toContain("duration_ms (llm_call:openai gpt-4o)");
    expect(report).toContain("duration_ms  z=4.00");
  });
});
