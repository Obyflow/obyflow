import { InstrumentationContext, PineconeIndexLike } from "./types.js";
import { traceVectorOp } from "./shared.js";

interface PineconeQueryResult {
  matches?: Array<{ score?: number }>;
}

export function instrumentPineconeIndex<T extends PineconeIndexLike>(
  index: T,
  ctx: InstrumentationContext,
  collection: string | null = null,
): T {
  if (typeof index.query === "function") {
    const original = index.query.bind(index);
    index.query = async (request: any) =>
      traceVectorOp<PineconeQueryResult>(
        ctx,
        "pinecone",
        () => original(request),
        () => ({
          operation: "query",
          collection: collection ?? request?.namespace ?? null,
          top_k: request?.topK ?? null,
          filter: request?.filter ?? null,
        }),
        (result) => {
          const matches = result?.matches ?? [];
          return {
            result_count: Array.isArray(matches) ? matches.length : null,
            similarity_scores: Array.isArray(matches)
              ? matches.map((match: any) => match?.score).filter((score: any) => typeof score === "number")
              : null,
          };
        },
      );
  }

  if (typeof index.upsert === "function") {
    const original = index.upsert.bind(index);
    index.upsert = async (request: any) =>
      traceVectorOp(
        ctx,
        "pinecone",
        () => original(request),
        () => ({
          operation: "upsert",
          collection: collection ?? null,
        }),
        () => {
          const vectors = Array.isArray(request) ? request : request?.vectors;
          return {
            result_count: Array.isArray(vectors) ? vectors.length : null,
          };
        },
      );
  }

  if (typeof index.deleteMany === "function") {
    const original = index.deleteMany.bind(index);
    index.deleteMany = async (request: any) =>
      traceVectorOp(
        ctx,
        "pinecone",
        () => original(request),
        () => ({
          operation: "delete",
          collection: collection ?? null,
        }),
      );
  }

  return index;
}
