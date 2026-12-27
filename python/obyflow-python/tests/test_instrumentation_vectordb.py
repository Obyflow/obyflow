from __future__ import annotations

import pytest

from obyflow.client import SqliteStore
from obyflow.context import TraceContext, reset_trace_context, set_trace_context
from obyflow.instrumentation.vectordb import (
    VectorDbInstrumentationContext,
    instrument_chroma_collection,
    instrument_openai_embeddings_client,
    instrument_pgvector_cursor,
    instrument_pinecone_index,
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
    def __init__(self, rows):
        self._rows = rows

    def execute(self, query, params=None):
        return None

    def fetchall(self):
        return self._rows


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
    cursor = instrument_pgvector_cursor(FakePgVectorCursor(result), ctx)

    token = set_trace_context(TraceContext(trace_id="trace-pg", request_id="req-pg"))
    try:
        cursor.execute(f"SELECT {columns} FROM documents", ([1, 2, 3],))
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-pg")
    assert len(rows) == 1
    assert rows[0].attributes["db_provider"] == "pgvector"
    assert rows[0].attributes["similarity_scores"] == expected
