import { SqliteStore, rowToEvent } from "../storage/sqlite-store.js";
import { Event } from "../event-model/event.schema.js";
import { correlateTrace, CorrelatedTrace } from "../correlation/correlate.js";
import {
  detectAnomalies,
  AnomalyResult,
  RollingBaselineOptions,
} from "../anomaly/baseline.js";
import {
  buildEvidenceWithIdentity,
  BuildEvidenceOptions,
  EvidenceObject,
  IncidentIdentity,
} from "../evidence/build-evidence.js";
import { assessConfidence, ConfidenceAssessment } from "../confidence/confidence.js";
import {
  matchIncidentEvidence,
  buildIncidentSummaryLine,
  recordIncidentFingerprint,
  shouldRecordIncident,
} from "../incident/memory.js";
import { DEFAULT_REDACTION_CONFIG } from "../evidence/redact.js";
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
  return investigateTraceWithIdentity(store, traceId, options).result;
}

/** Internal variant for incident aggregation; the raw identity is not part of the public result. */
export function investigateTraceWithIdentity(
  store: SqliteStore,
  traceId: string,
  options: InvestigateOptions = {},
): { result: InvestigationResult; identity: IncidentIdentity } {
  const trace = correlateTrace(store, traceId, options.windowPaddingMs);
  const redaction = options.evidenceOptions?.redactionConfig ?? DEFAULT_REDACTION_CONFIG;
  const windowEnd = Date.parse(trace.window.end);
  const windowMs = options.anomalyOptions?.windowMs ?? DEFAULT_WINDOW_MS;
  const anomalyOptions: RollingBaselineOptions = {
    ...DEFAULT_ANOMALY_OPTIONS,
    ...options.anomalyOptions,
    currentWindow: {
      start: Math.min(Date.parse(trace.window.start), windowEnd - windowMs),
      end: windowEnd,
    },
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
      if (event.timestamp < trace.window.start) {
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

  const { evidence, identity } = buildEvidenceWithIdentity(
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

  const { fingerprint, incidents } = matchIncidentEvidence(store, evidence, identity, trace.trace_id, redaction);
  evidence.similar_historical_incidents = incidents;
  // Match the trace's raw metric names against raw anomaly labels only for
  // incident attribution. The returned evidence and summary remain redacted.
  const isIncident = shouldRecordIncident({ ...evidence, anomalies }, {
    events: trace.events,
    zScoreThreshold: anomalyOptions.zScoreThreshold,
  });
  if (options.recordIncident !== false && isIncident) {
    recordIncidentFingerprint(
      store,
      trace.trace_id,
      trace.window,
      fingerprint,
      buildIncidentSummaryLine(evidence),
    );
  }

  const confidence = assessConfidence(evidence);

  return { result: { trace, anomalies: evidence.anomalies, evidence, confidence }, identity };
}

export function findMostSevereTraceInWindow(
  store: SqliteStore,
  sinceIso: string,
  service?: string,
): string | null {
  return store.getMostSevereTraceInWindow(sinceIso, service);
}
