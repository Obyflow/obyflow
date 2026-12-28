import asyncio
import json
from datetime import datetime, timedelta, timezone

import pytest

pytest.importorskip("mcp")

from mcp import Client

from obyflow import RedactionConfig, SqliteStore, validate_event
from obyflow.mcp_server import create_mcp_server


def _call(db_path, name, arguments=None):
    async def run():
        async with Client(create_mcp_server(str(db_path))) as client:
            return await client.call_tool(name, arguments or {})

    return asyncio.run(run())


def _event(event_id, trace_id, severity="error", timestamp=None, service="checkout-api"):
    return validate_event(
        {
            "id": event_id,
            "type": "error",
            "trace_id": trace_id,
            "service": service,
            "timestamp": (timestamp or datetime.now(timezone.utc)).isoformat(),
            "attributes": {"message": "payment gateway timeout", "password": "hunter2"},
            "severity": severity,
        }
    )


@pytest.fixture(name="db_path")
def fixture_db_path(tmp_path):
    path = tmp_path / "obyflow.db"
    store = SqliteStore(path, RedactionConfig(enabled=False))
    store.insert_many([_event("e1", "t1"), _event("e2", "t2"), _event("e3", "t2")])
    store.close()
    return path


def test_lists_errors_with_sensitive_fields_redacted(db_path):
    text = _call(db_path, "list_errors").content[0].text
    assert "payment gateway timeout" in text
    assert "hunter2" not in text


def test_picks_the_trace_with_the_most_errors(db_path):
    result = _call(db_path, "investigate_trace", {"since": "1h"})
    body = json.loads(result.content[0].text)
    assert body["trace_id"] == "t2"
    assert body["total_events"] == 2


def test_counts_the_entire_window(tmp_path):
    path = tmp_path / "obyflow.db"
    store = SqliteStore(path)
    now = datetime.now(timezone.utc)
    store.insert_many(
        [
            _event(f"old-{i}", "worst", "critical" if i % 2 else "error",
                   now - timedelta(minutes=5))
            for i in range(100)
        ]
        + [_event(f"new-{i}", f"trace-{i}", timestamp=now) for i in range(500)]
    )
    store.close()

    before = path.read_bytes()
    body = json.loads(_call(path, "investigate_trace", {"since": "1h"}).content[0].text)
    assert body["trace_id"] == "worst"
    assert body["total_events"] == 100
    assert path.read_bytes() == before


def test_severity_selection_ties_and_filters(tmp_path):
    path = tmp_path / "obyflow.db"
    store = SqliteStore(path)
    now = datetime.now(timezone.utc)
    store.insert_many([
        _event("z", "z-trace", timestamp=now),
        _event("a", "a-trace", timestamp=now),
        _event("older", "0-older", timestamp=now - timedelta(minutes=1)),
        _event("outside-1", "outside", timestamp=now - timedelta(hours=2)),
        _event("outside-2", "outside", timestamp=now - timedelta(hours=2)),
        _event("other-1", "other", timestamp=now, service="other"),
        _event("other-2", "other", timestamp=now, service="other"),
        _event("untraced-1", None, timestamp=now),
        _event("untraced-2", None, timestamp=now),
        _event("info", "z-trace", severity="info", timestamp=now),
    ])
    store.close()

    result = _call(path, "investigate_trace", {"since": "1h", "service": "checkout-api"})
    assert json.loads(result.content[0].text)["trace_id"] == "a-trace"
    result = _call(path, "investigate_trace", {"since": "1h", "service": "other"})
    assert json.loads(result.content[0].text)["trace_id"] == "other"
    assert _call(path, "investigate_trace", {"since": "1h", "service": "missing"}).is_error


