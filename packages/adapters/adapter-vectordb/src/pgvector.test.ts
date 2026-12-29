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

  it("preserves callbacks for non-vector queries without wrapping them in a promise", () => {
    const emit = vi.fn();
    const ctx: InstrumentationContext = { service: "svc", emit };
    const expectedResult = { rows: [{ n: 1 }] };

    const client = {
      query: vi.fn((_text: unknown, _values?: unknown, cb?: (err: Error | null, res: unknown) => void) => {
        cb?.(null, expectedResult);
        return undefined;
      }),
    };

    const instrumented = instrumentPgVectorClient(client as any, ctx);
    const callback = vi.fn();
    const ret = (instrumented as any).query("SELECT $1::int AS n", [1], callback);

    expect(ret).toBeUndefined();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(null, expectedResult);
    expect(emit).not.toHaveBeenCalled();
  });

  it("preserves callbacks and emits vector_op for callback-style pgvector queries", () => {
    const emit = vi.fn();
    const ctx: InstrumentationContext = { service: "svc", emit };
    const expectedResult = { rows: [{ id: 1, distance: 0.25 }] };

    const client = {
      query: vi.fn((...args: any[]) => {
        const cb = args[args.length - 1];
        cb(null, expectedResult);
        return undefined;
      }),
    };

    const instrumented = instrumentPgVectorClient(client as any, ctx);
    const cb3 = vi.fn();
    const ret3 = (instrumented as any).query(
      "SELECT id, embedding <-> $1 AS distance FROM documents ORDER BY distance LIMIT 1",
      [[1, 2, 3]],
      cb3,
    );
    expect(ret3).toBeUndefined();
    expect(cb3).toHaveBeenCalledWith(null, expectedResult);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "vector_op",
        attributes: expect.objectContaining({
          db_provider: "pgvector",
          collection: "documents",
          result_count: 1,
          similarity_scores: [1 / 1.25],
        }),
      }),
    );

    // 2-argument callback form: query(text, callback)
    const cb2 = vi.fn();
    (instrumented as any).query("SELECT id, embedding <-> '[1,2]' AS distance FROM documents", cb2);
    expect(cb2).toHaveBeenCalledWith(null, expectedResult);
    expect(emit).toHaveBeenCalledTimes(2);

    // Error callback forwards the error without emitting an event
    const err = new Error("query failed");
    const errClient = instrumentPgVectorClient(
      {
        query: vi.fn((...args: any[]) => {
          args[args.length - 1](err, undefined);
        }),
      } as any,
      ctx,
    );
    const errCb = vi.fn();
    (errClient as any).query("SELECT id, embedding <-> $1 AS distance FROM documents", [[1]], errCb);
    expect(errCb).toHaveBeenCalledWith(err, undefined);
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it("returns the original submittable object unchanged for cursors and streams", () => {
    const emit = vi.fn();
    const ctx: InstrumentationContext = { service: "svc", emit };
    const cursor = {
      text: "SELECT id, embedding <-> $1 AS distance FROM documents",
      submit: vi.fn(),
      read: vi.fn(),
    };

    const originalQuery = vi.fn((submittable: unknown) => submittable);
    const client = { query: originalQuery };

    const instrumented = instrumentPgVectorClient(client as any, ctx);
    const ret = (instrumented as any).query(cursor);

    expect(ret).toBe(cursor);
    expect(originalQuery).toHaveBeenCalledWith(cursor);
    expect(emit).not.toHaveBeenCalled();
  });
});
