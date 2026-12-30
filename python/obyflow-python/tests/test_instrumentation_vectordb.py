from __future__ import annotations

import asyncio
from itertools import islice

import pytest

from obyflow.client import SqliteStore
from obyflow.context import TraceContext, reset_trace_context, set_trace_context
from obyflow.instrumentation.vectordb import (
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


def test_pgvector_ignores_other_statements(pg):
    instrument, events = pg
    cursor = instrument(FakePgVectorCursor([(1,)], ("id",)))
    assert cursor.execute("SELECT id FROM users").fetchall() == [(1,)]
    assert events() == []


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


def test_async_qdrant_real_client_records_after_await_and_captures_errors(tmp_path):
    qdrant_client = pytest.importorskip("qdrant_client")
    AsyncQdrantClient = qdrant_client.AsyncQdrantClient
    models = qdrant_client.models

    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)

    async def scenario():
        client = AsyncQdrantClient(":memory:")
        instrument_qdrant_client(client, ctx)

        token = set_trace_context(
            TraceContext(trace_id="trace-async-qdrant", request_id="req-async-qdrant")
        )
        try:
            coro = client.upsert(
                "missing",
                points=[models.PointStruct(id=1, vector=[1.0, 0.0, 0.0, 0.0])],
            )
            # Creating the coroutine must NOT emit before it is awaited.
            assert store.get_by_trace_id("trace-async-qdrant") == []

            with pytest.raises(ValueError):
                await coro

            rows_after_error = store.get_by_trace_id("trace-async-qdrant")
            assert len(rows_after_error) == 1
            assert rows_after_error[0].severity == "error"
            assert rows_after_error[0].attributes["operation"] == "upsert"
            assert rows_after_error[0].attributes["error_type"] == "ValueError"

            await client.create_collection(
                "docs",
                vectors_config=models.VectorParams(
                    size=4, distance=models.Distance.COSINE
                ),
            )
            await client.upsert(
                "docs",
                points=[models.PointStruct(id=1, vector=[1.0, 0.0, 0.0, 0.0])],
            )
            res = await client.query_points(
                "docs",
                query=[1.0, 0.0, 0.0, 0.0],
                limit=1,
            )
            assert len(res.points) == 1
        finally:
            reset_trace_context(token)

    asyncio.run(scenario())

    rows = store.get_by_trace_id("trace-async-qdrant")
    assert [r.attributes["operation"] for r in rows] == ["upsert", "upsert", "query"]
    assert rows[0].severity == "error"
    assert rows[1].severity is None
    assert rows[2].severity is None
    assert rows[2].attributes["result_count"] == 1
    assert rows[2].attributes["similarity_scores"][0] == pytest.approx(1.0)


def test_async_providers_measure_real_duration_and_record_errors(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)

    class AsyncPinecone:
        async def query(self, **kwargs):
            await asyncio.sleep(0.02)
            return FakeQueryResult([FakeMatch(0.88)])

        async def upsert(self, **kwargs):
            await asyncio.sleep(0.02)
            raise RuntimeError("pinecone down")

    class AsyncChroma:
        name = "docs"

        async def query(self, **kwargs):
            await asyncio.sleep(0.02)
            return {"ids": [["d1"]], "distances": [[0.0]]}

    class AsyncMilvus:
        async def search(self, **kwargs):
            await asyncio.sleep(0.02)
            return [{"id": 1, "score": 0.77}]

    class AsyncWeaviate:
        async def query(self, params, **kwargs):
            await asyncio.sleep(0.02)
            return {"data": {"Get": {"Doc": [{"_additional": {"certainty": 0.9}}]}}}

    class AsyncOpenAI:
        class _Embeddings:
            async def create(self, **kwargs):
                await asyncio.sleep(0.02)
                return FakeEmbeddingResponse(
                    [FakeEmbeddingItem([0.1, 0.2])], FakeUsage(4)
                )

        def __init__(self):
            self.embeddings = self._Embeddings()

    class AsyncAnthropic:
        class _Resp:
            embedding = [0.1, 0.2, 0.3]

            class usage:
                input_tokens = 3

        class _Embeddings:
            async def create(self, **kwargs):
                await asyncio.sleep(0.02)
                return AsyncAnthropic._Resp()

        def __init__(self):
            self.embeddings = self._Embeddings()

    class AsyncCohere:
        class _Resp:
            embeddings = [[0.1, 0.2, 0.3, 0.4]]

        async def embed(self, **kwargs):
            await asyncio.sleep(0.02)
            return self._Resp()

    pinecone = instrument_pinecone_index(AsyncPinecone(), ctx, collection="docs")
    chroma = instrument_chroma_collection(AsyncChroma(), ctx)
    milvus = instrument_milvus_client(AsyncMilvus(), ctx)
    weaviate = instrument_weaviate_client(AsyncWeaviate(), ctx)
    openai_client = instrument_openai_embeddings_client(AsyncOpenAI(), ctx)
    anthropic_client = instrument_anthropic_embeddings_client(AsyncAnthropic(), ctx)
    cohere_client = instrument_cohere_embeddings_client(AsyncCohere(), ctx)

    async def run_all():
        token = set_trace_context(
            TraceContext(trace_id="trace-async-all", request_id="req-async-all")
        )
        try:
            coro = pinecone.query(top_k=1)
            assert store.get_by_trace_id("trace-async-all") == []
            await coro

            with pytest.raises(RuntimeError, match="pinecone down"):
                await pinecone.upsert(vectors=[{"id": "1"}])

            await chroma.query(n_results=1)
            await milvus.search(collection_name="docs", limit=1)
            await weaviate.query({"className": "Doc", "limit": 1})
            await openai_client.embeddings.create(model="text-embedding-3-small", input="hi")
            await anthropic_client.embeddings.create(model="claude-embed", input="hi")
            await cohere_client.embed(model="embed-v3", texts=["hi"])
        finally:
            reset_trace_context(token)

    asyncio.run(run_all())

    rows = store.get_by_trace_id("trace-async-all")
    assert len(rows) == 8

    # Every call waited for its real async sleep before emitting.
    for row in rows:
        assert row.duration_ms is not None and row.duration_ms >= 5.0

    # Pinecone error event recorded with severity="error".
    assert rows[1].severity == "error"
    assert rows[1].attributes["db_provider"] == "pinecone"
    assert rows[1].attributes["error_type"] == "RuntimeError"
    assert rows[1].attributes["error_message"] == "pinecone down"

    # Successful vector_op providers recorded real results/scores.
    assert rows[0].attributes["similarity_scores"] == [0.88]
    assert rows[2].attributes["similarity_scores"] == [1.0]
    assert rows[3].attributes["similarity_scores"] == [0.77]
    assert rows[4].attributes["similarity_scores"] == [0.9]

    # Embedding providers recorded real dimensions.
    assert rows[5].attributes["dimensions"] == 2
    assert rows[6].attributes["dimensions"] == 3
    assert rows[7].attributes["dimensions"] == 4
