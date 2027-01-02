from __future__ import annotations

from itertools import islice
from typing import Any, List, Optional

import pytest
from pydantic import BaseModel

from obyflow.client import SqliteStore
from obyflow.context import TraceContext, reset_trace_context, set_trace_context
from obyflow.instrumentation.vectordb import (
    VectorDbInstrumentationContext,
    instrument_chroma_collection,
    instrument_milvus_client,
    instrument_openai_embeddings_client,
    instrument_pgvector_cursor,
    instrument_pinecone_index,
    instrument_qdrant_client,
    instrument_weaviate_client,
)


class FakeMilvusClient:
    def __init__(self):
        self.result = [[{"id": 1, "distance": 0.9}]]

    def search(self, **kwargs):
        return self.result


@pytest.mark.parametrize("filter_value", ["id > 0", {"id": 1}])
def test_milvus_search_records_filter(tmp_path, filter_value):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    client = instrument_milvus_client(FakeMilvusClient(), ctx)

    token = set_trace_context(TraceContext(trace_id="trace-milvus", request_id="req-milvus"))
    try:
        assert client.search(collection_name="docs", filter=filter_value) is client.result
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-milvus")
    assert len(rows) == 1
    assert rows[0].type == "vector_op"
    assert rows[0].attributes["db_provider"] == "milvus"
    assert rows[0].attributes["filter"] == filter_value
    assert not store.get_telemetry_failures()


