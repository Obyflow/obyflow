import { InstrumentationContext, MilvusClientLike } from "./types.js";
import { traceVectorOp } from "./shared.js";

interface MilvusSearchResult {
  results?: Array<{ score?: number }>;
}

export function instrumentMilvusClient<T extends MilvusClientLike>(
  client: T,
  ctx: InstrumentationContext,
): T {
  if (typeof client.search === "function") {
    const original = client.search.bind(client);
    client.search = async (params: any) =>
      traceVectorOp<MilvusSearchResult>(
        ctx,
        "milvus",
        () => original(params),
        () => ({
          operation: "query",
          collection: params?.collection_name ?? null,
          top_k: params?.limit ?? params?.topk ?? null,
          filter: params?.filter ?? null,
        }),
        (result) => {
          const hits = result?.results ?? [];
          return {
            result_count: Array.isArray(hits) ? hits.length : null,
            similarity_scores: Array.isArray(hits)
              ? hits.map((hit: any) => hit?.score).filter((score: any) => typeof score === "number")
              : null,
          };
        },
      );
  }

  if (typeof client.insert === "function") {
    const original = client.insert.bind(client);
    client.insert = async (params: any) =>
      traceVectorOp(
        ctx,
        "milvus",
        () => original(params),
        () => ({
          operation: "upsert",
          collection: params?.collection_name ?? null,
        }),
        () => {
          const rows = params?.fields_data ?? params?.data ?? [];
          return {
            result_count: Array.isArray(rows) ? rows.length : null,
          };
        },
      );
  }

  if (typeof client.delete === "function") {
    const original = client.delete.bind(client);
    client.delete = async (params: any) =>
      traceVectorOp(
        ctx,
        "milvus",
        () => original(params),
        () => ({
          operation: "delete",
          collection: params?.collection_name ?? null,
        }),
      );
  }

  return client;
}
