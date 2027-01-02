import { Event } from "../event-model/event.schema.js";
import { normalizeRoute } from "../latency/latency.js";

export type DeviationSeverity = "none" | "low" | "medium" | "high";
export type BaselineStatsMethod = "mean_stddev" | "median_mad";

export interface BaselineStats {
  mean: number;
  stddev: number;
  count: number;
  method: BaselineStatsMethod;
}

export interface TimeSeriesPoint {
  timestamp: string;
  value: number;
  deployment_id?: string | null;
}

export interface BucketAggregate {
  bucket_start: string;
  bucket_end: string;
  value: number;
  count: number;
  dominant_deployment_id: string | null;
}

export interface RollingBaselineOptions {
  windowMs?: number;
  baselineBuckets?: number;
  minBaselineBuckets?: number;
  zScoreThreshold?: number;
  useRobustStats?: boolean;
  deploymentAware?: boolean;
  minSampleSize?: number;
}

export interface RollingBaselineResult {
  baseline: BaselineStats;
  current_value: number;
  current_count: number;
  z_score: number;
  severity: DeviationSeverity;
  is_anomalous: boolean;
  insufficient_data: boolean;
  low_sample_size: boolean;
  buckets: BucketAggregate[];
}

export interface AnomalyResult {
  metric: string;
  service: string;
  /** Operation key scoped to this latency baseline (set for `duration_ms` anomalies). */
  operation?: string;
  baseline: BaselineStats;
  current_value: number;
  current_count: number;
  z_score: number;
  severity: DeviationSeverity;
  is_anomalous: boolean;
  insufficient_data: boolean;
  low_sample_size: boolean;
}

const DEFAULT_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_BASELINE_BUCKETS = 12;
const DEFAULT_MIN_BASELINE_BUCKETS = 3;
const DEFAULT_Z_SCORE_THRESHOLD = 2;
const DEFAULT_MIN_SAMPLE_SIZE = 1;
const ZERO_STDDEV_Z_SCORE = 10;
const FLAT_DURATION_RELATIVE_TOLERANCE = 1e-9;
const FLAT_DURATION_SPREAD_RATIO = 0.05;
const MIN_FLAT_DURATION_SPREAD_MS = 1;
const MAD_CONSISTENCY_SCALE = 1.4826;
const MAX_DISTINCT_RAW_URL_SEGMENTS = 8;
const MAX_RAW_URL_GROUPS = 16;

export function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