def test_milvus_search_preserves_result_when_event_validation_fails(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    client = instrument_milvus_client(FakeMilvusClient(), ctx)

    assert client.search(collection_name="docs", filter=42) is client.result
    failures = store.get_telemetry_failures(service="svc")
    assert len(failures) == 1
    assert failures[0]["operation"] == "vectordb.validate"


class FakeMatch:
    def __init__(self, score: float):
        self.score = score


class FakeQueryResult:
    def __init__(self, matches):
        self.matches = matches


class FakePineconeIndex:
    def query(self, **kwargs):
        return FakeQueryResult([FakeMatch(0.9), FakeMatch(0.5)])


def test_instrument_pinecone_index_emits_vector_op(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    index = instrument_pinecone_index(FakePineconeIndex(), ctx, collection="docs")

    token = set_trace_context(TraceContext(trace_id="trace-1", request_id="req-1"))
    try:
        index.query(top_k=2)
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-1")
    assert len(rows) == 1
    assert rows[0].type == "vector_op"
    assert rows[0].attributes["db_provider"] == "pinecone"
    assert rows[0].attributes["result_count"] == 2


class FakeChromaCollection:
    name = "docs"

    def query(self, **kwargs):
        return {
            "ids": [["doc-1", "doc-2", "doc-3"]],
            "distances": [[0, 1, 3]],
        }


def test_instrument_chroma_collection_converts_distances_to_similarity_scores(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    collection = instrument_chroma_collection(FakeChromaCollection(), ctx)

    token = set_trace_context(TraceContext(trace_id="trace-chroma", request_id="req-chroma"))
    try:
        collection.query(n_results=3, where={"category": "test"})
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-chroma")
    assert len(rows) == 1
    assert rows[0].type == "vector_op"
    assert rows[0].attributes["db_provider"] == "chroma"
    assert rows[0].attributes["result_count"] == 3
    assert rows[0].attributes["similarity_scores"] == [1.0, 0.5, 0.25]

class FakeEmbeddingItem:
    def __init__(self, embedding):
        self.embedding = embedding


class FakeUsage:
    def __init__(self, prompt_tokens):
        self.prompt_tokens = prompt_tokens


class FakeEmbeddingResponse:
    def __init__(self, data, usage):
        self.data = data
        self.usage = usage


class FakeEmbeddings:
    def create(self, **kwargs):
        return FakeEmbeddingResponse([FakeEmbeddingItem([0.1, 0.2, 0.3])], FakeUsage(5))


class FakeOpenAIClient:
    def __init__(self):
        self.embeddings = FakeEmbeddings()


def test_instrument_openai_embeddings_client_emits_embedding(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    client = instrument_openai_embeddings_client(FakeOpenAIClient(), ctx)

    token = set_trace_context(TraceContext(trace_id="trace-2", request_id="req-2"))
    try:
        client.embeddings.create(model="text-embedding-3-small", input="hello")
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-2")
    assert len(rows) == 1
    assert rows[0].type == "embedding"
    assert rows[0].attributes["provider"] == "openai"
    assert rows[0].attributes["dimensions"] == 3


class FakeWeaviateClient:
    def __init__(self, payload):
        self._payload = payload

    def query(self, params):
        return self._payload


def test_instrument_weaviate_client_converts_distances_to_similarity_scores(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    client = instrument_weaviate_client(
        FakeWeaviateClient(
            {
                "data": {
                    "Get": {
                        "Docs": [
                            {"id": "a", "_additional": {"distance": 0.05}},
                            {"id": "b", "_additional": {"distance": 0.1}},
                            {
                                "id": "c",
                                "_additional": {"certainty": None, "distance": 1},
                            },
                            {"id": "d", "_additional": {"distance": -1}},
                            {"id": "e", "_additional": {"distance": float("nan")}},
                        ]
                    }
                }
            }
        ),
        ctx,
    )

    token = set_trace_context(
        TraceContext(trace_id="trace-weaviate-dist", request_id="req-wd")
    )
    try:
        client.query({"className": "Docs", "limit": 3})
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-weaviate-dist")
    assert len(rows) == 1
    scores = rows[0].attributes["similarity_scores"]
    assert len(scores) == 3
    assert abs(scores[0] - (1 / 1.05)) < 1e-9
    assert abs(scores[1] - (1 / 1.1)) < 1e-9
    assert scores[2] == 0.5
    assert scores[0] > scores[1]


def test_instrument_weaviate_client_preserves_certainty_scores(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    client = instrument_weaviate_client(
        FakeWeaviateClient(
            {
                "objects": [
                    {"id": "a", "_additional": {"certainty": 0.88, "distance": 0.24}},
                    {"id": "b", "_additional": {"certainty": 0, "distance": 2}},
                    {"id": "c", "_additional": {"certainty": 0.35}},
                ]
            }
        ),
        ctx,
    )

    token = set_trace_context(
        TraceContext(trace_id="trace-weaviate-cert", request_id="req-wc")
    )
    try:
        client.query({"className": "Docs", "limit": 3})
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-weaviate-cert")
    assert len(rows) == 1
    assert rows[0].attributes["similarity_scores"] == [0.88, 0, 0.35]


class FakePgVectorCursor:
    """Like the psycopg cursors: rows are read once, and the methods cannot be replaced."""

    __slots__ = ("_result", "_rows", "arraysize", "closed", "description", "name", "queries", "rowcount")

    def __init__(self, result, columns=(), name=None):
        self._result = result
        self._rows = iter(())
        self.description = [(column,) for column in columns] or None
        self.name = name
        self.rowcount = -1
        self.arraysize = 1
        self.closed = False
        self.queries = []

    def execute(self, query, params=None):
        self.queries.append((query, params))
        self._rows = iter(self._result)
        if self.name is None:
            self.rowcount = len(self._result)

    def fetchone(self):
        return next(self._rows, None)

    def fetchmany(self, size=None):
        return list(islice(self._rows, size or self.arraysize))

    def fetchall(self):
        return list(self._rows)

    def __iter__(self):
        return self

    def __next__(self):
        return next(self._rows)

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        self.close()

    def close(self):
        self.closed = True


@pytest.mark.parametrize(
    ("columns", "result", "expected"),
    [
        ("embedding <-> %s AS distance", [{"distance": 0.25}, {"distance": 1}], [0.8, 0.5]),
        ("embedding <=> %s AS distance", [{"distance": 0}, {"distance": 3}], [1.0, 0.25]),
        ("embedding <#> %s AS distance", [{"distance": -0.9}, {"distance": 0.2}], [0.9, -0.2]),
        ("1 - (embedding <=> %s) AS similarity", [{"similarity": 0.9}], [0.9]),
        (
            "embedding <=> %s AS distance, 1 - (embedding <=> %s) AS similarity",
            [{"distance": 0.1, "similarity": 0.9}],
            [0.9],
        ),
        (
            "embedding <-> %s AS distance",
            [{"distance": float("nan")}, {"distance": -1}, {"distance": 1}],
            [0.5],
        ),
        ("id, embedding <-> %s", [{"id": 1}], None),
    ],
)
def test_instrument_pgvector_cursor_reports_higher_is_better_scores(
    tmp_path, columns, result, expected
):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    cursor = instrument_pgvector_cursor(FakePgVectorCursor(result, result[0]), ctx)

    token = set_trace_context(TraceContext(trace_id="trace-pg", request_id="req-pg"))
    try:
        cursor.execute(f"SELECT {columns} FROM documents", ([1, 2, 3],)).fetchall()
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-pg")
    assert len(rows) == 1
    assert rows[0].attributes["db_provider"] == "pgvector"
    assert rows[0].attributes["similarity_scores"] == expected


PG_SEARCH = "SELECT id, embedding <-> %s AS distance FROM documents"
PG_ROWS = [(1, 0.25), (2, 1), (3, 3)]


@pytest.fixture(name="pg")
def fixture_pg(tmp_path):
    """Return a function that instruments a cursor, and one that lists the events in the trace of the query."""
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    token = set_trace_context(TraceContext(trace_id="trace-pg", request_id="req-pg"))
    yield (
        lambda raw: instrument_pgvector_cursor(raw, ctx),
        lambda: [event.attributes for event in store.get_by_trace_id("trace-pg")],
    )
    reset_trace_context(token)
    store.close()


def fetch_one_by_one(cursor):
    return list(iter(cursor.fetchone, None))


def fetch_in_parts(cursor):
    cursor.arraysize = 2
    return [*cursor.fetchmany(), *cursor.fetchmany(5), *cursor.fetchmany()]


def fetch_with_next(cursor):
    return [next(cursor), *cursor]


@pytest.mark.parametrize("name", [None, "server_side"])
@pytest.mark.parametrize(
    "read",
    [lambda cursor: cursor.fetchall(), fetch_one_by_one, fetch_in_parts, list, fetch_with_next],
    ids=["fetchall", "fetchone", "fetchmany", "iteration", "next"],
)
def test_pgvector_rows_reach_the_application_and_the_event(pg, read, name):
    instrument, events = pg
    cursor = instrument(FakePgVectorCursor(PG_ROWS, ("id", "distance"), name))

    assert cursor.execute(PG_SEARCH, ([1, 2],)) is cursor
    assert events() == []
    assert read(cursor) == PG_ROWS

    [event] = events()
    assert event["result_count"] == 3
    assert event["similarity_scores"] == [0.8, 0.5, 0.25]
    assert event["collection"] == "documents"


def test_pgvector_named_cursor_gets_its_description_with_the_first_fetch(pg):
    class NamedCursor(FakePgVectorCursor):
        def fetchmany(self, size=None):
            self.description = [("id",), ("distance",)]
            return super().fetchmany(size)

    instrument, events = pg
    cursor = instrument(NamedCursor(PG_ROWS, name="server_side"))
    cursor.execute(PG_SEARCH, ([1, 2],))
    assert events() == []
    assert cursor.fetchmany(2) == PG_ROWS[:2]
    cursor.close()
    assert events()[0]["similarity_scores"] == [0.8, 0.5]


@pytest.mark.parametrize("leave", ["execute", "close", "with"])
def test_pgvector_event_without_all_rows_is_sent_when_the_application_moves_on(pg, leave):
    instrument, events = pg
    raw = FakePgVectorCursor(PG_ROWS, ("id", "distance"))
    cursor = instrument(raw)
    with cursor as entered:
        assert entered is cursor
        cursor.execute(PG_SEARCH, ([1, 2],))
        cursor.fetchone()
        assert events() == []
        if leave == "execute":
            cursor.execute("SELECT 1")
        elif leave == "close":
            cursor.close()
    assert raw.closed
    [event] = events()
    assert event["result_count"] == 1
    assert event["similarity_scores"] == [0.8]


def test_pgvector_event_belongs_to_the_trace_of_the_query(pg):
    instrument, events = pg
    cursor = instrument(FakePgVectorCursor(PG_ROWS, ("id", "distance")))
    cursor.execute(PG_SEARCH, ([1, 2],))
    token = set_trace_context(TraceContext(trace_id="trace-later", request_id="req-later"))
    try:
        cursor.close()
    finally:
        reset_trace_context(token)
    assert len(events()) == 1


def test_pgvector_statement_without_rows_is_sent_at_once(pg):
    instrument, events = pg
    cursor = instrument(FakePgVectorCursor([]))
    cursor.execute("INSERT INTO documents (embedding) VALUES (%s::vector)", ([1, 2],))
    [event] = events()
    assert event["operation"] == "upsert"
    assert event["result_count"] is None


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT id FROM users",
        "UPDATE vector_jobs SET status = 'done' WHERE id = 1",
        "SELECT id, vector_id, feature_vector FROM jobs WHERE vector_status = 'ready'",
        "INSERT INTO audit_log (message) VALUES ('vector index rebuilt')",
        "CREATE TEMP TABLE vector_jobs (id int, embedding vector(3))",
    ],
)
def test_pgvector_ignores_other_statements(pg, sql):
    instrument, events = pg
    cursor = instrument(FakePgVectorCursor([(1,)], ("id",)))
    assert cursor.execute(sql).fetchall() == [(1,)]
    assert events() == []


@pytest.mark.parametrize(
    ("sql", "expected_op"),
    [
        ("UPDATE documents SET embedding = %s::vector WHERE id = 1", "upsert"),
        ("INSERT INTO documents (embedding) VALUES (%s::public.vector)", "upsert"),
        ('INSERT INTO documents (embedding) VALUES (%s::"vector")', "upsert"),
        ("INSERT INTO documents (embedding) VALUES (CAST(%s AS vector(3)))", "upsert"),
        ("INSERT INTO documents (embedding) VALUES (CAST(concat('[', %s, ']') AS public.vector))", "upsert"),
        ("DELETE FROM documents WHERE embedding <-> %s > 0.5", "delete"),
        ("SELECT id, embedding <+> %s AS distance FROM documents", "query"),
        ("SELECT id, cosine_distance(embedding, %s) AS distance FROM documents", "query"),
        ("SELECT id, l2_distance(embedding, %s) AS distance FROM documents", "query"),
        ("SELECT id, inner_product(embedding, %s) AS distance FROM documents", "query"),
    ],
)
def test_pgvector_classifies_real_vector_statements(pg, sql, expected_op):
    instrument, events = pg
    cursor = instrument(FakePgVectorCursor([]))
    cursor.execute(sql, ([1, 2, 3],))
    [event] = events()
    assert event["operation"] == expected_op
    assert event["collection"] == "documents"


class ComposedQuery:
    def as_string(self, context):
        if not isinstance(context, FakePgVectorCursor):
            raise TypeError("argument 2 must be a connection or a cursor")
        return PG_SEARCH


@pytest.mark.parametrize("query", [PG_SEARCH.encode(), ComposedQuery()], ids=["bytes", "composed"])
def test_pgvector_accepts_queries_that_are_not_text(pg, query):
    instrument, events = pg
    raw = FakePgVectorCursor(PG_ROWS, ("id", "distance"))
    cursor = instrument(raw)
    assert cursor.execute(query, ([1, 2],)).fetchall() == PG_ROWS
    assert raw.queries == [(query, ([1, 2],))]
    assert events()[0]["collection"] == "documents"
    assert ComposedQuery().as_string(cursor.raw_cursor) == PG_SEARCH


def test_pgvector_proxy_forwards_attributes_to_the_cursor(pg):
    instrument, _ = pg
    raw = FakePgVectorCursor(PG_ROWS, ("id", "distance"))
    cursor = instrument(raw)
    cursor.arraysize = 2
    assert raw.arraysize == 2
    assert cursor.raw_cursor is raw
    assert instrument(cursor) is cursor
    assert not hasattr(cursor, "missing")


def test_pgvector_leaves_an_async_cursor_alone(pg):
    class AsyncCursor:
        async def execute(self, query, params=None):
            return self

    instrument, _ = pg
    raw = AsyncCursor()
    assert instrument(raw) is raw


class _FailingClient:
    def __init__(self, err: Exception):
        self._err = err

    def query(self, *args, **kwargs):
        raise self._err

    def search(self, *args, **kwargs):
        raise self._err

    def upsert(self, *args, **kwargs):
        raise self._err

    def add(self, *args, **kwargs):
        raise self._err

    def insert(self, *args, **kwargs):
        raise self._err

    def delete(self, *args, **kwargs):
        raise self._err


class _FailingPgCursor:
    def __init__(self, err: Exception):
        self._err = err
        self.description = None

    def execute(self, query, params=None):
        raise self._err


@pytest.mark.parametrize(
    ("provider", "operation", "collection", "invoke"),
    [
        (
            "pinecone",
            "query",
            "docs",
            lambda ctx, err: instrument_pinecone_index(
                _FailingClient(err), ctx, collection="docs"
            ).query(top_k=3),
        ),
        (
            "pinecone",
            "upsert",
            "docs",
            lambda ctx, err: instrument_pinecone_index(
                _FailingClient(err), ctx, collection="docs"
            ).upsert(vectors=[{"id": "1"}]),
        ),
        (
            "pinecone",
            "delete",
            "docs",
            lambda ctx, err: instrument_pinecone_index(
                _FailingClient(err), ctx, collection="docs"
            ).delete(ids=["1"]),
        ),
        (
            "qdrant",
            "query",
            "docs",
            lambda ctx, err: instrument_qdrant_client(_FailingClient(err), ctx).search(
                "docs", limit=5
            ),
        ),
        (
            "qdrant",
            "upsert",
            "docs",
            lambda ctx, err: instrument_qdrant_client(_FailingClient(err), ctx).upsert(
                "docs", points=[{"id": 1}]
            ),
        ),
        (
            "qdrant",
            "delete",
            "docs",
            lambda ctx, err: instrument_qdrant_client(_FailingClient(err), ctx).delete(
                "docs", points=[1]
            ),
        ),
        (
            "chroma",
            "query",
            "docs",
            lambda ctx, err: instrument_chroma_collection(
                _FailingClient(err), ctx, collection_name="docs"
            ).query(n_results=3),
        ),
        (
            "chroma",
            "upsert",
            "docs",
            lambda ctx, err: instrument_chroma_collection(
                _FailingClient(err), ctx, collection_name="docs"
            ).add(ids=["1"]),
        ),
        (
            "chroma",
            "delete",
            "docs",
            lambda ctx, err: instrument_chroma_collection(
                _FailingClient(err), ctx, collection_name="docs"
            ).delete(ids=["1"]),
        ),
        (
            "weaviate",
            "query",
            "Docs",
            lambda ctx, err: instrument_weaviate_client(_FailingClient(err), ctx).query(
                {"className": "Docs", "limit": 5}
            ),
        ),
        (
            "weaviate",
            "upsert",
            "Docs",
            lambda ctx, err: instrument_weaviate_client(_FailingClient(err), ctx).upsert(
                {"className": "Docs", "objects": [{"id": "1"}]}
            ),
        ),
        (
            "weaviate",
            "delete",
            "Docs",
            lambda ctx, err: instrument_weaviate_client(_FailingClient(err), ctx).delete(
                {"className": "Docs"}
            ),
        ),
        (
            "milvus",
            "query",
            "docs",
            lambda ctx, err: instrument_milvus_client(_FailingClient(err), ctx).search(
                collection_name="docs", limit=5
            ),
        ),
        (
            "milvus",
            "upsert",
            "docs",
            lambda ctx, err: instrument_milvus_client(_FailingClient(err), ctx).insert(
                collection_name="docs", data=[{"id": 1}]
            ),
        ),
        (
            "milvus",
            "delete",
            "docs",
            lambda ctx, err: instrument_milvus_client(_FailingClient(err), ctx).delete(
                collection_name="docs"
            ),
        ),
        (
            "pgvector",
            "query",
            "documents",
            lambda ctx, err: instrument_pgvector_cursor(
                _FailingPgCursor(err), ctx
            ).execute("SELECT id, embedding <-> %s AS distance FROM documents", ([1, 2],)),
        ),
        (
            "pgvector",
            "upsert",
            "documents",
            lambda ctx, err: instrument_pgvector_cursor(
                _FailingPgCursor(err), ctx
            ).execute("INSERT INTO documents (embedding) VALUES (%s::vector)", ([1, 2],)),
        ),
        (
            "pgvector",
            "delete",
            "documents",
            lambda ctx, err: instrument_pgvector_cursor(
                _FailingPgCursor(err), ctx
            ).execute("DELETE FROM documents WHERE embedding <-> %s > 0.5", ([1, 2],)),
        ),
    ],
)
def test_failed_vector_operations_record_error_event(
    tmp_path, provider, operation, collection, invoke
):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    boom = RuntimeError("connection refused")
    token = set_trace_context(TraceContext(trace_id="trace-err", request_id="req-err"))
    try:
        with pytest.raises(RuntimeError) as exc_info:
            invoke(ctx, boom)
    finally:
        reset_trace_context(token)

    assert exc_info.value is boom
    rows = store.get_by_trace_id("trace-err")
    assert len(rows) == 1
    event = rows[0]
    assert event.type == "vector_op"
    assert event.severity == "error"
    assert event.duration_ms is not None and event.duration_ms >= 0
    assert event.attributes["db_provider"] == provider
    assert event.attributes["operation"] == operation
    assert event.attributes["collection"] == collection
    assert event.attributes["result_count"] is None
    assert event.attributes["similarity_scores"] is None
    assert event.attributes["error_message"] == "connection refused"


def test_pgvector_non_vector_failure_does_not_record_event(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    boom = RuntimeError("relation does not exist")
    cursor = instrument_pgvector_cursor(_FailingPgCursor(boom), ctx)
    token = set_trace_context(TraceContext(trace_id="trace-nonvec", request_id="req-nonvec"))
    try:
        with pytest.raises(RuntimeError) as exc_info:
            cursor.execute("SELECT id FROM users")
    finally:
        reset_trace_context(token)

    assert exc_info.value is boom
    assert store.get_by_trace_id("trace-nonvec") == []


class _FieldCondition(BaseModel):
    key: str
    value: Any = None


class _Filter(BaseModel):
    """Like ``qdrant_client.models.Filter``."""

    must: Optional[List[_FieldCondition]] = None
    should: Optional[List[_FieldCondition]] = None


@pytest.mark.parametrize(
    ("request_fields", "expected_top_k", "expected_filter"),
    [
        ({"limit": 0}, None, None),
        ({"limit": -1}, None, None),
        ({"limit": True}, None, None),
        ({"limit": "5"}, None, None),
        ({"limit": 5, "query_filter": ["lang"]}, 5, None),
        ({"limit": 0, "query_filter": {"must": []}}, None, {"must": []}),
        (
            {"limit": 5, "query_filter": _Filter(must=[_FieldCondition(key="lang", value="en")])},
            5,
            {"must": [{"key": "lang", "value": "en"}]},
        ),
        (
            {"limit": 5, "query_filter": _Filter(must=[_FieldCondition(key="x", value=object())])},
            5,
            None,
        ),
    ],
    ids=[
        "zero",
        "negative",
        "bool",
        "string",
        "list_filter",
        "zero_with_filter",
        "pydantic_filter",
        "filter_that_cannot_be_dumped",
    ],
)
def test_failed_operation_with_invalid_request_fields_is_recorded(
    tmp_path, request_fields, expected_top_k, expected_filter
):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    boom = RuntimeError("bad request")
    client = instrument_qdrant_client(_FailingClient(boom), ctx)
    token = set_trace_context(TraceContext(trace_id="trace-bad", request_id="req-bad"))
    try:
        with pytest.raises(RuntimeError) as exc_info:
            client.search("docs", **request_fields)
    finally:
        reset_trace_context(token)

    assert exc_info.value is boom
    [event] = store.get_by_trace_id("trace-bad")
    assert event.severity == "error"
    assert event.attributes["collection"] == "docs"
    assert event.attributes["top_k"] == expected_top_k
    assert event.attributes["filter"] == expected_filter
    assert event.attributes["error_message"] == "bad request"


class _FailingFetchCursor(FakePgVectorCursor):
    """A server-side cursor, which runs the statement while the rows are fetched."""

    __slots__ = ("_error",)

    def __init__(self, rows, error):
        super().__init__(rows, ("id", "distance"), name="server_side")
        self._error = error

    def _failing_rows(self):
        yield from self._result
        raise self._error

    def execute(self, query, params=None):
        super().execute(query, params)
        self._rows = self._failing_rows()


@pytest.mark.parametrize(
    "read",
    [lambda cursor: cursor.fetchall(), fetch_one_by_one, fetch_in_parts, list, fetch_with_next],
    ids=["fetchall", "fetchone", "fetchmany", "iteration", "next"],
)
def test_pgvector_error_at_fetch_is_recorded_as_a_failed_operation(tmp_path, read):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    boom = RuntimeError("division by zero")
    cursor = instrument_pgvector_cursor(_FailingFetchCursor(PG_ROWS, boom), ctx)
    token = set_trace_context(TraceContext(trace_id="trace-query", request_id="req-query"))
    try:
        cursor.execute(PG_SEARCH, ([1, 2],))
    finally:
        reset_trace_context(token)

    token = set_trace_context(TraceContext(trace_id="trace-later", request_id="req-later"))
    try:
        with pytest.raises(RuntimeError) as exc_info:
            read(cursor)
        cursor.close()
    finally:
        reset_trace_context(token)

    assert exc_info.value is boom
    assert store.get_by_trace_id("trace-later") == []
    [event] = store.get_by_trace_id("trace-query")  # close() does not send a second event.
    assert event.severity == "error"
    assert event.request_id == "req-query"
    assert event.attributes["db_provider"] == "pgvector"
    assert event.attributes["operation"] == "query"
    assert event.attributes["collection"] == "documents"
    assert event.attributes["error_message"] == "division by zero"


@pytest.mark.parametrize(
    ("instrument", "method", "response", "expected"),
    [
        (instrument_pinecone_index, "query", FakeQueryResult([]), 0),
        (instrument_pinecone_index, "query", {"matches": []}, 0),
        (instrument_pinecone_index, "query", {}, None),
        (instrument_pinecone_index, "query", FakeQueryResult(None), None),
        (instrument_pinecone_index, "query", {"matches": 123}, None),
        (instrument_pinecone_index, "query", {"matches": "abc"}, None),
        (instrument_chroma_collection, "query", {"ids": [[]], "distances": [[]]}, 0),
        (instrument_chroma_collection, "query", {}, None),
        (instrument_chroma_collection, "query", {"ids": []}, 0),
        (instrument_chroma_collection, "query", {"ids": [123]}, None),
        (instrument_chroma_collection, "query", {"ids": ["doc1"]}, None),
        (instrument_weaviate_client, "query", {"data": {"Get": {"Docs": []}}}, 0),
        (instrument_weaviate_client, "query", {"objects": []}, 0),
        (instrument_weaviate_client, "query", {"data": {"Get": {"Docs": []}}, "objects": "bad"}, 0),
        (instrument_weaviate_client, "query", {"data": {"Get": {"Docs": None}}}, None),
    ],
)
def test_empty_query_results_are_counted_as_zero(tmp_path, instrument, method, response, expected):
    class Client:
        def query(self, *args, **kwargs):
            return response

    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    client = instrument(Client(), ctx)

    token = set_trace_context(TraceContext(trace_id="trace-empty", request_id="req-empty"))
    try:
        getattr(client, method)({})
    finally:
        reset_trace_context(token)

    [event] = store.get_by_trace_id("trace-empty")
    assert event.attributes["result_count"] == expected


@pytest.mark.parametrize("name", [None, "server_side"])
@pytest.mark.parametrize(
    "read",
    [
        lambda cursor: cursor.fetchall(),
        fetch_one_by_one,
        list,
        lambda cursor: cursor.fetchmany(5),
        lambda cursor: list(filter(None, [next(cursor, None)])),
    ],
    ids=["fetchall", "fetchone", "iteration", "fetchmany", "next"],
)
def test_pgvector_empty_result_is_counted_as_zero(pg, read, name):
    instrument, events = pg
    cursor = instrument(FakePgVectorCursor([], ("id", "distance"), name))
    cursor.execute(PG_SEARCH, ([1, 2],))

    assert read(cursor) == []
    cursor.close()

    [event] = events()
    assert event["result_count"] == 0


def test_pgvector_unread_result_has_no_count(pg):
    instrument, events = pg
    cursor = instrument(FakePgVectorCursor(PG_ROWS, ("id", "distance")))
    cursor.execute(PG_SEARCH, ([1, 2],))
    cursor.close()

    [event] = events()
    assert event["result_count"] is None


def test_pgvector_zero_size_fetch_does_not_count_the_result_as_empty(pg):
    class ZeroSizeCursor(FakePgVectorCursor):
        def fetchmany(self, size=None):
            return [] if size == 0 else super().fetchmany(size)

    instrument, events = pg
    cursor = instrument(ZeroSizeCursor(PG_ROWS, ("id", "distance")))
    cursor.execute(PG_SEARCH, ([1, 2],))
    assert cursor.fetchmany(0) == []
    cursor.close()

    [event] = events()
    assert event["result_count"] is None
