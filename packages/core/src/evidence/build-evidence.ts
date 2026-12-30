import { Event } from "../event-model/event.schema.js";
import { CorrelatedTrace, SpanNode } from "../correlation/correlate.js";
import { TimeWindow } from "../correlation/join-keys.js";
import { AnomalyResult } from "../anomaly/baseline.js";
import {
  RedactionConfig,
  DEFAULT_REDACTION_CONFIG,
  redactAttributes,
  redactEvent,
} from "./redact.js";
import {
  diagnoseRetrievalLayerWithReasons,
  RetrievalDiagnosis,
  RetrievalDiagnosisOptions,
  RetrievalSignal,
} from "./retrieval-diagnosis.js";
import {
  diagnoseChainStepsWithReasons,
  ChainStepDiagnosis,
  ChainStepDiagnosisOptions,
  ChainStepSignal,
} from "./chain-diagnosis.js";
import { buildEvidenceGraph, EvidenceGraph, redactMetricLabel } from "./evidence-graph.js";
import { detectTelemetryGaps, TelemetryFailure, TelemetryHealthReport } from "../telemetry/health.js";
import { detectWhatChanged, ChangeEvent } from "../change/what-changed.js";
import type { SimilarIncident } from "../incident/memory.js";

export interface TraceSummary {
  services: string[];
  deployment_ids: string[];
  window: TimeWindow;
  event_count: number;
  error_count: number;
  chain_count: number;
  tool_call_count: number;
  llm_call_count: number;
  embedding_count: number;
  vector_op_count: number;
  correlation_strategy?: "span_hierarchy" | "time_window";
}

export interface EvidenceItem {
  id: string;
  type: Event["type"];
  service: string;
  timestamp: string;
  duration_ms: number | null;
  severity: Event["severity"];
  relevance_score: number;
  reason: string;
  attributes: Record<string, unknown>;
}

export interface EvidenceObject {
  trace_id: string;
  generated_at: string;
  summary: TraceSummary;
  anomalies: AnomalyResult[];
  evidence: EvidenceItem[];
  redaction_applied: boolean;
  retrieval_diagnosis: RetrievalDiagnosis;
  chain_step_diagnosis: ChainStepDiagnosis;
  evidence_graph: EvidenceGraph;
  telemetry_health: TelemetryHealthReport;
  what_changed: ChangeEvent[];
  similar_historical_incidents: SimilarIncident[];
}

export interface BuildEvidenceOptions {
  maxEvidenceItems?: number;
  redactionConfig?: RedactionConfig;
  retrievalDiagnosisOptions?: RetrievalDiagnosisOptions;
  chainStepDiagnosisOptions?: ChainStepDiagnosisOptions;
}

/** Raw identity metadata, kept internal to incident matching and attribution. */
export interface IncidentIdentity {
  anomalies: AnomalyResult[];
  reasons: Map<string, string>;
}

const DEFAULT_MAX_EVIDENCE_ITEMS = 25;

function anomalyMatchesEvent(event: Event, anomaly: AnomalyResult): boolean {
  if (anomaly.service !== event.service) return false;
  if (anomaly.metric === "duration_ms") return event.duration_ms !== null;
  if (anomaly.metric === "error_rate") {
    return event.severity === "error" || event.severity === "critical";
  }
  if (anomaly.metric.startsWith("metric:")) {
    const metricName = anomaly.metric.slice("metric:".length);
    return (
      event.type === "metric" && event.attributes?.["name"] === metricName
    );
  }
  return false;
}

function groupRetrievalSignalsByEvent(
  signals: RetrievalSignal[],
): Map<string, RetrievalSignal[]> {
  const map = new Map<string, RetrievalSignal[]>();
  for (const signal of signals) {
    const existing = map.get(signal.event_id) ?? [];
    existing.push(signal);
    map.set(signal.event_id, existing);
  }
  return map;
}

function bestRetrievalSignal(signals: RetrievalSignal[]): RetrievalSignal {
  return signals.reduce((best, current) =>
    current.severity === "high" && best.severity !== "high" ? current : best,
  );
}

function retrievalSignalScore(signal: RetrievalSignal): number {
  return signal.severity === "high" ? 85 : 78;
}

function groupChainStepSignalsByEvent(
  signals: ChainStepSignal[],
): Map<string, ChainStepSignal[]> {
  const map = new Map<string, ChainStepSignal[]>();
  for (const signal of signals) {
    const existing = map.get(signal.event_id) ?? [];
    existing.push(signal);
    map.set(signal.event_id, existing);
  }
  return map;
}

function bestChainStepSignal(signals: ChainStepSignal[]): ChainStepSignal {
  return signals.reduce((best, current) =>
    current.severity === "high" && best.severity !== "high" ? current : best,
  );
}

