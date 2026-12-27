import json
import logging
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from obyflow.client import SqliteStore
from obyflow.context import TraceContext, with_trace_context
from obyflow.events import validate_event
from obyflow.exporter import RemoteExporter, RemoteStore
from obyflow.instrumentation.log_handler import ObyflowLogHandler
from obyflow.redaction import DEFAULT_REDACTION_CONFIG

TRACE = "4bf92f3577b34da6a3ce929d0e0e4736"
SPAN = "00f067aa0ba902b7"


def _event(event_id):
    return validate_event(
        {
            "id": event_id,
            "type": "trace",
            "trace_id": TRACE,
            "span_id": SPAN,
            "service": "api",
            "timestamp": "2026-01-01T00:00:00.000000+00:00",
            "duration_ms": 5.5,
            "attributes": {"password": "hunter2"},
        }
    )


def _serve(statuses, bodies):
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers["content-length"])
            bodies.append(json.loads(self.rfile.read(length)))
            self.send_response(statuses.pop(0) if statuses else 200)
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_port}"


def test_retries_and_redacts_before_sending():
    bodies, failures = [], []
    server, endpoint = _serve([503], bodies)
    exporter = RemoteExporter(
        endpoint, DEFAULT_REDACTION_CONFIG, failures.append, retry_base=0.001
    )
    exporter.enqueue(_event("a"))
    exporter.shutdown()
    server.shutdown()
    assert len(bodies) == 2
    assert "hunter2" not in json.dumps(bodies)
    assert failures == []


def test_collector_down_records_a_local_failure(tmp_path):
    store = RemoteStore(
        tmp_path / "obyflow.db",
        DEFAULT_REDACTION_CONFIG,
        "api",
        "http://127.0.0.1:1",
        max_retries=1,
        retry_base=0.001,
    )
    store.insert(_event("a"))
    store.exporter.shutdown()
    assert store.get_telemetry_failure_count(service="api") == 1
    assert store.get_by_trace_id(TRACE) == []
    store.close()


def test_full_queue_drops_the_oldest_event():
    bodies, failures = [], []
    server, endpoint = _serve([], bodies)
    exporter = RemoteExporter(
        endpoint, DEFAULT_REDACTION_CONFIG, failures.append, queue_limit=2
    )
    for event_id in ("first", "second", "third"):
        exporter.enqueue(_event(event_id))
    exporter.shutdown()
    server.shutdown()
    sent = json.dumps(bodies)
    assert '"first"' not in sent
    assert '"third"' in sent
    assert any("dropped 1 event(s)" in f for f in failures)


def test_log_handler_uses_the_active_trace(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    logger = logging.getLogger("app-under-test")
    logger.setLevel(logging.INFO)
    handler = ObyflowLogHandler("api", store)
    logger.addHandler(handler)
    try:
        with with_trace_context(TraceContext(TRACE, "r", SPAN)):
            logger.error("failed %s", "now", extra={"password": "x", "user": "u1"})
        logging.getLogger("obyflow.internal").addHandler(handler)
        logging.getLogger("obyflow.internal").error("ignored")
    finally:
        logger.removeHandler(handler)
        logging.getLogger("obyflow.internal").removeHandler(handler)
    events = store.get_by_service("api")
    assert len(events) == 1
    assert events[0].trace_id == TRACE
    assert events[0].span_id == SPAN
    assert events[0].severity == "error"
    assert events[0].attributes["message"] == "failed now"
    assert events[0].attributes["password"] == "[REDACTED]"
    assert events[0].attributes["user"] == "u1"
    store.close()


def test_redirects_are_not_followed(tmp_path):
    hits = []

    class Redirect(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["content-length"]))
            hits.append(self.path)
            self.send_response(302)
            self.send_header("location", "/elsewhere")
            self.send_header("content-length", "0")
            self.end_headers()

        def do_GET(self):
            hits.append(self.path)
            self.send_response(200)
            self.send_header("content-length", "0")
            self.end_headers()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures = []
    exporter = RemoteExporter(
        f"http://127.0.0.1:{server.server_port}",
        DEFAULT_REDACTION_CONFIG,
        failures.append,
        token="secret",
    )
    exporter.enqueue(
        validate_event(
            {
                "id": "e1",
                "type": "error",
                "service": "svc",
                "timestamp": "2026-01-01T00:00:00Z",
                "attributes": {"message": "x"},
            }
        )
    )
    exporter.shutdown()
    server.shutdown()

    assert hits == ["/v1/traces"]
    assert any("HTTP 302" in reason for reason in failures)


def test_non_finite_numbers_are_sent_as_null(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    logger = logging.getLogger("non-finite")
    handler = ObyflowLogHandler("svc", store)
    logger.addHandler(handler)
    logger.warning("x", extra={"ratio": float("nan"), "limit": float("inf")})
    logger.removeHandler(handler)

    row = store._conn.execute("SELECT attributes FROM events").fetchone()
    attributes = json.loads(row["attributes"], parse_constant=pytest.fail)
    store.close()

    assert attributes["ratio"] is None
    assert attributes["limit"] is None


def test_plain_http_is_only_allowed_for_loopback():
    for endpoint in ("http://collector.example.com", "http://10.0.0.5:4318"):
        with pytest.raises(ValueError, match="must use https"):
            RemoteExporter(endpoint, DEFAULT_REDACTION_CONFIG, print)
    for endpoint in ("http://localhost:4318", "http://[::1]:4318", "https://a.test"):
        RemoteExporter(endpoint, DEFAULT_REDACTION_CONFIG, print).shutdown()