def test_matches_numeric_looking_service_names_as_exact_text(tmp_path):
    path = tmp_path / "obyflow.db"
    store = SqliteStore(path)
    store.insert_many([
        _event("e1", "zero-padded", service="001"),
        _event("e2", "plain", service="1"),
        _event("e3", "plain", service="1"),
    ])
    store.close()

    for service, expected in [("001", "zero-padded"), ("1", "plain"), (None, "plain")]:
        arguments = {"since": "1h"}
        if service is not None:
            arguments["service"] = service
        result = _call(path, "investigate_trace", arguments)
        assert json.loads(result.content[0].text)["trace_id"] == expected


@pytest.mark.parametrize(
    "contents,detail",
    [
        ("{ nope", "not valid JSON"),
        (
            json.dumps(
                {"redaction": {"fields": ["email"]}, "llm": {"provider": "bogus"}}
            ),
            "llm.provider",
        ),
        (json.dumps({"redaction": {"fields": "email"}}), "redaction.fields"),
        (json.dumps({"redaction": {"enabled": "yes"}}), "redaction.enabled"),
    ],
)
def test_invalid_config_next_to_the_database_is_a_clear_error(
    db_path, contents, detail
):
    (db_path.parent / "obyflow.config.json").write_text(contents)
    with pytest.raises(ValueError, match="Invalid Obyflow config") as caught:
        create_mcp_server(str(db_path))
    assert detail in str(caught.value)


def test_uses_redaction_config_next_to_the_database(db_path):
    config = {"redaction": {"enabled": False}}
    (db_path.parent / "obyflow.config.json").write_text(json.dumps(config))
    assert "hunter2" in _call(db_path, "list_errors").content[0].text


@pytest.mark.parametrize(
    "name,arguments",
    [
        ("investigate_trace", {"trace_id": "nope"}),
        ("investigate_trace", {}),
        ("list_errors", {"since": "yesterday"}),
        ("list_errors", {"limit": 201}),
    ],
)
def test_reports_bad_requests_as_errors(db_path, name, arguments):
    assert _call(db_path, name, arguments).is_error


def test_does_not_create_a_missing_database(tmp_path):
    path = tmp_path / "missing.db"
    assert _call(path, "list_errors").is_error
    assert not path.exists()


def _timed(event_id, event_type, attributes, duration_ms):
    return validate_event(
        {
            "id": event_id,
            "type": event_type,
            "trace_id": "t1",
            "service": "checkout-api",
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "duration_ms": duration_ms,
            "attributes": attributes,
        }
    )


def test_get_latency_groups_routes_and_uses_nearest_rank(tmp_path):
    path = tmp_path / "obyflow.db"
    store = SqliteStore(path)
    inbound = {"method": "get", "url": "/orders/42?x=1"}
    outbound = {
        "method": "GET",
        "url": "http://user:pw@pay:80/orders/7",
        "direction": "outbound",
    }
    store.insert_many(
        [_timed(f"in{n}", "trace", inbound, n) for n in range(1, 21)]
        + [
            _timed("out", "trace", outbound, 5),
            _timed(
                "llm",
                "llm_call",
                {"provider": "openai", "model": "m", "latency_ms": 9},
                None,
            ),
            _timed("skip", "llm_call", {"provider": "openai", "model": "m"}, None),
        ]
    )
    store.close()

    groups = json.loads(_call(path, "get_latency", {"since": "1h"}).content[0].text)
    by_kind = {group["kind"]: group for group in groups}

    assert by_kind["http_in"] == {
        "service": "checkout-api",
        "kind": "http_in",
        "operation": "GET /orders/:id",
        "count": 20,
        "p50": 10,
        "p90": 18,
        "p95": 19,
        "low_sample": False,
    }
    assert by_kind["http_out"]["operation"] == "GET pay:80/orders/:id"
    assert by_kind["llm"]["count"] == 1
    assert by_kind["llm"]["p95"] == 9
    assert by_kind["llm"]["low_sample"]


def test_get_latency_filters_by_service(db_path):
    result = _call(db_path, "get_latency", {"service": "other"})
    assert json.loads(result.content[0].text) == []
