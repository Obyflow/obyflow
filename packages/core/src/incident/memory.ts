import { SqliteStore } from "../storage/sqlite-store.js";
import type { IncidentResolutionStatus } from "../storage/sqlite-store.js";
import type { EvidenceObject, IncidentIdentity } from "../evidence/build-evidence.js";
import { RedactionConfig, redactAttributes } from "../evidence/redact.js";
import { TimeWindow } from "../correlation/join-keys.js";
import { AnomalyEvent, contributesToAnomaly } from "../anomaly/baseline.js";

export interface IncidentFingerprint {
  services: string[];
  anomaly_types: string[];
  change_types: string[];
  error_signatures: string[];
}

export interface SimilarIncident {
  incident_id: string;
  trace_id: string;
  window: TimeWindow;
  similarity: number;
  shared_tokens: string[];
  summary: string | null;
  resolution_status: IncidentResolutionStatus | null;
  resolution_notes: string | null;
  applied_recommendation: string | null;
  resolved_at: string | null;
}

const MAX_ERROR_SIGNATURES = 10;
const DEFAULT_SIMILARITY_LIMIT = 3;
const DEFAULT_MIN_SIMILARITY = 0.15;
const DEFAULT_LOOKBACK_INCIDENTS = 200;

export function computeFingerprint(evidence: EvidenceObject): IncidentFingerprint {
  const services = Array.from(new Set(evidence.summary.services)).sort();

  const anomalyTypes = Array.from(
    new Set(
      evidence.anomalies
        .filter((a) => a.is_anomalous)
        .map((a) =>
          a.operation ? `${a.service}:${a.metric}:${a.operation}` : `${a.service}:${a.metric}`,
        ),
    ),
  ).sort();

  const changeTypes = Array.from(
    new Set(evidence.what_changed.map((c) => `${c.service}:${c.type}`)),
  ).sort();

  const errorSignatures = Array.from(
    new Set(
      evidence.evidence
        .filter((item) => item.severity === "error" || item.severity === "critical")
        .map((item) => `${item.service}:${item.type}:${item.reason}`),
    ),
  )
    .sort()
    .slice(0, MAX_ERROR_SIGNATURES);

  return {
    services,
    anomaly_types: anomalyTypes,
    change_types: changeTypes,
    error_signatures: errorSignatures,
  };
}

export function fingerprintToTokens(fingerprint: IncidentFingerprint): string[] {
  const anomalyTokens = new Set<string>();
  for (const entry of fingerprint.anomaly_types) {
    const durationSuffix = entry.indexOf(":duration_ms:");
    if (durationSuffix !== -1) {
      // Keep coarse service:duration_ms alongside operation-specific tokens so
      // historical incidents recorded before per-operation baselining still match.
      anomalyTokens.add(`anom:${entry.slice(0, durationSuffix)}:duration_ms`);
    }
    anomalyTokens.add(`anom:${entry}`);
  }
  return [
    ...fingerprint.services.map((s) => `svc:${s}`),
    ...anomalyTokens,
    ...fingerprint.change_types.map((c) => `chg:${c}`),
    ...fingerprint.error_signatures.map((e) => `err:${e}`),
  ];
}

export function jaccardSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersectionSize = 0;
  for (const token of setA) {
    if (setB.has(token)) intersectionSize += 1;
  }
  const unionSize = new Set([...setA, ...setB]).size;
  if (unionSize === 0) return 0;
  return intersectionSize / unionSize;
}

export function findSimilarIncidents(
  store: SqliteStore,
  fingerprint: IncidentFingerprint,
  excludeTraceId: string,
  limit: number = DEFAULT_SIMILARITY_LIMIT,
  minSimilarity: number = DEFAULT_MIN_SIMILARITY,
): SimilarIncident[] {
  const targetTokens = fingerprintToTokens(fingerprint);
  if (targetTokens.length === 0) return [];

  const rows = store.getRecentIncidents(DEFAULT_LOOKBACK_INCIDENTS);
  const seenTraceIds = new Set<string>();
  const results: SimilarIncident[] = [];

  for (const row of rows) {
    if (row.trace_id === excludeTraceId) continue;
    if (seenTraceIds.has(row.trace_id)) continue;
    seenTraceIds.add(row.trace_id);
    let candidateFingerprint: IncidentFingerprint;
    try {
      candidateFingerprint = JSON.parse(row.fingerprint) as IncidentFingerprint;
    } catch {
      continue;
    }
    const candidateTokens = fingerprintToTokens(candidateFingerprint);
    const sharedTokens = targetTokens.filter((t) => candidateTokens.includes(t));
    const similarity = jaccardSimilarity(targetTokens, candidateTokens);
    if (similarity < minSimilarity) continue;

    results.push({
      incident_id: row.id,
      trace_id: row.trace_id,
      window: { start: row.window_start, end: row.window_end },
      similarity: Math.round(similarity * 1000) / 1000,
      shared_tokens: sharedTokens,
      summary: row.summary,
      resolution_status: (row.resolution_status as IncidentResolutionStatus | null) ?? null,
      resolution_notes: row.resolution_notes,
      applied_recommendation: row.applied_recommendation,
      resolved_at: row.resolved_at,
    });
  }

  results.sort((a, b) => b.similarity - a.similarity);
  return results.slice(0, limit);
}

/** Match raw identities and only then render shared tokens and historical text.
 * Raw fingerprints stay in the local incident index, compatible with existing CLI history.
 * Evidence-time redaction applies to the returned matches, not to their identities.
 */