function chainStepSignalScore(signal: ChainStepSignal): number {
  return signal.severity === "high" ? 92 : 80;
}

function scoreEvent(
  event: Event,
  anomalies: AnomalyResult[],
  retrievalSignalsByEvent: Map<string, RetrievalSignal[]>,
  chainStepSignalsByEvent: Map<string, ChainStepSignal[]>,
  redaction: RedactionConfig,
  rawReasons: ReadonlyMap<RetrievalSignal | ChainStepSignal, string>,
): { score: number; reason: string; rawReason?: string } {
  const chainStepSignals = chainStepSignalsByEvent.get(event.id);
  if (chainStepSignals && chainStepSignals.length > 0) {
    const signal = bestChainStepSignal(chainStepSignals);
    return { score: chainStepSignalScore(signal), reason: signal.reason, rawReason: rawReasons.get(signal) };
  }

  if (event.severity === "critical") {
    return { score: 100, reason: "critical severity event" };
  }
  if (event.severity === "error") {
    return { score: 90, reason: "error severity event" };
  }

  if (event.type === "tool_call" && event.attributes?.["status"] === "error") {
    return { score: 88, reason: "tool call failed" };
  }
  if (event.type === "chain" && event.attributes?.["status"] === "error") {
    return { score: 88, reason: "chain step failed" };
  }

  const retrievalSignals = retrievalSignalsByEvent.get(event.id);
  if (retrievalSignals && retrievalSignals.length > 0) {
    const signal = bestRetrievalSignal(retrievalSignals);
    return { score: retrievalSignalScore(signal), reason: signal.reason, rawReason: rawReasons.get(signal) };
  }

  const anomalousMatch = anomalies
    .filter((a) => a.is_anomalous && anomalyMatchesEvent(event, a))
    .sort((a, b) => Math.abs(b.z_score) - Math.abs(a.z_score))[0];

  if (anomalousMatch) {
    return {
      score: 70 + Math.min(20, Math.abs(anomalousMatch.z_score)),
      reason: `contributes to anomalous ${redactMetricLabel(anomalousMatch.metric, redaction)} on ${anomalousMatch.service}`,
      rawReason: `contributes to anomalous ${anomalousMatch.metric} on ${anomalousMatch.service}`,
    };
  }

  if (event.duration_ms !== null && event.duration_ms > 0) {
    return {
      score: 20 + Math.min(30, event.duration_ms / 100),
      reason: "duration contributes to trace timeline",
    };
  }

  return { score: 5, reason: "included for trace timeline context" };
}

function buildSummary(trace: CorrelatedTrace): TraceSummary {
  return {
    services: trace.services,
    deployment_ids: trace.deployment_ids,
    window: trace.window,
    event_count: trace.events.length,
    error_count: trace.errors.length,
    chain_count: trace.chains.length,
    tool_call_count: trace.tool_calls.length,
    llm_call_count: trace.llm_calls.length,
    embedding_count: trace.embeddings.length,
    vector_op_count: trace.vector_ops.length,
    correlation_strategy: trace.correlation_strategy,
  };
}

// Redact the events used for evidence output; diagnostics use raw observations
// and redact their own rendered fields using the original attribute names.
function redactEvidenceTrace(trace: CorrelatedTrace, config: RedactionConfig): CorrelatedTrace {
  if (!config.enabled) return trace;
  const events = trace.events.map((event) => redactEvent(event, config));
  const byId = new Map(events.map((event) => [event.id, event]));
  const redact = (event: Event) => byId.get(event.id) ?? redactEvent(event, config);
  const redactSpans = (nodes: SpanNode[]): SpanNode[] =>
    nodes.map((node) => ({
      ...node,
      event: redact(node.event),
      children: redactSpans(node.children),
    }));
  return {
    ...trace,
    events,
    logs: trace.logs.map(redact),
    metrics: trace.metrics.map(redact),
    errors: trace.errors.map(redact),
    chains: trace.chains.map(redact),
    tool_calls: trace.tool_calls.map(redact),
    llm_calls: trace.llm_calls.map(redact),
    embeddings: trace.embeddings.map(redact),
    vector_ops: trace.vector_ops.map(redact),
    span_tree: redactSpans(trace.span_tree),
  };
}

export function buildEvidence(
  rawTrace: CorrelatedTrace,
  anomalies: AnomalyResult[],
  options: BuildEvidenceOptions = {},
  rawHistoricalEvents: Event[] = [],
  telemetryFailures: TelemetryFailure[] = [],
): EvidenceObject {
  return buildEvidenceWithIdentity(rawTrace, anomalies, options, rawHistoricalEvents, telemetryFailures).evidence;
}

