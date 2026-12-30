from __future__ import annotations

import inspect
import math
import re
import time
import uuid
from collections.abc import Callable, Iterator, Mapping
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from ..client import SqliteStore
from ..context import (
    get_active_request_id,
    get_active_span_id,
    get_active_trace_context,
    get_active_trace_id,
    reset_trace_context,
    set_trace_context,
)
from ..events import validate_event
from ..resource_attributes import ResourceAttributesInput, resolve_resource_attributes
from ..tracing_headers import new_span_id


class VectorDbInstrumentationContext:
    def __init__(
        self,
        service: str,
        store: SqliteStore,
        deployment_id: Optional[str] = None,
        resource_attributes: Optional[ResourceAttributesInput] = None,
    ):
        self.service = service
        self.store = store
        self.deployment_id = deployment_id
        self.resource_attributes = resource_attributes

    def emit(
        self,
        event_type: str,
        attributes: Dict[str, Any],
        duration_ms: Optional[float],
        timestamp: str | None = None,
        severity: Optional[str] = None,
    ) -> None:
        candidate = {
            "id": str(uuid.uuid4()),
            "type": event_type,
            "trace_id": get_active_trace_id(),
            "span_id": new_span_id(),
            "parent_span_id": get_active_span_id(),
            "request_id": get_active_request_id(),
            "service": self.service,
            "host": None,
            "container": None,
            "deployment_id": self.deployment_id,
            "timestamp": timestamp or datetime.now(timezone.utc).isoformat(),
            "duration_ms": duration_ms,
            "attributes": attributes,
            "resource_attributes": resolve_resource_attributes(self.resource_attributes),
            "severity": severity,
        }
        event = validate_event(candidate)
        try:
            self.store.insert(event)
        except Exception as exc:
            self.store.record_telemetry_failure(
                operation="vectordb.insert",
                service=self.service,
                reason=str(exc),
            )


def _emit_vector_op(
    ctx: VectorDbInstrumentationContext,
    provider: str,
    operation: str,
    collection: Optional[str],
    top_k: Optional[int],
    filter_: Optional[Dict[str, Any]],
    result_count: Optional[int],
    similarity_scores: Optional[List[float]],
    latency_ms: float,
    timestamp: str | None = None,
    error: Optional[Exception] = None,
) -> None:
    attributes: Dict[str, Any] = {
        "operation": operation,
        "db_provider": provider,
        "collection": collection,
        "top_k": top_k,
        "filter": filter_,
        "result_count": result_count,
        "similarity_scores": similarity_scores,
        "latency_ms": latency_ms,
    }
    severity: Optional[str] = None
    if error is not None:
        severity = "error"
        attributes["error_type"] = type(error).__name__
        attributes["error_message"] = str(error)
    ctx.emit("vector_op", attributes, latency_ms, timestamp, severity=severity)


def _emit_embedding(
    ctx: VectorDbInstrumentationContext,
    provider: str,
    model: str,
    input_tokens: Optional[int],
    dimensions: Optional[int],
    batch_size: Optional[int],
    latency_ms: float,
    error: Optional[Exception] = None,
) -> None:
    attributes: Dict[str, Any] = {
        "model": model,
        "input_tokens": input_tokens,
        "dimensions": dimensions,
        "provider": provider,
        "latency_ms": latency_ms,
        "batch_size": batch_size,
    }
    severity: Optional[str] = None
    if error is not None:
        severity = "error"
        attributes["error_type"] = type(error).__name__
        attributes["error_message"] = str(error)
    ctx.emit("embedding", attributes, latency_ms, severity=severity)