export function stddev(values: number[], meanValue?: number): number {
  if (values.length === 0) return 0;
  const m = meanValue ?? mean(values);
  const variance =
    values.reduce((acc, v) => acc + (v - m) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return (sorted[mid - 1] + sorted[mid]) / 2;
  return sorted[mid];
}

export function medianAbsoluteDeviation(
  values: number[],
  medianValue?: number,
): number {
  if (values.length === 0) return 0;
  const m = medianValue ?? median(values);
  const deviations = values.map((v) => Math.abs(v - m));
  return median(deviations);
}

export function computeBaselineStats(
  values: number[],
  useRobustStats = false,
): BaselineStats {
  if (useRobustStats) {
    const m = median(values);
    const mad = medianAbsoluteDeviation(values, m);
    return {
      mean: m,
      stddev: mad * MAD_CONSISTENCY_SCALE,
      count: values.length,
      method: "median_mad",
    };
  }
  const m = mean(values);
  return {
    mean: m,
    stddev: stddev(values, m),
    count: values.length,
    method: "mean_stddev",
  };
}

export function zScoreOf(value: number, baseline: BaselineStats): number {
  if (baseline.stddev === 0) {
    if (value === baseline.mean) return 0;
    return value > baseline.mean ? ZERO_STDDEV_Z_SCORE : -ZERO_STDDEV_Z_SCORE;
  }
  return (value - baseline.mean) / baseline.stddev;
}

export function durationZScoreOf(durationMs: number, baseline: BaselineStats): number {
  // Averaging identical fractional durations can leave a tiny nonzero standard deviation.
  const tolerance = Math.abs(baseline.mean) * FLAT_DURATION_RELATIVE_TOLERANCE;
  if (baseline.stddev > tolerance) return zScoreOf(durationMs, baseline);

  // A zero MAD can also mean that most timings were identical. Allow jitter
  // without changing the reported spread or exceeding the old flat-baseline score.
  const spreadMs = Math.max(MIN_FLAT_DURATION_SPREAD_MS, baseline.mean * FLAT_DURATION_SPREAD_RATIO);
  const score = (durationMs - baseline.mean) / spreadMs;
  return Math.max(-ZERO_STDDEV_Z_SCORE, Math.min(ZERO_STDDEV_Z_SCORE, score));
}

export function classifySeverity(zScore: number): DeviationSeverity {
  const abs = Math.abs(zScore);
  if (abs < 1) return "none";
  if (abs < 2) return "low";
  if (abs < 3) return "medium";
  return "high";
}

function dominantDeploymentId(
  points: { deployment_id?: string | null }[],
): string | null {
  const counts = new Map<string, number>();
  for (const point of points) {
    if (!point.deployment_id) continue;
    counts.set(point.deployment_id, (counts.get(point.deployment_id) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [id, count] of counts.entries()) {
    if (count > bestCount) {
      best = id;
      bestCount = count;
    }
  }
  return best;
}

export function bucketPoints(
  points: TimeSeriesPoint[],
  windowMs: number,
): BucketAggregate[] {
  if (points.length === 0) return [];
  const buckets = new Map<number, TimeSeriesPoint[]>();
  for (const point of points) {
    const ts = new Date(point.timestamp).getTime();
    const bucketStart = Math.floor(ts / windowMs) * windowMs;
    const bucketPointsList = buckets.get(bucketStart) ?? [];
    bucketPointsList.push(point);
    buckets.set(bucketStart, bucketPointsList);
  }
  return Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([bucketStart, bucketPointsList]) => ({
      bucket_start: new Date(bucketStart).toISOString(),
      bucket_end: new Date(bucketStart + windowMs).toISOString(),
      value: mean(bucketPointsList.map((p) => p.value)),
      count: bucketPointsList.length,
      dominant_deployment_id: dominantDeploymentId(bucketPointsList),
    }));
}

function emptyRollingResult(): RollingBaselineResult {
  return {
    baseline: { mean: 0, stddev: 0, count: 0, method: "mean_stddev" },
    current_value: 0,
    current_count: 0,
    z_score: 0,
    severity: "none",
    is_anomalous: false,
    insufficient_data: true,
    low_sample_size: true,
    buckets: [],
  };
}

export function computeRollingBaseline(
  points: TimeSeriesPoint[],
  options: RollingBaselineOptions = {},
): RollingBaselineResult {
  return scoreRollingBaseline(points, options, zScoreOf);
}

function scoreRollingBaseline(
  points: TimeSeriesPoint[],
  options: RollingBaselineOptions,
  score: typeof zScoreOf,
): RollingBaselineResult {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const baselineBuckets = options.baselineBuckets ?? DEFAULT_BASELINE_BUCKETS;
  const minBaselineBuckets =
    options.minBaselineBuckets ?? DEFAULT_MIN_BASELINE_BUCKETS;
  const zScoreThreshold =
    options.zScoreThreshold ?? DEFAULT_Z_SCORE_THRESHOLD;
  const useRobustStats = options.useRobustStats ?? false;
  const deploymentAware = options.deploymentAware ?? false;
  const minSampleSize = options.minSampleSize ?? DEFAULT_MIN_SAMPLE_SIZE;

  const buckets = bucketPoints(points, windowMs);

  if (buckets.length === 0) {
    return emptyRollingResult();
  }

  const current = buckets[buckets.length - 1];
  let priorBuckets = buckets.slice(
    Math.max(0, buckets.length - 1 - baselineBuckets),
    buckets.length - 1,
  );

  if (deploymentAware && current.dominant_deployment_id) {
    const sameDeployment = priorBuckets.filter(
      (b) => b.dominant_deployment_id === current.dominant_deployment_id,
    );
    if (sameDeployment.length >= minBaselineBuckets) {
      priorBuckets = sameDeployment;
    }
  }

  const lowSampleSize = current.count < minSampleSize;

  if (priorBuckets.length < minBaselineBuckets) {
    return {
      baseline: computeBaselineStats(
        priorBuckets.map((b) => b.value),
        useRobustStats,
      ),
      current_value: current.value,
      current_count: current.count,
      z_score: 0,
      severity: "none",
      is_anomalous: false,
      insufficient_data: true,
      low_sample_size: lowSampleSize,
      buckets,
    };
  }

  const baseline = computeBaselineStats(
    priorBuckets.map((b) => b.value),
    useRobustStats,
  );
  const zScore = score(current.value, baseline);
  const severity = classifySeverity(zScore);

  return {
    baseline,
    current_value: current.value,
    current_count: current.count,
    z_score: zScore,
    severity,
    is_anomalous: !lowSampleSize && Math.abs(zScore) >= zScoreThreshold,
    insufficient_data: false,
    low_sample_size: lowSampleSize,
    buckets,
  };
}

function toAnomalyResult(
  metric: string,
  service: string,
  result: RollingBaselineResult,
  operation?: string,
): AnomalyResult {
  return {
    metric,
    service,
    ...(operation !== undefined ? { operation } : {}),
    baseline: result.baseline,
    current_value: result.current_value,
    current_count: result.current_count,
    z_score: result.z_score,
    severity: result.severity,
    is_anomalous: result.is_anomalous,
    insufficient_data: result.insufficient_data,
    low_sample_size: result.low_sample_size,
  };
}

interface ParsedTraceTarget {
  direction: "inbound" | "outbound";
  method: string | null;
  host: string;
  leadingSlash: boolean;
  segments: string[];
  isRawUrl: boolean;
}

function nonEmptyText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function splitUrlTarget(raw: string): {
  host: string;
  leadingSlash: boolean;
  segments: string[];
} {
  const withoutQuery = raw.split(/[?#]/)[0] ?? "";
  const match = withoutQuery.match(
    /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?([^/]*)(.*)$/i,
  );
  const host = match ? match[1]! : "";
  const rawPath = match ? match[2] || "/" : withoutQuery;
  const normalizedPath = normalizeRoute(rawPath);
  const leadingSlash = normalizedPath.startsWith("/");
  const trimmed = leadingSlash ? normalizedPath.slice(1) : normalizedPath;
  const segments = trimmed.length === 0 ? [] : trimmed.split("/");
  return { host, leadingSlash, segments };
}

function formatTraceOperation(
  direction: "inbound" | "outbound",
  method: string | null,
  target: string,
): string {
  const prefix = direction === "outbound" ? "outbound " : "";
  const op = method ? `${prefix}${method} ${target}` : `${prefix}${target}`;
  return `trace:${op}`;
}

function formatUrlTarget(
  host: string,
  leadingSlash: boolean,
  segments: string[],
): string {
  return `${host}${leadingSlash ? "/" : ""}${segments.join("/")}`;
}

function parseTraceTarget(event: AnomalyEvent): ParsedTraceTarget | null {
  if (event.type !== "trace") return null;
  const attrs = event.attributes;
  const route = nonEmptyText(attrs?.["route"]);
  const url = nonEmptyText(attrs?.["url"]);
  if (!route && !url) return null;
  const direction = attrs?.["direction"] === "outbound" ? "outbound" : "inbound";
  const method = nonEmptyText(attrs?.["method"])?.toUpperCase() ?? null;
  const { host, leadingSlash, segments } = splitUrlTarget(route ?? url!);
  return {
    direction,
    method,
    host,
    leadingSlash,
    segments,
    isRawUrl: route === null,
  };
}

/**
 * Derive the latency baseline operation key for an event.
 * Keeps distinct event types and operations in separate baselines so traffic-mix
 * shifts do not look like slowdowns.
 */
export function latencyOperationKey(event: AnomalyEvent): string {
  const attrs = event.attributes;
  if (event.type === "trace") {
    const parsed = parseTraceTarget(event);
    if (!parsed) return "trace";
    return formatTraceOperation(
      parsed.direction,
      parsed.method,
      formatUrlTarget(parsed.host, parsed.leadingSlash, parsed.segments),
    );
  }
  if (event.type === "llm_call" || event.type === "embedding") {
    const provider = nonEmptyText(attrs?.["provider"]);
    const model = nonEmptyText(attrs?.["model"]);
    const detail = [provider, model].filter(Boolean).join(" ");
    return detail ? `${event.type}:${detail}` : event.type;
  }
  if (event.type === "vector_op") {
    const provider = nonEmptyText(attrs?.["db_provider"]);
    const op = nonEmptyText(attrs?.["operation"]);
    const collection = nonEmptyText(attrs?.["collection"]);
    const base = [provider, op].filter(Boolean).join(" ");
    if (collection) {
      return `vector_op:${base || "unknown"}/${collection}`;
    }
    return base ? `vector_op:${base}` : "vector_op";
  }
  if (event.type === "chain") {
    const name = nonEmptyText(attrs?.["chain_name"]) ?? nonEmptyText(attrs?.["graph_node"]);
    return name ? `chain:${name}` : "chain";
  }
  if (event.type === "tool_call") {
    const name = nonEmptyText(attrs?.["tool_name"]);
    return name ? `tool_call:${name}` : "tool_call";
  }
  if (event.type === "custom") {
    const name = nonEmptyText(attrs?.["operation"]) ?? nonEmptyText(attrs?.["name"]);
    return name ? `custom:${name}` : "custom";
  }
  return event.type;
}

function collapseRawUrlOperations(
  rawEntries: { event: Event; target: ParsedTraceTarget }[],
): Map<Event, string> {
  const result = new Map<Event, string>();
  const byGroup = new Map<string, { event: Event; target: ParsedTraceTarget }[]>();
  for (const entry of rawEntries) {
    const hasHost = entry.target.host.length > 0 ? "1" : "0";
    const groupKey = `${entry.target.direction}\0${entry.target.method ?? ""}\0${hasHost}\0${entry.target.leadingSlash ? "1" : "0"}`;
    const list = byGroup.get(groupKey) ?? [];
    list.push(entry);
    byGroup.set(groupKey, list);
  }

  for (const entries of byGroup.values()) {
    const { direction, method, leadingSlash } = entries[0]!.target;
    const distinctHosts = new Set(entries.map((e) => e.target.host));
    const collapseHost =
      entries[0]!.target.host.length > 0 &&
      distinctHosts.size > MAX_DISTINCT_RAW_URL_SEGMENTS;

    const working = entries.map((entry) => ({
      event: entry.event,
      host: collapseHost ? "*" : entry.target.host,
      segments: [...entry.target.segments],
    }));

    const maxDepth = working.reduce((max, item) => Math.max(max, item.segments.length), 0);
    for (let depth = 0; depth < maxDepth; depth += 1) {
      const valuesByPrefix = new Map<string, Set<string>>();
      for (const item of working) {
        if (depth >= item.segments.length) continue;
        const prefix = JSON.stringify([item.host, ...item.segments.slice(0, depth)]);
        const values = valuesByPrefix.get(prefix) ?? new Set<string>();
        values.add(item.segments[depth]!);
        valuesByPrefix.set(prefix, values);
      }
      for (const item of working) {
        if (depth >= item.segments.length) continue;
        const prefix = JSON.stringify([item.host, ...item.segments.slice(0, depth)]);
        if ((valuesByPrefix.get(prefix)?.size ?? 0) > MAX_DISTINCT_RAW_URL_SEGMENTS) {
          item.segments[depth] = "*";
        }
      }
    }

    let targets = working.map((item) =>
      formatUrlTarget(item.host, leadingSlash, item.segments),
    );
    if (new Set(targets).size > MAX_RAW_URL_GROUPS) {
      targets = working.map((item) =>
        item.segments.length > 2
          ? formatUrlTarget(item.host, leadingSlash, [
              item.segments[0]!,
              item.segments[1]!,
              "**",
            ])
          : formatUrlTarget(item.host, leadingSlash, item.segments),
      );
    }
    if (new Set(targets).size > MAX_RAW_URL_GROUPS) {
      const fallback = formatTraceOperation(direction, method, "*");
      for (const item of working) result.set(item.event, fallback);
    } else {
      for (let i = 0; i < working.length; i += 1) {
        result.set(
          working[i]!.event,
          formatTraceOperation(direction, method, targets[i]!),
        );
      }
    }
  }
  return result;
}

function groupLatencyEvents(events: Event[], service: string): Map<string, Event[]> {
  const timed = events.filter(
    (e) => e.service === service && e.duration_ms !== null,
  );
  const rawTraceEntries: { event: Event; target: ParsedTraceTarget }[] = [];
  for (const event of timed) {
    const parsed = parseTraceTarget(event);
    if (parsed?.isRawUrl) rawTraceEntries.push({ event, target: parsed });
  }
  const collapsedRawOps =
    rawTraceEntries.length > 0 ? collapseRawUrlOperations(rawTraceEntries) : null;

  const groups = new Map<string, Event[]>();
  for (const event of timed) {
    const op = collapsedRawOps?.get(event) ?? latencyOperationKey(event);
    const list = groups.get(op) ?? [];
    list.push(event);
    groups.set(op, list);
  }
  return groups;
}

function parseTracePattern(detail: string): {
  direction: "inbound" | "outbound";
  method: string | null;
  target: string;
} {
  const outbound = detail.startsWith("outbound ");
  const rest = outbound ? detail.slice("outbound ".length) : detail;
  const methodMatch = rest.match(/^([A-Z][A-Z0-9_-]*) (.+)$/);
  return {
    direction: outbound ? "outbound" : "inbound",
    method: methodMatch ? methodMatch[1]! : null,
    target: methodMatch ? methodMatch[2]! : rest,
  };
}

export function latencyOperationMatches(
  event: AnomalyEvent,
  operation: string,
): boolean {
  if (latencyOperationKey(event) === operation) return true;
  if (!operation.startsWith("trace:") || !operation.includes("*")) return false;
  const parsedEvent = parseTraceTarget(event);
  if (!parsedEvent || !parsedEvent.isRawUrl) return false;

  const pattern = parseTracePattern(operation.slice("trace:".length));
  if (
    parsedEvent.direction !== pattern.direction ||
    parsedEvent.method !== pattern.method
  ) {
    return false;
  }
  if (pattern.target === "*") return parsedEvent.isRawUrl;

  let patternPath = pattern.target;
  if (parsedEvent.host.length > 0) {
    const slash = pattern.target.indexOf("/");
    if (slash <= 0) return false;
    const patternHost = pattern.target.slice(0, slash);
    patternPath = pattern.target.slice(slash);
    if (patternHost !== "*" && patternHost !== parsedEvent.host) return false;
  } else if (pattern.target.startsWith("*/")) {
    return false;
  }

  const patternLeadingSlash = patternPath.startsWith("/");
  if (patternLeadingSlash !== parsedEvent.leadingSlash) return false;
  const trimmed = patternLeadingSlash ? patternPath.slice(1) : patternPath;
  const patternSegments = trimmed.length === 0 ? [] : trimmed.split("/");

  if (
    patternSegments.length > 0 &&
    patternSegments[patternSegments.length - 1] === "**"
  ) {
    const prefixLen = patternSegments.length - 1;
    if (parsedEvent.segments.length < prefixLen) return false;
    for (let i = 0; i < prefixLen; i += 1) {
      if (patternSegments[i] !== "*" && patternSegments[i] !== parsedEvent.segments[i]) {
        return false;
      }
    }
    return true;
  }

  if (patternSegments.length !== parsedEvent.segments.length) return false;
  for (let i = 0; i < patternSegments.length; i += 1) {
    if (patternSegments[i] !== "*" && patternSegments[i] !== parsedEvent.segments[i]) {
      return false;
    }
  }
  return true;
}

function compareLatencyAnomalies(a: AnomalyResult, b: AnomalyResult): number {
  if (a.is_anomalous !== b.is_anomalous) return a.is_anomalous ? -1 : 1;
  if (a.is_anomalous && b.is_anomalous) {
    const diff = Math.abs(b.z_score) - Math.abs(a.z_score);
    if (diff !== 0) return diff;
  }
  if (a.insufficient_data !== b.insufficient_data) {
    return a.insufficient_data ? 1 : -1;
  }
  return (a.operation ?? "").localeCompare(b.operation ?? "");
}

/**
 * Compute rolling latency baselines per operation key for a service so traffic-mix
 * shifts across distinct operations do not trigger false anomalies.
 */
export function detectLatencyAnomalies(
  events: Event[],
  service: string,
  options?: RollingBaselineOptions,
): AnomalyResult[] {
  const groups = groupLatencyEvents(events, service);
  if (groups.size === 0) {
    return [toAnomalyResult("duration_ms", service, emptyRollingResult())];
  }
  const results: AnomalyResult[] = [];
  for (const [operation, groupEvents] of groups.entries()) {
    const points = groupEvents.map((e) => ({
      timestamp: e.timestamp,
      value: e.duration_ms as number,
      deployment_id: e.deployment_id,
    }));
    const result = scoreRollingBaseline(points, options ?? {}, durationZScoreOf);
    results.push(toAnomalyResult("duration_ms", service, result, operation));
  }
  results.sort(compareLatencyAnomalies);
  return results;
}

export function detectLatencyAnomaly(
  events: Event[],
  service: string,
  options?: RollingBaselineOptions,
): AnomalyResult {
  return detectLatencyAnomalies(events, service, options)[0]!;
}

export function detectErrorRateAnomaly(
  events: Event[],
  service: string,
  options?: RollingBaselineOptions,
): AnomalyResult {
  const points = events
    .filter((e) => e.service === service)
    .map((e) => ({
      timestamp: e.timestamp,
      value: e.severity === "error" || e.severity === "critical" ? 1 : 0,
      deployment_id: e.deployment_id,
    }));
  const result = computeRollingBaseline(points, options);
  return toAnomalyResult("error_rate", service, result);
}

export function detectMetricValueAnomaly(
  events: Event[],
  service: string,
  metricName: string,
  options?: RollingBaselineOptions,
): AnomalyResult {
  const points = events
    .filter(
      (e) =>
        e.service === service &&
        e.type === "metric" &&
        e.attributes?.["name"] === metricName &&
        typeof e.attributes?.["value"] === "number",
    )
    .map((e) => ({
      timestamp: e.timestamp,
      value: e.attributes["value"] as number,
      deployment_id: e.deployment_id,
    }));
  const result = computeRollingBaseline(points, options);
  return toAnomalyResult(`metric:${metricName}`, service, result);
}

export type AnomalyEvent = Pick<
  Event,
  "type" | "service" | "duration_ms" | "severity" | "attributes"
>;

function eventValue(event: AnomalyEvent, metric: string): number | null {
  if (metric === "duration_ms") return event.duration_ms;
  if (event.type !== "metric" || metric !== `metric:${event.attributes?.["name"]}`) return null;
  const value = event.attributes["value"];
  return typeof value === "number" ? value : null;
}

export function matchesAnomalyEvent(
  event: AnomalyEvent,
  anomaly: Pick<AnomalyResult, "service" | "metric" | "operation">,
): boolean {
  if (event.service !== anomaly.service) return false;
  if (anomaly.metric === "duration_ms") {
    if (event.duration_ms === null) return false;
    return anomaly.operation === undefined || latencyOperationMatches(event, anomaly.operation);
  }
  if (anomaly.metric === "error_rate") {
    return event.severity === "error" || event.severity === "critical";
  }
  if (anomaly.metric.startsWith("metric:")) {
    const metricName = anomaly.metric.slice("metric:".length);
    return event.type === "metric" && event.attributes?.["name"] === metricName;
  }
  return false;
}

/**
 * Anomalies cover every request of a service (or one operation for latency). This tells
 * whether one event is part of the anomaly: it failed, or its own value is out of the
 * normal range on the same side.
 */
export function contributesToAnomaly(
  event: AnomalyEvent,
  anomaly: AnomalyResult,
  zScoreThreshold: number = DEFAULT_Z_SCORE_THRESHOLD,
): boolean {
  if (!anomaly.is_anomalous || event.service !== anomaly.service) return false;
  if (anomaly.metric === "error_rate") {
    return event.severity === "error" || event.severity === "critical";
  }
  if (
    anomaly.metric === "duration_ms" &&
    anomaly.operation !== undefined &&
    !latencyOperationMatches(event, anomaly.operation)
  ) {
    return false;
  }
  const value = eventValue(event, anomaly.metric);
  if (value === null) return false;
  const score = anomaly.metric === "duration_ms" ? durationZScoreOf : zScoreOf;
  const zScore = score(value, anomaly.baseline);
  return (
    Math.abs(zScore) >= zScoreThreshold && Math.sign(zScore) === Math.sign(anomaly.z_score)
  );
}

export function detectAnomalies(
  events: Event[],
  service: string,
  options?: RollingBaselineOptions,
): AnomalyResult[] {
  const results: AnomalyResult[] = [];
  results.push(...detectLatencyAnomalies(events, service, options));
  results.push(detectErrorRateAnomaly(events, service, options));

  const metricNames = new Set<string>();
  for (const event of events) {
    if (event.service === service && event.type === "metric") {
      const name = event.attributes?.["name"];
      if (typeof name === "string") metricNames.add(name);
    }
  }
  for (const name of metricNames) {
    results.push(detectMetricValueAnomaly(events, service, name, options));
  }

  return results;
}

