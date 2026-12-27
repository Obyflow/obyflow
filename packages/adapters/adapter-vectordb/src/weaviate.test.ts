import { describe, it, expect, vi } from "vitest";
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

  it.each(["query", "upsert", "delete"] as const)("propagates %s errors without emitting a success event", async (method) => {
    const emit = vi.fn();
    const error = new Error("unavailable");
    const methods = { query: vi.fn(), upsert: vi.fn(), delete: vi.fn() };
    const original = methods[method].mockRejectedValue(error);
    const client = instrumentWeaviateClient(methods, { service: "svc", emit });

    await expect(client[method]({ className: "Docs" })).rejects.toBe(error);
    expect(original).toHaveBeenCalledOnce();
    expect(emit).not.toHaveBeenCalled();
  });
});
