"""Exercise the Python latency aggregator without MCP or a database."""

from obyflow.events import Event
from obyflow.latency import compute_latency


def _event(event_id, kind, attributes, duration=None, service="api"):
    return Event(
        id=event_id,
        type=kind,
        service=service,
        timestamp="2026-01-01T00:00:00Z",
        duration_ms=duration,
        attributes=attributes,
    )


def test_duration_zero_takes_precedence_and_only_finite_numbers_fill_gaps():
    model = {"provider": "openai", "model": "m"}
    events = [
        _event("zero", "llm_call", {**model, "latency_ms": 99}, duration=0),
        _event("fallback", "llm_call", {**model, "latency_ms": 12}),
    ]
    for index, value in enumerate([True, "9", float("inf"), float("nan")]):
        events.append(
            _event(f"invalid-{index}", "llm_call", {**model, "latency_ms": value})
        )

    (group,) = compute_latency(iter(events))
    assert group["count"] == 2
    assert group["p50"] == 0
    assert group["p95"] == 12


def test_vector_latencies_do_not_mix_services_or_operations():
    query = {"db_provider": "qdrant", "operation": "query"}
    upsert = {**query, "operation": "upsert"}
    groups = compute_latency(
        [
            _event("worker", "vector_op", query, 80, service="worker"),
            _event("write", "vector_op", upsert, 30),
            _event("read", "vector_op", query, 4),
        ]
    )

    assert [(g["service"], g["kind"], g["operation"], g["p95"]) for g in groups] == [
        ("api", "vector", "qdrant query", 4),
        ("api", "vector", "qdrant upsert", 30),
        ("worker", "vector", "qdrant query", 80),
    ]


def test_different_order_ids_share_a_route_without_collapsing_api_versions():
    urls = [
        "/v1/orders/ord_8f3k2m9q1x?expand=items",
        "/v1/orders/123e4567-e89b-12d3-a456-426614174000",
        "/v2/orders/42",
    ]
    groups = compute_latency(
        _event(str(i), "trace", {"method": "get", "url": url}, duration=i)
        for i, url in enumerate(urls)
    )

    assert [(g["operation"], g["count"]) for g in groups] == [
        ("GET /v1/orders/:id", 2),
        ("GET /v2/orders/:id", 1),
    ]
