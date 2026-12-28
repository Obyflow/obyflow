import { Event } from "../event-model/event.schema.js";
import { SqliteStore, rowToEvent } from "../storage/sqlite-store.js";
import {
  RedactionConfig,
  DEFAULT_REDACTION_CONFIG,
  redactEvent,
} from "../evidence/redact.js";

const LOW_SAMPLE_THRESHOLD = 20;

export interface LatencyGroup {
  service: string;
  kind: "http_in" | "http_out" | "llm" | "vector";
  operation: string;
  count: number;
  p50: number;
  p90: number;
  p95: number;
  low_sample: boolean;
}

export interface LatencyFilter {
  service?: string;
  sinceIso?: string;
}

function isIdSegment(segment: string): boolean {
  if (/^\d+$/.test(segment)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return true;
  if (!/\d/.test(segment)) return false;
  return (
    /^[0-9a-f]{8,}$/i.test(segment) ||
    /^[a-z]+_[A-Za-z0-9]{8,}$/i.test(segment) ||
    /^[A-Za-z0-9]{20,}$/.test(segment)
  );
}

export function normalizeRoute(url: string): string {
  const withoutQuery = url.split(/[?#]/)[0] ?? "";
  const match = withoutQuery.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?([^/]*)(.*)$/i);
  const host = match ? match[1] : "";
  const path = match ? match[2] || "/" : withoutQuery;
  return host + path.split("/").map((part) => (isIdSegment(part) ? ":id" : part)).join("/");
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function classify(event: Event): { kind: LatencyGroup["kind"]; operation: string } | null {
  const attrs = event.attributes;
  if (event.type === "trace") {
    const method = text(attrs["method"]);
    const route = text(attrs["route"]);
    const url = text(attrs["url"]);
    if (!method || (!route && !url)) return null;
    return {
      kind: attrs["direction"] === "outbound" ? "http_out" : "http_in",
      operation: `${method.toUpperCase()} ${normalizeRoute(route ?? url!)}`,
    };
  }
  if (event.type === "llm_call") {
    return {
      kind: "llm",
      operation: `${text(attrs["provider"]) ?? "unknown"} ${text(attrs["model"]) ?? "unknown"}`,
    };
  }
  if (event.type === "vector_op") {
    return {
      kind: "vector",
      operation: `${text(attrs["db_provider"]) ?? "unknown"} ${text(attrs["operation"]) ?? "unknown"}`,
    };
  }
  return null;
}

function durationOf(event: Event): number | null {
  if (event.duration_ms !== null) return event.duration_ms;
  const latency = event.attributes["latency_ms"];
  return typeof latency === "number" && Number.isFinite(latency) ? latency : null;
}

function nearestRank(sorted: number[], percent: number): number {
  return sorted[Math.ceil((percent * sorted.length) / 100) - 1]!;
}

export function computeLatency(events: Iterable<Event>): LatencyGroup[] {
  const groups = new Map<
    string,
    { service: string; kind: LatencyGroup["kind"]; operation: string; durations: number[] }
  >();
  for (const event of events) {
    const classified = classify(event);
    const duration = durationOf(event);
    if (!classified || duration === null) continue;
    const key = JSON.stringify([event.service, classified.kind, classified.operation]);
    const group = groups.get(key) ?? { service: event.service, ...classified, durations: [] };
    group.durations.push(duration);
    groups.set(key, group);
  }

  return Array.from(groups.values())
    .map(({ durations, ...group }) => {
      const sorted = durations.sort((a, b) => a - b);
      return {
        ...group,
        count: sorted.length,
        p50: nearestRank(sorted, 50),
        p90: nearestRank(sorted, 90),
        p95: nearestRank(sorted, 95),
        low_sample: sorted.length < LOW_SAMPLE_THRESHOLD,
      };
    })
    .sort(
      (a, b) =>
        a.service.localeCompare(b.service) ||
        a.kind.localeCompare(b.kind) ||
        a.operation.localeCompare(b.operation),
    );
}

export function getLatency(
  store: SqliteStore,
  filter: LatencyFilter = {},
  redaction: RedactionConfig = DEFAULT_REDACTION_CONFIG,
): LatencyGroup[] {
  function* events(): IterableIterator<Event> {
    for (const row of store.iterateEvents({ ...filter, types: ["trace", "llm_call", "vector_op"] })) {
      yield redactEvent(rowToEvent(row), redaction);
    }
  }
  return computeLatency(events());
}
