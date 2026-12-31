import { describe, it, expect, vi } from "vitest";
import { diagnoseRetrievalLayer } from "@obyflow/core";
import { instrumentWeaviateClient } from "./weaviate.js";
import type { InstrumentationContext } from "./types.js";

describe("instrumentWeaviateClient", () => {
  it.each([
    { data: { Get: { Docs: [{ id: "a" }], Notes: [{ id: "b" }] } } },
    { objects: [{ id: "a" }, { id: "b" }] },
  ])("counts query results and preserves the client call and result", async (response) => {
    const emit = vi.fn();
    const ctx: InstrumentationContext = {
      service: "svc",
      emit,
      getTraceId: () => "trace",
      getSpanId: () => "parent-span",
      getRequestId: () => "request",
      deploymentId: "deployment",
    };
    const query = vi.fn().mockResolvedValue(response);
    const client = { query };
    const where = { path: ["category"], operator: "Equal", valueText: "docs" };
    const params = { className: "Docs", limit: 2, where };

    const instrumented = instrumentWeaviateClient(client, ctx);
    expect(instrumented).toBe(client);
    expect(await instrumented.query(params)).toBe(response);
    expect(query).toHaveBeenCalledExactlyOnceWith(params);
    expect(query.mock.contexts[0]).toBe(client);
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "vector_op",
        service: "svc",
        trace_id: "trace",
        parent_span_id: "parent-span",
        request_id: "request",
        deployment_id: "deployment",
        duration_ms: expect.any(Number),
        attributes: expect.objectContaining({
          operation: "query",
          db_provider: "weaviate",
          collection: "Docs",
          top_k: 2,
          filter: where,
          result_count: 2,
          latency_ms: expect.any(Number),
        }),
      }),
    );
  });

  it("emits a query event for empty results", async () => {
    const emit = vi.fn();
    const client = instrumentWeaviateClient(
      { query: vi.fn().mockResolvedValue({ objects: [] }) },
      { service: "svc", emit },
    );
    await client.query({ className: "Docs", limit: 3 });
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      attributes: expect.objectContaining({
        operation: "query",
        db_provider: "weaviate",
        result_count: 0,
      }),
    }));
  });

  it("emits an upsert event and forwards the result unchanged", async () => {
    const emit = vi.fn();
    const response = { success: true };
    const upsert = vi.fn().mockResolvedValue(response);
    const client = instrumentWeaviateClient({ upsert }, { service: "svc", emit });
    const params = { className: "Docs", objects: [{ id: "a" }, { id: "b" }] };

    expect(await client.upsert(params)).toBe(response);
    expect(upsert).toHaveBeenCalledExactlyOnceWith(params);
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "vector_op",
      attributes: expect.objectContaining({
        operation: "upsert",
        db_provider: "weaviate",
        collection: "Docs",
        result_count: 2,
        latency_ms: expect.any(Number),
      }),
    }));
  });

  it("emits a delete event and forwards the result unchanged", async () => {
    const emit = vi.fn();
    const response = { success: true };
    const remove = vi.fn().mockResolvedValue(response);
    const client = instrumentWeaviateClient({ delete: remove }, { service: "svc", emit });
    const params = { className: "Docs", id: "a" };

    expect(await client.delete(params)).toBe(response);
    expect(remove).toHaveBeenCalledExactlyOnceWith(params);
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "vector_op",
      attributes: expect.objectContaining({
        operation: "delete",
        db_provider: "weaviate",
        collection: "Docs",
      }),
    }));
  });

  it.each([
    ["query", "query"],
    ["upsert", "upsert"],
    ["delete", "delete"],
  ] as const)("propagates %s errors and emits an error event", async (method, operation) => {
    const emit = vi.fn();
    const error = new Error("unavailable");
    const methods = { query: vi.fn(), upsert: vi.fn(), delete: vi.fn() };
    const original = methods[method].mockRejectedValue(error);
    const client = instrumentWeaviateClient(methods, { service: "svc", emit });

    await expect(client[method]({ className: "Docs" })).rejects.toBe(error);
    expect(original).toHaveBeenCalledOnce();
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "vector_op",
      severity: "error",
      attributes: expect.objectContaining({
        operation,
        db_provider: "weaviate",
        collection: "Docs",
        error_message: "unavailable",
      }),
    }));
  });

  it("converts distance-only results to higher-is-better similarity scores for retrieval diagnosis", async () => {
    const events: any[] = [];
    const client = instrumentWeaviateClient(
      {
        query: vi.fn().mockResolvedValue({
          data: {
            Get: {
              Docs: [
                { id: "a", _additional: { distance: 0.05 } },
                { id: "b", _additional: { distance: 0.1 } },
                { id: "c", _additional: { certainty: null, distance: 1 } },
                { id: "d", _additional: { distance: -1 } },
                { id: "e", _additional: { distance: Number.NaN } },
              ],
            },
          },
        }),
      },
      {
        service: "svc",
        emit: (partial) => {
          events.push({ id: "evt-1", timestamp: "2026-12-27T00:00:00.000Z", ...partial });
        },
      },
    );

    await client.query({ className: "Docs", limit: 5 });

    expect(events).toHaveLength(1);
    const scores = events[0].attributes.similarity_scores;
    expect(scores).toHaveLength(3);
    expect(scores[0]).toBeCloseTo(1 / 1.05, 10);
    expect(scores[1]).toBeCloseTo(1 / 1.1, 10);
    expect(scores[2]).toBeCloseTo(0.5, 10);
    expect(scores[0]).toBeGreaterThan(scores[1]);

    const diagnosis = diagnoseRetrievalLayer({ vector_ops: events, embeddings: [] });
    expect(diagnosis.signals.some((s) => s.type === "low_similarity")).toBe(false);
  });

  it("preserves certainty scores unchanged when certainty is present", async () => {
    const emit = vi.fn();
    const client = instrumentWeaviateClient(
      {
        query: vi.fn().mockResolvedValue({
          objects: [
            { id: "a", _additional: { certainty: 0.88, distance: 0.24 } },
            { id: "b", _additional: { certainty: 0, distance: 2 } },
            { id: "c", _additional: { certainty: 0.35 } },
          ],
        }),
      },
      { service: "svc", emit },
    );

    await client.query({ className: "Docs", limit: 3 });

    expect(emit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        attributes: expect.objectContaining({
          similarity_scores: [0.88, 0, 0.35],
        }),
      }),
    );
  });
});
