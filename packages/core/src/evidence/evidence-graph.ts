import { Event } from "../event-model/event.schema.js";
import { CorrelatedTrace, SpanNode } from "../correlation/correlate.js";
import { AnomalyResult, matchesAnomalyEvent } from "../anomaly/baseline.js";
import { RedactionConfig, redactAttributes } from "./redact.js";

export type EvidenceEdgeType = "CALLED" | "FAILED" | "CAUSED" | "AFFECTED";

export interface EvidenceGraphNode {
  id: string;
  type: Event["type"];
  service: string;
  severity: Event["severity"];
  timestamp: string;
  in_evidence: boolean;
}

export interface EvidenceGraphEdge {
  from: string;
  to: string;
  type: EvidenceEdgeType;
  reason: string;
}

export interface EvidenceGraph {
  nodes: EvidenceGraphNode[];
  edges: EvidenceGraphEdge[];
}

const AFFECTED_WINDOW_MS = 5000;

function isFailedEvent(event: Event): boolean {
  if (event.severity === "error" || event.severity === "critical") return true;
  if (event.type === "tool_call" && event.attributes?.["status"] === "error") return true;
  if (event.type === "chain" && event.attributes?.["status"] === "error") return true;
  return false;
}

function timeOf(event: Event): number {
  return new Date(event.timestamp).getTime();
}

function walkSpanTree(
  nodes: SpanNode[],
  parentId: string | null,
  edges: EvidenceGraphEdge[],
  parentOf: Map<string, string>,
): void {
  for (const node of nodes) {
    if (parentId) {
      edges.push({
        from: parentId,
        to: node.event.id,
        type: "CALLED",
        reason: "parent span invoked child span",
      });
      parentOf.set(node.event.id, parentId);
    }
    walkSpanTree(node.children, node.event.id, edges, parentOf);
  }
}

function addChainRunIdEdges(
  events: Event[],
  edges: EvidenceGraphEdge[],
  parentOf: Map<string, string>,
): void {
  const chainEvents = events.filter((e) => e.type === "chain");
  const byRunId = new Map<string, Event>();
  for (const event of chainEvents) {
    const runId = event.attributes?.["run_id"];
    if (typeof runId === "string") byRunId.set(runId, event);
  }
  for (const event of chainEvents) {
    if (parentOf.has(event.id)) continue;
    const parentRunId = event.attributes?.["parent_run_id"];
    if (typeof parentRunId !== "string") continue;
    const parentEvent = byRunId.get(parentRunId);
    if (!parentEvent || parentEvent.id === event.id) continue;
    edges.push({
      from: parentEvent.id,
      to: event.id,
      type: "CALLED",
      reason: "parent chain step invoked child chain step",
    });
    parentOf.set(event.id, parentEvent.id);
  }
}

function addFailurePropagationEdges(
  events: Event[],
  edges: EvidenceGraphEdge[],
  parentOf: Map<string, string>,
): void {
  for (const event of events) {
    if (!isFailedEvent(event)) continue;
    const parentId = parentOf.get(event.id);
    if (!parentId) continue;
    edges.push({
      from: event.id,
      to: parentId,
      type: "FAILED",
      reason: `${event.service} ${event.type} failed, propagating failure to its caller`,
    });
  }
}

// The derived "metric:" prefix is not the original attribute key. Keep the
// name context so custom redaction fields can mask the label without affecting grouping.
export function redactMetricLabel(metric: string, config?: RedactionConfig): string {
  if (!config?.enabled || !metric.startsWith("metric:")) return metric;
  const name = metric.slice("metric:".length);
  return `metric:${redactAttributes({ name }, config).name as string}`;
}

function redactFieldValue(key: string, value: string, config: RedactionConfig): string {
  return redactAttributes({ [key]: value }, config)[key] as string;
}

function redactAnyField(keys: string[], value: string, config: RedactionConfig): string {
  for (const key of keys) {
    const masked = redactFieldValue(key, value, config);
    if (masked !== value) return masked;
  }
  return value;
}

