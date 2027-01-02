from __future__ import annotations

import inspect
import math
import re
import time
import uuid
from collections.abc import Iterator, Mapping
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
from ..events import VectorFilter, validate_event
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
        operation = "vectordb.validate"
        try:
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
            operation = "vectordb.insert"
            self.store.insert(event)
        except Exception as exc:
            self.store.record_telemetry_failure(
                operation=operation,
                service=self.service,
                reason=str(exc),
            )


def _format_error_message(exc: BaseException) -> str:
    return str(exc) or type(exc).__name__


def _emit_vector_op(
    ctx: VectorDbInstrumentationContext,
    provider: str,
    operation: str,
    collection: Optional[str],
    top_k: Optional[int],
    filter_: VectorFilter,
    result_count: Optional[int],
    similarity_scores: Optional[List[float]],
    latency_ms: float,
    timestamp: str | None = None,
    severity: Optional[str] = None,
    error_message: Optional[str] = None,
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
    if error_message is not None:
        attributes["error_message"] = error_message
    ctx.emit(
        "vector_op",
        attributes,
        latency_ms,
        timestamp,
        severity=severity,
    )


def _valid_top_k(top_k: Any) -> Optional[int]:
    is_int = isinstance(top_k, int) and not isinstance(top_k, bool)
    return top_k if is_int and top_k > 0 else None


def _valid_filter(filter_: Any) -> VectorFilter:
    dump = getattr(filter_, "model_dump", None)
    if callable(dump):  # A Pydantic model, like qdrant_client.models.Filter.
        try:
            filter_ = dump(mode="json", exclude_none=True)
        except Exception:
            return None
    return filter_ if isinstance(filter_, (dict, str)) else None


def _emit_vector_op_error(
    ctx: VectorDbInstrumentationContext,
    provider: str,
    operation: str,
    collection: Optional[str],
    latency_ms: float,
    exc: BaseException,
    top_k: Any = None,
    filter_: Any = None,
    timestamp: str | None = None,
) -> None:
    """Record a failed operation.

    The call can fail because its own top_k or filter is invalid. Such a field is dropped, so that
    event validation does not reject the whole event.
    """
    try:
        _emit_vector_op(
            ctx,
            provider,
            operation,
            collection,
            _valid_top_k(top_k),
            _valid_filter(filter_),
            None,
            None,
            latency_ms,
            timestamp,
            severity="error",
            error_message=_format_error_message(exc),
        )
    except Exception:
        # Never mask the original application error if telemetry emission fails.
        pass


def _emit_embedding(
    ctx: VectorDbInstrumentationContext,
    provider: str,
    model: str,
    input_tokens: Optional[int],
    dimensions: Optional[int],
    batch_size: Optional[int],
    latency_ms: float,
) -> None:
    ctx.emit(
        "embedding",
        {
            "model": model,
            "input_tokens": input_tokens,
            "dimensions": dimensions,
            "provider": provider,
            "latency_ms": latency_ms,
            "batch_size": batch_size,
        },
        latency_ms,
    )


def instrument_pinecone_index(
    index: Any, ctx: VectorDbInstrumentationContext, collection: Optional[str] = None
) -> Any:
    if hasattr(index, "query"):
        original_query = index.query

        def wrapped_query(*args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_query(*args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx,
                    "pinecone",
                    "query",
                    collection,
                    latency_ms,
                    exc,
                    top_k=kwargs.get("top_k"),
                    filter_=kwargs.get("filter"),
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
            matches = (
                result.get("matches")
                if isinstance(result, dict)
                else getattr(result, "matches", None)
            )
            if not isinstance(matches, (list, tuple)):
                matches = None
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
                len(matches) if matches is not None else None,
                scores or None,
                latency_ms,
            )
            return result

        index.query = wrapped_query

    if hasattr(index, "upsert"):
        original_upsert = index.upsert

        def wrapped_upsert(*args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_upsert(*args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx, "pinecone", "upsert", collection, latency_ms, exc
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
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
            return result

        index.upsert = wrapped_upsert

    if hasattr(index, "delete"):
        original_delete = index.delete

        def wrapped_delete(*args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_delete(*args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx, "pinecone", "delete", collection, latency_ms, exc
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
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
            return result

        index.delete = wrapped_delete

    return index


def instrument_qdrant_client(client: Any, ctx: VectorDbInstrumentationContext) -> Any:
    if hasattr(client, "search"):
        original_search = client.search

        def wrapped_search(collection_name: str, *args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_search(collection_name, *args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx,
                    "qdrant",
                    "query",
                    collection_name,
                    latency_ms,
                    exc,
                    top_k=kwargs.get("limit"),
                    filter_=kwargs.get("query_filter") or kwargs.get("filter"),
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
            points = (
                result if isinstance(result, list) else getattr(result, "result", [])
            )
            scores = [
                getattr(p, "score", None) if not isinstance(p, dict) else p.get("score")
                for p in points
            ]
            scores = [s for s in scores if isinstance(s, (int, float))]
            _emit_vector_op(
                ctx,
                "qdrant",
                "query",
                collection_name,
                kwargs.get("limit"),
                kwargs.get("query_filter") or kwargs.get("filter"),
                len(points) if points else None,
                scores or None,
                latency_ms,
            )
            return result

        client.search = wrapped_search

    if hasattr(client, "upsert"):
        original_upsert = client.upsert

        def wrapped_upsert(collection_name: str, *args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_upsert(collection_name, *args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx, "qdrant", "upsert", collection_name, latency_ms, exc
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
            points = kwargs.get("points", args[0] if args else None)
            count = len(points) if isinstance(points, list) else None
            _emit_vector_op(
                ctx,
                "qdrant",
                "upsert",
                collection_name,
                None,
                None,
                count,
                None,
                latency_ms,
            )
            return result

        client.upsert = wrapped_upsert

    if hasattr(client, "delete"):
        original_delete = client.delete

        def wrapped_delete(collection_name: str, *args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_delete(collection_name, *args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx, "qdrant", "delete", collection_name, latency_ms, exc
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
            _emit_vector_op(
                ctx,
                "qdrant",
                "delete",
                collection_name,
                None,
                None,
                None,
                None,
                latency_ms,
            )
            return result

        client.delete = wrapped_delete

    return client


def instrument_chroma_collection(
    collection: Any,
    ctx: VectorDbInstrumentationContext,
    collection_name: Optional[str] = None,
) -> Any:
    if hasattr(collection, "query"):
        original_query = collection.query

        def wrapped_query(*args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_query(*args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx,
                    "chroma",
                    "query",
                    collection_name or getattr(collection, "name", None),
                    latency_ms,
                    exc,
                    top_k=kwargs.get("n_results"),
                    filter_=kwargs.get("where"),
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
            id_lists = result.get("ids") if isinstance(result, dict) else None
            ids = (id_lists[0] if id_lists else []) if isinstance(id_lists, list) else None
            distances = (
                (result.get("distances") or [[]])[0] if isinstance(result, dict) else []
            )
            _emit_vector_op(
                ctx,
                "chroma",
                "query",
                collection_name or getattr(collection, "name", None),
                kwargs.get("n_results"),
                kwargs.get("where"),
                len(ids) if isinstance(ids, list) else None,
                [1 / (1 + d) for d in distances if isinstance(d, (int, float))] or None,
                latency_ms,
            )
            return result

        collection.query = wrapped_query

    if hasattr(collection, "add"):
        original_add = collection.add

        def wrapped_add(*args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_add(*args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx,
                    "chroma",
                    "upsert",
                    collection_name or getattr(collection, "name", None),
                    latency_ms,
                    exc,
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
            ids = kwargs.get("ids")
            count = len(ids) if isinstance(ids, list) else None
            _emit_vector_op(
                ctx,
                "chroma",
                "upsert",
                collection_name or getattr(collection, "name", None),
                None,
                None,
                count,
                None,
                latency_ms,
            )
            return result

        collection.add = wrapped_add

    if hasattr(collection, "delete"):
        original_delete = collection.delete

        def wrapped_delete(*args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_delete(*args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx,
                    "chroma",
                    "delete",
                    collection_name or getattr(collection, "name", None),
                    latency_ms,
                    exc,
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
            _emit_vector_op(
                ctx,
                "chroma",
                "delete",
                collection_name or getattr(collection, "name", None),
                None,
                None,
                None,
                None,
                latency_ms,
            )
            return result

        collection.delete = wrapped_delete

    return collection


_PGVECTOR_OPERATOR_PATTERN = re.compile(
    r"<->|<=>|<#>|<\+>|<~>|<%>|"
    r'::\s*(?:"?\w+"?\s*\.\s*)?"?(?:vector|halfvec|sparsevec)\b|'
    r'\bCAST\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*?\bAS\s+(?:"?\w+"?\s*\.\s*)?"?(?:vector|halfvec|sparsevec)\b|'
    r"\b(?:l2_distance|l1_distance|cosine_distance|inner_product|hamming_distance|jaccard_distance)\s*\(",
    re.IGNORECASE,
)
_TABLE_NAME_PATTERN = re.compile(
    r"(?:FROM|INTO|UPDATE)\s+([a-zA-Z0-9_.\"]+)", re.IGNORECASE
)


def _classify_pg_operation(sql: str) -> str:
    normalized = sql.strip().upper()
    if normalized.startswith(("INSERT", "UPDATE")):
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

    def emit(self, ctx: VectorDbInstrumentationContext, read_to_end: bool = False) -> None:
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
                self.row_count if self.row_count or read_to_end else None,
                _extract_pgvector_scores(self.sql, self.score_rows),
                self.latency_ms,
                timestamp=self.timestamp,
            )
        finally:
            reset_trace_context(token)

    def emit_error(self, ctx: VectorDbInstrumentationContext, exc: BaseException) -> None:
        token = set_trace_context(self.trace_context)
        try:
            _emit_vector_op_error(
                ctx,
                "pgvector",
                _classify_pg_operation(self.sql),
                _extract_table_name(self.sql),
                self.latency_ms,
                exc,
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

    def _obyflow_send(self, read_to_end: bool = False) -> None:
        pending = self._obyflow_pending
        if pending is not None:
            object.__setattr__(self, "_obyflow_pending", None)
            pending.emit(self._obyflow_ctx, read_to_end)

    def _obyflow_fail(self, exc: BaseException) -> None:
        """A server-side cursor can fail while its rows are fetched, not in ``execute()``."""
        pending = self._obyflow_pending
        if pending is not None:
            object.__setattr__(self, "_obyflow_pending", None)
            pending.emit_error(self._obyflow_ctx, exc)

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
            self._obyflow_send(read_to_end=True)

    def execute(
        self, query: Any, params: Any | None = None, *args: Any, **kwargs: Any
    ) -> _PgVectorCursorProxy:
        self._obyflow_send()
        cursor = self._obyflow_cursor
        started_at = time.monotonic()
        try:
            if params is not None:
                cursor.execute(query, params, *args, **kwargs)
            else:
                cursor.execute(query, *args, **kwargs)
        except Exception as exc:
            latency_ms = (time.monotonic() - started_at) * 1000
            sql = _pg_query_text(query, cursor)
            if _PGVECTOR_OPERATOR_PATTERN.search(sql):
                _emit_vector_op_error(
                    self._obyflow_ctx,
                    "pgvector",
                    _classify_pg_operation(sql),
                    _extract_table_name(sql),
                    latency_ms,
                    exc,
                )
            raise
        latency_ms = (time.monotonic() - started_at) * 1000
        sql = _pg_query_text(query, cursor)
        if _PGVECTOR_OPERATOR_PATTERN.search(sql):
            object.__setattr__(self, "_obyflow_pending", _PgVectorOperation(sql, latency_ms))
            is_named = getattr(cursor, "name", None) is not None
            if cursor.description is None and not is_named:
                self._obyflow_send()  # The statement returns no rows, so nothing will be fetched.
        return self

    def fetchone(self) -> Any:
        try:
            row = self._obyflow_cursor.fetchone()
        except Exception as exc:
            self._obyflow_fail(exc)
            raise
        self._obyflow_fetched([] if row is None else [row], at_end=row is None)
        return row

    def fetchmany(self, *args: Any, **kwargs: Any) -> Any:
        try:
            rows = self._obyflow_cursor.fetchmany(*args, **kwargs)
        except Exception as exc:
            self._obyflow_fail(exc)
            raise
        size = args[0] if args else kwargs.get("size")
        self._obyflow_fetched(rows, at_end=not rows and size != 0)
        return rows

    def fetchall(self) -> Any:
        try:
            rows = self._obyflow_cursor.fetchall()
        except Exception as exc:
            self._obyflow_fail(exc)
            raise
        self._obyflow_fetched(rows, at_end=True)
        return rows

    def _obyflow_next(self, rows: Iterator[Any]) -> Any:
        try:
            row = next(rows)
        except StopIteration:
            self._obyflow_fetched([], at_end=True)
            raise
        except Exception as exc:
            self._obyflow_fail(exc)
            raise
        self._obyflow_fetched([row], at_end=False)
        return row

    def __iter__(self) -> Iterator[Any]:
        try:
            rows = iter(self._obyflow_cursor)
        except Exception as exc:
            self._obyflow_fail(exc)
            raise
        while True:
            try:
                row = self._obyflow_next(rows)
            except StopIteration:
                return
            yield row

    def __next__(self) -> Any:
        return self._obyflow_next(self._obyflow_cursor)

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

        def wrapped_search(*args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_search(*args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx,
                    "milvus",
                    "query",
                    kwargs.get("collection_name"),
                    latency_ms,
                    exc,
                    top_k=kwargs.get("limit"),
                    filter_=kwargs.get("filter"),
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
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
            return result

        client.search = wrapped_search

    if hasattr(client, "insert"):
        original_insert = client.insert

        def wrapped_insert(*args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_insert(*args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx,
                    "milvus",
                    "upsert",
                    kwargs.get("collection_name"),
                    latency_ms,
                    exc,
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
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
            return result

        client.insert = wrapped_insert

    if hasattr(client, "delete"):
        original_delete = client.delete

        def wrapped_delete(*args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_delete(*args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx,
                    "milvus",
                    "delete",
                    kwargs.get("collection_name"),
                    latency_ms,
                    exc,
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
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
            return result

        client.delete = wrapped_delete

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
    if hasattr(client, "query"):
        original_query = client.query

        def wrapped_query(params: Dict[str, Any], *args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_query(params, *args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx,
                    "weaviate",
                    "query",
                    params.get("className") if isinstance(params, dict) else None,
                    latency_ms,
                    exc,
                    top_k=params.get("limit") if isinstance(params, dict) else None,
                    filter_=params.get("where") if isinstance(params, dict) else None,
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
            data = (
                result.get("data", {}).get("Get", {})
                if isinstance(result, dict)
                else {}
            )
            items: List[Any] = []
            for value in data.values():
                if isinstance(value, list):
                    items.extend(value)
            objects = result.get("objects") if isinstance(result, dict) else None
            if not items and isinstance(objects, list):
                items = objects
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
                (
                    len(items)
                    if isinstance(objects, list)
                    or any(isinstance(value, list) for value in data.values())
                    else None
                ),
                scores or None,
                latency_ms,
            )
            return result

        client.query = wrapped_query

    if hasattr(client, "upsert"):
        original_upsert = client.upsert

        def wrapped_upsert(params: Dict[str, Any], *args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_upsert(params, *args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx,
                    "weaviate",
                    "upsert",
                    params.get("className") if isinstance(params, dict) else None,
                    latency_ms,
                    exc,
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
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
            return result

        client.upsert = wrapped_upsert

    if hasattr(client, "delete"):
        original_delete = client.delete

        def wrapped_delete(params: Dict[str, Any], *args: Any, **kwargs: Any) -> Any:
            started_at = time.monotonic()
            try:
                result = original_delete(params, *args, **kwargs)
            except Exception as exc:
                latency_ms = (time.monotonic() - started_at) * 1000
                _emit_vector_op_error(
                    ctx,
                    "weaviate",
                    "delete",
                    params.get("className") if isinstance(params, dict) else None,
                    latency_ms,
                    exc,
                )
                raise
            latency_ms = (time.monotonic() - started_at) * 1000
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
            return result

        client.delete = wrapped_delete

    return client


def instrument_openai_embeddings_client(
    client: Any, ctx: VectorDbInstrumentationContext
) -> Any:
    original_create = client.embeddings.create

    def wrapped_create(*args: Any, **kwargs: Any) -> Any:
        started_at = time.monotonic()
        result = original_create(*args, **kwargs)
        latency_ms = (time.monotonic() - started_at) * 1000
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
        return result

    client.embeddings.create = wrapped_create
    return client


def instrument_anthropic_embeddings_client(
    client: Any, ctx: VectorDbInstrumentationContext
) -> Any:
    original_create = client.embeddings.create

    def wrapped_create(*args: Any, **kwargs: Any) -> Any:
        started_at = time.monotonic()
        result = original_create(*args, **kwargs)
        latency_ms = (time.monotonic() - started_at) * 1000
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
        return result

    client.embeddings.create = wrapped_create
    return client


def instrument_cohere_embeddings_client(
    client: Any, ctx: VectorDbInstrumentationContext
) -> Any:
    original_embed = client.embed

    def wrapped_embed(*args: Any, **kwargs: Any) -> Any:
        started_at = time.monotonic()
        result = original_embed(*args, **kwargs)
        latency_ms = (time.monotonic() - started_at) * 1000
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
        return result

    client.embed = wrapped_embed
    return client
