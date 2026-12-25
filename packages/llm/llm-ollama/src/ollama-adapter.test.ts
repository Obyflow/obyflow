import { describe, it, expect, vi, afterEach } from "vitest";
import type { EvidenceObject } from "@obyflow/core";
import { OllamaLLMAdapter } from "./ollama-adapter.js";

function makeEvidence(): EvidenceObject {
  return {
    trace_id: "trace-1",
    generated_at: new Date().toISOString(),
    summary: {
      services: ["svc-a"],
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
    anomalies: [],
    evidence: [],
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
    what_changed: [],
    similar_historical_incidents: [],
  } as unknown as EvidenceObject;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OllamaLLMAdapter groundedness with trimmed evidence", () => {
  it("marks a reference to a trimmed evidence item as ungrounded", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        message: {
          tool_calls: [
            {
              function: {
                name: "submit_investigation_finding",
                arguments: { root_cause: "test", evidence_refs: ["ev-0", "ev-6"], recommendation: "test" },
              },
            },
          ],
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const evidence = {
      ...makeEvidence(),
      evidence: Array.from({ length: 7 }, (_, i) => ({
        id: `ev-${i}`,
        relevance_score: 1 - i / 10,
        attributes: { detail: "x".repeat(4_000) },
      })),
    } as unknown as EvidenceObject;

    const adapter = new OllamaLLMAdapter({ model: "llama3" });
    const result = await adapter.investigate(evidence);

    const prompt = JSON.parse(fetchMock.mock.calls[0][1].body).messages[1].content;
    expect(prompt).toContain("ev-0");
    expect(prompt).not.toContain("ev-6");
    expect(result.grounded_evidence_refs).toEqual(["ev-0"]);
    expect(result.ungrounded_evidence_refs).toEqual(["ev-6"]);
    expect(result.groundedness_warning).toContain("1 of 2 evidence_refs");
  });
});