/** Redact user-supplied parts of a latency operation label using their source attribute keys. */
export function redactOperationLabel(operation: string, config?: RedactionConfig): string {
  if (!config?.enabled) return operation;
  const colon = operation.indexOf(":");
  if (colon === -1) return operation;
  const eventType = operation.slice(0, colon);
  const detail = operation.slice(colon + 1);
  let maskedDetail: string;

  if (eventType === "trace") {
    const outbound = detail.startsWith("outbound ");
    const rest = outbound ? detail.slice("outbound ".length) : detail;
    const methodMatch = rest.match(/^([A-Z][A-Z0-9_-]*) (.+)$/);
    const prefix = `${outbound ? "outbound " : ""}${methodMatch ? `${methodMatch[1]} ` : ""}`;
    const target = methodMatch ? methodMatch[2]! : rest;
    maskedDetail = `${prefix}${redactAnyField(["route", "url"], target, config)}`;
  } else if (eventType === "llm_call" || eventType === "embedding") {
    const space = detail.indexOf(" ");
    if (space !== -1) {
      const provider = redactFieldValue("provider", detail.slice(0, space), config);
      const model = redactFieldValue("model", detail.slice(space + 1), config);
      maskedDetail = `${provider} ${model}`;
    } else {
      maskedDetail = redactAnyField(["model", "provider"], detail, config);
    }
  } else if (eventType === "vector_op") {
    const slash = detail.indexOf("/");
    const base = slash === -1 ? detail : detail.slice(0, slash);
    const collection = slash === -1 ? null : detail.slice(slash + 1);
    const space = base.indexOf(" ");
    const maskedBase =
      space !== -1
        ? `${redactFieldValue("db_provider", base.slice(0, space), config)} ${redactFieldValue("operation", base.slice(space + 1), config)}`
        : redactAnyField(["operation", "db_provider"], base, config);
    maskedDetail =
      collection !== null
        ? `${maskedBase}/${redactFieldValue("collection", collection, config)}`
        : maskedBase;
  } else if (eventType === "chain") {
    maskedDetail = redactFieldValue("chain_name", detail, config);
  } else if (eventType === "tool_call") {
    maskedDetail = redactFieldValue("tool_name", detail, config);
  } else {
    maskedDetail = redactAnyField(["operation", "name"], detail, config);
  }

  return `${eventType}:${maskedDetail}`;
}

export function formatAnomalyLabel(
  anomaly: Pick<AnomalyResult, "metric" | "operation">,
  config?: RedactionConfig,
): string {
  const metric = redactMetricLabel(anomaly.metric, config);
  if (!anomaly.operation) return metric;
  return `${metric} (${redactOperationLabel(anomaly.operation, config)})`;
}

function addAnomalyCausationEdges(
  events: Event[],
  anomalies: AnomalyResult[],
  edges: EvidenceGraphEdge[],
  redaction?: RedactionConfig,
): void {
  const anomalous = anomalies.filter((a) => a.is_anomalous);
  for (const anomaly of anomalous) {
    const matching = events
      .filter((e) => matchesAnomalyEvent(e, anomaly))
      .sort((a, b) => timeOf(a) - timeOf(b));
    if (matching.length === 0) continue;
    const trigger = matching[0];
    for (const event of events) {
      if (event.id === trigger.id) continue;
      if (event.service !== anomaly.service) continue;
      if (!isFailedEvent(event)) continue;
      if (timeOf(event) < timeOf(trigger)) continue;
      edges.push({
        from: trigger.id,
        to: event.id,
        type: "CAUSED",
        reason: `anomalous ${formatAnomalyLabel(anomaly, redaction)} on ${anomaly.service} precedes this failure`,
      });
    }
  }
}

function addCrossServiceAffectedEdges(
  events: Event[],
  edges: EvidenceGraphEdge[],
  parentOf: Map<string, string>,
): void {
  const failing = events.filter(isFailedEvent);
  for (const errorEvent of failing) {
    for (const other of events) {
      if (other.id === errorEvent.id) continue;
      if (other.service === errorEvent.service) continue;
      if (parentOf.get(other.id) === errorEvent.id) continue;
      if (parentOf.get(errorEvent.id) === other.id) continue;
      if (timeOf(other) < timeOf(errorEvent)) continue;

      const sameDeployment =
        errorEvent.deployment_id !== null && errorEvent.deployment_id === other.deployment_id;
      const withinWindow = timeOf(other) - timeOf(errorEvent) <= AFFECTED_WINDOW_MS;
      if (!sameDeployment && !withinWindow) continue;

      edges.push({
        from: errorEvent.id,
        to: other.id,
        type: "AFFECTED",
        reason: sameDeployment
          ? `same deployment as a failing ${errorEvent.service} event`
          : `occurs within the failure window of ${errorEvent.service}`,
      });
    }
  }
}

export function buildEvidenceGraph(
  trace: CorrelatedTrace,
  anomalies: AnomalyResult[],
  evidenceIds: Set<string>,
  redaction?: RedactionConfig,
): EvidenceGraph {
  const nodes: EvidenceGraphNode[] = trace.events.map((event) => ({
    id: event.id,
    type: event.type,
    service: event.service,
    severity: event.severity,
    timestamp: event.timestamp,
    in_evidence: evidenceIds.has(event.id),
  }));

  const edges: EvidenceGraphEdge[] = [];
  const parentOf = new Map<string, string>();

  walkSpanTree(trace.span_tree, null, edges, parentOf);
  addChainRunIdEdges(trace.events, edges, parentOf);
  addFailurePropagationEdges(trace.events, edges, parentOf);
  addAnomalyCausationEdges(trace.events, anomalies, edges, redaction);
  addCrossServiceAffectedEdges(trace.events, edges, parentOf);

  return { nodes, edges };
}
