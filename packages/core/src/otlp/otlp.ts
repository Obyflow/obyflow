import { Event } from "../event-model/event.schema.js";
import { isSpanId, isTraceId } from "../http/trace-headers.js";

export interface OtlpAnyValue {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: string | number;
  doubleValue?: number;
  arrayValue?: { values?: OtlpAnyValue[] };
  kvlistValue?: { values?: OtlpKeyValue[] };
  bytesValue?: string;
}

export interface OtlpKeyValue {
  key: string;
  value?: OtlpAnyValue;
}

export interface OtlpDecodeResult {
  candidates: unknown[];
  rejected: number;
}

type Json = Record<string, any>;

function toAnyValue(value: unknown): OtlpAnyValue {
  if (value === null || value === undefined) return {};
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(toAnyValue) } };
  return { kvlistValue: { values: toKeyValues(value as Json) } };
}

function toKeyValues(record: Json): OtlpKeyValue[] {
  return Object.entries(record)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ({ key, value: toAnyValue(value) }));
}

function fromAnyValue(value: OtlpAnyValue | undefined): unknown {
  if (!value) return null;
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.boolValue !== undefined) return value.boolValue;
  if (value.intValue !== undefined) return Number(value.intValue);
  if (value.doubleValue !== undefined) return Number(value.doubleValue);
  if (value.arrayValue) return (value.arrayValue.values ?? []).map(fromAnyValue);
  if (value.kvlistValue) return fromKeyValues(value.kvlistValue.values);
  if (value.bytesValue !== undefined) return value.bytesValue;
  return null;
}

function fromKeyValues(values: unknown): Json {
  if (!Array.isArray(values)) return {};
  return Object.fromEntries(
    values
      .filter((kv): kv is OtlpKeyValue => typeof kv?.key === "string")
      .map((kv) => [kv.key, fromAnyValue(kv.value)]),
  );
}

function toUnixNano(timestamp: string, offsetMs = 0): string {
  const nanos = BigInt(Date.parse(timestamp)) * 1_000_000n;
  return String(nanos + BigInt(Math.round(offsetMs * 1_000_000)));
}

function envelope(event: Event): OtlpKeyValue[] {
  return toKeyValues({
    "obyflow.event.id": event.id,
    "obyflow.event.type": event.type,
    "obyflow.trace_id": event.trace_id,
    "obyflow.span_id": event.span_id ?? null,
    "obyflow.parent_span_id": event.parent_span_id ?? null,
    "obyflow.request_id": event.request_id,
    "obyflow.host": event.host,
    "obyflow.container": event.container,
    "obyflow.deployment_id": event.deployment_id,
    "obyflow.timestamp": event.timestamp,
    "obyflow.duration_ms": event.duration_ms,
    "obyflow.severity": event.severity,
    "obyflow.attributes": event.attributes,
    "obyflow.resource_attributes": event.resource_attributes ?? null,
  });
}

function semanticAttributes(event: Event): OtlpKeyValue[] {
  const attrs = event.attributes;
  const aliases: Json = {};
  if (event.type === "llm_call" || event.type === "embedding") {
    aliases["gen_ai.system"] = attrs["provider"];
    aliases["gen_ai.request.model"] = attrs["model"];
    aliases["gen_ai.usage.input_tokens"] = attrs["prompt_tokens"] ?? attrs["input_tokens"];
    aliases["gen_ai.usage.output_tokens"] = attrs["completion_tokens"];
  } else if (event.type === "vector_op") {
    aliases["db.system.name"] = attrs["db_provider"];
    aliases["db.operation.name"] = attrs["operation"];
  } else if (event.type === "trace") {
    aliases["http.request.method"] = attrs["method"];
    aliases["url.full"] = attrs["url"];
    aliases["http.response.status_code"] = attrs["status_code"];
  }
  return toKeyValues(Object.fromEntries(Object.entries(aliases).filter(([, v]) => v != null)));
}

