import { Command, InvalidArgumentError } from "commander";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import chalk from "chalk";
import { SqliteStore, rowToEvent } from "@obyflow/core";
import type { Event, EventRow } from "@obyflow/core";
import { parseSince, parseTimeWindowOption } from "../render/time.js";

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

function parseLimit(value: string): number {
  const limit = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new InvalidArgumentError("Limit must be a positive integer.");
  }
  return limit;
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
] as const;

function toCsv(events: Event[]): string {
  const lines = [CSV_HEADERS.join(",")];
  for (const event of events) {
    const record = event as unknown as Record<string, unknown>;
    lines.push(CSV_HEADERS.map((header) => toCsvValue(record[header])).join(","));
  }
  return lines.join("\n");
}

const OTLP_SPAN_ID_RE = /^[0-9a-f]{16}$/i;

function toOtlpSpanId(raw: string): string {
  if (OTLP_SPAN_ID_RE.test(raw)) {
    return raw.toLowerCase();
  }
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

function toOtlpAttributes(record: Record<string, unknown>): Array<{
  key: string;
  value: { stringValue: string };
}> {
  return Object.entries(record).map(([key, value]) => ({
    key,
    value: {
      stringValue: typeof value === "string" ? value : JSON.stringify(value),
    },
  }));
}

export function toOtlp(events: Event[]): unknown {
  const byService = new Map<string, Event[]>();
  for (const event of events) {
    const list = byService.get(event.service) ?? [];
    list.push(event);
    byService.set(event.service, list);
  }

  return {
    resourceSpans: Array.from(byService.entries()).map(([service, serviceEvents]) => {
      const resourceAttrs: Record<string, unknown> = {};
      for (const event of serviceEvents) {
        if (event.resource_attributes && typeof event.resource_attributes === "object") {
          for (const [key, value] of Object.entries(event.resource_attributes)) {
            if (key !== "service.name" && !(key in resourceAttrs)) {
              resourceAttrs[key] = value;
            }
          }
        }
      }

      return {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: service } },
            ...toOtlpAttributes(resourceAttrs),
          ],
        },
        scopeSpans: [
          {
            scope: { name: "obyflow" },
            spans: serviceEvents.map((event) => {
              const startMs = event.timestamp ? Date.parse(event.timestamp) : Number.NaN;
              const startNs = Number.isFinite(startMs)
                ? BigInt(Math.round(startMs)) * 1_000_000n
                : undefined;
              const endNs =
                startNs !== undefined &&
                typeof event.duration_ms === "number" &&
                Number.isFinite(event.duration_ms)
                  ? startNs + BigInt(Math.round(event.duration_ms * 1e6))
                  : undefined;

              return {
                traceId: event.trace_id ?? undefined,
                spanId: toOtlpSpanId(event.span_id ?? event.request_id ?? event.id),
                parentSpanId: event.parent_span_id
                  ? toOtlpSpanId(event.parent_span_id)
                  : undefined,
                name: event.type,
                startTimeUnixNano: startNs !== undefined ? String(startNs) : undefined,
                endTimeUnixNano: endNs !== undefined ? String(endNs) : undefined,
                attributes: toOtlpAttributes(event.attributes ?? {}),
                status:
                  event.severity === "error" || event.severity === "critical"
                    ? { code: 2 }
                    : { code: 1 },
              };
            }),
          },
        ],
      };
    }),
  };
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
    .option("--out <file>", "write output to a file instead of stdout")
    .action((options: ExportCommandOptions) => {
      const store = new SqliteStore(options.db);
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
