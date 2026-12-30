import { describe, it, expect, afterEach } from "vitest";
import { SqliteStore } from "../storage/sqlite-store.js";
import { summarizeIncident, findIncidentTraceIds } from "./summarize.js";
import type { Event } from "../event-model/event.schema.js";

function makeEvent(overrides: Partial<Event>): Event {
  return {
    id: overrides.id ?? Math.random().toString(36).slice(2),
    type: overrides.type ?? "trace",
    trace_id: overrides.trace_id ?? null,
    request_id: overrides.request_id ?? null,
    service: overrides.service ?? "checkout-service",
    host: overrides.host ?? null,
    container: overrides.container ?? null,
    deployment_id: overrides.deployment_id ?? null,
    timestamp: overrides.timestamp ?? new Date().toISOString(),
    duration_ms: overrides.duration_ms ?? null,
    attributes: overrides.attributes ?? {},
    resource_attributes: overrides.resource_attributes,
    severity: overrides.severity ?? null,
  };
}

describe("findIncidentTraceIds", () => {
  let store: SqliteStore;

  afterEach(() => {
    store?.close();
  });

  it("returns an empty array when there are no errors", () => {
    store = new SqliteStore(":memory:");
    const result = findIncidentTraceIds(store, new Date(0).toISOString());
    expect(result).toEqual([]);
  });

  it("orders trace ids by error count, most severe first", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();

    store.insert(
      makeEvent({ id: "e1", type: "error", trace_id: "t1", severity: "error", timestamp: new Date(base).toISOString() }),
    );
    store.insert(
      makeEvent({ id: "e2", type: "error", trace_id: "t2", severity: "error", timestamp: new Date(base + 10).toISOString() }),
    );
    store.insert(
      makeEvent({ id: "e3", type: "error", trace_id: "t2", severity: "critical", timestamp: new Date(base + 20).toISOString() }),
    );

    const result = findIncidentTraceIds(store, new Date(base - 1000).toISOString());
    expect(result).toEqual(["t2", "t1"]);
  });
});

