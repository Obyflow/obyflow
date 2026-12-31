import { describe, it, expect, vi } from "vitest";
import { SqliteStore, rowToEvent } from "@obyflow/core";
import { instrumentMilvus, instrumentPinecone, instrumentQdrant, instrumentOpenAIEmbeddings } from "./vectordb.js";
import { runWithTraceContext } from "../context.js";

describe("node-sdk vectordb instrumentation", () => {
  it.each(["id > 0", { id: 1 }])("records a Milvus filter of %j", async (filter) => {
    const store = new SqliteStore(":memory:");
    const result = { results: [{ id: "1", score: 0.9 }] };
    const client = instrumentMilvus(
      { search: vi.fn().mockResolvedValue(result) },
      { service: "svc", store },
    );

    await runWithTraceContext(
      { traceId: "trace-milvus", requestId: "req-milvus" },
      async () => {
        expect(await client.search({ collection_name: "docs", filter })).toBe(result);
      },
    );

    expect(store.getByTraceId("trace-milvus").map(rowToEvent)).toMatchObject([
      { type: "vector_op", attributes: { db_provider: "milvus", filter } },
    ]);
    expect(store.getTelemetryFailures()).toHaveLength(0);
  });

  it("preserves a Milvus result when event validation fails", async () => {
    const store = new SqliteStore(":memory:");
    const result = { results: [] };
    const client = instrumentMilvus(
      { search: vi.fn().mockResolvedValue(result) },
      { service: "svc", store },
    );

    expect(await client.search({ collection_name: "docs", filter: 42 })).toBe(result);
    expect(store.getTelemetryFailures()).toMatchObject([
      { service: "svc", operation: "vectordb.validate" },
    ]);
  });

  it("joins a pinecone query event to the active trace id", async () => {
    const store = new SqliteStore(":memory:");
    const index = {
      query: vi.fn().mockResolvedValue({ matches: [{ score: 0.5 }] }),
    };

    const instrumented = instrumentPinecone(index, { service: "svc", store }, "docs");

    await runWithTraceContext({ traceId: "trace-xyz", requestId: "req-xyz" }, async () => {
      await instrumented.query({ topK: 1, vector: [1, 2] });
    });

    const rows = store.getByTraceId("trace-xyz");
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe("vector_op");
  });

  it("links a vector_op event to the enclosing request span as its parent", async () => {
    const store = new SqliteStore(":memory:");
    const index = {
      query: vi.fn().mockResolvedValue({ matches: [{ score: 0.5 }] }),
    };

    const instrumented = instrumentPinecone(index, { service: "svc", store }, "docs");

    await runWithTraceContext(
      { traceId: "trace-span-parent", requestId: "req-span-parent", spanId: "span-root" },
      async () => {
        await instrumented.query({ topK: 1, vector: [1, 2] });
      },
    );

    const rows = store.getByTraceId("trace-span-parent");
    expect(rows).toHaveLength(1);
    expect(rows[0].parent_span_id).toBe("span-root");
    expect(typeof rows[0].span_id).toBe("string");
    expect(rows[0].span_id).not.toBe("span-root");
  });

  it("joins an openai embedding event to the active trace id", async () => {
    const store = new SqliteStore(":memory:");
    const client = {
      embeddings: {
        create: vi.fn().mockResolvedValue({
          data: [{ embedding: [0.1, 0.2] }],
          usage: { prompt_tokens: 4 },
        }),
      },
    };

    const instrumented = instrumentOpenAIEmbeddings(client, { service: "svc", store });

    await runWithTraceContext({ traceId: "trace-abc", requestId: "req-abc" }, async () => {
      await instrumented.embeddings.create({ model: "text-embedding-3-small", input: "hi" });
    });

    const rows = store.getByTraceId("trace-abc");
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe("embedding");
  });

  it("records a telemetry failure and does not throw when persistence fails", async () => {
    const store = new SqliteStore(":memory:");
    vi.spyOn(store, "insert").mockImplementation(() => {
      throw new Error("disk full");
    });
    const index = {
      query: vi.fn().mockResolvedValue({ matches: [] }),
    };

    const instrumented = instrumentPinecone(index, { service: "svc", store }, "docs");

    await runWithTraceContext({ traceId: "trace-fail", requestId: "req-fail" }, async () => {
      await expect(instrumented.query({ topK: 1, vector: [1, 2] })).resolves.toBeDefined();
    });

    const failures = store.getTelemetryFailures();
    expect(failures).toHaveLength(1);
    expect(failures[0].operation).toBe("vectordb.insert");
    expect(failures[0].reason).toBe("disk full");
  });

  it("stores a vector_op event with error severity when a qdrant search fails", async () => {
    const store = new SqliteStore(":memory:");
    const boom = new Error("connection refused");
    const client = {
      search: vi.fn().mockRejectedValue(boom),
    };

    instrumentQdrant(client, { service: "svc", store });

    await runWithTraceContext({ traceId: "trace-err", requestId: "req-err" }, async () => {
      await expect(client.search("docs", { vector: [1], limit: 1 })).rejects.toBe(boom);
    });

    const rows = store.getByTraceId("trace-err");
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe("vector_op");
    expect(rows[0].severity).toBe("error");
    const attrs = JSON.parse(rows[0].attributes);
    expect(attrs.db_provider).toBe("qdrant");
    expect(attrs.operation).toBe("query");
    expect(attrs.collection).toBe("docs");
    expect(attrs.error_message).toBe("connection refused");
  });

  it.each([
    ["a zero limit", { limit: 0 }],
    ["a negative limit", { limit: -1 }],
    ["a limit that is a string", { limit: "5" }],
    ["an array filter", { limit: 5, filter: [{ key: "lang" }] }],
  ])("stores a failed search with %s and drops only the invalid field", async (_name, params) => {
    const store = new SqliteStore(":memory:");
    const boom = new Error("bad request");
    const client = { search: vi.fn().mockRejectedValue(boom) };

    instrumentQdrant(client, { service: "svc", store });

    await runWithTraceContext({ traceId: "trace-bad", requestId: "req-bad" }, async () => {
      await expect(client.search("docs", { vector: [1], ...params })).rejects.toBe(boom);
    });

    expect(store.getTelemetryFailures()).toEqual([]);
    const rows = store.getByTraceId("trace-bad");
    expect(rows).toHaveLength(1);
    expect(rows[0].severity).toBe("error");
    const attrs = JSON.parse(rows[0].attributes);
    expect(attrs.collection).toBe("docs");
    expect(attrs.top_k).toBe(params.limit === 5 ? 5 : null);
    expect(attrs.filter).toBeNull();
    expect(attrs.error_message).toBe("bad request");
  });

  it("keeps a valid filter when the limit of a failed search is invalid", async () => {
    const store = new SqliteStore(":memory:");
    const boom = new Error("bad request");
    const client = { search: vi.fn().mockRejectedValue(boom) };
    const filter = { must: [{ key: "lang", match: { value: "en" } }] };

    instrumentQdrant(client, { service: "svc", store });

    await runWithTraceContext({ traceId: "trace-keep", requestId: "req-keep" }, async () => {
      await expect(client.search("docs", { vector: [1], limit: 0, filter })).rejects.toBe(boom);
    });

    const attrs = JSON.parse(store.getByTraceId("trace-keep")[0].attributes);
    expect(attrs.top_k).toBeNull();
    expect(attrs.filter).toEqual(filter);
  });
});
