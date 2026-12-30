import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import type { SqliteStore } from "@obyflow/core";
import type { Event } from "@obyflow/core";
import { formatTraceparent, newSpanId } from "@obyflow/core";
import { getActiveTraceContext } from "../context.js";
import { resolveResourceAttributes, ResourceAttributesInput } from "../resource-attributes.js";

export interface OutboundHttpInstrumentationOptions {
  service: string;
  store: SqliteStore;
  deploymentId?: string | null;
  resourceAttributes?: ResourceAttributesInput;
}

let patched = false;
let activeOptions: OutboundHttpInstrumentationOptions | null = null;
const originalHttpRequest = http.request;
const originalHttpsRequest = https.request;
const originalHttpGet = http.get;
const originalHttpsGet = https.get;
let originalFetch: typeof fetch | null = null;

function emitOutboundEvent(
  method: string,
  url: string,
  statusCode: number | null,
  durationMs: number,
  error: Error | null,
  traceId: string | null,
  requestId: string | null,
  spanId: string,
  parentSpanId: string | null,
): void {
  const options = activeOptions;
  if (!options) return;

  const severity =
    error !== null
      ? "error"
      : statusCode !== null && statusCode >= 500
        ? "error"
        : statusCode !== null && statusCode >= 400
          ? "warn"
          : "info";

  try {
    const event: Event = {
      id: randomUUID(),
      type: "trace",
      trace_id: traceId,
      span_id: spanId,
      parent_span_id: parentSpanId,
      request_id: requestId,
      service: options.service,
      host: null,
      container: null,
      deployment_id: options.deploymentId ?? null,
      timestamp: new Date().toISOString(),
      duration_ms: durationMs,
      attributes: {
        method,
        url,
        status_code: statusCode,
        direction: "outbound",
        error: error ? error.message : null,
      },
      resource_attributes: resolveResourceAttributes(options.resourceAttributes),
      severity,
    };
    options.store.insert(event);
  } catch (err) {
    options.store.recordTelemetryFailure({
      operation: "outbound_http.trace_event",
      service: options.service,
      reason: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Add trace headers without mutating the caller's options or raw header list. */
function withTraceHeaders(args: unknown[], headers: Record<string, string>): unknown[] {
  const first = args[0];
  const hasUrl =
    typeof first === "string" ||
    first instanceof URL ||
    Boolean(
      first && typeof first === "object" && "href" in first && "protocol" in first &&
      !("auth" in first) && !("path" in first),
    );
  const optionsIndex = hasUrl ? 1 : 0;
  const input = args[optionsIndex];
  if (input !== undefined && input !== null && typeof input !== "function" && typeof input !== "object") {
    return args; // Let Node handle invalid overloads.
  }
  if (!hasUrl && (input === null || typeof input !== "object")) return args;

  const options = (input && typeof input === "object" ? input : {}) as http.RequestOptions;
  const originalHeaders = options.headers;
  if (originalHeaders != null && typeof originalHeaders !== "object") return args;
  let mergedHeaders: http.RequestOptions["headers"];

  if (Array.isArray(originalHeaders)) {
    const flatHeaders: unknown[] = [];
    if (Array.isArray(originalHeaders[0])) {
      for (const pair of originalHeaders) {
        if (!Array.isArray(pair) || pair.length !== 2) return args;
        flatHeaders.push(pair[0], pair[1]);
      }
    } else {
      flatHeaders.push(...originalHeaders);
    }
    if (flatHeaders.length % 2 !== 0) return args;
    const rawHeaders: string[] = [];
    for (let i = 0; i < flatHeaders.length; i += 2) {
      const name = flatHeaders[i];
      if (typeof name !== "string") return args;
      if (!Object.hasOwn(headers, name.toLowerCase())) {
        rawHeaders.push(name, flatHeaders[i + 1] as string);
      }
    }
    for (const [name, value] of Object.entries(headers)) rawHeaders.push(name, value);
    mergedHeaders = rawHeaders;
  } else {
    mergedHeaders = Object.fromEntries(
      Object.entries(originalHeaders ?? {}).filter(([name]) => !Object.hasOwn(headers, name.toLowerCase())),
    );
    Object.assign(mergedHeaders, headers);
  }

  const patchedOptions = { ...options, headers: mergedHeaders };
  if (!hasUrl) return [patchedOptions, ...args.slice(1)];
  if (typeof input === "function") return [first, patchedOptions, ...args.slice(1)];
  return [first, patchedOptions, ...args.slice(2)];
}

function wrapRequestFn(
  original: typeof http.request,
): typeof http.request {
  return function patchedRequest(this: unknown, ...args: unknown[]): http.ClientRequest {
    const request = original as (...a: unknown[]) => http.ClientRequest;
    const context = getActiveTraceContext();
    if (!context) {
      return request.apply(this, args);
    }

    const spanId = newSpanId();
    const parentSpanId = context.spanId ?? null;
    const traceId = context.traceId;
    const requestId = context.requestId;

    const headers: Record<string, string> = {
      "x-obyflow-trace-id": traceId,
      "x-obyflow-parent-span-id": spanId,
    };
    const traceparent = formatTraceparent(traceId, spanId);
    if (traceparent) headers.traceparent = traceparent;

    // Node can serialize the headers during request construction (e.g. Expect
    // or raw header arrays). Inject before creating the request, not afterward.
    let requestArgs = args;
    try {
      for (const [name, value] of Object.entries(headers)) http.validateHeaderValue(name, value);
      requestArgs = withTraceHeaders(args, headers);
    } catch {
      // A bad tracing header must not break the application's request.
    }
    const req = request.apply(this, requestArgs);

    const startedAt = Date.now();
    let method = "GET";
    let url = "";
    try {
      method = (req.method as string) ?? "GET";
      const protocol = req.protocol ?? "http:";
      // Raw headers do not populate getHeader("host"); preserve the URL port.
      const first = args[0];
      const requestedUrl = typeof first === "string"
        ? new URL(first)
        : first && typeof first === "object" && "href" in first
          ? new URL(String(first.href))
          : null;
      const requestOptions = (requestedUrl ? args[1] : first) as http.RequestOptions | undefined;
      const fallbackHost = requestOptions?.hostname ?? requestOptions?.host ?? req.host ?? "";
      const fallbackPort = requestOptions?.port;
      const host = req.getHeader("host") ??
        (requestedUrl ? requestedUrl.host : fallbackPort ? `${fallbackHost}:${fallbackPort}` : fallbackHost);
      url = `${protocol}//${host}${req.path ?? ""}`;
    } catch {
      url = "";
    }

    const recordOutcome = (statusCode: number | null, error: Error | null): void => {
      emitOutboundEvent(
        method,
        url,
        statusCode,
        Date.now() - startedAt,
        error,
        traceId,
        requestId,
        spanId,
        parentSpanId,
      );
    };

    // Wrap emit instead of adding listeners. Node discards an unread response only when nothing
    // listens for "response", and raises an error only when nothing listens for "error".
    const originalEmit = req.emit;
    req.emit = function patchedEmit(
      this: http.ClientRequest,
      eventName: string | symbol,
      ...eventArgs: unknown[]
    ): boolean {
      if (eventName === "response") {
        recordOutcome((eventArgs[0] as http.IncomingMessage).statusCode ?? null, null);
      } else if (eventName === "error") {
        recordOutcome(null, eventArgs[0] as Error);
      }
      return Reflect.apply(originalEmit, this, [eventName, ...eventArgs]) as boolean;
    };

    return req;
  } as typeof http.request;
}

function wrapFetch(original: typeof fetch): typeof fetch {
  return async function patchedFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const context = getActiveTraceContext();
    if (!context) {
      return original(input, init);
    }

    const spanId = newSpanId();
    const parentSpanId = context.spanId ?? null;
    const traceId = context.traceId;
    const requestId = context.requestId;

    const method = init?.method ?? "GET";
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const startedAt = Date.now();

    const headers = new Headers(init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined));
    headers.set("x-obyflow-trace-id", context.traceId);
    headers.set("x-obyflow-parent-span-id", spanId);
    const traceparent = formatTraceparent(context.traceId, spanId);
    if (traceparent) headers.set("traceparent", traceparent);

    try {
      const response = await original(input, { ...init, headers });
      const durationMs = Date.now() - startedAt;
      emitOutboundEvent(
        method,
        url,
        response.status,
        durationMs,
        null,
        traceId,
        requestId,
        spanId,
        parentSpanId,
      );
      return response;
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      emitOutboundEvent(
        method,
        url,
        null,
        durationMs,
        err instanceof Error ? err : new Error(String(err)),
        traceId,
        requestId,
        spanId,
        parentSpanId,
      );
      throw err;
    }
  };
}

export function instrumentOutboundHttp(options: OutboundHttpInstrumentationOptions): void {
  if (!options || !options.store || typeof options.store.insert !== "function") {
    throw new TypeError("instrumentOutboundHttp() requires an options object with a valid store");
  }

  activeOptions = options;

  if (patched) return;
  patched = true;

  http.request = wrapRequestFn(originalHttpRequest);
  https.request = wrapRequestFn(originalHttpsRequest);
  // get() uses Node's internal request function, bypassing the exported one.
  http.get = wrapRequestFn(originalHttpGet);
  https.get = wrapRequestFn(originalHttpsGet);
  syncBuiltinESMExports();

  if (typeof globalThis.fetch === "function") {
    originalFetch = globalThis.fetch;
    globalThis.fetch = wrapFetch(originalFetch);
  }
}

export function _resetOutboundHttpInstrumentationForTests(): void {
  http.request = originalHttpRequest;
  https.request = originalHttpsRequest;
  http.get = originalHttpGet;
  https.get = originalHttpsGet;
  syncBuiltinESMExports();
  if (originalFetch) {
    globalThis.fetch = originalFetch;
    originalFetch = null;
  }
  patched = false;
  activeOptions = null;
}