def _wrap_sync_or_async(
    original: Any,
    on_success: Callable[[Any, float, tuple[Any, ...], Dict[str, Any]], None],
    on_error: Callable[[Exception, float, tuple[Any, ...], Dict[str, Any]], None],
) -> Any:
    if inspect.iscoroutinefunction(original):
        async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
            started_at = time.perf_counter()
            try:
                result = await original(*args, **kwargs)
            except Exception as exc:
                latency_ms = (time.perf_counter() - started_at) * 1000
                on_error(exc, latency_ms, args, kwargs)
                raise
            latency_ms = (time.perf_counter() - started_at) * 1000
            on_success(result, latency_ms, args, kwargs)
            return result

        return async_wrapper

    def sync_wrapper(*args: Any, **kwargs: Any) -> Any:
        started_at = time.perf_counter()
        try:
            result = original(*args, **kwargs)
        except Exception as exc:
            latency_ms = (time.perf_counter() - started_at) * 1000
            on_error(exc, latency_ms, args, kwargs)
            raise
        if inspect.isawaitable(result):
            async def _await_result() -> Any:
                try:
                    awaited = await result
                except Exception as exc:
                    latency_ms = (time.perf_counter() - started_at) * 1000
                    on_error(exc, latency_ms, args, kwargs)
                    raise
                latency_ms = (time.perf_counter() - started_at) * 1000
                on_success(awaited, latency_ms, args, kwargs)
                return awaited

            return _await_result()
        latency_ms = (time.perf_counter() - started_at) * 1000
        on_success(result, latency_ms, args, kwargs)
        return result

    return sync_wrapper


def _normalize_filter_arg(raw_filter: Any) -> Optional[Dict[str, Any]]:
    if raw_filter is None:
        return None
    if isinstance(raw_filter, Mapping):
        return dict(raw_filter)
    model_dump = getattr(raw_filter, "model_dump", None)
    if callable(model_dump):
        try:
            dumped = model_dump(exclude_none=True)
            if isinstance(dumped, dict):
                return dumped
        except Exception:
            pass
    return None


