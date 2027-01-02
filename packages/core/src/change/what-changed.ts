import { Event } from "../event-model/event.schema.js";
import { CorrelatedTrace } from "../correlation/correlate.js";
import { AnomalyResult } from "../anomaly/baseline.js";
import { RedactionConfig, redactAttributes } from "../evidence/redact.js";

export type ChangeType = "deployment" | "commit" | "config" | "feature_flag" | "model_version" | "dependency";

export interface ChangeEvent {
  type: ChangeType;
  service: string;
  from_deployment_id: string | null;
  to_deployment_id: string;
  from_value: string | null;
  to_value: string;
  detected_at: string;
  ms_before_incident_window: number;
  correlated_anomaly_count: number;
  relevance_score: number;
  reason: string;
}

const RECENT_CHANGE_WINDOW_MS = 5 * 60 * 1000;
const MIN_OVERLAP_SILENCE_MS = 30_000;

interface AttributeChangeSpec {
  type: ChangeType;
  key: string;
  label: string;
}

const ATTRIBUTE_CHANGE_SPECS: AttributeChangeSpec[] = [
  { type: "commit", key: "git_sha", label: "commit" },
  { type: "config", key: "config_hash", label: "config" },
  { type: "feature_flag", key: "feature_flags", label: "feature flag set" },
  { type: "model_version", key: "model_version", label: "model/prompt version" },
  { type: "dependency", key: "dependency_versions", label: "dependency set" },
];

function normalizeAttrValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    if (Array.isArray(value)) {
      return JSON.stringify([...value].sort());
    }
    if (typeof value === "object") {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(value as Record<string, unknown>).sort()) {
        sorted[k] = (value as Record<string, unknown>)[k];
      }
      return JSON.stringify(sorted);
    }
  } catch {
    return null;
  }
  return null;
}

function readAttrValue(event: Event, key: string): string | null {
  const raw = event.resource_attributes ? event.resource_attributes[key] : undefined;
  return normalizeAttrValue(raw);
}

type ReadValue = (event: Event) => string | null;
type Observation = { event: Event; value: string; overlappingRelease?: string; sameReplica?: boolean };

function firstInWindow(events: Event[], service: string, read: ReadValue): Observation | null {
  let first: Observation | null = null;
  let earliest = Infinity;
  for (const event of events) {
    if (event.service !== service) continue;
    const time = Date.parse(event.timestamp);
    if (time >= earliest) continue;
    const value = read(event);
    if (value === null) continue;
    first = { event, value };
    earliest = time;
  }
  return first;
}

