import { randomBytes } from "node:crypto";

export interface InboundTraceHeaders {
  traceId: string;
  parentSpanId: string | null;
}

export type HeaderValue = string | string[] | undefined | null;

function normalizeHeaderValue(value: HeaderValue): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

function normalizeHeaders(
  headers: Record<string, HeaderValue>,
): Record<string, HeaderValue> {
  const normalized: Record<string, HeaderValue> = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

export function extractInboundTraceHeaders(
  headers: Record<string, HeaderValue>,
  generateId: () => string,
): InboundTraceHeaders {
  const normalized = normalizeHeaders(headers);
  const fromTraceparent = parseTraceparent(
    normalizeHeaderValue(normalized["traceparent"]),
  );
  if (fromTraceparent) return fromTraceparent;
  const traceId =
    usableId(normalizeHeaderValue(normalized["x-obyflow-trace-id"])) ?? generateId();
  const parentSpanId = usableId(
    normalizeHeaderValue(normalized["x-obyflow-parent-span-id"]),
  );
  return { traceId, parentSpanId };
}

const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}(-.*)?$/;

function usableId(value: string | null): string | null {
  return value && value.trim() && !/^[0-]+$/.test(value) ? value : null;
}

function parseTraceparent(value: string | null): InboundTraceHeaders | null {
  const match = value?.trim().match(TRACEPARENT_PATTERN);
  if (!match) return null;
  const [, version, traceId, parentSpanId, extra] = match;
  if (version === "ff" || (version === "00" && extra !== undefined)) return null;
  if (!isTraceId(traceId) || !isSpanId(parentSpanId)) return null;
  return { traceId, parentSpanId };
}

export function isTraceId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value) && /[1-9a-f]/.test(value);
}

export function isSpanId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{16}$/.test(value) && /[1-9a-f]/.test(value);
}

export function newTraceId(): string {
  return randomBytes(16).toString("hex");
}

export function newSpanId(): string {
  return randomBytes(8).toString("hex");
}

export function formatTraceparent(traceId: string, spanId: string): string | null {
  return isTraceId(traceId) && isSpanId(spanId) ? `00-${traceId}-${spanId}-01` : null;
}