export function matchIncidentEvidence(
  store: SqliteStore,
  evidence: EvidenceObject,
  identity: IncidentIdentity,
  excludeTraceId: string,
  config: RedactionConfig,
): { fingerprint: IncidentFingerprint; incidents: SimilarIncident[] } {
  const fingerprint = computeFingerprint({
    ...evidence,
    anomalies: identity.anomalies,
    evidence: evidence.evidence.map((item) => ({ ...item, reason: identity.reasons.get(item.id) ?? item.reason })),
  });
  const matches = findSimilarIncidents(store, fingerprint, excludeTraceId);

  // Map each raw token to the display value from its source field. A generic
  // string scrub alone would miss a custom field such as chain_name or name.
  const displayTokens = new Map<string, string>();
  for (const [index, anomaly] of identity.anomalies.entries()) {
    const display = evidence.anomalies[index];
    if (display) {
      displayTokens.set(
        `anom:${anomaly.service}:${anomaly.metric}`,
        `anom:${display.service}:${display.metric}`,
      );
      if (anomaly.operation) {
        displayTokens.set(
          `anom:${anomaly.service}:${anomaly.metric}:${anomaly.operation}`,
          `anom:${display.service}:${display.metric}:${display.operation ?? "[REDACTED]"}`,
        );
      }
    }
  }
  for (const item of evidence.evidence) {
    if (item.severity !== "error" && item.severity !== "critical") continue;
    const rawReason = identity.reasons.get(item.id) ?? item.reason;
    displayTokens.set(`err:${item.service}:${item.type}:${rawReason}`, `err:${item.service}:${item.type}:${item.reason}`);
  }
  const incidents = matches.map((incident) => {
    const fields = redactAttributes({
      summary: incident.summary,
      resolution_notes: incident.resolution_notes,
      applied_recommendation: incident.applied_recommendation,
    }, config);
    return {
      ...incident,
      shared_tokens: incident.shared_tokens.map((token) => {
        // The service and change categories contain structural service/type
        // identifiers; an anomalous or error token must have a display source.
        const display = token.startsWith("anom:") || token.startsWith("err:")
          ? displayTokens.get(token) ?? "[REDACTED]" : token;
        return redactAttributes({ reason: display }, config).reason as string;
      }),
      summary: fields.summary as string | null,
      resolution_notes: fields.resolution_notes as string | null,
      applied_recommendation: fields.applied_recommendation as string | null,
    };
  });
  return { fingerprint, incidents };
}

export function buildIncidentSummaryLine(evidence: EvidenceObject): string {
  const services = evidence.summary.services.join(", ") || "unknown service(s)";
  const errorCount = evidence.summary.error_count;
  const anomalyCount = evidence.anomalies.filter((a) => a.is_anomalous).length;
  const changeCount = evidence.what_changed.length;
  return `${services}: ${errorCount} error(s), ${anomalyCount} anomaly signal(s), ${changeCount} change(s)`;
}

export function recordIncidentFingerprint(
  store: SqliteStore,
  traceId: string,
  window: TimeWindow,
  fingerprint: IncidentFingerprint,
  summary: string,
): void {
  store.recordIncident({
    traceId,
    windowStart: window.start,
    windowEnd: window.end,
    services: fingerprint.services,
    fingerprint: JSON.stringify(fingerprint),
    summary,
  });
}

export interface ShouldRecordIncidentOptions {
  /** All events of the trace. Defaults to the evidence items, which can be capped or redacted. */
  events?: AnomalyEvent[];
  zScoreThreshold?: number;
}

export function shouldRecordIncident(
  evidence: EvidenceObject,
  options: ShouldRecordIncidentOptions = {},
): boolean {
  const events = options.events ?? evidence.evidence;
  // Anomalies are measured across the whole service, so another request can cause one.
  const hasAnomaly = evidence.anomalies.some((anomaly) =>
    events.some((event) => contributesToAnomaly(event, anomaly, options.zScoreThreshold)),
  );
  // The first value ever seen for a service is not a change from anything, so on its own it
  // does not make a healthy trace an incident.
  const hasChange = evidence.what_changed.some((change) => change.from_value !== null);
  return evidence.summary.error_count > 0 || hasAnomaly || hasChange;
}

export interface RecordResolutionInput {
  traceId: string;
  status: IncidentResolutionStatus;
  notes?: string | null;
  appliedRecommendation?: string | null;
}

export function recordIncidentResolution(
  store: SqliteStore,
  input: RecordResolutionInput,
): boolean {
  const updated = store.resolveIncident({
    traceId: input.traceId,
    status: input.status,
    notes: input.notes ?? null,
    appliedRecommendation: input.appliedRecommendation ?? null,
  });
  return updated !== null;
}

export function computeResolutionInsight(incidents: SimilarIncident[]): string | null {
  const withResolution = incidents.filter((i) => i.resolution_status !== null);
  if (withResolution.length === 0) return null;

  const resolvedCount = withResolution.filter((i) => i.resolution_status === "resolved").length;
  const recommendationCounts = new Map<string, number>();
  for (const incident of withResolution) {
    if (incident.resolution_status !== "resolved" || !incident.applied_recommendation) continue;
    const key = incident.applied_recommendation.trim();
    if (!key) continue;
    recommendationCounts.set(key, (recommendationCounts.get(key) ?? 0) + 1);
  }

  let topRecommendation: string | null = null;
  let topCount = 0;
  for (const [recommendation, count] of recommendationCounts) {
    if (count > topCount) {
      topRecommendation = recommendation;
      topCount = count;
    }
  }

  const base = `${resolvedCount} of ${withResolution.length} similar past incident(s) were marked resolved.`;
  if (topRecommendation && topCount > 0) {
    return `${base} Most frequently applied fix (${topCount}x): ${topRecommendation}`;
  }
  return base;
}
