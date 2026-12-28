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


def test_mixed_timestamp_formats_compare_by_instant(tmp_path: Path):
    # Node writes millisecond "Z" timestamps into the same database this SDK
    # writes isoformat() timestamps to; filters/orderings must use instants.
    from obyflow.events import validate_event

    def make(event_id: str, timestamp: str):
        return validate_event(
            {
                "id": event_id,
                "type": "trace",
                "trace_id": "trace_1",
                "request_id": None,
                "service": "checkout",
                "host": None,
                "container": None,
                "deployment_id": None,
                "timestamp": timestamp,
                "duration_ms": 5.0,
                "attributes": {},
                "severity": "info",
            }
        )

    node = "2026-03-01T00:00:00.123Z"
    python = "2026-03-01T00:00:00.123456+00:00"  # 456us after `node`
    offset = "2026-03-01T07:00:01+07:00"  # 2026-03-01T00:00:01Z
    offset_early = "2026-03-01T07:00:00+07:00"  # 2026-03-01T00:00:00Z
    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        store.insert_many(
            [
                make("offset", offset),
                make("node", node),
                make("python", python),
                make("offset-early", offset_early),
            ]
        )
        store.record_telemetry_failure(
            operation="export", reason="python", timestamp=python
        )

        assert [e.id for e in store.get_by_trace_id("trace_1")] == [
            "offset-early",
            "node",
            "python",
            "offset",
        ]
        assert [e.id for e in store.get_by_service("checkout", node)] == [
            "node",
            "python",
            "offset",
        ]
        assert [
            e.id
            for e in store.get_by_service_window(
                "checkout", node, "2026-03-01T00:00:02.000Z"
            )
        ] == ["node", "python", "offset"]
        assert store.get_services()[0]["last_seen"] == offset
        assert store.get_telemetry_failure_count(since_iso=node) == 1
        assert len(store.get_telemetry_failures(since_iso=node)) == 1
    finally:
        store.close()
