import { describe, it, expect, vi } from "vitest";
import { instrumentChromaCollection } from "./chroma.js";
import { instrumentMilvusClient } from "./milvus.js";
import { instrumentPgVectorClient } from "./pgvector.js";
import { instrumentPineconeIndex } from "./pinecone.js";
import { instrumentQdrantClient } from "./qdrant.js";
import { instrumentWeaviateClient } from "./weaviate.js";
import type { InstrumentationContext } from "./types.js";

type FailureCase = {
  provider: string;
  operation: "query" | "upsert" | "delete";
  collection: string | null;
  run: (ctx: InstrumentationContext, err: Error) => Promise<unknown>;
};

const FAILURE_CASES: FailureCase[] = [
  // Qdrant
  {
    provider: "qdrant",
    operation: "query",
    collection: "docs",
    run: (ctx, err) =>
      instrumentQdrantClient({ search: vi.fn().mockRejectedValue(err) }, ctx).search!("docs", {
        vector: [1, 2],
        limit: 5,
      }),
  },
  {
    provider: "qdrant",
    operation: "upsert",
    collection: "docs",
    run: (ctx, err) =>
      instrumentQdrantClient({ upsert: vi.fn().mockRejectedValue(err) }, ctx).upsert!("docs", {
        points: [{ id: 1 }],
      }),
  },
  {
    provider: "qdrant",
    operation: "delete",
    collection: "docs",
    run: (ctx, err) =>
      instrumentQdrantClient({ delete: vi.fn().mockRejectedValue(err) }, ctx).delete!("docs", {
        points: [1],
      }),
  },
  // Pinecone
  {
    provider: "pinecone",
    operation: "query",
    collection: "docs",
    run: (ctx, err) =>
      instrumentPineconeIndex({ query: vi.fn().mockRejectedValue(err) }, ctx, "docs").query!({
        topK: 3,
      }),
  },
  {
    provider: "pinecone",
    operation: "upsert",
    collection: "docs",
    run: (ctx, err) =>
      instrumentPineconeIndex({ upsert: vi.fn().mockRejectedValue(err) }, ctx, "docs").upsert!([
        { id: "1" },
      ]),
  },
  {
    provider: "pinecone",
    operation: "delete",
    collection: "docs",
    run: (ctx, err) =>
      instrumentPineconeIndex({ deleteMany: vi.fn().mockRejectedValue(err) }, ctx, "docs").deleteMany!([
        "1",
      ]),
  },
  // Chroma
  {
    provider: "chroma",
    operation: "query",
    collection: "docs",
    run: (ctx, err) =>
      instrumentChromaCollection({ name: "docs", query: vi.fn().mockRejectedValue(err) }, ctx).query!({
        nResults: 4,
      }),
  },
  {
    provider: "chroma",
    operation: "upsert",
    collection: "docs",
    run: (ctx, err) =>
      instrumentChromaCollection({ name: "docs", add: vi.fn().mockRejectedValue(err) }, ctx).add!({
        ids: ["a"],
      }),
  },
  {
    provider: "chroma",
    operation: "delete",
    collection: "docs",
    run: (ctx, err) =>
      instrumentChromaCollection({ name: "docs", delete: vi.fn().mockRejectedValue(err) }, ctx).delete!({
        ids: ["a"],
      }),
  },
  // Weaviate
  {
    provider: "weaviate",
    operation: "query",
    collection: "Docs",
    run: (ctx, err) =>
      instrumentWeaviateClient({ query: vi.fn().mockRejectedValue(err) }, ctx).query!({
        className: "Docs",
        limit: 5,
      }),
  },
  {
    provider: "weaviate",
    operation: "upsert",
    collection: "Docs",
    run: (ctx, err) =>
      instrumentWeaviateClient({ upsert: vi.fn().mockRejectedValue(err) }, ctx).upsert!({
        className: "Docs",
        objects: [{ id: "1" }],
      }),
  },
  {
    provider: "weaviate",
    operation: "delete",
    collection: "Docs",
    run: (ctx, err) =>
      instrumentWeaviateClient({ delete: vi.fn().mockRejectedValue(err) }, ctx).delete!({
        className: "Docs",
      }),
  },
  // Milvus
  {
    provider: "milvus",
    operation: "query",
    collection: "docs",
    run: (ctx, err) =>
      instrumentMilvusClient({ search: vi.fn().mockRejectedValue(err) }, ctx).search!({
        collection_name: "docs",
        limit: 5,
      }),
  },
  {
    provider: "milvus",
    operation: "upsert",
    collection: "docs",
    run: (ctx, err) =>
      instrumentMilvusClient({ insert: vi.fn().mockRejectedValue(err) }, ctx).insert!({
        collection_name: "docs",
        data: [{ id: 1 }],
      }),
  },
  {
    provider: "milvus",
    operation: "delete",
    collection: "docs",
    run: (ctx, err) =>
      instrumentMilvusClient({ delete: vi.fn().mockRejectedValue(err) }, ctx).delete!({
        collection_name: "docs",
      }),
  },
  // pgvector
  {
    provider: "pgvector",
    operation: "query",
    collection: "documents",
    run: (ctx, err) =>
      instrumentPgVectorClient({ query: vi.fn().mockRejectedValue(err) }, ctx).query(
        "SELECT id, embedding <-> $1 AS distance FROM documents ORDER BY distance LIMIT 5",
        [[1, 2]],
      ),
  },
  {
    provider: "pgvector",
    operation: "upsert",
    collection: "documents",
    run: (ctx, err) =>
      instrumentPgVectorClient({ query: vi.fn().mockRejectedValue(err) }, ctx).query(
        "INSERT INTO documents (embedding) VALUES ($1::vector)",
        [[1, 2]],
      ),
  },
  {
    provider: "pgvector",
    operation: "delete",
    collection: "documents",
    run: (ctx, err) =>
      instrumentPgVectorClient({ query: vi.fn().mockRejectedValue(err) }, ctx).query(
        "DELETE FROM documents WHERE embedding <-> $1 > 0.5",
        [[1, 2]],
      ),
  },
];

describe("failed vector database operations", () => {
  it.each(FAILURE_CASES)(
    "records $provider $operation failure with error severity and rethrows original error",
    async ({ provider, operation, collection, run }) => {
      const emit = vi.fn();
      const ctx: InstrumentationContext = { service: "svc", emit };
      const boom = new Error("connection refused");

      let caught: unknown;
      try {
        await run(ctx, boom);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBe(boom);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "vector_op",
          severity: "error",
          duration_ms: expect.any(Number),
          attributes: expect.objectContaining({
            operation,
            db_provider: provider,
            collection,
            result_count: null,
            similarity_scores: null,
            error_message: "connection refused",
          }),
        }),
      );
    },
  );

  it("does not emit a vector_op event when a non-vector pg query fails", async () => {
    const emit = vi.fn();
    const ctx: InstrumentationContext = { service: "svc", emit };
    const boom = new Error("relation does not exist");
    const client = instrumentPgVectorClient({ query: vi.fn().mockRejectedValue(boom) }, ctx);

    await expect(client.query("SELECT * FROM users WHERE id = $1", [1])).rejects.toBe(boom);
    expect(emit).not.toHaveBeenCalled();
  });
});
