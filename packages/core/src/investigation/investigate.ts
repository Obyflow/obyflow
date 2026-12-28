import { SqliteStore, rowToEvent } from "../storage/sqlite-store.js";
import { Event } from "../event-model/event.schema.js";
import { correlateTrace, CorrelatedTrace } from "../correlation/correlate.js";
import {
  detectAnomalies,
  AnomalyResult,
  RollingBaselineOptions,
} from "../anomaly/baseline.js";
import {
  buildEvidence,
  BuildEvidenceOptions,
  EvidenceObject,
} from "../evidence/build-evidence.js";
import { assessConfidence, ConfidenceAssessment } from "../confidence/confidence.js";
import {
  computeFingerprint,
  findSimilarIncidents,
  buildIncidentSummaryLine,
  recordIncidentFingerprint,
  shouldRecordIncident,
} from "../incident/memory.js";
import { enrichChangesWithGitMetadata } from "../correlation/git-correlate.js";

export interface InvestigateOptions {
  windowPaddingMs?: number;
  baselineLookbackMs?: number;
  anomalyOptions?: RollingBaselineOptions;
  evidenceOptions?: BuildEvidenceOptions;
  gitRepoPath?: string;
  /** Store the incident so later investigations can find it. Defaults to true. */
  recordIncident?: boolean;
}

export interface InvestigationResult {
  trace: CorrelatedTrace;
  anomalies: AnomalyResult[];
  evidence: EvidenceObject;
  confidence: ConfidenceAssessment;
}

const DEFAULT_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_BASELINE_BUCKETS = 12;
const DEFAULT_ANOMALY_OPTIONS: RollingBaselineOptions = {
  useRobustStats: true,
  deploymentAware: true,
};

function computeLookbackMs(options?: RollingBaselineOptions): number {
  const windowMs = options?.windowMs ?? DEFAULT_WINDOW_MS;
  const baselineBuckets = options?.baselineBuckets ?? DEFAULT_BASELINE_BUCKETS;
  return (baselineBuckets + 1) * windowMs;
}

export function investigateTrace(
  store: SqliteStore,
  traceId: string,
  options: InvestigateOptions = {},
): InvestigationResult {
  const trace = correlateTrace(store, traceId, options.windowPaddingMs);
  const anomalyOptions: RollingBaselineOptions = {
    ...DEFAULT_ANOMALY_OPTIONS,
    ...options.anomalyOptions,
  };
  const lookbackMs =
    options.baselineLookbackMs ?? computeLookbackMs(anomalyOptions);

  const anomalies: AnomalyResult[] = [];
  const historicalEvents: Event[] = [];
  for (const service of trace.services) {
    const baselineStartIso = new Date(
      new Date(trace.window.start).getTime() - lookbackMs,
    ).toISOString();
    const rows = store.getByServiceWindow(service, baselineStartIso, trace.window.end);
    const events = rows.map(rowToEvent);
    anomalies.push(...detectAnomalies(events, service, anomalyOptions));
    for (const event of events) {
      if (Date.parse(event.timestamp) < Date.parse(trace.window.start)) {
        historicalEvents.push(event);
      }
    }
  }

  const telemetryFailureRows = store.getTelemetryFailures({
    sinceIso: trace.window.start,
    untilIso: trace.window.end,
    limit: 50,
  });
  const telemetryFailures = telemetryFailureRows.map((row) => ({
    id: row.id,
    timestamp: row.timestamp,
    service: row.service,
    operation: row.operation,
    reason: row.reason,
  }));

  const evidence = buildEvidence(
    trace,
    anomalies,
    options.evidenceOptions,
    historicalEvents,
    telemetryFailures,
  );
  if (options.gitRepoPath) {
    evidence.what_changed = enrichChangesWithGitMetadata(evidence.what_changed, {
      repoPath: options.gitRepoPath,
    });
  }

  const fingerprint = computeFingerprint(evidence);
  evidence.similar_historical_incidents = findSimilarIncidents(
    store,
    fingerprint,
    trace.trace_id,
  );
  if (options.recordIncident !== false && shouldRecordIncident(evidence)) {
    recordIncidentFingerprint(
      store,
      trace.trace_id,
      trace.window,
      fingerprint,
      buildIncidentSummaryLine(evidence),
    );
  }

  const confidence = assessConfidence(evidence);

  return { trace, anomalies, evidence, confidence };
}

export function findMostSevereTraceInWindow(
  store: SqliteStore,
  sinceIso: string,
  service?: string,
): string | null {
  const errorRows = store.getErrors({ service, sinceIso, limit: 500 });
  const counts = new Map<string, number>();

  for (const row of errorRows) {
    if (!row.trace_id) continue;
    counts.set(row.trace_id, (counts.get(row.trace_id) ?? 0) + 1);
  }

  let best: string | null = null;
  let bestCount = -1;
  for (const [traceId, count] of counts) {
    if (count > bestCount) {
      best = traceId;
      bestCount = count;
    }
  }

  return best;
}
