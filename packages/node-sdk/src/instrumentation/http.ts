import http from "node:http";
import https from "node:https";
import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import type { SqliteStore } from "@obyflow/core";
import type { Event } from "@obyflow/core";
import { extractInboundTraceHeaders, newSpanId, newTraceId } from "@obyflow/core";
import { runWithTraceContext } from "../context.js";
import { resolveResourceAttributes, ResourceAttributesInput } from "../resource-attributes.js";

// Some Node versions omit "close" on responses queued behind another HTTP
// request. One socket listener covers all pending responses without one listener
// per pipelined request, which would otherwise trigger listener warnings.
const pendingBySocket = new WeakMap<Socket, {
  callbacks: Set<() => void>;
  close: () => void;
}>();

function trackPendingResponse(socket: Socket, callback: () => void): () => void {
  let pending = pendingBySocket.get(socket);
  if (!pending) {
    const callbacks = new Set<() => void>();
    const close = () => {
      pendingBySocket.delete(socket);
      for (const onClose of callbacks) onClose();
    };
    pending = { callbacks, close };
    pendingBySocket.set(socket, pending);
    socket.once("close", close);
  }

  const entry = pending;
  entry.callbacks.add(callback);
  return () => {
    entry.callbacks.delete(callback);
    if (entry.callbacks.size === 0 && pendingBySocket.get(socket) === entry) {
      pendingBySocket.delete(socket);
      socket.removeListener("close", entry.close);
    }
  };
}

interface HttpInstrumentationOptions {
  service: string;
  store: SqliteStore;
  deploymentId?: string | null;
  resourceAttributes?: ResourceAttributesInput;
}

let patched = false;
let activeOptions: HttpInstrumentationOptions | null = null;
const originalHttpEmit = http.Server.prototype.emit;
const originalHttpsEmit = https.Server.prototype.emit;

export function instrumentHttp(options: HttpInstrumentationOptions): void {
  if (!options || !options.store || typeof options.store.insert !== "function") {
    throw new TypeError("instrumentHttp() requires an options object with a valid store");
  }

  activeOptions = options;

  if (patched) return;
  patched = true;

  http.Server.prototype.emit = wrapServerEmit(originalHttpEmit);
  https.Server.prototype.emit = wrapServerEmit(originalHttpsEmit);
}

function wrapServerEmit(originalEmit: typeof http.Server.prototype.emit) {
  return function (this: http.Server | https.Server, event: string, ...args: unknown[]) {
    if (event !== "request") {
      return originalEmit.apply(this, [event, ...args] as unknown as Parameters<typeof originalEmit>);
    }

    const req = args[0] as http.IncomingMessage;
    const res = args[1] as http.ServerResponse;

    const { traceId, parentSpanId } = extractInboundTraceHeaders(req.headers, newTraceId);
    const requestId = randomUUID();
    const spanId = newSpanId();
    const startedAt = Date.now();
    const timestamp = new Date(startedAt).toISOString();

    // A response may close without finishing (for example, a client aborting a
    // streaming request). Normal responses emit both events, so record once.
    let recorded = false;
    const record = (aborted: boolean) => {
      if (recorded) return;
      recorded = true;
      untrackResponse();
      const currentOptions = activeOptions;
      if (!currentOptions) return;

      const durationMs = Date.now() - startedAt;
      const statusCode = aborted && !res.headersSent ? null : res.statusCode;
      const traceEvent: Event = {
        id: randomUUID(),
        type: "trace",
        trace_id: traceId,
        span_id: spanId,
        parent_span_id: parentSpanId,
        request_id: requestId,
        service: currentOptions.service,
        host: null,
        container: null,
        deployment_id: currentOptions.deploymentId ?? null,
        timestamp,
        duration_ms: durationMs,
        attributes: {
          method: req.method ?? null,
          url: req.url ?? null,
          status_code: statusCode,
          ...(aborted ? { aborted: true } : {}),
        },
        resource_attributes: resolveResourceAttributes(currentOptions.resourceAttributes),
        severity: statusCode !== null && statusCode >= 500
          ? "error"
          : aborted || (statusCode !== null && statusCode >= 400) ? "warn" : "info",
      };

      try {
        currentOptions.store.insert(traceEvent);
      } catch (err) {
        currentOptions.store.recordTelemetryFailure({
          operation: "http.trace_event",
          service: currentOptions.service,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    };
    // Synthetic request emitters may not provide a real socket. Keep the
    // response finish/close instrumentation active even when socket tracking
    // is unavailable.
    const untrackResponse = typeof req.socket?.once === "function"
      && typeof req.socket.removeListener === "function"
      ? trackPendingResponse(req.socket, () => record(!res.writableFinished))
      : () => {};
    res.once("finish", () => record(false));
    res.once("close", () => record(!res.writableFinished));

    return runWithTraceContext({ traceId, requestId, spanId, parentSpanId }, () =>
      originalEmit.apply(this, [event, ...args] as unknown as Parameters<typeof originalEmit>),
    );
  };
}

export function _resetHttpInstrumentationForTests(): void {
  http.Server.prototype.emit = originalHttpEmit;
  https.Server.prototype.emit = originalHttpsEmit;
  patched = false;
  activeOptions = null;
}
