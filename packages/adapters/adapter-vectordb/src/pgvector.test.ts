import { describe, it, expect, vi } from "vitest";
import { diagnoseRetrievalLayer } from "@obyflow/core";
import { instrumentPgVectorClient } from "./pgvector.js";
import type { InstrumentationContext } from "./types.js";

describe("instrumentPgVectorClient", () => {
  it("emits a vector_op event for a pgvector similarity query", async () => {
    const emit = vi.fn();
    const ctx: InstrumentationContext = { service: "svc", emit };

    const client = {
      query: vi.fn().mockResolvedValue({
        rows: [{ id: 1, distance: 0.1 }, { id: 2, distance: 0.2 }],
      }),
    };

    const instrumented = instrumentPgVectorClient(client, ctx);
    await instrumented.query("SELECT id, embedding <-> $1 AS distance FROM documents ORDER BY distance LIMIT 5", [[1, 2, 3]]);

    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "vector_op",
        attributes: expect.objectContaining({
          operation: "query",
          db_provider: "pgvector",
          collection: "documents",
          result_count: 2,
          similarity_scores: [1 / 1.1, 1 / 1.2],
        }),
      }),
    );
  });

  it("does not diagnose close matches as low similarity", async () => {
    const events: any[] = [];
    const client = instrumentPgVectorClient(
      { query: vi.fn().mockResolvedValue({ rows: [{ id: 1, distance: 0.05 }, { id: 2, distance: 0.1 }] }) },
      {
        service: "svc",
        emit: (partial) => {
          events.push({ id: "evt-1", timestamp: "2026-12-27T00:00:00.000Z", ...partial });
        },
      },
    );

    await client.query("SELECT id, embedding <=> $1 AS distance FROM documents ORDER BY distance LIMIT 2", [[1, 2, 3]]);

    const diagnosis = diagnoseRetrievalLayer({ vector_ops: events, embeddings: [] });
    expect(diagnosis.signals.some((s) => s.type === "low_similarity")).toBe(false);
  });

  it.each([
    ["turns the sign of negative inner products", "embedding <#> $1 AS distance", [{ distance: -0.9 }, { distance: 0.2 }], [0.9, -0.2]],
    ["keeps similarities as they are", "1 - (embedding <=> $1) AS similarity", [{ similarity: 0.9 }, { similarity: 0.4 }], [0.9, 0.4]],
    [
      "prefers a similarity to a distance",
      "embedding <=> $1 AS distance, 1 - (embedding <=> $1) AS similarity",
      [{ distance: 0.1, similarity: 0.9 }],
      [0.9],
    ],
    ["leaves out distances without a score", "embedding <-> $1 AS distance", [{ distance: Number.NaN }, { distance: -1 }, { distance: 1 }], [0.5]],
    ["reports no scores without a distance or similarity", "id", [{ id: 1 }], null],
  ])("%s", async (_name, columns, rows, scores) => {
    const emit = vi.fn();
    const client = instrumentPgVectorClient({ query: vi.fn().mockResolvedValue({ rows }) }, { service: "svc", emit });

    await client.query(`SELECT ${columns} FROM documents ORDER BY embedding ${columns.includes("<#>") ? "<#>" : "<=>"} $1`, [[1, 2, 3]]);

    expect(emit.mock.calls[0][0].attributes.similarity_scores).toEqual(scores);
  });

  it("does not emit for non-vector queries", async () => {
    const emit = vi.fn();
    const ctx: InstrumentationContext = { service: "svc", emit };

    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    const instrumented = instrumentPgVectorClient(client, ctx);
    await instrumented.query("SELECT * FROM users WHERE id = $1", [1]);

    expect(emit).not.toHaveBeenCalled();
  });
});
