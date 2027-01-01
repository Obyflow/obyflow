import { describe, it, expect, vi } from "vitest";
import { instrumentMilvusClient } from "./milvus.js";
import type { InstrumentationContext } from "./types.js";

describe("instrumentMilvusClient", () => {
  it("emits a query event and preserves the client call and result", async () => {
    const emit = vi.fn();
    const ctx: InstrumentationContext = {
      service: "svc",
      emit,
      getTraceId: () => "trace",
      getSpanId: () => "parent-span",
      getRequestId: () => "request",
      deploymentId: "deployment",
    };
    const response = { results: [{ score: 0.9 }, { score: 0.4 }] };
    const search = vi.fn().mockResolvedValue(response);
    const client = { search };
    const filter = "category == 'docs'";
    const params = { collection_name: "docs", limit: 2, filter };

    const instrumented = instrumentMilvusClient(client, ctx);
    expect(instrumented).toBe(client);
    expect(await instrumented.search(params)).toBe(response);
    expect(search).toHaveBeenCalledExactlyOnceWith(params);
    expect(search.mock.contexts[0]).toBe(client);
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
          db_provider: "milvus",
          collection: "docs",
          top_k: 2,
          filter,
          result_count: 2,
          similarity_scores: [0.9, 0.4],
          latency_ms: expect.any(Number),
        }),
      }),
    );
  });

  it("supports topk and empty search results", async () => {
    const emit = vi.fn();
    const client = instrumentMilvusClient(
      { search: vi.fn().mockResolvedValue({ results: [] }) },
      { service: "svc", emit },
    );
    await client.search({ collection_name: "docs", topk: 3 });
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      attributes: expect.objectContaining({
        operation: "query",
        db_provider: "milvus",
        top_k: 3,
        result_count: 0,
      }),
    }));
  });

  it.each([
    { fields_data: [{ id: 1 }, { id: 2 }] },
    { data: [{ id: 1 }, { id: 2 }] },
  ])("emits an upsert event for inserted rows", async (rows) => {
    const emit = vi.fn();
    const response = { insert_cnt: 2 };
    const insert = vi.fn().mockResolvedValue(response);
    const client = instrumentMilvusClient({ insert }, { service: "svc", emit });
    const params = { collection_name: "docs", ...rows };

    expect(await client.insert(params)).toBe(response);
    expect(insert).toHaveBeenCalledExactlyOnceWith(params);
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "vector_op",
      attributes: expect.objectContaining({
        operation: "upsert",
        db_provider: "milvus",
        collection: "docs",
        result_count: 2,
        latency_ms: expect.any(Number),
      }),
    }));
  });

  it("emits a delete event and forwards the result unchanged", async () => {
    const emit = vi.fn();
    const response = { delete_cnt: 1 };
    const remove = vi.fn().mockResolvedValue(response);
    const client = instrumentMilvusClient({ delete: remove }, { service: "svc", emit });
    const params = { collection_name: "docs", filter: "id == 1" };

    expect(await client.delete(params)).toBe(response);
    expect(remove).toHaveBeenCalledExactlyOnceWith(params);
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "vector_op",
      attributes: expect.objectContaining({
        operation: "delete",
        db_provider: "milvus",
        collection: "docs",
      }),
    }));
  });

  it.each([
    ["search", "query"],
    ["insert", "upsert"],
    ["delete", "delete"],
  ] as const)("propagates %s errors and emits an error event", async (method, operation) => {
    const emit = vi.fn();
    const error = new Error("unavailable");
    const methods = { search: vi.fn(), insert: vi.fn(), delete: vi.fn() };
    const original = methods[method].mockRejectedValue(error);
    const client = instrumentMilvusClient(methods, { service: "svc", emit });

    await expect(client[method]({ collection_name: "docs" })).rejects.toBe(error);
    expect(original).toHaveBeenCalledOnce();
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "vector_op",
      severity: "error",
      attributes: expect.objectContaining({
        operation,
        db_provider: "milvus",
        collection: "docs",
        error_message: "unavailable",
      }),
    }));
  });
});