// History is newest first and restricted to one service before the trace.
function previousObservation(
  history: { event: Event; time: number }[],
  current: Observation,
  beforeMs: number,
  read: ReadValue,
  kind: "release" | "attribute",
): Observation | null {
  const { host, container } = current.event;
  // Several replicas can share a host. Only a container identifies one.
  if (container) {
    for (const { event, time } of history) {
      if (time < beforeMs - RECENT_CHANGE_WINDOW_MS) break;
      if (host && event.host !== host) continue;
      if (event.container !== container) continue;
      const value = read(event);
      if (value !== null) return { event, value, sameReplica: true };
    }
  }

  // Read newest first, counting runs of latest, current, latest, current.
  // A single switch can be a rollback, so require two pairs and a recent
  // sighting of current. Measure silence from the padded window start.
  // For deployment IDs and commit SHAs, allow at least 30 s of silence
  // during light traffic and skip briefly interleaved third releases.
  let latest: Observation | null = null;
  let runs = 0;
  let lastSeen = 0;
  let lastTime = beforeMs;
  let sinceCurrent = 0;
  let betweenRuns = 0;
  let thirdReleaseEnd: number | undefined;
  for (const { event, time } of history) {
    if (latest && time < beforeMs - RECENT_CHANGE_WINDOW_MS) break;
    const value = read(event);
    if (value === null) continue;
    latest ??= { event, value };
    if (value !== latest.value && value !== current.value) {
      if (kind !== "release") break;
      // A sustained stretch of other releases separates two rollouts.
      thirdReleaseEnd ??= time;
      if (thirdReleaseEnd - time >= MIN_OVERLAP_SILENCE_MS) break;
      continue;
    }
    thirdReleaseEnd = undefined;
    if (latest.value === current.value) return latest;
    if (value === latest.value) {
      if (runs < 2) sinceCurrent++;
      else betweenRuns++;
    }
    if (time >= lastTime) continue;
    lastTime = time;
    const expected = runs % 2 === 0 ? latest.value : current.value;
    if (value !== expected) continue;
    runs++;
    if (runs === 2) lastSeen = time;
    if (runs === 4) {
      const interval = lastSeen - time;
      // A longer run than during overlap suggests the new release took over.
      const quiet = sinceCurrent <= Math.max(3, 2 * betweenRuns);
      const maxSilence = kind === "release" && quiet
        ? Math.max(2 * interval, MIN_OVERLAP_SILENCE_MS)
        : 2 * interval;
      if (beforeMs - lastSeen <= maxSilence) {
        // Only a confirmed release overlap carries the other release's ID,
        // not a matching latest observation or a same-container shortcut.
        return kind === "release" ? { event, value, overlappingRelease: latest.value } : { event, value };
      }
      return latest;
    }
  }
  return latest;
}

function scoreChange(
  previousExists: boolean,
  service: string,
  detectedAtMs: number,
  windowStartMs: number,
  anomalies: AnomalyResult[],
): { score: number; relatedAnomalies: AnomalyResult[]; msBeforeIncidentWindow: number } {
  const msBeforeIncidentWindow = Math.max(0, windowStartMs - detectedAtMs);
  const relatedAnomalies = anomalies.filter(
    (anomaly) => anomaly.service === service && anomaly.is_anomalous,
  );
  let score = previousExists ? 2 : 1;
  score += relatedAnomalies.length;
  if (msBeforeIncidentWindow <= RECENT_CHANGE_WINDOW_MS) score += 1;
  return { score, relatedAnomalies, msBeforeIncidentWindow };
}

// Keep the original attribute key and structure until redaction is complete.
// Redacting a serialized object without this context can miss sensitive child keys.
function displayAttrValue(event: Event, key: string, config?: RedactionConfig): string | null {
  const value = event.resource_attributes?.[key];
  return normalizeAttrValue(config?.enabled ? redactAttributes({ [key]: value }, config)[key] : value);
}

function displayDeployment(value: string | null, config?: RedactionConfig): string | null {
  return config?.enabled
    ? redactAttributes({ deployment_id: value }, config).deployment_id as string | null
    : value;
}

