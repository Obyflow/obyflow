import { Command, InvalidArgumentError } from "commander";
import { createHash } from "node:crypto";
import { statSync, writeFileSync } from "node:fs";
import chalk from "chalk";
import { rowToEvent } from "@obyflow/core";
import type { Event, EventRow } from "@obyflow/core";
import { parseSince, parseTimeWindowOption } from "../render/time.js";
import { openExistingStore } from "../open-store.js";
import { parseLimit } from "./limit.js";

interface ExportCommandOptions {
  db: string;
  service?: string;
  type?: string;
  since?: string;
  until?: string;
  limit?: number;
  format: "json" | "csv" | "otlp";
  out?: string;
}

function parseFormat(value: string): ExportCommandOptions["format"] {
  if (value !== "json" && value !== "csv" && value !== "otlp") {
    throw new InvalidArgumentError("Format must be json, csv, or otlp.");
  }
  return value;
}

function toCsvValue(value: unknown): string {
  const str =
    value === null || value === undefined
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  if (/[",\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

const CSV_HEADERS = [
  "id",
  "type",
  "trace_id",
  "request_id",
  "service",
  "host",
  "container",
  "deployment_id",
  "timestamp",
  "duration_ms",
  "severity",
  "attributes",
  "span_id",
  "parent_span_id",
  "resource_attributes",
] as const;

function toCsv(events: Event[]): string {
  const lines = [CSV_HEADERS.join(",")];
  for (const event of events) {
    const record = event as unknown as Record<string, unknown>;
    lines.push(CSV_HEADERS.map((header) => toCsvValue(record[header])).join(","));
  }
  return lines.join("\n");
}

function fallbackId(id: string, length: 16 | 32): string {
  return createHash("sha256").update(id).digest("hex").slice(0, length);
}

function otlpId(id: string | null | undefined, length: 16 | 32): string | undefined {
  if (!id) return undefined;
  const hex = id.replaceAll("-", "").toLowerCase();
  if (hex.length === length && /^0+$/.test(hex)) return undefined;
  if (hex.length === length && /^[0-9a-f]+$/.test(hex)) {
    return hex;
  }
  return fallbackId(id, length);
}

function toOtlpSpan(event: Event) {
  const timestamp = Date.parse(event.timestamp);
  const start = Number.isFinite(timestamp) ? BigInt(timestamp) * 1_000_000n : undefined;
  const duration = event.duration_ms;
  const isLog = event.type === "log";
  const spanId = otlpId(event.span_id, 16);
  return {
    traceId: otlpId(event.trace_id, 32) ?? otlpId(event.request_id, 32) ?? fallbackId(event.id, 32),
    spanId: !isLog && spanId ? spanId : fallbackId(event.id, 16),
    parentSpanId: isLog && spanId ? spanId : otlpId(event.parent_span_id, 16),
    name: event.type,
    startTimeUnixNano: start?.toString(),
    endTimeUnixNano:
      start === undefined || duration == null
        ? undefined
        : String(start + BigInt(Math.round(duration * 1e6))),
    attributes: Object.entries(event.attributes ?? {}).map(([key, value]) => ({
      key,
      value: {
        stringValue: typeof value === "string" ? value : JSON.stringify(value),
      },
    })),
    status:
      event.severity === "error" || event.severity === "critical"
        ? { code: 2 }
        : { code: 1 },
  };
}

function resourceValue(value: unknown) {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  return { stringValue: typeof value === "string" ? value : JSON.stringify(value) };
}

function toOtlp(events: Event[]): unknown {
  const groups = new Map<string, { resource: Record<string, unknown>; events: Event[] }>();
  for (const event of events) {
    const resource = { ...event.resource_attributes, "service.name": event.service };
    const key = JSON.stringify(Object.entries(resource).sort(([a], [b]) => a.localeCompare(b)));
    const group = groups.get(key);
    if (group) group.events.push(event);
    else groups.set(key, { resource, events: [event] });
  }

  return {
    resourceSpans: Array.from(groups.values(), ({ resource, events }) => ({
      resource: {
        attributes: Object.entries(resource).map(([key, value]) => ({ key, value: resourceValue(value) })),
      },
      scopeSpans: [{ scope: { name: "obyflow" }, spans: events.map(toOtlpSpan) }],
    })),
  };
}

function isSourceDatabase(db: string, out: string): boolean {
  if (db === ":memory:") return false;
  // stat follows symlinks, and comparing device/inode also catches hard links.
  const source = statSync(db, { bigint: true, throwIfNoEntry: false });
  if (source === undefined) return false; // Preserve openExistingStore's missing database error.
  const destination = statSync(out, { bigint: true, throwIfNoEntry: false });
  return destination !== undefined && source.dev === destination.dev && source.ino === destination.ino;
}

export function registerExportCommand(program: Command): void {
  program
    .command("export")
    .description("Export stored events as JSON, CSV, or OTLP")
    .option("--db <path>", "path to the obyflow SQLite database", "obyflow.db")
    .option("--service <name>", "filter by service name")
    .option("--type <type>", "filter by event type")
    .option("--since <window>", "time window, e.g. 15m, 2h, 1d", parseTimeWindowOption)
    .option("--until <window>", "upper bound time window, e.g. 1h", parseTimeWindowOption)
    .option("--limit <n>", "max number of events to export", parseLimit)
    .option("--format <format>", "json | csv | otlp", parseFormat, "json")
    .option("--out <file>", "write output to a file instead of stdout (not the source database)")
    .action((options: ExportCommandOptions) => {
      if (options.out && isSourceDatabase(options.db, options.out)) {
        program.error("Export output file is the source database. Choose a different --out path.");
      }
      const store = openExistingStore(program, options.db);
      try {
        const rows: EventRow[] = store.exportEvents({
          type: options.type,
          service: options.service,
          sinceIso: parseSince(options.since),
          untilIso: parseSince(options.until),
          limit: options.limit,
        });
        const events = rows.map(rowToEvent);

        let output: string;
        if (options.format === "csv") {
          output = toCsv(events);
        } else if (options.format === "otlp") {
          output = JSON.stringify(toOtlp(events), null, 2);
        } else {
          output = JSON.stringify(events, null, 2);
        }

        if (options.out) {
          writeFileSync(options.out, output, "utf-8");
          console.log(chalk.green(`Exported ${events.length} event(s) to ${options.out}`));
        } else {
          console.log(output);
        }
      } finally {
        store.close();
      }
    });
}
