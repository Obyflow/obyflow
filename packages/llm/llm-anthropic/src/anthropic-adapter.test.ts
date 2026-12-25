import { describe, it, expect, vi } from "vitest";
import type { EvidenceObject } from "@obyflow/core";

const create = vi.fn();

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create };
  },
}));

const { AnthropicLLMAdapter } = await import("./anthropic-adapter.js");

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

describe("AnthropicLLMAdapter groundedness with trimmed evidence", () => {
  it("marks a reference to a trimmed evidence item as ungrounded", async () => {
    create.mockResolvedValue({
      content: [
        {
          type: "tool_use",
          input: { root_cause: "test", evidence_refs: ["ev-0", "ev-6"], recommendation: "test" },
        },
      ],
    });
    const evidence = {
      ...makeEvidence(),
      evidence: Array.from({ length: 7 }, (_, i) => ({
        id: `ev-${i}`,
        relevance_score: 1 - i / 10,
        attributes: { detail: "x".repeat(140_000) },
      })),
    } as unknown as EvidenceObject;

    const adapter = new AnthropicLLMAdapter({ apiKey: "key", model: "claude-sonnet-5" });
    const result = await adapter.investigate(evidence);

    const prompt = create.mock.calls[0][0].messages[0].content;
    expect(prompt).toContain("ev-0");
    expect(prompt).not.toContain("ev-6");
    expect(result.grounded_evidence_refs).toEqual(["ev-0"]);
    expect(result.ungrounded_evidence_refs).toEqual(["ev-6"]);
    expect(result.groundedness_warning).toContain("1 of 2 evidence_refs");
  });
});