def instrument_pinecone_index(
    index: Any, ctx: VectorDbInstrumentationContext, collection: Optional[str] = None
) -> Any:
    if hasattr(index, "query"):
        original_query = index.query

        def on_query_success(
            result: Any, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            matches = getattr(result, "matches", None) or (
                result.get("matches") if isinstance(result, dict) else []
            )
            scores = (
                [m.score if hasattr(m, "score") else m.get("score") for m in matches]
                if matches
                else []
            )
            scores = [s for s in scores if isinstance(s, (int, float))]
            _emit_vector_op(
                ctx,
                "pinecone",
                "query",
                collection,
                kwargs.get("top_k"),
                kwargs.get("filter"),
                len(matches) if matches else None,
                scores or None,
                latency_ms,
            )

        def on_query_error(
            exc: Exception, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            _emit_vector_op(
                ctx,
                "pinecone",
                "query",
                collection,
                kwargs.get("top_k"),
                kwargs.get("filter"),
                None,
                None,
                latency_ms,
                error=exc,
            )

        index.query = _wrap_sync_or_async(original_query, on_query_success, on_query_error)

    if hasattr(index, "upsert"):
        original_upsert = index.upsert

        def on_upsert_success(
            _result: Any, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            vectors = kwargs.get("vectors") or (args[0] if args else None)
            count = len(vectors) if isinstance(vectors, list) else None
            _emit_vector_op(
                ctx,
                "pinecone",
                "upsert",
                collection,
                None,
                None,
                count,
                None,
                latency_ms,
            )

        def on_upsert_error(
            exc: Exception, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            vectors = kwargs.get("vectors") or (args[0] if args else None)
            count = len(vectors) if isinstance(vectors, list) else None
            _emit_vector_op(
                ctx,
                "pinecone",
                "upsert",
                collection,
                None,
                None,
                count,
                None,
                latency_ms,
                error=exc,
            )

        index.upsert = _wrap_sync_or_async(original_upsert, on_upsert_success, on_upsert_error)

    if hasattr(index, "delete"):
        original_delete = index.delete

        def on_delete_success(
            _result: Any, latency_ms: float, _args: tuple[Any, ...], _kwargs: Dict[str, Any]
        ) -> None:
            _emit_vector_op(
                ctx,
                "pinecone",
                "delete",
                collection,
                None,
                None,
                None,
                None,
                latency_ms,
            )

        def on_delete_error(
            exc: Exception, latency_ms: float, _args: tuple[Any, ...], _kwargs: Dict[str, Any]
        ) -> None:
            _emit_vector_op(
                ctx,
                "pinecone",
                "delete",
                collection,
                None,
                None,
                None,
                None,
                latency_ms,
                error=exc,
            )

        index.delete = _wrap_sync_or_async(original_delete, on_delete_success, on_delete_error)

    return index


def _extract_qdrant_points(result: Any) -> Optional[List[Any]]:
    if isinstance(result, list):
        return result
    if isinstance(result, Mapping):
        if isinstance(result.get("points"), list):
            return result["points"]
        inner = result.get("result")
        if isinstance(inner, list):
            return inner
        if isinstance(inner, Mapping) and isinstance(inner.get("points"), list):
            return inner["points"]
        return None
    points_attr = getattr(result, "points", None)
    if isinstance(points_attr, list):
        return points_attr
    result_attr = getattr(result, "result", None)
    if isinstance(result_attr, list):
        return result_attr
    return None


def instrument_qdrant_client(client: Any, ctx: VectorDbInstrumentationContext) -> Any:
    def _qdrant_collection(args: tuple[Any, ...], kwargs: Dict[str, Any]) -> Optional[str]:
        return args[0] if args else kwargs.get("collection_name")

    def _emit_qdrant_query_success(
        result: Any, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
    ) -> None:
        points = _extract_qdrant_points(result)
        scores = [
            getattr(p, "score", None) if not isinstance(p, dict) else p.get("score")
            for p in (points or [])
        ]
        scores = [s for s in scores if isinstance(s, (int, float))]
        _emit_vector_op(
            ctx,
            "qdrant",
            "query",
            _qdrant_collection(args, kwargs),
            kwargs.get("limit"),
            _normalize_filter_arg(kwargs.get("query_filter") or kwargs.get("filter")),
            len(points) if points is not None else None,
            scores or None,
            latency_ms,
        )

    def _emit_qdrant_query_error(
        exc: Exception, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
    ) -> None:
        _emit_vector_op(
            ctx,
            "qdrant",
            "query",
            _qdrant_collection(args, kwargs),
            kwargs.get("limit"),
            _normalize_filter_arg(kwargs.get("query_filter") or kwargs.get("filter")),
            None,
            None,
            latency_ms,
            error=exc,
        )

    if hasattr(client, "query_points"):
        client.query_points = _wrap_sync_or_async(
            client.query_points, _emit_qdrant_query_success, _emit_qdrant_query_error
        )

    if hasattr(client, "search"):
        client.search = _wrap_sync_or_async(
            client.search, _emit_qdrant_query_success, _emit_qdrant_query_error
        )

    if hasattr(client, "upsert"):
        original_upsert = client.upsert

        def on_upsert_success(
            _result: Any, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            points = kwargs.get("points")
            count = len(points) if isinstance(points, list) else None
            _emit_vector_op(
                ctx,
                "qdrant",
                "upsert",
                _qdrant_collection(args, kwargs),
                None,
                None,
                count,
                None,
                latency_ms,
            )

        def on_upsert_error(
            exc: Exception, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            points = kwargs.get("points")
            count = len(points) if isinstance(points, list) else None
            _emit_vector_op(
                ctx,
                "qdrant",
                "upsert",
                _qdrant_collection(args, kwargs),
                None,
                None,
                count,
                None,
                latency_ms,
                error=exc,
            )

        client.upsert = _wrap_sync_or_async(original_upsert, on_upsert_success, on_upsert_error)

    if hasattr(client, "delete"):
        original_delete = client.delete

        def on_delete_success(
            _result: Any, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            _emit_vector_op(
                ctx,
                "qdrant",
                "delete",
                _qdrant_collection(args, kwargs),
                None,
                None,
                None,
                None,
                latency_ms,
            )

        def on_delete_error(
            exc: Exception, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            _emit_vector_op(
                ctx,
                "qdrant",
                "delete",
                _qdrant_collection(args, kwargs),
                None,
                None,
                None,
                None,
                latency_ms,
                error=exc,
            )

        client.delete = _wrap_sync_or_async(original_delete, on_delete_success, on_delete_error)

    return client


def instrument_chroma_collection(
    collection: Any,
    ctx: VectorDbInstrumentationContext,
    collection_name: Optional[str] = None,
) -> Any:
    resolved_collection = collection_name or getattr(collection, "name", None)

    if hasattr(collection, "query"):
        original_query = collection.query

        def on_query_success(
            result: Any, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            ids = (result.get("ids") or [[]])[0] if isinstance(result, dict) else []
            distances = (
                (result.get("distances") or [[]])[0] if isinstance(result, dict) else []
            )
            _emit_vector_op(
                ctx,
                "chroma",
                "query",
                resolved_collection,
                kwargs.get("n_results"),
                kwargs.get("where"),
                len(ids) if ids else None,
                [1 / (1 + d) for d in distances if isinstance(d, (int, float))] or None,
                latency_ms,
            )

        def on_query_error(
            exc: Exception, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            _emit_vector_op(
                ctx,
                "chroma",
                "query",
                resolved_collection,
                kwargs.get("n_results"),
                kwargs.get("where"),
                None,
                None,
                latency_ms,
                error=exc,
            )

        collection.query = _wrap_sync_or_async(original_query, on_query_success, on_query_error)

    if hasattr(collection, "add"):
        original_add = collection.add

        def on_add_success(
            _result: Any, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            ids = kwargs.get("ids")
            count = len(ids) if isinstance(ids, list) else None
            _emit_vector_op(
                ctx,
                "chroma",
                "upsert",
                resolved_collection,
                None,
                None,
                count,
                None,
                latency_ms,
            )

        def on_add_error(
            exc: Exception, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            ids = kwargs.get("ids")
            count = len(ids) if isinstance(ids, list) else None
            _emit_vector_op(
                ctx,
                "chroma",
                "upsert",
                resolved_collection,
                None,
                None,
                count,
                None,
                latency_ms,
                error=exc,
            )

        collection.add = _wrap_sync_or_async(original_add, on_add_success, on_add_error)

    if hasattr(collection, "delete"):
        original_delete = collection.delete

        def on_delete_success(
            _result: Any, latency_ms: float, _args: tuple[Any, ...], _kwargs: Dict[str, Any]
        ) -> None:
            _emit_vector_op(
                ctx,
                "chroma",
                "delete",
                resolved_collection,
                None,
                None,
                None,
                None,
                latency_ms,
            )

        def on_delete_error(
            exc: Exception, latency_ms: float, _args: tuple[Any, ...], _kwargs: Dict[str, Any]
        ) -> None:
            _emit_vector_op(
                ctx,
                "chroma",
                "delete",
                resolved_collection,
                None,
                None,
                None,
                None,
                latency_ms,
                error=exc,
            )

        collection.delete = _wrap_sync_or_async(original_delete, on_delete_success, on_delete_error)

    return collection


_PGVECTOR_OPERATOR_PATTERN = re.compile(r"<->|<=>|<#>|vector", re.IGNORECASE)
_TABLE_NAME_PATTERN = re.compile(
    r"(?:FROM|INTO|UPDATE)\s+([a-zA-Z0-9_.\"]+)", re.IGNORECASE
)


def _classify_pg_operation(sql: str) -> str:
    normalized = sql.strip().upper()
    if normalized.startswith("INSERT"):
        return "upsert"
    if normalized.startswith("DELETE"):
        return "delete"
    return "query"


def _extract_table_name(sql: str) -> Optional[str]:
    match = _TABLE_NAME_PATTERN.search(sql)
    return match.group(1) if match else None


def _numeric_column(rows: list[Any], names: tuple[str, ...]) -> list[float]:
    if not rows or not isinstance(rows[0], dict):
        return []
    key = next((k for k in rows[0] if k.lower() in names), None)
    return [
        row[key]
        for row in rows
        if key is not None
        and isinstance(row.get(key), (int, float))
        and not isinstance(row[key], bool)
    ]


def _extract_pgvector_scores(sql: str, rows: list[Any]) -> list[float] | None:
    """Map distances to a higher-is-better score, like the other adapters.

    <#> returns the negative inner product, so its sign is turned instead.
    """
    similarities = _numeric_column(rows, ("similarity", "score"))
    if similarities:
        return similarities
    distances = [d for d in _numeric_column(rows, ("distance",)) if math.isfinite(d)]
    if "<#>" in sql:
        return [0 - distance for distance in distances] or None
    return [1 / (1 + distance) for distance in distances if 1 + distance > 0] or None


_PGVECTOR_SCORE_COLUMNS = ("similarity", "score", "distance")


def _pg_query_text(query: Any, cursor: Any) -> str:
    """Return the SQL of a str, bytes or psycopg ``sql.Composable`` query."""
    if isinstance(query, str):
        return query
    if isinstance(query, (bytes, bytearray)):
        return bytes(query).decode("utf-8", "replace")
    try:
        return query.as_string(cursor)
    except Exception:
        return str(query)


class _PgVectorOperation:
    """One executed vector statement, whose event waits for the application to read the rows."""

    def __init__(self, sql: str, latency_ms: float):
        self.sql = sql
        self.latency_ms = latency_ms
        self.timestamp = datetime.now(timezone.utc).isoformat()
        self.trace_context = get_active_trace_context()
        self.row_count = 0
        self.columns: list[str] | None = None
        self.score_rows: list[dict[str, Any]] = []

    def add_rows(self, rows: list[Any], cursor: Any) -> None:
        if rows and self.columns is None:
            # A psycopg2 named cursor has no description before its first fetch.
            self.columns = [column[0] for column in cursor.description or ()]
        self.row_count += len(rows)
        for row in rows:
            if isinstance(row, Mapping):
                values: Any = row.items()
            elif isinstance(row, (tuple, list)):
                values = zip(self.columns or (), row)
            else:
                values = ()
            self.score_rows.append(
                {
                    name: value
                    for name, value in values
                    if isinstance(name, str) and name.lower() in _PGVECTOR_SCORE_COLUMNS
                }
            )

    def emit(self, ctx: VectorDbInstrumentationContext) -> None:
        # The application can read the rows, or close the cursor, in another trace.
        token = set_trace_context(self.trace_context)
        try:
            _emit_vector_op(
                ctx,
                "pgvector",
                _classify_pg_operation(self.sql),
                _extract_table_name(self.sql),
                None,
                None,
                self.row_count or None,
                _extract_pgvector_scores(self.sql, self.score_rows),
                self.latency_ms,
                timestamp=self.timestamp,
            )
        finally:
            reset_trace_context(token)


class _PgVectorCursorProxy:
    """Forwards everything to a cursor and notes the rows that the application fetches.

    A proxy, because the methods of the psycopg cursors are read-only.
    """

    __slots__ = ("_obyflow_ctx", "_obyflow_cursor", "_obyflow_pending")

    def __init__(self, cursor: Any, ctx: VectorDbInstrumentationContext):
        object.__setattr__(self, "_obyflow_cursor", cursor)
        object.__setattr__(self, "_obyflow_ctx", ctx)
        object.__setattr__(self, "_obyflow_pending", None)

    @property
    def raw_cursor(self) -> Any:
        """The wrapped cursor, for functions that check its type, like ``sql.Identifier(...).as_string()``."""
        return self._obyflow_cursor

    def __getattr__(self, name: str) -> Any:
        if name.startswith("_obyflow_"):
            raise AttributeError(name)
        return getattr(self._obyflow_cursor, name)

    def __setattr__(self, name: str, value: Any) -> None:
        setattr(self._obyflow_cursor, name, value)

    def __delattr__(self, name: str) -> None:
        delattr(self._obyflow_cursor, name)

    def _obyflow_send(self) -> None:
        pending = self._obyflow_pending
        if pending is not None:
            object.__setattr__(self, "_obyflow_pending", None)
            pending.emit(self._obyflow_ctx)

    def _obyflow_fetched(self, rows: list[Any], at_end: bool) -> None:
        pending = self._obyflow_pending
        if pending is None:
            return
        cursor = self._obyflow_cursor
        pending.add_rows(rows, cursor)
        if getattr(cursor, "name", None) is None:
            # Only a client-side cursor knows the size of the whole result.
            total = getattr(cursor, "rowcount", None)
            at_end = at_end or (isinstance(total, int) and 0 <= total <= pending.row_count)
        if at_end:
            self._obyflow_send()

    def execute(
        self, query: Any, params: Any | None = None, *args: Any, **kwargs: Any
    ) -> _PgVectorCursorProxy:
        self._obyflow_send()
        cursor = self._obyflow_cursor
        started_at = time.monotonic()
        if params is not None:
            cursor.execute(query, params, *args, **kwargs)
        else:
            cursor.execute(query, *args, **kwargs)
        latency_ms = (time.monotonic() - started_at) * 1000
        sql = _pg_query_text(query, cursor)
        if _PGVECTOR_OPERATOR_PATTERN.search(sql):
            object.__setattr__(self, "_obyflow_pending", _PgVectorOperation(sql, latency_ms))
            is_named = getattr(cursor, "name", None) is not None
            if cursor.description is None and not is_named:
                self._obyflow_send()  # The statement returns no rows, so nothing will be fetched.
        return self

    def fetchone(self) -> Any:
        row = self._obyflow_cursor.fetchone()
        self._obyflow_fetched([] if row is None else [row], at_end=row is None)
        return row

    def fetchmany(self, *args: Any, **kwargs: Any) -> Any:
        rows = self._obyflow_cursor.fetchmany(*args, **kwargs)
        self._obyflow_fetched(rows, at_end=not rows)
        return rows

    def fetchall(self) -> Any:
        rows = self._obyflow_cursor.fetchall()
        self._obyflow_fetched(rows, at_end=True)
        return rows

    def __iter__(self) -> Iterator[Any]:
        for row in self._obyflow_cursor:
            self._obyflow_fetched([row], at_end=False)
            yield row
        self._obyflow_fetched([], at_end=True)

    def __next__(self) -> Any:
        try:
            row = next(self._obyflow_cursor)
        except StopIteration:
            self._obyflow_fetched([], at_end=True)
            raise
        self._obyflow_fetched([row], at_end=False)
        return row

    def close(self) -> None:
        self._obyflow_send()
        self._obyflow_cursor.close()

    def __enter__(self) -> Any:
        self._obyflow_cursor.__enter__()
        return self

    def __exit__(self, *exc_info: object) -> Any:
        self._obyflow_send()
        return self._obyflow_cursor.__exit__(*exc_info)


def instrument_pgvector_cursor(cursor: Any, ctx: VectorDbInstrumentationContext) -> Any:
    """Return a proxy of a psycopg2 or psycopg 3 cursor that reports its vector statements.

    Use the returned cursor, because the given one stays as it is. An event is sent when the application has read the
    rows, or else with the next ``execute()``, ``close()`` or the end of a ``with`` block. Functions that need a real
    cursor take ``raw_cursor``. An async cursor is returned unchanged, without events.
    """
    if isinstance(cursor, _PgVectorCursorProxy) or inspect.iscoroutinefunction(cursor.execute):
        return cursor
    return _PgVectorCursorProxy(cursor, ctx)


def instrument_milvus_client(client: Any, ctx: VectorDbInstrumentationContext) -> Any:
    if hasattr(client, "search"):
        original_search = client.search

        def on_search_success(
            result: Any, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            hits = result if isinstance(result, list) else []
            scores = [
                h.get("score") if isinstance(h, dict) else getattr(h, "score", None)
                for h in hits
            ]
            scores = [s for s in scores if isinstance(s, (int, float))]
            _emit_vector_op(
                ctx,
                "milvus",
                "query",
                kwargs.get("collection_name"),
                kwargs.get("limit"),
                kwargs.get("filter"),
                len(hits) if hits else None,
                scores or None,
                latency_ms,
            )

        def on_search_error(
            exc: Exception, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            _emit_vector_op(
                ctx,
                "milvus",
                "query",
                kwargs.get("collection_name"),
                kwargs.get("limit"),
                kwargs.get("filter"),
                None,
                None,
                latency_ms,
                error=exc,
            )

        client.search = _wrap_sync_or_async(original_search, on_search_success, on_search_error)

    if hasattr(client, "insert"):
        original_insert = client.insert

        def on_insert_success(
            _result: Any, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            data = kwargs.get("data") or kwargs.get("fields_data")
            count = len(data) if isinstance(data, list) else None
            _emit_vector_op(
                ctx,
                "milvus",
                "upsert",
                kwargs.get("collection_name"),
                None,
                None,
                count,
                None,
                latency_ms,
            )

        def on_insert_error(
            exc: Exception, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            data = kwargs.get("data") or kwargs.get("fields_data")
            count = len(data) if isinstance(data, list) else None
            _emit_vector_op(
                ctx,
                "milvus",
                "upsert",
                kwargs.get("collection_name"),
                None,
                None,
                count,
                None,
                latency_ms,
                error=exc,
            )

        client.insert = _wrap_sync_or_async(original_insert, on_insert_success, on_insert_error)

    if hasattr(client, "delete"):
        original_delete = client.delete

        def on_delete_success(
            _result: Any, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            _emit_vector_op(
                ctx,
                "milvus",
                "delete",
                kwargs.get("collection_name"),
                None,
                None,
                None,
                None,
                latency_ms,
            )

        def on_delete_error(
            exc: Exception, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            _emit_vector_op(
                ctx,
                "milvus",
                "delete",
                kwargs.get("collection_name"),
                None,
                None,
                None,
                None,
                latency_ms,
                error=exc,
            )

        client.delete = _wrap_sync_or_async(original_delete, on_delete_success, on_delete_error)

    return client


def _extract_weaviate_similarity_score(item: Any) -> float | None:
    if not isinstance(item, dict):
        return None
    additional = item.get("_additional")
    if not isinstance(additional, dict):
        return None
    certainty = additional.get("certainty")
    if (
        isinstance(certainty, (int, float))
        and not isinstance(certainty, bool)
        and math.isfinite(certainty)
    ):
        return float(certainty)
    distance = additional.get("distance")
    if (
        isinstance(distance, (int, float))
        and not isinstance(distance, bool)
        and math.isfinite(distance)
        and 1 + distance > 0
    ):
        return 1 / (1 + distance)
    return None


def instrument_weaviate_client(client: Any, ctx: VectorDbInstrumentationContext) -> Any:
    def _weaviate_params(args: tuple[Any, ...], kwargs: Dict[str, Any]) -> Any:
        return args[0] if args else kwargs.get("params")

    if hasattr(client, "query"):
        original_query = client.query

        def on_query_success(
            result: Any, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            params = _weaviate_params(args, kwargs)
            data = (
                result.get("data", {}).get("Get", {})
                if isinstance(result, dict)
                else {}
            )
            items: List[Any] = []
            for value in data.values():
                if isinstance(value, list):
                    items.extend(value)
            if not items and isinstance(result, dict):
                items = result.get("objects", []) or []
            scores: List[float] = []
            for item in items:
                score = _extract_weaviate_similarity_score(item)
                if score is not None:
                    scores.append(score)
            _emit_vector_op(
                ctx,
                "weaviate",
                "query",
                params.get("className") if isinstance(params, dict) else None,
                params.get("limit") if isinstance(params, dict) else None,
                params.get("where") if isinstance(params, dict) else None,
                len(items) if items else None,
                scores or None,
                latency_ms,
            )

        def on_query_error(
            exc: Exception, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            params = _weaviate_params(args, kwargs)
            _emit_vector_op(
                ctx,
                "weaviate",
                "query",
                params.get("className") if isinstance(params, dict) else None,
                params.get("limit") if isinstance(params, dict) else None,
                params.get("where") if isinstance(params, dict) else None,
                None,
                None,
                latency_ms,
                error=exc,
            )

        client.query = _wrap_sync_or_async(original_query, on_query_success, on_query_error)

    if hasattr(client, "upsert"):
        original_upsert = client.upsert

        def on_upsert_success(
            _result: Any, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            params = _weaviate_params(args, kwargs)
            objects = params.get("objects") if isinstance(params, dict) else None
            count = len(objects) if isinstance(objects, list) else None
            _emit_vector_op(
                ctx,
                "weaviate",
                "upsert",
                params.get("className") if isinstance(params, dict) else None,
                None,
                None,
                count,
                None,
                latency_ms,
            )

        def on_upsert_error(
            exc: Exception, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            params = _weaviate_params(args, kwargs)
            objects = params.get("objects") if isinstance(params, dict) else None
            count = len(objects) if isinstance(objects, list) else None
            _emit_vector_op(
                ctx,
                "weaviate",
                "upsert",
                params.get("className") if isinstance(params, dict) else None,
                None,
                None,
                count,
                None,
                latency_ms,
                error=exc,
            )

        client.upsert = _wrap_sync_or_async(original_upsert, on_upsert_success, on_upsert_error)

    if hasattr(client, "delete"):
        original_delete = client.delete

        def on_delete_success(
            _result: Any, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            params = _weaviate_params(args, kwargs)
            _emit_vector_op(
                ctx,
                "weaviate",
                "delete",
                params.get("className") if isinstance(params, dict) else None,
                None,
                None,
                None,
                None,
                latency_ms,
            )

        def on_delete_error(
            exc: Exception, latency_ms: float, args: tuple[Any, ...], kwargs: Dict[str, Any]
        ) -> None:
            params = _weaviate_params(args, kwargs)
            _emit_vector_op(
                ctx,
                "weaviate",
                "delete",
                params.get("className") if isinstance(params, dict) else None,
                None,
                None,
                None,
                None,
                latency_ms,
                error=exc,
            )

        client.delete = _wrap_sync_or_async(original_delete, on_delete_success, on_delete_error)

    return client


def instrument_openai_embeddings_client(
    client: Any, ctx: VectorDbInstrumentationContext
) -> Any:
    original_create = client.embeddings.create

    def on_success(
        result: Any, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
    ) -> None:
        usage = getattr(result, "usage", None)
        input_tokens = getattr(usage, "prompt_tokens", None) if usage else None
        data = getattr(result, "data", None)
        dimensions = (
            len(data[0].embedding) if data and hasattr(data[0], "embedding") else None
        )
        input_value = kwargs.get("input")
        batch_size = len(input_value) if isinstance(input_value, list) else 1
        _emit_embedding(
            ctx,
            "openai",
            kwargs.get("model", "unknown"),
            input_tokens,
            dimensions,
            batch_size,
            latency_ms,
        )

    def on_error(
        exc: Exception, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
    ) -> None:
        input_value = kwargs.get("input")
        batch_size = len(input_value) if isinstance(input_value, list) else 1
        _emit_embedding(
            ctx,
            "openai",
            kwargs.get("model", "unknown"),
            None,
            None,
            batch_size,
            latency_ms,
            error=exc,
        )

    client.embeddings.create = _wrap_sync_or_async(original_create, on_success, on_error)
    return client


def instrument_anthropic_embeddings_client(
    client: Any, ctx: VectorDbInstrumentationContext
) -> Any:
    original_create = client.embeddings.create

    def on_success(
        result: Any, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
    ) -> None:
        usage = getattr(result, "usage", None)
        input_tokens = getattr(usage, "input_tokens", None) if usage else None
        embedding = getattr(result, "embedding", None)
        dimensions = len(embedding) if isinstance(embedding, list) else None
        input_value = kwargs.get("input")
        batch_size = len(input_value) if isinstance(input_value, list) else 1
        _emit_embedding(
            ctx,
            "anthropic",
            kwargs.get("model", "unknown"),
            input_tokens,
            dimensions,
            batch_size,
            latency_ms,
        )

    def on_error(
        exc: Exception, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
    ) -> None:
        input_value = kwargs.get("input")
        batch_size = len(input_value) if isinstance(input_value, list) else 1
        _emit_embedding(
            ctx,
            "anthropic",
            kwargs.get("model", "unknown"),
            None,
            None,
            batch_size,
            latency_ms,
            error=exc,
        )

    client.embeddings.create = _wrap_sync_or_async(original_create, on_success, on_error)
    return client


def instrument_cohere_embeddings_client(
    client: Any, ctx: VectorDbInstrumentationContext
) -> Any:
    original_embed = client.embed

    def on_success(
        result: Any, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
    ) -> None:
        embeddings = getattr(result, "embeddings", None)
        dimensions = len(embeddings[0]) if embeddings else None
        texts = kwargs.get("texts")
        batch_size = len(texts) if isinstance(texts, list) else 1
        _emit_embedding(
            ctx,
            "cohere",
            kwargs.get("model", "unknown"),
            None,
            dimensions,
            batch_size,
            latency_ms,
        )

    def on_error(
        exc: Exception, latency_ms: float, _args: tuple[Any, ...], kwargs: Dict[str, Any]
    ) -> None:
        texts = kwargs.get("texts")
        batch_size = len(texts) if isinstance(texts, list) else 1
        _emit_embedding(
            ctx,
            "cohere",
            kwargs.get("model", "unknown"),
            None,
            None,
            batch_size,
            latency_ms,
            error=exc,
        )

    client.embed = _wrap_sync_or_async(original_embed, on_success, on_error)
    return client
