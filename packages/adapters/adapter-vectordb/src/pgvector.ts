import { InstrumentationContext, PgVectorClientLike } from "./types.js";

interface PgVectorResult {
  rows?: Array<Record<string, unknown>>;
}
import { emitVectorOpEvent, extractNumericField, timeAsync } from "./shared.js";

const PGVECTOR_QUERY_PATTERN =
  /<->|<=>|<#>|<\+>|<~>|<%>|::\s*(?:"?\w+"?\s*\.\s*)?"?(?:vector|halfvec|sparsevec)\b|\bCAST\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*?\bAS\s+(?:"?\w+"?\s*\.\s*)?"?(?:vector|halfvec|sparsevec)\b|\b(?:l2_distance|l1_distance|cosine_distance|inner_product|hamming_distance|jaccard_distance)\s*\(/i;

function isPgVectorQuery(sql: string): boolean {
  return PGVECTOR_QUERY_PATTERN.test(sql);
}

function classifyPgOperation(sql: string): "query" | "upsert" | "delete" {
  const normalized = sql.trim().toUpperCase();
  if (normalized.startsWith("INSERT") || normalized.startsWith("UPDATE")) return "upsert";
  if (normalized.startsWith("DELETE")) return "delete";
  return "query";
}

function extractTableName(sql: string): string | null {
  const match = sql.match(/(?:FROM|INTO|UPDATE)\s+([a-zA-Z0-9_."]+)/i);
  return match ? match[1] : null;
}

// Map distances to a higher-is-better score for retrieval diagnosis, like the other adapters.
// <#> returns the negative inner product, so its sign is turned instead.
function extractScores(sql: string, rows: Array<Record<string, unknown>>): number[] | null {
  const similarities = extractNumericField(rows, ["similarity", "score"]);
  if (similarities) return similarities;
  const distances = extractNumericField(rows, ["distance"]);
  if (!distances) return null;
  const scores = sql.includes("<#>")
    ? distances.filter(Number.isFinite).map((distance) => 0 - distance)
    : distances
        .filter((distance) => Number.isFinite(distance) && 1 + distance > 0)
        .map((distance) => 1 / (1 + distance));
  return scores.length > 0 ? scores : null;
}

export function instrumentPgVectorClient<T extends PgVectorClientLike>(
  client: T,
  ctx: InstrumentationContext,
): T {
  const original = client.query.bind(client);
  (client as any).query = async (text: any, params?: any) => {
    const sql = typeof text === "string" ? text : text?.text ?? "";
    const { result, latencyMs } = await timeAsync<PgVectorResult>(() => original(text, params));
    if (!isPgVectorQuery(sql)) return result;
    const rows = result?.rows ?? [];
    emitVectorOpEvent(ctx, "pgvector", {
      operation: classifyPgOperation(sql),
      collection: extractTableName(sql),
      result_count: Array.isArray(rows) ? rows.length : null,
      similarity_scores: extractScores(sql, rows),
      latency_ms: latencyMs,
    });
    return result;
  };
  return client;
}
