import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { validateEvent, type SqliteStore, type SeverityValue } from "@obyflow/core";
import { getActiveTraceContext } from "../context.js";
import { resolveResourceAttributes, ResourceAttributesInput } from "../resource-attributes.js";

export interface LogInstrumentationOptions {
  service: string;
  store: SqliteStore;
  deploymentId?: string | null;
  resourceAttributes?: ResourceAttributesInput;
}

interface LogRecord {
  message: string;
  severity: SeverityValue;
  timestamp: unknown;
  loggerName: unknown;
  fields: Record<string, unknown>;
}

const PINO_LABELS: Record<string, SeverityValue> = {
  trace: "debug",
  debug: "debug",
  info: "info",
  warn: "warn",
  error: "error",
  fatal: "critical",
};

const WINSTON_LEVELS: Record<string, SeverityValue> = {
  silly: "debug",
  debug: "debug",
  verbose: "debug",
  http: "info",
  info: "info",
  notice: "info",
  warn: "warn",
  warning: "warn",
  error: "error",
  crit: "critical",
  alert: "critical",
  emerg: "critical",
};

function pinoSeverity(level: unknown): SeverityValue {
  if (typeof level !== "number") return PINO_LABELS[String(level)] ?? "info";
  if (level >= 60) return "critical";
  if (level >= 50) return "error";
  if (level >= 40) return "warn";
  if (level >= 30) return "info";
  return "debug";
}

function isInternalLogger(name: unknown): boolean {
  return typeof name === "string" && /^(@obyflow\/|obyflow(\.|$))/.test(name);
}

function toIso(value: unknown): string {
  const date = typeof value === "number" || typeof value === "string" ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function serializable(fields: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify(fields, (_key, value: unknown) => {
      if (typeof value === "bigint") return value.toString();
      if (value instanceof Error) {
        return { type: value.name, message: value.message, stack: value.stack };
      }
      return value;
    }),
  ) as Record<string, unknown>;
}

function createLogEmitter(options: LogInstrumentationOptions) {
  let emitting = false;

  return (read: () => LogRecord): void => {
    if (emitting) return;
    emitting = true;
    try {
      const record = read();
      if (isInternalLogger(record.loggerName)) return;
      const context = getActiveTraceContext();
      options.store.insert(
        validateEvent({
          id: randomUUID(),
          type: "log",
          trace_id: context?.traceId ?? null,
          span_id: context?.spanId ?? null,
          parent_span_id: null,
          request_id: context?.requestId ?? null,
          service: options.service,
          host: null,
          container: null,
          deployment_id: options.deploymentId ?? null,
          timestamp: toIso(record.timestamp),
          duration_ms: null,
          severity: record.severity,
          attributes: { ...serializable(record.fields), message: record.message },
          resource_attributes: resolveResourceAttributes(options.resourceAttributes),
        }),
      );
    } catch (err) {
      options.store.recordTelemetryFailure({
        operation: "log.event",
        service: options.service,
        reason: err instanceof Error ? err.message : String(err),
      });
    } finally {
      emitting = false;
    }
  };
}

export function createPinoDestination(options: LogInstrumentationOptions): {
  write: (line: string) => void;
} {
  const emit = createLogEmitter(options);
  return {
    write(line: string): void {
      emit(() => {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const { level, time, msg, message, pid: _pid, hostname: _hostname, ...fields } = parsed;
        return {
          message: String(msg ?? message ?? ""),
          severity: pinoSeverity(level),
          timestamp: time,
          loggerName: parsed["name"],
          fields,
        };
      });
    },
  };
}

export function createWinstonTransport(options: LogInstrumentationOptions): Writable {
  const emit = createLogEmitter(options);
  const log = (info: Record<string | symbol, unknown>, callback: () => void): void => {
    emit(() => {
      const { level, message, timestamp, ...fields } = info as Record<string, unknown>;
      return {
        message: typeof message === "string" ? message : (JSON.stringify(message) ?? ""),
        severity: WINSTON_LEVELS[String(info[Symbol.for("level")] ?? level)] ?? "info",
        timestamp,
        loggerName: fields["name"],
        fields,
      };
    });
    callback();
  };
  const transport = new Writable({
    objectMode: true,
    write(info: Record<string | symbol, unknown>, _encoding, callback) {
      log(info, callback);
    },
  });
  return Object.assign(transport, { log });
}
