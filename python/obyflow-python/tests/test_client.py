from pathlib import Path

from obyflow.client import SqliteStore, start


def test_sqlite_store_insert_and_get_by_trace_id(tmp_path: Path):
    from obyflow.events import validate_event

    db_path = tmp_path / "obyflow.db"
    store = SqliteStore(db_path)
    try:
        event = validate_event(
            {
                "id": "evt_1",
                "type": "trace",
                "trace_id": "trace_1",
                "request_id": "req_1",
                "service": "checkout",
                "host": None,
                "container": None,
                "deployment_id": None,
                "timestamp": "2026-01-01T00:00:00+00:00",
                "duration_ms": 5.0,
                "attributes": {},
                "severity": "info",
            }
        )
        store.insert(event)
        rows = store.get_by_trace_id("trace_1")
        assert len(rows) == 1
        assert rows[0].service == "checkout"
    finally:
        store.close()


def test_start_emit_and_get_trace(tmp_path: Path):
    handle = start(service="checkout", db_path=tmp_path / "obyflow.db")
    try:
        event = handle.emit(
            type="log",
            trace_id="trace_1",
            request_id=None,
            service="checkout",
            host=None,
            container=None,
            deployment_id=None,
            duration_ms=None,
            attributes={"message": "hello"},
            severity="info",
        )
        trace_events = handle.get_trace("trace_1")
        assert len(trace_events) == 1
        assert trace_events[0].id == event.id
    finally:
        handle.stop()


def test_non_finite_attribute_values_are_stored_as_null(tmp_path: Path):
    import json
    import math
    import sqlite3

    db_path = tmp_path / "obyflow.db"
    handle = start(service="s", db_path=db_path)
    try:
        handle.emit(
            type="log",
            service="s",
            severity="error",
            attributes={
                "message": "m",
                "score": float("nan"),
                "nested": {"limit": math.inf, "floor": -math.inf, "ok": 1.5},
                "series": [float("nan"), 2.0],
            },
        )
    finally:
        handle.stop()

    conn = sqlite3.connect(str(db_path))
    try:
        (raw,) = conn.execute("SELECT attributes FROM events").fetchone()
    finally:
        conn.close()
    # Strict JSON only: no bare NaN/Infinity tokens for other parsers.
    assert "NaN" not in raw and "Infinity" not in raw
    parsed = json.loads(raw, parse_constant=lambda token: (_ for _ in ()).throw(ValueError(token)))
    assert parsed == {
        "message": "m",
        "score": None,
        "nested": {"limit": None, "floor": None, "ok": 1.5},
        "series": [None, 2.0],
    }