export function detectWhatChanged(
  trace: CorrelatedTrace,
  historicalEvents: Event[],
  anomalies: AnomalyResult[],
  redaction?: RedactionConfig,
): ChangeEvent[] {
  const windowStartMs = new Date(trace.window.start).getTime();
  const changes: ChangeEvent[] = [];

  const history = historicalEvents
    .map((event) => ({ event, time: Date.parse(event.timestamp) }))
    .filter(({ time }) => time < windowStartMs)
    .sort((a, b) => b.time - a.time);
  const deployment = (event: Event) => event.deployment_id || null;

  for (const service of trace.services) {
    const serviceHistory = history.filter(({ event }) => event.service === service);
    const current = firstInWindow(trace.events, service, deployment);
    const previous = current
      ? previousObservation(serviceHistory, current, windowStartMs, deployment, "release")?.value ?? null
      : null;
    if (current && current.value !== previous) {
      const detectedAtMs = Date.parse(current.event.timestamp);
      const { score, relatedAnomalies, msBeforeIncidentWindow } = scoreChange(
        previous !== null,
        service,
        detectedAtMs,
        windowStartMs,
        anomalies,
      );
      const previousDisplay = displayDeployment(previous, redaction);
      const currentDisplay = displayDeployment(current.value, redaction) ?? "[REDACTED]";
      const reason = previous
        ? `${service} redeployed (${previousDisplay} -> ${currentDisplay}) shortly before the incident window`
        : `${service} started emitting telemetry under a new deployment (${currentDisplay}) with no prior deployment on record`;
      changes.push({
        type: "deployment",
        service,
        from_deployment_id: previousDisplay,
        to_deployment_id: currentDisplay,
        from_value: previousDisplay,
        to_value: currentDisplay,
        detected_at: current.event.timestamp,
        ms_before_incident_window: msBeforeIncidentWindow,
        correlated_anomaly_count: relatedAnomalies.length,
        relevance_score: score,
        reason: redaction?.enabled ? redactAttributes({ reason }, redaction).reason as string : reason,
      });
    }

    for (const spec of ATTRIBUTE_CHANGE_SPECS) {
      const read = (event: Event) => readAttrValue(event, spec.key);
      const currentEntry = firstInWindow(trace.events, service, read);
      if (!currentEntry) continue;
      const kind = spec.type === "commit" ? "release" : "attribute";
      let previousEntry = previousObservation(serviceHistory, currentEntry, windowStartMs, read, kind);
      const deploymentId = currentEntry.event.deployment_id;
      if ((spec.type === "config" || spec.type === "dependency") && deploymentId && !previousEntry?.sameReplica) {
        // A release can carry its own configuration and dependencies. The
        // attribute heuristic may have already selected an older observation,
        // so check which release supplied the newest comparable attribute.
        const otherDeploymentId = serviceHistory.find(({ event }) => read(event) !== null)?.event.deployment_id;
        if (otherDeploymentId && otherDeploymentId !== deploymentId) {
          const release = previousObservation(
            serviceHistory, { event: currentEntry.event, value: deploymentId },
            windowStartMs, deployment, "release",
          );
          // Require independent release-overlap evidence. Preserve the
          // ordinary comparison if current-release attributes are unavailable.
          if (release?.overlappingRelease === otherDeploymentId) {
            for (const { event, time } of serviceHistory) {
              if (time < windowStartMs - RECENT_CHANGE_WINDOW_MS) break;
              if (event.deployment_id !== deploymentId) continue;
              const value = read(event);
              if (value !== null) {
                previousEntry = { event, value };
                break;
              }
            }
          }
        }
      }
      const previousValue = previousEntry?.value ?? null;
      if (currentEntry.value === previousValue) continue;

      const detectedAtMs = new Date(currentEntry.event.timestamp).getTime();
      const { score, relatedAnomalies, msBeforeIncidentWindow } = scoreChange(
        previousValue !== null,
        service,
        detectedAtMs,
        windowStartMs,
        anomalies,
      );
      const previousDisplay = previousEntry ? displayAttrValue(previousEntry.event, spec.key, redaction) : null;
      const currentDisplay = displayAttrValue(currentEntry.event, spec.key, redaction) ?? "[REDACTED]";
      const reason = previousValue
        ? `${service} ${spec.label} changed (${previousDisplay} -> ${currentDisplay}) shortly before the incident window`
        : `${service} started emitting telemetry with a new ${spec.label} (${currentDisplay}) with no prior value on record`;

      changes.push({
        type: spec.type,
        service,
        from_deployment_id: null,
        to_deployment_id: currentDisplay,
        from_value: previousDisplay,
        to_value: currentDisplay,
        detected_at: currentEntry.event.timestamp,
        ms_before_incident_window: msBeforeIncidentWindow,
        correlated_anomaly_count: relatedAnomalies.length,
        relevance_score: score,
        reason: redaction?.enabled ? redactAttributes({ reason }, redaction).reason as string : reason,
      });
    }
  }

  changes.sort((a, b) => b.relevance_score - a.relevance_score);
  return changes;
}
