import { InstrumentationContext, PgVectorClientLike } from "./types.js";
import { emitVectorOpEvent, extractNumericField } from "./shared.js";

interface PgVectorResult {
  rows?: Array<Record<string, unknown>>;
}

function isPgVectorQuery(sql: string): boolean {
  return /<->|<=>|<#>|vector/i.test(sql);
}

function classifyPgOperation(sql: string): "query" | "upsert" | "delete" {
  const normalized = sql.trim().toUpperCase();
  if (normalized.startsWith("INSERT")) return "upsert";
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

function isSubmittable(arg: unknown): boolean {
  return arg !== null && typeof arg === "object" && typeof (arg as { submit?: unknown }).submit === "function";
}

function emitPgVectorEvent(
  ctx: InstrumentationContext,
  sql: string,
  result: PgVectorResult | undefined,
  latencyMs: number,
): void {
  const rows = result?.rows ?? [];
  emitVectorOpEvent(ctx, "pgvector", {
    operation: classifyPgOperation(sql),
    collection: extractTableName(sql),
    result_count: Array.isArray(rows) ? rows.length : null,
    similarity_scores: extractScores(sql, rows),
    latency_ms: latencyMs,
  });
}

export function instrumentPgVectorClient<T extends PgVectorClientLike>(
  client: T,
  ctx: InstrumentationContext,
): T {
  const original = client.query.bind(client) as (...args: any[]) => any;
  (client as any).query = (...args: any[]) => {
    const first = args[0];
    if (isSubmittable(first)) {
      return original(...args);
    }

    const sql = typeof first === "string" ? first : first?.text ?? "";
    if (!isPgVectorQuery(sql)) {
      return original(...args);
    }

    const lastArg = args.length > 1 ? args[args.length - 1] : undefined;
    if (typeof lastArg === "function") {
      const start = performance.now();
      const wrappedCallback = (...cbArgs: any[]) => {
        const [err, result] = cbArgs;
        if (!err) {
          emitPgVectorEvent(ctx, sql, result as PgVectorResult | undefined, performance.now() - start);
        }
        return lastArg(...cbArgs);
      };
      return original(...args.slice(0, -1), wrappedCallback);
    }

    const start = performance.now();
    const ret = original(...args);
    if (ret && typeof ret.then === "function") {
      return ret.then((result: PgVectorResult) => {
        emitPgVectorEvent(ctx, sql, result, performance.now() - start);
        return result;
      });
    }
    return ret;
  };
  return client;
}