function groupByService(events: Event[]): Array<[string, Event[]]> {
  const byService = new Map<string, Event[]>();
  for (const event of events) {
    const list = byService.get(event.service) ?? [];
    list.push(event);
    byService.set(event.service, list);
  }
  return Array.from(byService.entries());
}

function resource(service: string) {
  return { attributes: toKeyValues({ "service.name": service }) };
}

function isFailure(event: Event): boolean {
  return event.severity === "error" || event.severity === "critical";
}

export function eventsToTracesRequest(events: Event[]) {
  return {
    resourceSpans: groupByService(events).map(([service, list]) => ({
      resource: resource(service),
      scopeSpans: [
        {
          scope: { name: "obyflow" },
          spans: list.map((event) => ({
            traceId: isTraceId(event.trace_id) ? event.trace_id : undefined,
            spanId: isSpanId(event.span_id) ? event.span_id : undefined,
            parentSpanId: isSpanId(event.parent_span_id) ? event.parent_span_id : undefined,
            name: event.type,
            kind: event.type !== "trace" ? 1 : event.attributes["direction"] === "outbound" ? 3 : 2,
            startTimeUnixNano: toUnixNano(event.timestamp),
            endTimeUnixNano: toUnixNano(event.timestamp, event.duration_ms ?? 0),
            attributes: [...envelope(event), ...semanticAttributes(event)],
            status: { code: isFailure(event) ? 2 : 0 },
          })),
        },
      ],
    })),
  };
}

const SEVERITY_NUMBERS = { debug: 5, info: 9, warn: 13, error: 17, critical: 21 } as const;

export function eventsToLogsRequest(events: Event[]) {
  return {
    resourceLogs: groupByService(events).map(([service, list]) => ({
      resource: resource(service),
      scopeLogs: [
        {
          scope: { name: "obyflow" },
          logRecords: list.map((event) => ({
            timeUnixNano: toUnixNano(event.timestamp),
            severityNumber: event.severity ? SEVERITY_NUMBERS[event.severity] : 0,
            severityText: event.severity ?? undefined,
            body: toAnyValue(event.attributes["message"]),
            traceId: isTraceId(event.trace_id) ? event.trace_id : undefined,
            spanId: isSpanId(event.span_id) ? event.span_id : undefined,
            attributes: envelope(event),
          })),
        },
      ],
    })),
  };
}

