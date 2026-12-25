import asyncio
import json
from datetime import datetime, timezone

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


def _event(event_id, trace_id, severity="error"):
    return validate_event(
        {
            "id": event_id,
            "type": "error",
            "trace_id": trace_id,
            "service": "checkout-api",
            "timestamp": datetime.now(timezone.utc).isoformat(),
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
