import pytest

from obyflow.client import SqliteStore
from obyflow.context import TraceContext, reset_trace_context, set_trace_context
from obyflow.instrumentation.vectordb import (
    VectorDbInstrumentationContext,
    instrument_qdrant_client,
)


@pytest.mark.parametrize("positional", [True, False])
@pytest.mark.parametrize("size", [0, 3])
def test_qdrant_upsert_counts_points(tmp_path, positional, size):
    class Client:
        def upsert(self, collection_name, points):
            return collection_name, points

    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = VectorDbInstrumentationContext(service="svc", store=store)
    client = instrument_qdrant_client(Client(), ctx)
    points = [{"id": i} for i in range(size)]

    token = set_trace_context(TraceContext(trace_id="trace-upsert", request_id="req-upsert"))
    try:
        if positional:
            result = client.upsert("docs", points)
        else:
            result = client.upsert("docs", points=points)
    finally:
        reset_trace_context(token)

    assert result == ("docs", points)
    (event,) = store.get_by_trace_id("trace-upsert")
    assert event.attributes["result_count"] == size
    assert not store.get_telemetry_failures()
