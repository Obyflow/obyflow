import { InstrumentationContext, WeaviateClientLike } from "./types.js";
import { emitVectorOpEvent, timeAsync } from "./shared.js";

interface WeaviateQueryResult {
  data?: { Get?: Record<string, unknown[]> };
  objects?: unknown[];
}

function extractWeaviateSimilarityScore(item: unknown): number | null {
  if (!item || typeof item !== "object") return null;
  const additional = (item as { _additional?: Record<string, unknown> })._additional;
  if (!additional || typeof additional !== "object") return null;
  const certainty = additional.certainty;
  if (typeof certainty === "number" && Number.isFinite(certainty)) {
    return certainty;
  }
  const distance = additional.distance;
  if (typeof distance === "number" && Number.isFinite(distance) && 1 + distance > 0) {
    return 1 / (1 + distance);
  }
  return null;
}

export function instrumentWeaviateClient<T extends WeaviateClientLike>(
  client: T,
  ctx: InstrumentationContext,
): T {
  if (typeof client.query === "function") {
    const original = client.query.bind(client);
    client.query = async (params: any) => {
      const { result, latencyMs } = await timeAsync<WeaviateQueryResult>(() => original(params));
      const items = result?.data?.Get
        ? Object.values(result.data.Get).flat()
        : result?.objects ?? [];
      emitVectorOpEvent(ctx, "weaviate", {
        operation: "query",
        collection: params?.className ?? null,
        top_k: params?.limit ?? null,
        filter: params?.where ?? null,
        result_count: Array.isArray(items) ? items.length : null,
        similarity_scores: Array.isArray(items)
          ? items
              .map((item: unknown) => extractWeaviateSimilarityScore(item))
              .filter((score): score is number => score !== null)
          : null,
        latency_ms: latencyMs,
      });
      return result;
    };
  }

  if (typeof client.upsert === "function") {
    const original = client.upsert.bind(client);
    client.upsert = async (params: any) => {
      const { result, latencyMs } = await timeAsync(() => original(params));
      const objects = params?.objects ?? [];
      emitVectorOpEvent(ctx, "weaviate", {
        operation: "upsert",
        collection: params?.className ?? null,
        result_count: Array.isArray(objects) ? objects.length : null,
        latency_ms: latencyMs,
      });
      return result;
    };
  }

  if (typeof client.delete === "function") {
    const original = client.delete.bind(client);
    client.delete = async (params: any) => {
      const { result, latencyMs } = await timeAsync(() => original(params));
      emitVectorOpEvent(ctx, "weaviate", {
        operation: "delete",
        collection: params?.className ?? null,
        latency_ms: latencyMs,
      });
      return result;
    };
  }

  return client;
}
