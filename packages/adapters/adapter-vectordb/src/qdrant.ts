import { InstrumentationContext, QdrantClientLike } from "./types.js";
import { emitVectorOpEvent, timeAsync } from "./shared.js";

interface QdrantSearchResult {
  points?: Array<{ score?: number }>;
  result?: Array<{ score?: number }> | { points?: Array<{ score?: number }> };
}

function extractQdrantPoints(
  result: QdrantSearchResult | Array<{ score?: number }> | null | undefined,
): Array<{ score?: number }> | null {
  if (Array.isArray(result)) {
    return result;
  }
  if (!result || typeof result !== "object") {
    return null;
  }
  if (Array.isArray(result.points)) {
    return result.points;
  }
  if (Array.isArray(result.result)) {
    return result.result;
  }
  if (result.result && typeof result.result === "object" && Array.isArray(result.result.points)) {
    return result.result.points;
  }
  return null;
}

function emitQdrantQueryEvent(
  ctx: InstrumentationContext,
  collectionName: string,
  params: any,
  result: QdrantSearchResult | Array<{ score?: number }>,
  latencyMs: number,
): void {
  const points = extractQdrantPoints(result);
  const scores = Array.isArray(points)
    ? points.map((point: any) => point?.score).filter((score: any) => typeof score === "number")
    : null;
  emitVectorOpEvent(ctx, "qdrant", {
    operation: "query",
    collection: collectionName ?? null,
    top_k: params?.limit ?? null,
    filter: params?.filter ?? null,
    result_count: Array.isArray(points) ? points.length : null,
    similarity_scores: scores && scores.length > 0 ? scores : null,
    latency_ms: latencyMs,
  });
}

export function instrumentQdrantClient<T extends QdrantClientLike>(
  client: T,
  ctx: InstrumentationContext,
): T {
  if (typeof client.query === "function") {
    const original = client.query.bind(client);
    client.query = async (collectionName: string, params: any) => {
      const { result, latencyMs } = await timeAsync<QdrantSearchResult | Array<{ score?: number }>>(() =>
        original(collectionName, params),
      );
      emitQdrantQueryEvent(ctx, collectionName, params, result, latencyMs);
      return result;
    };
  }

  if (typeof client.search === "function") {
    const original = client.search.bind(client);
    client.search = async (collectionName: string, params: any) => {
      const { result, latencyMs } = await timeAsync<QdrantSearchResult | Array<{ score?: number }>>(() =>
        original(collectionName, params),
      );
      emitQdrantQueryEvent(ctx, collectionName, params, result, latencyMs);
      return result;
    };
  }

  if (typeof client.upsert === "function") {
    const original = client.upsert.bind(client);
    client.upsert = async (collectionName: string, params: any) => {
      const { result, latencyMs } = await timeAsync(() => original(collectionName, params));
      const points = params?.points ?? [];
      emitVectorOpEvent(ctx, "qdrant", {
        operation: "upsert",
        collection: collectionName ?? null,
        result_count: Array.isArray(points) ? points.length : null,
        latency_ms: latencyMs,
      });
      return result;
    };
  }

  if (typeof client.delete === "function") {
    const original = client.delete.bind(client);
    client.delete = async (collectionName: string, params: any) => {
      const { result, latencyMs } = await timeAsync(() => original(collectionName, params));
      emitVectorOpEvent(ctx, "qdrant", {
        operation: "delete",
        collection: collectionName ?? null,
        latency_ms: latencyMs,
      });
      return result;
    };
  }

  return client;
}