/** Build display evidence and its internal identity in the same diagnostic pass. */
export function buildEvidenceWithIdentity(
  rawTrace: CorrelatedTrace,
  anomalies: AnomalyResult[],
  options: BuildEvidenceOptions = {},
  rawHistoricalEvents: Event[] = [],
  telemetryFailures: TelemetryFailure[] = [],
): { evidence: EvidenceObject; identity: IncidentIdentity } {
  const maxItems = options.maxEvidenceItems ?? DEFAULT_MAX_EVIDENCE_ITEMS;
  const redactionConfig = options.redactionConfig ?? DEFAULT_REDACTION_CONFIG;
  const trace = redactEvidenceTrace(rawTrace, redactionConfig);
  // Match and classify original events; redaction must not collapse identities
  // or hide the attributes that distinguish an empty or slow operation.
  const { diagnosis: retrievalDiagnosis, rawReasons: rawRetrievalReasons } = diagnoseRetrievalLayerWithReasons(
    rawTrace,
    options.retrievalDiagnosisOptions,
    redactionConfig,
  );
  const retrievalSignalsByEvent = groupRetrievalSignalsByEvent(
    retrievalDiagnosis.signals,
  );
  const chainRedaction = options.chainStepDiagnosisOptions?.redactionConfig;
  const { diagnosis: chainStepDiagnosis, rawReasons: rawChainReasons } = diagnoseChainStepsWithReasons(
    rawTrace,
    rawHistoricalEvents,
    {
      ...options.chainStepDiagnosisOptions,
      redactionConfig:
        redactionConfig.enabled && chainRedaction?.enabled
          ? { ...redactionConfig, fields: [...redactionConfig.fields, ...chainRedaction.fields] }
          : redactionConfig.enabled ? redactionConfig : (chainRedaction ?? redactionConfig),
    },
  );
  const chainStepSignalsByEvent = groupChainStepSignalsByEvent(
    chainStepDiagnosis.signals,
  );
  const rawReasons = new Map<RetrievalSignal | ChainStepSignal, string>([
    ...rawRetrievalReasons,
    ...rawChainReasons,
  ]);

  const scored = rawTrace.events.map((event, index) => {
    const { score, reason, rawReason } = scoreEvent(
      event,
      anomalies,
      retrievalSignalsByEvent,
      chainStepSignalsByEvent,
      redactionConfig,
      rawReasons,
    );
    return { event: trace.events[index]!, score, reason, rawReason: rawReason ?? reason };
  });

  scored.sort((a, b) => b.score - a.score);

  const selected = scored.slice(0, maxItems);
  const identity: IncidentIdentity = {
    anomalies,
    reasons: new Map(selected.map(({ event, rawReason }) => [event.id, rawReason])),
  };
  const evidence: EvidenceItem[] = selected.map(
    ({ event, score, reason }) => {
      return {
        id: event.id,
        type: event.type,
        service: event.service,
        timestamp: event.timestamp,
        duration_ms: event.duration_ms,
        severity: event.severity,
        relevance_score: Math.round(score * 100) / 100,
        reason,
        attributes: event.attributes,
      };
    },
  );

  const evidenceGraph = buildEvidenceGraph(
    rawTrace,
    anomalies,
    new Set(evidence.map((item) => item.id)),
    redactionConfig,
  );

  const telemetryHealth: TelemetryHealthReport = {
    dropped_event_count: telemetryFailures.length,
    recent_failures: redactionConfig.enabled
      ? telemetryFailures.map((failure) => ({
          ...failure,
          reason: redactAttributes({ reason: failure.reason }, redactionConfig).reason as string,
        }))
      : telemetryFailures,
    // A nearby event still shows that its service was reporting at that moment.
    gaps: detectTelemetryGaps([...trace.events, ...trace.nearby_context], trace.window),
  };

  const whatChanged = detectWhatChanged(rawTrace, rawHistoricalEvents, anomalies, redactionConfig);

  const result: EvidenceObject = {
    trace_id: trace.trace_id,
    generated_at: new Date().toISOString(),
    summary: buildSummary(trace),
    anomalies: redactionConfig.enabled
      ? anomalies.map((anomaly) => ({ ...anomaly, metric: redactMetricLabel(anomaly.metric, redactionConfig) }))
      : anomalies,
    evidence,
    redaction_applied: redactionConfig.enabled,
    retrieval_diagnosis: retrievalDiagnosis,
    chain_step_diagnosis: chainStepDiagnosis,
    evidence_graph: evidenceGraph,
    telemetry_health: telemetryHealth,
    what_changed: whatChanged,
    similar_historical_incidents: [],
  };
  return { evidence: result, identity };
}
