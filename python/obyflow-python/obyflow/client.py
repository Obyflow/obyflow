from __future__ import annotations

import json
import math
import sqlite3
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock
from typing import TYPE_CHECKING, Any, Callable, Dict, List, Optional, Union

if TYPE_CHECKING:
    from .instrumentation.langchain import ObyflowLangChainCallbackHandler
    from .instrumentation.log_handler import ObyflowLogHandler

from .events import Event, validate_event
from .redaction import DEFAULT_REDACTION_CONFIG, RedactionConfig, redact_event
from .resource_attributes import ResourceAttributesInput

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS events (
  id            TEXT PRIMARY KEY,
  type          TEXT NOT NULL,
  trace_id      TEXT,
  span_id       TEXT,
  parent_span_id TEXT,
  request_id    TEXT,
  service       TEXT NOT NULL,
  host          TEXT,
  container     TEXT,
  deployment_id TEXT,
  timestamp     TEXT NOT NULL,
  duration_ms   REAL,
  attributes    TEXT NOT NULL,
  resource_attributes TEXT,
  severity      TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_trace_id   ON events(trace_id);
CREATE INDEX IF NOT EXISTS idx_events_span_id    ON events(span_id);
CREATE INDEX IF NOT EXISTS idx_events_service    ON events(service);
CREATE INDEX IF NOT EXISTS idx_events_timestamp  ON events(timestamp);
CREATE INDEX IF NOT EXISTS idx_events_deployment ON events(deployment_id);
CREATE INDEX IF NOT EXISTS idx_events_type       ON events(type);

CREATE TABLE IF NOT EXISTS telemetry_failures (
  id         TEXT PRIMARY KEY,
  timestamp  TEXT NOT NULL,
  service    TEXT,
  operation  TEXT NOT NULL,
  reason     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_failures_timestamp ON telemetry_failures(timestamp);
CREATE INDEX IF NOT EXISTS idx_telemetry_failures_service   ON telemetry_failures(service);
"""

_INSERT_SQL = """
INSERT INTO events (
  id, type, trace_id, span_id, parent_span_id, request_id, service, host, container,
  deployment_id, timestamp, duration_ms, attributes, resource_attributes, severity
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
"""


def _json_safe(value: Any) -> Any:
    """Replace non-finite floats with None, recursively.

    json.dumps writes NaN/Infinity by default, which is not valid JSON and
    crashes strict parsers (the Node CLI). Stored attributes must be strict
    JSON, so a non-finite number is stored as null.
    """
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {key: _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    return value


def _dumps_attributes(value: Any) -> str:
    return json.dumps(_json_safe(value), allow_nan=False)


def _event_to_row_params(event: Event) -> tuple:
    return (
        event.id,
        event.type,
        event.trace_id,
        event.span_id,
        event.parent_span_id,
        event.request_id,
        event.service,
        event.host,
        event.container,
        event.deployment_id,
        event.timestamp,
        event.duration_ms,
        _dumps_attributes(event.attributes),
        _dumps_attributes(event.resource_attributes)
        if event.resource_attributes is not None
        else None,
        event.severity,
    )


def row_to_event(row: sqlite3.Row) -> Event:
    row_keys = row.keys()
    resource_attributes_raw = (
        row["resource_attributes"] if "resource_attributes" in row_keys else None
    )
    return Event(
        id=row["id"],
        type=row["type"],
        trace_id=row["trace_id"],
        span_id=row["span_id"] if "span_id" in row_keys else None,
        parent_span_id=row["parent_span_id"] if "parent_span_id" in row_keys else None,
        request_id=row["request_id"],
        service=row["service"],
        host=row["host"],
        container=row["container"],
        deployment_id=row["deployment_id"],
        timestamp=row["timestamp"],
        duration_ms=row["duration_ms"],
        attributes=json.loads(row["attributes"]),
        resource_attributes=json.loads(resource_attributes_raw)
        if resource_attributes_raw
        else None,
        severity=row["severity"],
    )


class SqliteStore:
    def __init__(
        self,
        db_path: Union[str, Path] = "obyflow.db",
        redaction: RedactionConfig = DEFAULT_REDACTION_CONFIG,
    ):
        # A single connection can be used across threads, but each complete
        # query or transaction must be serialized until its results are fetched.
        self._lock = RLock()
        self._conn = sqlite3.connect(str(db_path), check_same_thread=False)
        with self._lock:
            self._conn.row_factory = sqlite3.Row
            self._conn.execute("PRAGMA journal_mode = WAL")
            self._conn.executescript(_SCHEMA_SQL)
            self._conn.commit()
            self._migrate_schema()
        self._redaction = redaction

    def _migrate_schema(self) -> None:
        with self._lock, self._conn:
            existing = {
                row[1] for row in self._conn.execute("PRAGMA table_info(events)").fetchall()
            }
            migrations = {
                "span_id": "ALTER TABLE events ADD COLUMN span_id TEXT",
                "parent_span_id": "ALTER TABLE events ADD COLUMN parent_span_id TEXT",
                "resource_attributes": "ALTER TABLE events ADD COLUMN resource_attributes TEXT",
            }
            for column, statement in migrations.items():
                if column not in existing:
                    self._conn.execute(statement)
            self._conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_events_span_id ON events(span_id)"
            )

    def _apply_ingestion_redaction(self, event: Event) -> Event:
        if not self._redaction.enabled or self._redaction.applied_at != "ingestion":
            return event
        return redact_event(event, self._redaction)

    def insert(self, event: Event) -> None:
        event = self._apply_ingestion_redaction(event)
        with self._lock, self._conn:
            self._conn.execute(_INSERT_SQL, _event_to_row_params(event))

    def insert_many(self, events: List[Event]) -> None:
        events = [self._apply_ingestion_redaction(e) for e in events]
        with self._lock, self._conn:
            self._conn.executemany(
                _INSERT_SQL, [_event_to_row_params(e) for e in events]
            )

    def get_by_trace_id(self, trace_id: str) -> List[Event]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM events WHERE trace_id = ? ORDER BY timestamp ASC",
                (trace_id,),
            ).fetchall()
        return [row_to_event(r) for r in rows]

    def get_by_service(
        self, service: str, since_iso: Optional[str] = None
    ) -> List[Event]:
        with self._lock:
            if since_iso:
                rows = self._conn.execute(
                    "SELECT * FROM events WHERE service = ? AND timestamp >= ? ORDER BY timestamp ASC",
                    (service, since_iso),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM events WHERE service = ? ORDER BY timestamp ASC",
                    (service,),
                ).fetchall()
        return [row_to_event(r) for r in rows]

    def get_by_service_window(
        self, service: str, start_iso: str, end_iso: str
    ) -> List[Event]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM events WHERE service = ? AND timestamp >= ? AND timestamp <= ? "
                "ORDER BY timestamp ASC",
                (service, start_iso, end_iso),
            ).fetchall()
        return [row_to_event(r) for r in rows]

    def get_services(self) -> List[Dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                """SELECT
                     service,
                     COUNT(*) as event_count,
                     MAX(timestamp) as last_seen,
                     SUM(CASE WHEN severity IN ('error', 'critical') THEN 1 ELSE 0 END) as error_count
                   FROM events
                   GROUP BY service
                   ORDER BY last_seen DESC"""
            ).fetchall()
        return [dict(r) for r in rows]

    def record_telemetry_failure(
        self,
        operation: str,
        reason: str,
        service: Optional[str] = None,
        timestamp: Optional[str] = None,
    ) -> None:
        try:
            with self._lock, self._conn:
                self._conn.execute(
                    "INSERT INTO telemetry_failures (id, timestamp, service, operation, reason) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (
                        str(uuid.uuid4()),
                        timestamp or datetime.now(timezone.utc).isoformat(),
                        service,
                        operation,
                        reason,
                    ),
                )
        except Exception:
            pass

    def get_telemetry_failure_count(
        self,
        service: Optional[str] = None,
        since_iso: Optional[str] = None,
        until_iso: Optional[str] = None,
    ) -> int:
        conditions, params = self._build_telemetry_failure_filter(
            service, since_iso, until_iso
        )
        where = " WHERE " + " AND ".join(conditions) if conditions else ""
        with self._lock:
            row = self._conn.execute(
                f"SELECT COUNT(*) as c FROM telemetry_failures{where}", params
            ).fetchone()
        return row["c"]

    def get_telemetry_failures(
        self,
        service: Optional[str] = None,
        since_iso: Optional[str] = None,
        until_iso: Optional[str] = None,
        limit: int = 20,
    ) -> List[Dict[str, Any]]:
        conditions, params = self._build_telemetry_failure_filter(
            service, since_iso, until_iso
        )
        where = " WHERE " + " AND ".join(conditions) if conditions else ""
        with self._lock:
            rows = self._conn.execute(
                f"SELECT * FROM telemetry_failures{where} ORDER BY timestamp DESC LIMIT ?",
                (*params, limit),
            ).fetchall()
        return [dict(r) for r in rows]

    def _build_telemetry_failure_filter(
        self,
        service: Optional[str],
        since_iso: Optional[str],
        until_iso: Optional[str],
    ) -> tuple:
        conditions: List[str] = []
        params: List[Any] = []
        if service:
            conditions.append("service = ?")
            params.append(service)
        if since_iso:
            conditions.append("timestamp >= ?")
            params.append(since_iso)
        if until_iso:
            conditions.append("timestamp <= ?")
            params.append(until_iso)
        return conditions, params

    def close(self) -> None:
        with self._lock:
            self._conn.close()


@dataclass
class ObyflowInstrumentNamespace:
    pinecone: Callable[..., Any]
    qdrant: Callable[..., Any]
    weaviate: Callable[..., Any]
    chroma: Callable[..., Any]
    pgvector: Callable[..., Any]
    milvus: Callable[..., Any]
    anthropic: Callable[..., Any]
    gemini: Callable[..., Any]
    openai: Callable[..., Any]
    openai_embeddings: Callable[..., Any]
    anthropic_embeddings: Callable[..., Any]
    cohere_embeddings: Callable[..., Any]
    langchain: Callable[..., "ObyflowLangChainCallbackHandler"]
    log_handler: Callable[..., "ObyflowLogHandler"]


@dataclass
class ObyflowHandle:
    store: SqliteStore
    emit: Callable[..., Event]
    get_trace: Callable[[str], List[Event]]
    instrument: ObyflowInstrumentNamespace
    stop: Callable[[], None]


def _load_redaction_config(
    explicit: Optional[RedactionConfig], directory: Optional[Path] = None
) -> RedactionConfig:
    if explicit is not None:
        return explicit
    config_path = (directory or Path.cwd()) / "obyflow.config.json"
    if config_path.exists():
        try:
            data = json.loads(config_path.read_text())
            redaction = data.get("redaction", {})
            return RedactionConfig(
                enabled=redaction.get("enabled", True),
                fields=redaction.get("fields", DEFAULT_REDACTION_CONFIG.fields),
                applied_at=redaction.get("applied_at", "ingestion"),
            )
        except Exception:
            pass
    return DEFAULT_REDACTION_CONFIG


def start(
    service: str,
    db_path: Union[str, Path] = "obyflow.db",
    deployment_id: Optional[str] = None,
    redaction: Optional[RedactionConfig] = None,
    resource_attributes: Optional[ResourceAttributesInput] = None,
    endpoint: Optional[str] = None,
    token: Optional[str] = None,
) -> ObyflowHandle:
    from .exporter import RemoteStore
    from .instrumentation.langchain import create_langchain_callback_handler
    from .instrumentation.log_handler import ObyflowLogHandler
    from .instrumentation.openai_chat import (
        instrument_anthropic_client,
        instrument_gemini_client,
        instrument_openai_client,
    )
    from .instrumentation.outbound_http import instrument_outbound_http
    from .instrumentation.vectordb import (
        VectorDbInstrumentationContext,
        instrument_anthropic_embeddings_client,
        instrument_chroma_collection,
        instrument_cohere_embeddings_client,
        instrument_milvus_client,
        instrument_openai_embeddings_client,
        instrument_pgvector_cursor,
        instrument_pinecone_index,
        instrument_qdrant_client,
        instrument_weaviate_client,
    )

    resolved_redaction = _load_redaction_config(redaction)
    store = (
        RemoteStore(db_path, resolved_redaction, service, endpoint, token)
        if endpoint
        else SqliteStore(db_path, resolved_redaction)
    )
    instrument_outbound_http(service, store, deployment_id, resource_attributes)

    vector_ctx = VectorDbInstrumentationContext(
        service=service,
        store=store,
        deployment_id=deployment_id,
        resource_attributes=resource_attributes,
    )

    def instrument_langchain(
        framework: Optional[str] = None,
        exclude_llm_providers: list[str] | None = None,
    ) -> "ObyflowLangChainCallbackHandler":
        return create_langchain_callback_handler(
            service,
            store,
            deployment_id,
            framework,
            resource_attributes=resource_attributes,
            exclude_llm_providers=exclude_llm_providers,
        )

    instrument = ObyflowInstrumentNamespace(
        pinecone=lambda index, collection=None: instrument_pinecone_index(
            index, vector_ctx, collection
        ),
        qdrant=lambda client: instrument_qdrant_client(client, vector_ctx),
        weaviate=lambda client: instrument_weaviate_client(client, vector_ctx),
        chroma=lambda collection, collection_name=None: instrument_chroma_collection(
            collection, vector_ctx, collection_name
        ),
        pgvector=lambda cursor: instrument_pgvector_cursor(cursor, vector_ctx),
        milvus=lambda client: instrument_milvus_client(client, vector_ctx),
        anthropic=lambda client, capture_content=False: instrument_anthropic_client(
            client, vector_ctx, capture_content, resolved_redaction
        ),
        gemini=lambda client, capture_content=False: instrument_gemini_client(
            client, vector_ctx, capture_content, resolved_redaction
        ),
        openai=lambda client, capture_content=False: instrument_openai_client(
            client, vector_ctx, capture_content, resolved_redaction
        ),
        openai_embeddings=lambda client: instrument_openai_embeddings_client(
            client, vector_ctx
        ),
        anthropic_embeddings=lambda client: instrument_anthropic_embeddings_client(
            client, vector_ctx
        ),
        cohere_embeddings=lambda client: instrument_cohere_embeddings_client(
            client, vector_ctx
        ),
        langchain=instrument_langchain,
        log_handler=lambda level=0: ObyflowLogHandler(
            service, store, deployment_id, resource_attributes, level
        ),
    )

    def emit(**partial: Any) -> Event:
        candidate = {
            "id": partial.pop("id", None) or str(uuid.uuid4()),
            "timestamp": partial.pop("timestamp", None)
            or datetime.now(timezone.utc).isoformat(),
            **partial,
        }
        event = validate_event(candidate)
        store.insert(event)
        return event

    def get_trace(trace_id: str) -> List[Event]:
        return store.get_by_trace_id(trace_id)

    def stop() -> None:
        store.close()

    return ObyflowHandle(
        store=store,
        emit=emit,
        get_trace=get_trace,
        instrument=instrument,
        stop=stop,
    )
