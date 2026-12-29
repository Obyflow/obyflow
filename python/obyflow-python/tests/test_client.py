import sqlite3
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier

import pytest

from obyflow.client import SqliteStore, start
from obyflow.events import validate_event


def test_sqlite_store_insert_and_get_by_trace_id(tmp_path: Path):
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


def test_sqlite_store_concurrent_emits_and_reads(tmp_path: Path):
    """A shared handle must not interleave SQLite transaction operations."""
    handle = start(service="threads", db_path=tmp_path / "threads.db")
    workers = 16
    events_per_worker = 300
    barrier = Barrier(workers)

    def work(worker: int):
        barrier.wait(timeout=10)
        trace = f"thread-{worker}"
        for index in range(events_per_worker):
            handle.emit(
                id=f"{trace}-{index}",
                type="log",
                service="threads",
                trace_id=trace,
                attributes={"message": "synthetic"},
            )
            if index % 50 == 0:
                assert len(handle.get_trace(trace)) == index + 1

    try:
        with ThreadPoolExecutor(max_workers=workers) as executor:
            list(executor.map(work, range(workers)))
        rows = handle.store.get_by_service("threads")
        assert len(rows) == workers * events_per_worker
        assert len({row.id for row in rows}) == workers * events_per_worker
    finally:
        handle.stop()


def test_sqlite_store_concurrent_batch_and_failure_queries(tmp_path: Path):
    db_path = tmp_path / "mixed.db"
    store = SqliteStore(db_path)
    workers = 8
    batches = 30
    barrier = Barrier(workers)

    def work(worker: int):
        barrier.wait(timeout=10)
        service = f"worker-{worker}"
        for index in range(batches):
            events = [
                validate_event(
                    {
                        "id": f"{service}-{index}-{item}",
                        "type": "log",
                        "service": service,
                        "timestamp": "2026-01-01T00:00:00+00:00",
                        "attributes": {"message": "synthetic"},
                    }
                )
                for item in range(2)
            ]
            store.insert_many(events)
            store.record_telemetry_failure("synthetic", "test", service=service)
            assert len(store.get_by_service(service)) == (index + 1) * 2
            assert store.get_telemetry_failure_count(service=service) == index + 1
            assert len(store.get_telemetry_failures(service=service)) == min(
                index + 1, 20
            )

    try:
        with ThreadPoolExecutor(max_workers=workers) as executor:
            list(executor.map(work, range(workers)))
        assert sum(row["event_count"] for row in store.get_services()) == (
            workers * batches * 2
        )
        assert store.get_telemetry_failure_count() == workers * batches
    finally:
        store.close()


def test_sqlite_store_failed_batch_does_not_leak_into_next_transaction(tmp_path: Path):
    db_path = tmp_path / "rollback.db"
    store = SqliteStore(db_path)

    def make_event(event_id: str):
        return validate_event(
            {
                "id": event_id,
                "type": "log",
                "service": "test",
                "timestamp": "2026-01-01T00:00:00+00:00",
                "attributes": {},
            }
        )

    try:
        existing = make_event("existing")
        store.insert(existing)
        with pytest.raises(sqlite3.IntegrityError):
            store.insert_many([make_event("partial"), existing])
        store.insert(make_event("next"))
        assert {event.id for event in store.get_by_service("test")} == {
            "existing",
            "next",
        }
    finally:
        store.close()
