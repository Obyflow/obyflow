import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { Event } from "../event-model/event.schema.js";
import { redactEvent, DEFAULT_REDACTION_CONFIG } from "../evidence/redact.js";
import type { RedactionConfig } from "../evidence/redact.js";

const TELEMETRY_FAILURES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS telemetry_failures (
  id         TEXT PRIMARY KEY,
  timestamp  TEXT NOT NULL,
  service    TEXT,
  operation  TEXT NOT NULL,
  reason     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_failures_timestamp ON telemetry_failures(timestamp);
CREATE INDEX IF NOT EXISTS idx_telemetry_failures_service   ON telemetry_failures(service);
`;

// The CLI cutoff has millisecond precision. Truncate extra fractional digits on both
// sides (rather than letting SQLite round them), and compare absolute times so UTC Z
// and +00:00 agree. A finer-grained caller cutoff retains rows within its millisecond.
function pruneTimestampSql(value: "timestamp" | "@cutoff"): string {
  return `julianday(
    CASE WHEN substr(${value}, 20, 1) = '.' AND substr(${value}, 24, 1) GLOB '[0-9]'
      THEN substr(${value}, 1, 23) || ltrim(substr(${value}, 24), '0123456789')
      ELSE ${value}
    END
  )`;
}

const BEFORE_PRUNE_CUTOFF_SQL = `${pruneTimestampSql("timestamp")} < ${pruneTimestampSql("@cutoff")}`;

const INCIDENTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS incidents (
  id           TEXT PRIMARY KEY,
  trace_id     TEXT NOT NULL,
  window_start TEXT NOT NULL,
  window_end   TEXT NOT NULL,
  services     TEXT NOT NULL,
  fingerprint  TEXT NOT NULL,
  summary      TEXT,
  created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_incidents_created_at ON incidents(created_at);
CREATE INDEX IF NOT EXISTS idx_incidents_trace_id   ON incidents(trace_id);
`;

/** True when the record itself is at fault, rather than the database (locked, full, read-only). */
function isInvalidRecordError(err: unknown): boolean {
  return !(err instanceof Database.SqliteError) || err.code.startsWith("SQLITE_CONSTRAINT");
}

function isSameRecord(stored: EventRow, params: object): boolean {
  const values = new Map<string, unknown>(Object.entries(params));
  return Object.entries(stored).every(([column, value]) => values.get(column) === value);
}

function dedupeIncidentsByTraceId(db: DatabaseType): void {
  db.exec(`
    DELETE FROM incidents
    WHERE id NOT IN (
      SELECT id FROM (
        SELECT id,
               ROW_NUMBER() OVER (
                 PARTITION BY trace_id
                 ORDER BY (resolution_status IS NOT NULL) DESC, created_at DESC
               ) AS rn
        FROM incidents
      )
      WHERE rn = 1
    );
  `);
}

function migrateIncidentTraceIdUnique(db: DatabaseType): void {
  dedupeIncidentsByTraceId(db);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_incidents_trace_id_unique ON incidents(trace_id);`);
}

const INCIDENT_RESOLUTION_COLUMNS: Array<{ name: string; ddl: string }> = [
  { name: "resolution_status", ddl: "ALTER TABLE incidents ADD COLUMN resolution_status TEXT" },
  { name: "resolution_notes", ddl: "ALTER TABLE incidents ADD COLUMN resolution_notes TEXT" },
  {
    name: "applied_recommendation",
    ddl: "ALTER TABLE incidents ADD COLUMN applied_recommendation TEXT",
  },
  { name: "resolved_at", ddl: "ALTER TABLE incidents ADD COLUMN resolved_at TEXT" },
];

function migrateIncidentResolutionColumns(db: DatabaseType): void {
  const existing = new Set(
    (db.prepare("PRAGMA table_info(incidents)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  for (const column of INCIDENT_RESOLUTION_COLUMNS) {
    if (!existing.has(column.name)) {
      db.exec(column.ddl);
    }
  }
}

/**
 * A read-only connection cannot create tables that a database from an older version
 * lacks. Temporary tables are private to the connection and never touch the file, so
 * empty ones stand in and those reads return no rows.
 */
function addMissingTablesAsTemporary(db: DatabaseType): void {
  const tables: Array<{ name: string; ddl: string }> = [
    { name: "telemetry_failures", ddl: "id, timestamp, service, operation, reason" },
    {
      name: "incidents",
      ddl: "id, trace_id, window_start, window_end, services, fingerprint, summary, created_at",
    },
  ];
  const find = db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?");
  for (const { name, ddl } of tables) {
    if (!find.get(name)) db.exec(`CREATE TEMP TABLE ${name} (${ddl})`);
  }
}

export interface SqliteStoreOptions {
  /** Open an existing database without creating or migrating anything in it. */
  readonly?: boolean;
  /** How long a statement waits for another connection's lock. Defaults to 5 seconds. */
  busyTimeoutMs?: number;
}

export interface IncidentRow {
  id: string;
  trace_id: string;
  window_start: string;
  window_end: string;
  services: string;
  fingerprint: string;
  summary: string | null;
  created_at: string;
  resolution_status: string | null;
  resolution_notes: string | null;
  applied_recommendation: string | null;
  resolved_at: string | null;
}

export type IncidentResolutionStatus = "resolved" | "not_resolved" | "partial";

export interface ResolveIncidentInput {
  traceId: string;
  status: IncidentResolutionStatus;
  notes?: string | null;
  appliedRecommendation?: string | null;
}

export interface RecordIncidentInput {
  traceId: string;
  windowStart: string;
  windowEnd: string;
  services: string[];
  fingerprint: string;
  summary?: string | null;
}

export interface TelemetryFailureRow {
  id: string;
  timestamp: string;
  service: string | null;
  operation: string;
  reason: string;
}

/** Records held in memory until they can be written together. */
export interface BufferedRecords {
  events: Event[];
  telemetryFailures: TelemetryFailureRow[];
}

export interface RecordTelemetryFailureInput {
  operation: string;
  reason: string;
  service?: string | null;
  timestamp?: string;
}

export interface PruneCounts {
  events: number;
  telemetryFailures: number;
}

export interface TelemetryFailureFilter {
  service?: string;
  sinceIso?: string;
  untilIso?: string;
  limit?: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS events (
  id                 TEXT PRIMARY KEY,
  type               TEXT NOT NULL,
  trace_id           TEXT,
  request_id         TEXT,
  service            TEXT NOT NULL,
  host               TEXT,
  container          TEXT,
  deployment_id      TEXT,
  timestamp          TEXT NOT NULL,
  duration_ms        REAL,
  attributes         TEXT NOT NULL,
  severity           TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_trace_id   ON events(trace_id);
CREATE INDEX IF NOT EXISTS idx_events_service    ON events(service);
CREATE INDEX IF NOT EXISTS idx_events_timestamp  ON events(timestamp);
CREATE INDEX IF NOT EXISTS idx_events_deployment ON events(deployment_id);
CREATE INDEX IF NOT EXISTS idx_events_type       ON events(type);
`;

const SPAN_COLUMNS: Array<{ name: string; ddl: string }> = [
  { name: "span_id", ddl: "ALTER TABLE events ADD COLUMN span_id TEXT" },
  { name: "parent_span_id", ddl: "ALTER TABLE events ADD COLUMN parent_span_id TEXT" },
  { name: "resource_attributes", ddl: "ALTER TABLE events ADD COLUMN resource_attributes TEXT" },
];

function migrateSpanColumns(db: DatabaseType): void {
  const existing = new Set(
    (db.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  for (const column of SPAN_COLUMNS) {
    if (!existing.has(column.name)) {
      db.exec(column.ddl);
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_events_span_id ON events(span_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_events_parent_span_id ON events(parent_span_id)");
}

export const MIN_TRACE_ID_PREFIX_LENGTH = 8;

export type TraceIdResolution =
  | { status: "exact"; traceId: string }
  | { status: "unique"; traceId: string }
  | { status: "ambiguous"; matches: string[] }
  | { status: "not_found" };

export interface ResolveTraceIdOptions {
  /** Which table to search for trace IDs. Defaults to "events". */
  scope?: "events" | "incidents";
  /** Maximum number of matches returned when ambiguous. Defaults to 20. */
  maxMatches?: number;
}

export interface EventRow {
  id: string;
  type: string;
  trace_id: string | null;
  span_id: string | null;
  parent_span_id: string | null;
  request_id: string | null;
  service: string;
  host: string | null;
  container: string | null;
  deployment_id: string | null;
  timestamp: string;
  duration_ms: number | null;
  attributes: string;
  resource_attributes: string | null;
  severity: string | null;
}

export interface ServiceSummary {
  service: string;
  event_count: number;
  last_seen: string;
  error_count: number;
}

export interface ExportFilter {
  type?: string;
  /** If specified, include only these event types. An empty list matches no events. */
  types?: readonly string[];
  service?: string;
  sinceIso?: string;
  untilIso?: string;
  limit?: number;
}

export class SqliteStore {
  private db: DatabaseType;
  private redaction: RedactionConfig;

  constructor(
    dbPath: string = "obyflow.db",
    redaction: RedactionConfig = DEFAULT_REDACTION_CONFIG,
    options: SqliteStoreOptions = {},
  ) {
    this.redaction = redaction;
    if (options.readonly) {
      this.db = new Database(dbPath, { readonly: true });
      addMissingTablesAsTemporary(this.db);
      return;
    }
    this.db = new Database(dbPath, { timeout: options.busyTimeoutMs ?? 5000 });
    this.db.pragma("journal_mode = WAL");
    this.db.exec(SCHEMA_SQL);
    migrateSpanColumns(this.db);
    this.db.exec(TELEMETRY_FAILURES_SCHEMA_SQL);
    this.db.exec(INCIDENTS_SCHEMA_SQL);
    migrateIncidentResolutionColumns(this.db);
    migrateIncidentTraceIdUnique(this.db);
  }

  /** Runs before each query, so that a subclass can first write records it holds in memory. */
  protected beforeRead(): void {}

  private get reader(): DatabaseType {
    this.beforeRead();
    return this.db;
  }

  private applyIngestionRedaction(event: Event): Event {
    if (!this.redaction.enabled || this.redaction.applied_at !== "ingestion") {
      return event;
    }
    return redactEvent(event, this.redaction);
  }

  private toInsertParams(event: Event) {
    const redacted = this.applyIngestionRedaction(event);
    return {
      ...redacted,
      span_id: redacted.span_id ?? null,
      parent_span_id: redacted.parent_span_id ?? null,
      attributes: JSON.stringify(redacted.attributes),
      resource_attributes: redacted.resource_attributes
        ? JSON.stringify(redacted.resource_attributes)
        : null,
    };
  }

  insert(event: Event): void {
    const stmt = this.db.prepare(`
      INSERT INTO events (
        id, type, trace_id, span_id, parent_span_id, request_id, service, host, container,
        deployment_id, timestamp, duration_ms, attributes, resource_attributes, severity
      ) VALUES (
        @id, @type, @trace_id, @span_id, @parent_span_id, @request_id, @service, @host, @container,
        @deployment_id, @timestamp, @duration_ms, @attributes, @resource_attributes, @severity
      )
    `);
    stmt.run(this.toInsertParams(event));
  }

  insertMany(events: Event[]): void {
    const insertOne = this.db.prepare(`
      INSERT INTO events (
        id, type, trace_id, span_id, parent_span_id, request_id, service, host, container,
        deployment_id, timestamp, duration_ms, attributes, resource_attributes, severity
      ) VALUES (
        @id, @type, @trace_id, @span_id, @parent_span_id, @request_id, @service, @host, @container,
        @deployment_id, @timestamp, @duration_ms, @attributes, @resource_attributes, @severity
      )
    `);
    const runAll = this.db.transaction((rows: Event[]) => {
      for (const e of rows) {
        insertOne.run(this.toInsertParams(e));
      }
    });
    runAll(events);
  }

  insertManyIgnoringDuplicates(events: Event[]): number {
    const insertOne = this.db.prepare(`
      INSERT OR IGNORE INTO events (
        id, type, trace_id, span_id, parent_span_id, request_id, service, host, container,
        deployment_id, timestamp, duration_ms, attributes, resource_attributes, severity
      ) VALUES (
        @id, @type, @trace_id, @span_id, @parent_span_id, @request_id, @service, @host, @container,
        @deployment_id, @timestamp, @duration_ms, @attributes, @resource_attributes, @severity
      )
    `);
    const runAll = this.db.transaction((rows: Event[]) =>
      rows.reduce((inserted, e) => inserted + insertOne.run(this.toInsertParams(e)).changes, 0),
    );
    return runAll(events);
  }

  /**
   * Writes all records in one transaction, or throws and writes none. Records that are
   * already stored are skipped, so it is safe to repeat a batch. Returns the reason for
   * each event that can never be stored, such as a different event with an id that is
   * already used. Such an event does not affect the rest of the batch.
   */
  writeBuffered(records: BufferedRecords, busyTimeoutMs: number): string[] {
    const previousTimeout = this.db.pragma("busy_timeout", { simple: true }) as number;
    this.db.pragma(`busy_timeout = ${busyTimeoutMs}`);
    try {
      const insertEvent = this.db.prepare(`
        INSERT INTO events (
          id, type, trace_id, span_id, parent_span_id, request_id, service, host, container,
          deployment_id, timestamp, duration_ms, attributes, resource_attributes, severity
        ) VALUES (
          @id, @type, @trace_id, @span_id, @parent_span_id, @request_id, @service, @host, @container,
          @deployment_id, @timestamp, @duration_ms, @attributes, @resource_attributes, @severity
        ) ON CONFLICT(id) DO NOTHING
      `);
      const findEvent = this.db.prepare(`SELECT * FROM events WHERE id = ?`);
      const insertFailure = this.db.prepare(`
        INSERT INTO telemetry_failures (id, timestamp, service, operation, reason)
        VALUES (@id, @timestamp, @service, @operation, @reason)
        ON CONFLICT(id) DO NOTHING
      `);
      const writeAll = this.db.transaction(() => {
        const rejected: string[] = [];
        for (const event of records.events) {
          try {
            const params = this.toInsertParams(event);
            if (insertEvent.run(params).changes > 0) continue;
            if (!isSameRecord(findEvent.get(event.id) as EventRow, params)) {
              rejected.push(`a different event with id ${event.id} is already stored`);
            }
          } catch (err) {
            if (!isInvalidRecordError(err)) throw err;
            rejected.push(err instanceof Error ? err.message : String(err));
          }
        }
        for (const failure of records.telemetryFailures) insertFailure.run(failure);
        return rejected;
      });
      return writeAll.immediate();
    } finally {
      this.db.pragma(`busy_timeout = ${previousTimeout}`);
    }
  }

  recordTelemetryFailure(failure: RecordTelemetryFailureInput): void {
    try {
      const stmt = this.db.prepare(`
        INSERT INTO telemetry_failures (id, timestamp, service, operation, reason)
        VALUES (@id, @timestamp, @service, @operation, @reason)
      `);
      stmt.run({
        id: randomUUID(),
        timestamp: failure.timestamp ?? new Date().toISOString(),
        service: failure.service ?? null,
        operation: failure.operation,
        reason: failure.reason,
      });
    } catch {
      // Recording telemetry health must never itself throw or take down the host app.
    }
  }

  getTelemetryFailureCount(filter: TelemetryFailureFilter = {}): number {
    const { conditions, params } = this.buildTelemetryFailureFilter(filter);
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const row = this.reader
      .prepare(`SELECT COUNT(*) as c FROM telemetry_failures ${where}`)
      .get(...params) as { c: number };
    return row.c;
  }

  getTelemetryFailures(filter: TelemetryFailureFilter = {}): TelemetryFailureRow[] {
    const { conditions, params } = this.buildTelemetryFailureFilter(filter);
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = filter.limit ?? 20;
    return this.reader
      .prepare(
        `SELECT * FROM telemetry_failures ${where} ORDER BY timestamp DESC LIMIT ?`,
      )
      .all(...params, limit) as TelemetryFailureRow[];
  }

  private buildTelemetryFailureFilter(
    filter: TelemetryFailureFilter,
  ): { conditions: string[]; params: unknown[] } {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter.service) {
      conditions.push("service = ?");
      params.push(filter.service);
    }
    if (filter.sinceIso) {
      conditions.push("timestamp >= ?");
      params.push(filter.sinceIso);
    }
    if (filter.untilIso) {
      conditions.push("timestamp <= ?");
      params.push(filter.untilIso);
    }
    return { conditions, params };
  }

  getByTraceId(traceId: string): EventRow[] {
    return this.reader
      .prepare(`SELECT * FROM events WHERE trace_id = ? ORDER BY timestamp ASC`)
      .all(traceId) as EventRow[];
  }

  /**
   * Resolves a full trace ID or unique literal prefix (minimum 8 characters).
   * Exact matches always take priority, even when shorter than 8 characters.
   */
  resolveTraceId(
    prefix: string,
    options: ResolveTraceIdOptions = {},
  ): TraceIdResolution {
    if (!prefix) return { status: "not_found" };

    const table = options.scope === "incidents" ? "incidents" : "events";
    const exact = this.reader
      .prepare(`SELECT trace_id FROM ${table} WHERE trace_id = ? LIMIT 1`)
      .get(prefix) as { trace_id: string } | undefined;
    if (exact) {
      return { status: "exact", traceId: exact.trace_id };
    }

    if (prefix.length < MIN_TRACE_ID_PREFIX_LENGTH) {
      return { status: "not_found" };
    }

    const maxMatches = options.maxMatches ?? 20;
    const rows = this.db
      .prepare(
        `SELECT DISTINCT trace_id
         FROM ${table}
         WHERE trace_id IS NOT NULL AND substr(trace_id, 1, length(?)) = ?
         ORDER BY trace_id ASC
         LIMIT ?`,
      )
      .all(prefix, prefix, maxMatches) as Array<{ trace_id: string }>;

    if (rows.length === 0) return { status: "not_found" };
    if (rows.length === 1) return { status: "unique", traceId: rows[0].trace_id };
    return { status: "ambiguous", matches: rows.map((row) => row.trace_id) };
  }

  getBySpanId(spanId: string): EventRow | undefined {
    return this.reader
      .prepare(`SELECT * FROM events WHERE span_id = ? LIMIT 1`)
      .get(spanId) as EventRow | undefined;
  }

  getByParentSpanId(parentSpanId: string): EventRow[] {
    return this.reader
      .prepare(`SELECT * FROM events WHERE parent_span_id = ? ORDER BY timestamp ASC`)
      .all(parentSpanId) as EventRow[];
  }

  getByService(service: string, sinceIso?: string): EventRow[] {
    if (sinceIso) {
      return this.reader
        .prepare(
          `SELECT * FROM events WHERE service = ? AND timestamp >= ? ORDER BY timestamp ASC`,
        )
        .all(service, sinceIso) as EventRow[];
    }
    return this.reader
      .prepare(`SELECT * FROM events WHERE service = ? ORDER BY timestamp ASC`)
      .all(service) as EventRow[];
  }

  getByServiceWindow(service: string, startIso: string, endIso: string): EventRow[] {
    return this.reader
      .prepare(
        `SELECT * FROM events WHERE service = ? AND timestamp >= ? AND timestamp <= ? ORDER BY timestamp ASC`,
      )
      .all(service, startIso, endIso) as EventRow[];
  }

  getRecent(filter: {
    type?: string;
    service?: string;
    sinceIso?: string;
    limit?: number;
  } = {}): EventRow[] {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.type) {
      conditions.push("type = ?");
      params.push(filter.type);
    }
    if (filter.service) {
      conditions.push("service = ?");
      params.push(filter.service);
    }
    if (filter.sinceIso) {
      conditions.push("timestamp >= ?");
      params.push(filter.sinceIso);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = filter.limit ?? 50;

    return this.reader
      .prepare(
        `SELECT * FROM events ${where} ORDER BY timestamp DESC LIMIT ?`,
      )
      .all(...params, limit) as EventRow[];
  }

  getErrors(filter: {
    service?: string;
    sinceIso?: string;
    limit?: number;
  } = {}): EventRow[] {
    const conditions: string[] = ["severity IN ('error', 'critical')"];
    const params: unknown[] = [];

    if (filter.service) {
      conditions.push("service = ?");
      params.push(filter.service);
    }
    if (filter.sinceIso) {
      conditions.push("timestamp >= ?");
      params.push(filter.sinceIso);
    }

    const where = `WHERE ${conditions.join(" AND ")}`;
    const limit = filter.limit ?? 50;

    return this.reader
      .prepare(`SELECT * FROM events ${where} ORDER BY timestamp DESC LIMIT ?`)
      .all(...params, limit) as EventRow[];
  }

  /** Count all errors in the window; prefer the newest error, then trace ID, on ties. */
  getMostSevereTraceInWindow(sinceIso: string, service?: string): string | null {
    const conditions = [
      "severity IN ('error', 'critical')",
      "trace_id IS NOT NULL",
      "trace_id <> ''",
      "timestamp >= ?",
    ];
    const params: string[] = [sinceIso];
    // Unary + disables the service/trace indexes for these expressions, so SQLite
    // can use the timestamp range index rather than scan historical traces.
    if (service) {
      conditions.push("+service = ?");
      params.push(service);
    }

    const row = this.reader.prepare(
      `SELECT trace_id FROM events WHERE ${conditions.join(" AND ")}
       GROUP BY +trace_id
       ORDER BY COUNT(*) DESC, MAX(timestamp) DESC, trace_id ASC
       LIMIT 1`,
    ).get(...params) as { trace_id: string } | undefined;
    return row?.trace_id ?? null;
  }

  getServices(): ServiceSummary[] {
    return this.reader
      .prepare(
        `SELECT
           service,
           COUNT(*) as event_count,
           MAX(timestamp) as last_seen,
           SUM(CASE WHEN severity IN ('error', 'critical') THEN 1 ELSE 0 END) as error_count
         FROM events
         GROUP BY service
         ORDER BY last_seen DESC`,
      )
      .all() as ServiceSummary[];
  }

  private prepareEventExport(filter: ExportFilter) {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.type) {
      conditions.push("type = ?");
      params.push(filter.type);
    }
    if (filter.types !== undefined) {
      if (filter.types.length === 0) {
        conditions.push("1 = 0");
      } else {
        conditions.push(`type IN (${filter.types.map(() => "?").join(", ")})`);
        params.push(...filter.types);
      }
    }
    if (filter.service) {
      conditions.push("service = ?");
      params.push(filter.service);
    }
    if (filter.sinceIso) {
      conditions.push("timestamp >= ?");
      params.push(filter.sinceIso);
    }
    if (filter.untilIso) {
      conditions.push("timestamp <= ?");
      params.push(filter.untilIso);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const limitSql = filter.limit ? " LIMIT ?" : "";
    const stmt = this.reader.prepare(
      `SELECT * FROM events ${where} ORDER BY timestamp ASC${limitSql}`,
    );
    if (filter.limit) params.push(filter.limit);
    return { stmt, params };
  }

  exportEvents(filter: ExportFilter = {}): EventRow[] {
    const { stmt, params } = this.prepareEventExport(filter);
    return stmt.all(...params) as EventRow[];
  }

  /** Iterate over matching rows without materializing the entire result set in JavaScript. */
  iterateEvents(filter: ExportFilter = {}): IterableIterator<EventRow> {
    const { stmt, params } = this.prepareEventExport(filter);
    return stmt.iterate(...params) as IterableIterator<EventRow>;
  }

  /** Prunes old events and telemetry failures, returning the event count for compatibility. */
  prune(beforeIso: string): number {
    return this.pruneWithCounts(beforeIso).events;
  }

  /** Deletes both kinds of records atomically. Incident history is retained. */
  pruneWithCounts(beforeIso: string): PruneCounts {
    const deleteOldRecords = this.db.transaction(() => ({
      events: this.db
        .prepare(`DELETE FROM events WHERE ${BEFORE_PRUNE_CUTOFF_SQL}`)
        .run({ cutoff: beforeIso }).changes,
      telemetryFailures: this.db
        .prepare(`DELETE FROM telemetry_failures WHERE ${BEFORE_PRUNE_CUTOFF_SQL}`)
        .run({ cutoff: beforeIso }).changes,
    }));
    const deleted = deleteOldRecords();
    this.db.exec("VACUUM");
    return deleted;
  }

  countAll(): number {
    const row = this.reader.prepare(`SELECT COUNT(*) as c FROM events`).get() as { c: number };
    return row.c;
  }

  countOlderThan(beforeIso: string): number {
    const row = this.reader
      .prepare(`SELECT COUNT(*) as c FROM events WHERE ${BEFORE_PRUNE_CUTOFF_SQL}`)
      .get({ cutoff: beforeIso }) as { c: number };
    return row.c;
  }

  /** Counts records using the same cutoff as pruneWithCounts, without deleting them. */
  countPrunableRecords(beforeIso: string): PruneCounts {
    return this.reader
      .prepare(`
        SELECT
          (SELECT COUNT(*) FROM events WHERE ${BEFORE_PRUNE_CUTOFF_SQL}) AS events,
          (SELECT COUNT(*) FROM telemetry_failures WHERE ${BEFORE_PRUNE_CUTOFF_SQL}) AS telemetryFailures
      `)
      .get({ cutoff: beforeIso }) as PruneCounts;
  }

  oldestTimestamp(): string | null {
    const row = this.reader.prepare(`SELECT MIN(timestamp) as t FROM events`).get() as {
      t: string | null;
    };
    return row.t;
  }

  recordIncident(input: RecordIncidentInput): void {
    try {
      const stmt = this.db.prepare(`
        INSERT INTO incidents (id, trace_id, window_start, window_end, services, fingerprint, summary, created_at)
        VALUES (@id, @trace_id, @window_start, @window_end, @services, @fingerprint, @summary, @created_at)
        ON CONFLICT(trace_id) DO UPDATE SET
          window_start = excluded.window_start,
          window_end = excluded.window_end,
          services = excluded.services,
          fingerprint = excluded.fingerprint,
          summary = excluded.summary,
          created_at = excluded.created_at
      `);
      stmt.run({
        id: randomUUID(),
        trace_id: input.traceId,
        window_start: input.windowStart,
        window_end: input.windowEnd,
        services: JSON.stringify(input.services),
        fingerprint: input.fingerprint,
        summary: input.summary ?? null,
        created_at: new Date().toISOString(),
      });
    } catch {
      return;
    }
  }

  getRecentIncidents(limit: number = 200): IncidentRow[] {
    return this.db
      .prepare(`SELECT * FROM incidents ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as IncidentRow[];
  }

  resolveIncident(input: ResolveIncidentInput): IncidentRow | null {
    const existing = this.db
      .prepare(`SELECT * FROM incidents WHERE trace_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(input.traceId) as IncidentRow | undefined;
    if (!existing) return null;

    const resolvedAt = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE incidents
         SET resolution_status = @resolution_status,
             resolution_notes = @resolution_notes,
             applied_recommendation = @applied_recommendation,
             resolved_at = @resolved_at
         WHERE id = @id`,
      )
      .run({
        id: existing.id,
        resolution_status: input.status,
        resolution_notes: input.notes ?? null,
        applied_recommendation: input.appliedRecommendation ?? null,
        resolved_at: resolvedAt,
      });

    return {
      ...existing,
      resolution_status: input.status,
      resolution_notes: input.notes ?? null,
      applied_recommendation: input.appliedRecommendation ?? null,
      resolved_at: resolvedAt,
    };
  }

  close(): void {
    this.db.close();
  }
}

// Rows written by older Python SDKs can contain bare NaN/Infinity tokens
// (Python's json.dumps default), which JSON.parse rejects. Replace those
// tokens with null outside strings so existing databases stay readable, and
// never let one malformed row crash a whole read.
function parseStoredJson(raw: string, fallback: unknown): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    let sanitized = "";
    let inString = false;
    for (let i = 0; i < raw.length; i++) {
      const char = raw[i];
      if (inString) {
        sanitized += char;
        if (char === "\\") sanitized += raw[++i] ?? "";
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') {
        inString = true;
        sanitized += char;
        continue;
      }
      const token = /^-?Infinity\b|^NaN\b/.exec(raw.slice(i));
      if (token) {
        sanitized += "null";
        i += token[0].length - 1;
        continue;
      }
      sanitized += char;
    }
    try {
      return JSON.parse(sanitized);
    } catch {
      return fallback;
    }
  }
}

// attributes is typed as an object; valid-but-non-object JSON in a legacy
// row ("null", "123", bare "NaN" sanitized to "null") must fall back to {}.
function asAttributes(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function rowToEvent(row: EventRow): Event {
  return {
    ...row,
    span_id: row.span_id ?? null,
    parent_span_id: row.parent_span_id ?? null,
    duration_ms: row.duration_ms,
    attributes: asAttributes(parseStoredJson(row.attributes, {})),
    resource_attributes: row.resource_attributes
      ? parseStoredJson(row.resource_attributes, null)
      : null,
  } as Event;
}