describe("summarizeIncident", () => {
  let store: SqliteStore;

  afterEach(() => {
    store?.close();
  });

  it("returns an empty-shaped summary with LOW confidence when no error traces are found", () => {
    store = new SqliteStore(":memory:");
    const result = summarizeIncident(store, new Date(0).toISOString());
    expect(result.trace_ids).toEqual([]);
    expect(result.evidence.evidence).toHaveLength(0);
    expect(result.confidence.tier).toBe("LOW");
  });

  it("aggregates evidence and anomalies across multiple traces in the window", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();

    store.insert(
      makeEvent({
        id: "t1-error",
        type: "error",
        trace_id: "t1",
        service: "checkout-service",
        severity: "error",
        timestamp: new Date(base).toISOString(),
      }),
    );
    store.insert(
      makeEvent({
        id: "t2-error",
        type: "error",
        trace_id: "t2",
        service: "payment-service",
        severity: "critical",
        timestamp: new Date(base + 10).toISOString(),
      }),
    );

    const result = summarizeIncident(store, new Date(base - 1000).toISOString());

    expect(result.trace_ids.sort()).toEqual(["t1", "t2"]);
    expect(result.evidence.summary.services.sort()).toEqual(["checkout-service", "payment-service"]);
    expect(result.evidence.evidence.length).toBeGreaterThan(0);
  });

  it("records the traces and the window unless recordIncident is false", () => {
    store = new SqliteStore(":memory:");
    const sinceIso = new Date(Date.now() - 1000).toISOString();
    store.insert(makeEvent({ id: "e1", type: "error", trace_id: "t1", severity: "error" }));

    summarizeIncident(store, sinceIso, { recordIncident: false });
    expect(store.getRecentIncidents()).toHaveLength(0);

    summarizeIncident(store, sinceIso);
    expect(store.getRecentIncidents().map((row) => row.trace_id).sort()).toEqual([
      `incident:${sinceIso}`,
      "t1",
    ]);
  });

  it("respects maxTraces and maxIncidentEvidenceItems", () => {
    store = new SqliteStore(":memory:");
    const base = Date.now();

    for (let i = 0; i < 4; i += 1) {
      store.insert(
        makeEvent({
          id: `err-${i}`,
          type: "error",
          trace_id: `t${i}`,
          service: "checkout-service",
          severity: "error",
          timestamp: new Date(base + i).toISOString(),
        }),
      );
    }

    const result = summarizeIncident(store, new Date(base - 1000).toISOString(), {
      maxTraces: 2,
      maxIncidentEvidenceItems: 1,
    });

    expect(result.trace_ids).toHaveLength(2);
    expect(result.evidence.evidence).toHaveLength(1);
  });
  it("preserves historical summary similarity and masks shared tokens and notes", () => {
    const redaction = { enabled: true, fields: ["chain_name"], applied_at: "evidence" as const };
    store = new SqliteStore(":memory:", redaction);
    const base = Date.parse("2026-01-01T12:00:00.000Z");
    const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();
    const chain = (traceId: string, chainName: string, minute: number) => makeEvent({
      id: `event-${traceId}`, trace_id: traceId, type: "chain", severity: "error",
      timestamp: at(minute), attributes: { chain_name: chainName, status: "error", run_id: traceId },
    });
    store.insertMany([chain("old-b", "synthetic-private-chain-b", -60),
      chain("old-a", "synthetic-private-chain-a", -40),
      chain("now-a", "synthetic-private-chain-a", 0)]);
    const optionsFor = (enabled: boolean, recordIncident: boolean) => ({ recordIncident,
      evidenceOptions: { redactionConfig: { ...redaction, enabled } }, anomalyOptions: { minBaselineBuckets: 99 } });
    // Seed raw historical fingerprints as old CLI summaries would have done.
    for (const [id, chainName] of [["old-a", "synthetic-private-chain-a"], ["old-b", "synthetic-private-chain-b"]]) {
      store.recordIncident({ traceId: id!, windowStart: at(-60), windowEnd: at(-40),
        services: ["checkout-service"], summary: "historical chain failure", fingerprint: JSON.stringify({
          services: ["checkout-service"], anomaly_types: [], change_types: [],
          error_signatures: [`checkout-service:chain:Chain step "${chainName}" failed`],
        }) });
      store.resolveIncident({ traceId: id!, status: "resolved", notes: `chain_name=synthetic-private-notes-${id}` });
    }
    const plain = summarizeIncident(store, at(-1), optionsFor(false, false));
    const masked = summarizeIncident(store, at(-1), optionsFor(true, false));
    const ranking = (result: ReturnType<typeof summarizeIncident>) => result.evidence.similar_historical_incidents
      .map(({ trace_id, similarity }) => ({ trace_id, similarity }));
    expect(ranking(plain)).toEqual([{ trace_id: "old-a", similarity: 1 }, { trace_id: "old-b", similarity: 0.333 }]);
    expect(ranking(masked)).toEqual(ranking(plain));
    expect(masked.evidence.similar_historical_incidents[0]?.shared_tokens)
      .toContain('err:checkout-service:chain:Chain step "[REDACTED]" failed');
    expect(JSON.stringify(masked.evidence)).not.toContain("synthetic-private-");
    summarizeIncident(store, at(-1), optionsFor(true, true));
    const stored = store.getRecentIncidents().find((row) => row.trace_id === `incident:${at(-1)}`);
    expect(stored?.fingerprint).toContain("synthetic-private-chain-a");
  });

  it("keeps different change types that collide after redaction", () => {
    store = new SqliteStore(":memory:");
    const time = new Date().toISOString();
    store.insert(makeEvent({
      id: "incident", type: "error", trace_id: "t1", severity: "error", timestamp: time,
      resource_attributes: { config_hash: "private-config", model_version: "private-model" },
    }));
    const result = summarizeIncident(store, new Date(Date.parse(time) - 1000).toISOString(), { recordIncident: false, evidenceOptions: {
      redactionConfig: { enabled: true, fields: ["config", "model"], applied_at: "evidence" },
    } });
    const changes = result.evidence.what_changed;
    expect(changes.map((change) => change.type).sort()).toEqual(["config", "model_version"]);
    expect(changes.map((change) => change.to_deployment_id)).toEqual(["[REDACTED]", "[REDACTED]"]);
    expect(JSON.stringify(changes)).not.toContain("private-");
  });

});
