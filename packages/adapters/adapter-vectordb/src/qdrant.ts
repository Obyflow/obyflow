import { InstrumentationContext, QdrantClientLike } from "./types.js";
import { traceVectorOp } from "./shared.js";

interface QdrantSearchResult {
  result?: Array<{ score?: number }>;
}

export function instrumentQdrantClient<T extends QdrantClientLike>(
  client: T,
  ctx: InstrumentationContext,
): T {
  if (typeof client.search === "function") {
    const original = client.search.bind(client);
    client.search = async (collectionName: string, params: any) =>
      traceVectorOp<QdrantSearchResult | Array<{ score?: number }>>(
        ctx,
        "qdrant",
        () => original(collectionName, params),
        () => ({
          operation: "query",
          collection: collectionName ?? null,
          top_k: params?.limit ?? null,
          filter: params?.filter ?? null,
        }),
        (result) => {
          const points = Array.isArray(result) ? result : result?.result ?? [];
          return {
            result_count: Array.isArray(points) ? points.length : null,
            similarity_scores: Array.isArray(points)
              ? points.map((point: any) => point?.score).filter((score: any) => typeof score === "number")
              : null,
          };
        },
      );
  }

  if (typeof client.upsert === "function") {
    const original = client.upsert.bind(client);
    client.upsert = async (collectionName: string, params: any) =>
      traceVectorOp(
        ctx,
        "qdrant",
        () => original(collectionName, params),
        () => ({
          operation: "upsert",
          collection: collectionName ?? null,
        }),
        () => {
          const points = params?.points ?? [];
          return {
            result_count: Array.isArray(points) ? points.length : null,
          };
        },
      );
  }

  if (typeof client.delete === "function") {
    const original = client.delete.bind(client);
    client.delete = async (collectionName: string, params: any) =>
      traceVectorOp(
        ctx,
        "qdrant",
        () => original(collectionName, params),
        () => ({
          operation: "delete",
          collection: collectionName ?? null,
        }),
      );
  }

  return client;
}
