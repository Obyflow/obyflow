import { newSpanId } from "@obyflow/core";
import { EmbeddingDetails, EmbeddingProvider, InstrumentationContext, VectorDbProvider, VectorOpDetails } from "./types.js";

export function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message || err.name;
  }
  return String(err);
}

export function emitVectorOpEvent(
  ctx: InstrumentationContext,
  provider: VectorDbProvider,
  details: VectorOpDetails,
): void {
  const attributes: Record<string, unknown> = {
    operation: details.operation,
    db_provider: provider,
    collection: details.collection ?? null,
    top_k: details.top_k ?? null,
    filter: details.filter ?? null,
    result_count: details.result_count ?? null,
    similarity_scores: details.similarity_scores ?? null,
    latency_ms: details.latency_ms ?? null,
  };
  if (details.error_message !== undefined) {
    attributes.error_message = details.error_message;
  }
  ctx.emit({
    type: "vector_op",
    trace_id: ctx.getTraceId ? ctx.getTraceId() : null,
    span_id: newSpanId(),
    parent_span_id: ctx.getSpanId ? ctx.getSpanId() : null,
    request_id: ctx.getRequestId ? ctx.getRequestId() : null,
    service: ctx.service,
    host: null,
    container: null,
    deployment_id: ctx.deploymentId ?? null,
    duration_ms: details.latency_ms ?? null,
    severity: details.severity ?? null,
    attributes,
  });
}

// A call can fail because its own top_k or filter is invalid. Drop such a field, so that
// event validation does not reject the whole event and the failure is still recorded.
function dropInvalidRequestFields(details: VectorOpDetails): VectorOpDetails {
  const { top_k, filter } = details;
  return {
    ...details,
    top_k: Number.isSafeInteger(top_k) && (top_k as number) > 0 ? top_k : null,
    filter:
      typeof filter === "string" || (filter && typeof filter === "object" && !Array.isArray(filter))
        ? filter
        : null,
  };
}

export async function traceVectorOp<T>(
  ctx: InstrumentationContext,
  provider: VectorDbProvider,
  fn: () => Promise<T>,
  buildBase: () => VectorOpDetails,
  buildSuccess?: (result: T) => Partial<VectorOpDetails>,
  shouldEmit?: () => boolean,
): Promise<T> {
  const startedAt = Date.now();
  let result!: T;
  let error: unknown;
  let failed = false;
  try {
    result = await fn();
    return result;
  } catch (err) {
    error = err;
    failed = true;
    throw err;
  } finally {
    if (!shouldEmit || shouldEmit()) {
      const latencyMs = Date.now() - startedAt;
      if (failed) {
        try {
          emitVectorOpEvent(ctx, provider, {
            ...dropInvalidRequestFields(buildBase()),
            latency_ms: latencyMs,
            severity: "error",
            error_message: formatErrorMessage(error),
          });
        } catch {
          // Never mask the original application error if telemetry emission fails.
        }
      } else {
        emitVectorOpEvent(ctx, provider, {
          ...buildBase(),
          ...(buildSuccess ? buildSuccess(result) : {}),
          latency_ms: latencyMs,
        });
      }
    }
  }
}

export function emitEmbeddingEvent(
  ctx: InstrumentationContext,
  provider: EmbeddingProvider,
  details: EmbeddingDetails,
): void {
  ctx.emit({
    type: "embedding",
    trace_id: ctx.getTraceId ? ctx.getTraceId() : null,
    span_id: newSpanId(),
    parent_span_id: ctx.getSpanId ? ctx.getSpanId() : null,
    request_id: ctx.getRequestId ? ctx.getRequestId() : null,
    service: ctx.service,
    host: null,
    container: null,
    deployment_id: ctx.deploymentId ?? null,
    duration_ms: details.latency_ms ?? null,
    severity: null,
    attributes: {
      model: details.model,
      input_tokens: details.input_tokens ?? null,
      dimensions: details.dimensions ?? null,
      provider,
      latency_ms: details.latency_ms ?? null,
      batch_size: details.batch_size ?? null,
    },
  });
}

export async function timeAsync<T>(fn: () => Promise<T>): Promise<{ result: T; latencyMs: number }> {
  const startedAt = Date.now();
  const result = await fn();
  return { result, latencyMs: Date.now() - startedAt };
}

export function extractNumericField(rows: Array<Record<string, unknown>>, keys: string[]): number[] | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const firstRow = rows[0];
  const matchedKey = Object.keys(firstRow).find((key) => keys.includes(key.toLowerCase()));
  if (!matchedKey) return null;
  const values = rows
    .map((row) => row[matchedKey])
    .filter((value): value is number => typeof value === "number");
  return values.length > 0 ? values : null;
}
