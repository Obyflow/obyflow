import { ChromaCollectionLike, InstrumentationContext } from "./types.js";
import { traceVectorOp } from "./shared.js";

interface ChromaQueryResult {
  ids?: string[][];
  distances?: number[][];
}

export function instrumentChromaCollection<T extends ChromaCollectionLike>(
  collection: T,
  ctx: InstrumentationContext,
  collectionName: string | null = null,
): T {
  if (typeof collection.query === "function") {
    const original = collection.query.bind(collection);
    collection.query = async (params: any) =>
      traceVectorOp<ChromaQueryResult>(
        ctx,
        "chroma",
        () => original(params),
        () => ({
          operation: "query",
          collection: collectionName ?? collection?.name ?? null,
          top_k: params?.nResults ?? null,
          filter: params?.where ?? null,
        }),
        (result) => {
          const ids = result?.ids?.[0] ?? [];
          const distances = result?.distances?.[0] ?? [];
          return {
            result_count: Array.isArray(ids) ? ids.length : null,
            // Map Chroma distances to a monotonic higher-is-better score for retrieval diagnosis.
            // This is not true cosine similarity; with Chroma's default squared L2 distance,
            // a score of 0.5 corresponds to a distance of 1.
            similarity_scores: Array.isArray(distances)
              ? distances
                  .filter((distance: any) => typeof distance === "number")
                  .map((distance: number) => 1 / (1 + distance))
              : null,
          };
        },
      );
  }

  if (typeof collection.add === "function") {
    const original = collection.add.bind(collection);
    collection.add = async (params: any) =>
      traceVectorOp(
        ctx,
        "chroma",
        () => original(params),
        () => ({
          operation: "upsert",
          collection: collectionName ?? collection?.name ?? null,
        }),
        () => {
          const ids = params?.ids ?? [];
          return {
            result_count: Array.isArray(ids) ? ids.length : null,
          };
        },
      );
  }

  if (typeof collection.delete === "function") {
    const original = collection.delete.bind(collection);
    collection.delete = async (params: any) =>
      traceVectorOp(
        ctx,
        "chroma",
        () => original(params),
        () => ({
          operation: "delete",
          collection: collectionName ?? collection?.name ?? null,
        }),
      );
  }
  return collection;
}