function isoFromNanos(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const millis = Number(BigInt(value) / 1_000_000n);
  return millis > 0 ? new Date(millis).toISOString() : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function count(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;
}

function hexId(value: unknown, check: (id: unknown) => boolean): string | null {
  const lower = typeof value === "string" ? value.toLowerCase() : null;
  return lower && check(lower) ? lower : null;
}

function resourceContext(entry: Json) {
  const attributes = fromKeyValues(entry.resource?.attributes);
  const { "service.name": serviceName, ...rest } = attributes;
  return {
    service: str(serviceName) ?? "unknown_service",
    host: str(rest["host.name"]),
    container: str(rest["container.id"]),
    deployment_id: str(rest["deployment.id"]),
    resource_attributes: Object.keys(rest).length > 0 ? rest : null,
  };
}

function fromEnvelope(attributes: Json, context: ReturnType<typeof resourceContext>) {
  const timestamp = str(attributes["obyflow.timestamp"]);
  return {
    id: attributes["obyflow.event.id"],
    type: attributes["obyflow.event.type"],
    trace_id: attributes["obyflow.trace_id"] ?? null,
    span_id: attributes["obyflow.span_id"] ?? null,
    parent_span_id: attributes["obyflow.parent_span_id"] ?? null,
    request_id: attributes["obyflow.request_id"] ?? null,
    service: context.service,
    host: attributes["obyflow.host"] ?? null,
    container: attributes["obyflow.container"] ?? null,
    deployment_id: attributes["obyflow.deployment_id"] ?? null,
    timestamp: timestamp ? new Date(timestamp).toISOString() : null,
    duration_ms: attributes["obyflow.duration_ms"] ?? null,
    severity: attributes["obyflow.severity"] ?? null,
    attributes: attributes["obyflow.attributes"] ?? {},
    resource_attributes: attributes["obyflow.resource_attributes"] ?? null,
  };
}

const VECTOR_PROVIDERS = new Set(["pinecone", "qdrant", "weaviate", "chroma", "milvus", "pgvector"]);

const VECTOR_OPERATIONS: Record<string, string> = {
  query: "query",
  search: "query",
  upsert: "upsert",
  insert: "upsert",
  delete: "delete",
};

function typedAttributes(attrs: Json, kind: unknown): { type: string; attributes: Json } {
  const provider = str(attrs["gen_ai.provider.name"]) ?? str(attrs["gen_ai.system"]);
  const model = str(attrs["gen_ai.response.model"]) ?? str(attrs["gen_ai.request.model"]);
  const inputTokens = count(
    attrs["gen_ai.usage.input_tokens"] ?? attrs["gen_ai.usage.prompt_tokens"],
  );
  if (provider || model) {
    const base = { ...attrs, provider: provider ?? "unknown", model: model ?? "unknown" };
    const operation = attrs["gen_ai.operation.name"];
    if (operation === "embeddings") {
      return { type: "embedding", attributes: { ...base, input_tokens: inputTokens } };
    }
    if (operation === "execute_tool" || operation === "invoke_agent" || operation === "create_agent") {
      return { type: "trace", attributes: attrs };
    }
    const reasons = attrs["gen_ai.response.finish_reasons"];
    return {
      type: "llm_call",
      attributes: {
        ...base,
        prompt_tokens: inputTokens,
        completion_tokens: count(
          attrs["gen_ai.usage.output_tokens"] ?? attrs["gen_ai.usage.completion_tokens"],
        ),
        stop_reason: Array.isArray(reasons) ? str(reasons[0]) : null,
      },
    };
  }

  const dbProvider = str(attrs["db.system.name"]) ?? str(attrs["db.system"]);
  const dbOperation = str(attrs["db.operation.name"]) ?? str(attrs["db.operation"]);
  const vectorOperation = VECTOR_OPERATIONS[dbOperation?.toLowerCase() ?? ""];
  if (dbProvider && VECTOR_PROVIDERS.has(dbProvider) && vectorOperation) {
    return {
      type: "vector_op",
      attributes: {
        ...attrs,
        db_provider: dbProvider,
        operation: vectorOperation,
        collection: str(attrs["db.collection.name"]),
      },
    };
  }

  const method = str(attrs["http.request.method"]) ?? str(attrs["http.method"]);
  if (!method) return { type: "trace", attributes: attrs };
  const outbound = kind === 3 || kind === "SPAN_KIND_CLIENT";
  const url = outbound
    ? (str(attrs["url.full"]) ?? str(attrs["http.url"]))
    : (str(attrs["url.path"]) ?? str(attrs["http.target"]) ?? str(attrs["url.full"]));
  return {
    type: "trace",
    attributes: {
      ...attrs,
      method,
      url,
      status_code: count(attrs["http.response.status_code"] ?? attrs["http.status_code"]),
      ...(str(attrs["http.route"]) ? { route: attrs["http.route"] } : {}),
      ...(outbound ? { direction: "outbound" } : {}),
    },
  };
}

function spanToCandidate(span: Json, context: ReturnType<typeof resourceContext>): unknown {
  const attrs = fromKeyValues(span.attributes);
  if (str(attrs["obyflow.event.type"])) return fromEnvelope(attrs, context);

  const traceId = hexId(span.traceId, isTraceId);
  const spanId = hexId(span.spanId, isSpanId);
  if (!traceId || !spanId) throw new Error("span needs a valid traceId and spanId");

  const start = BigInt(span.startTimeUnixNano);
  const end = BigInt(span.endTimeUnixNano ?? span.startTimeUnixNano);
  const { type, attributes } = typedAttributes(attrs, span.kind);
  const statusCode = attributes["status_code"];
  const failed = span.status?.code === 2 || span.status?.code === "STATUS_CODE_ERROR";

  return {
    id: `otlp-${traceId}-${spanId}`,
    type,
    trace_id: traceId,
    span_id: spanId,
    parent_span_id: hexId(span.parentSpanId, isSpanId),
    request_id: null,
    ...context,
    timestamp: isoFromNanos(span.startTimeUnixNano),
    duration_ms: Math.max(0, Number(end - start) / 1_000_000),
    severity:
      failed || statusCode >= 500 ? "error" : statusCode >= 400 ? "warn" : "info",
    attributes: {
      ...attributes,
      ...(str(span.name) ? { name: span.name } : {}),
      ...(str(span.status?.message) ? { error: span.status.message } : {}),
    },
  };
}

function severityFrom(record: Json): string | null {
  const number = Number(record.severityNumber);
  if (number >= 21) return "critical";
  if (number >= 17) return "error";
  if (number >= 13) return "warn";
  if (number >= 9) return "info";
  if (number >= 1) return "debug";
  const label = str(record.severityText)?.toLowerCase();
  if (!label) return null;
  if (label.startsWith("warn")) return "warn";
  if (label.startsWith("err")) return "error";
  if (label === "fatal" || label === "critical") return "critical";
  if (label === "info") return "info";
  return label === "debug" || label === "trace" ? "debug" : null;
}

function logToCandidate(
  record: Json,
  context: ReturnType<typeof resourceContext>,
  generateId: () => string,
): unknown {
  const attrs = fromKeyValues(record.attributes);
  if (str(attrs["obyflow.event.type"])) return fromEnvelope(attrs, context);

  const { "obyflow.event.id": eventId, ...rest } = attrs;
  const body = fromAnyValue(record.body);
  return {
    id: str(eventId) ?? generateId(),
    type: "log",
    trace_id: hexId(record.traceId, isTraceId),
    span_id: hexId(record.spanId, isSpanId),
    parent_span_id: null,
    request_id: null,
    ...context,
    timestamp:
      isoFromNanos(record.timeUnixNano) ??
      isoFromNanos(record.observedTimeUnixNano) ??
      new Date().toISOString(),
    duration_ms: null,
    severity: severityFrom(record),
    attributes: {
      ...rest,
      message: typeof body === "string" ? body : JSON.stringify(body),
    },
  };
}

function decode(
  body: unknown,
  resourceKey: string,
  scopeKey: string,
  recordKey: string,
  toCandidate: (record: Json, context: ReturnType<typeof resourceContext>) => unknown,
): OtlpDecodeResult {
  const entries = (body as Json | null)?.[resourceKey] ?? [];
  if (typeof body !== "object" || body === null || !Array.isArray(entries)) {
    throw new TypeError(`Expected an object with a ${resourceKey} array`);
  }
  const result: OtlpDecodeResult = { candidates: [], rejected: 0 };
  for (const entry of entries) {
    const context = resourceContext(entry ?? {});
    for (const scope of entry?.[scopeKey] ?? []) {
      for (const record of scope?.[recordKey] ?? []) {
        try {
          result.candidates.push(toCandidate(record, context));
        } catch {
          result.rejected += 1;
        }
      }
    }
  }
  return result;
}

export function decodeTracesRequest(body: unknown): OtlpDecodeResult {
  return decode(body, "resourceSpans", "scopeSpans", "spans", spanToCandidate);
}

export function decodeLogsRequest(body: unknown, generateId: () => string): OtlpDecodeResult {
  return decode(body, "resourceLogs", "scopeLogs", "logRecords", (record, context) =>
    logToCandidate(record, context, generateId),
  );
}
