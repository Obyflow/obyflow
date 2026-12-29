from pathlib import Path

import pytest
from werkzeug.test import Client

from obyflow.client import SqliteStore
from obyflow.instrumentation.wsgi import ObyflowWSGIMiddleware


def _health_app(environ, start_response):
    start_response("200 OK", [("Content-Type", "application/json")])
    return [b'{"ok": true}']


def _boom_app(environ, start_response):
    raise RuntimeError("boom")


def _not_found_app(environ, start_response):
    start_response("404 NOT FOUND", [("Content-Type", "text/plain")])
    return [b"not found"]


def _build_client(app, store: SqliteStore) -> Client:
    middleware = ObyflowWSGIMiddleware(app, service="checkout", store=store, deployment_id=None)
    return Client(middleware)


def test_wsgi_middleware_records_successful_request(tmp_path: Path):
    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        client = _build_client(_health_app, store)
        response = client.get("/health")
        assert response.status_code == 200
        response.get_data()

        rows = store.get_by_service("checkout")
        assert len(rows) == 1
        assert rows[0].attributes["status_code"] == 200
        assert rows[0].severity == "info"
    finally:
        store.close()


def test_wsgi_middleware_records_server_error_as_error_severity(tmp_path: Path):
    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        client = _build_client(_boom_app, store)
        with pytest.raises(RuntimeError):
            response = client.get("/boom")
            response.get_data()

        rows = store.get_by_service("checkout")
        assert len(rows) == 1
        assert rows[0].severity == "error"
    finally:
        store.close()


def test_wsgi_middleware_records_client_error_as_warning_severity(tmp_path: Path):
    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        client = _build_client(_not_found_app, store)
        response = client.get("/missing")
        assert response.status_code == 404
        response.get_data()

        rows = store.get_by_service("checkout")
        assert len(rows) == 1
        assert rows[0].severity == "warn"
    finally:
        store.close()


def test_wsgi_middleware_propagates_inbound_trace_id(tmp_path: Path):
    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        client = _build_client(_health_app, store)
        response = client.get("/health", headers={"x-obyflow-trace-id": "trace-inbound"})
        assert response.status_code == 200
        response.get_data()

        rows = store.get_by_trace_id("trace-inbound")
        assert len(rows) == 1
    finally:
        store.close()


@pytest.mark.parametrize(
    ("consume", "status", "code", "severity"),
    [
        ("all", "200 OK", 200, "info"),
        ("partial", "200 OK", 200, "warn"),
        ("partial", "404 Not Found", 404, "warn"),
        ("partial", "503 Service Unavailable", 503, "error"),
        ("none", "200 OK", 200, "warn"),
        ("none", None, None, "warn"),
        ("error", "200 OK", 500, "error"),
    ],
)
def test_wsgi_middleware_closes_response_and_records_once(
    tmp_path: Path, consume, status, code, severity
):
    """WSGI response cleanup runs even if the server stops consuming the body."""
    from obyflow.context import get_active_trace_context

    context_ids = []
    close_calls = []

    class Body:
        def __iter__(self):
            context_ids.append(get_active_trace_context().trace_id)
            yield b"first"
            if consume == "error":
                raise RuntimeError("stream failed")
            yield b"second"

        def close(self):
            context_ids.append(get_active_trace_context().trace_id)
            close_calls.append(True)

    def app(environ, start_response):
        context_ids.append(get_active_trace_context().trace_id)
        if status is not None:
            start_response(status, [])
        return Body()

    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        wrapped = ObyflowWSGIMiddleware(app, "checkout", store)
        response = wrapped(
            {"REQUEST_METHOD": "GET", "PATH_INFO": "/"},
            lambda *args: None,
        )

        if consume == "all":
            assert b"".join(response) == b"firstsecond"
        elif consume == "partial":
            assert next(iter(response)) == b"first"
        elif consume == "error":
            with pytest.raises(RuntimeError, match="stream failed"):
                b"".join(response)

        response.close()
        response.close()

        assert close_calls == [True]
        rows = store.get_by_service("checkout")
        assert len(rows) == 1
        assert set(context_ids) == {rows[0].trace_id}
        assert rows[0].attributes["status_code"] == code
        assert rows[0].severity == severity
        if consume in ("none", "partial"):
            assert rows[0].attributes["aborted"] is True
            assert rows[0].duration_ms > 0
        else:
            assert "aborted" not in rows[0].attributes
        assert get_active_trace_context() is None
    finally:
        store.close()


@pytest.mark.parametrize("failure_stage", ["iter", "next", "close"])
def test_wsgi_middleware_preserves_primary_error(tmp_path: Path, failure_stage):
    from obyflow.context import get_active_trace_context

    stream_error = RuntimeError("stream failed")
    cleanup_error = OSError("cleanup failed")
    close_calls = []

    class Body:
        def __iter__(self):
            if failure_stage == "iter":
                raise stream_error
            return self.chunks()

        def chunks(self):
            yield b"first"
            if failure_stage == "next":
                raise stream_error

        def close(self):
            close_calls.append(get_active_trace_context().trace_id)
            raise cleanup_error

    def app(environ, start_response):
        start_response("200 OK", [])
        return Body()

    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        wrapped = ObyflowWSGIMiddleware(app, "checkout", store)
        response = wrapped(
            {"REQUEST_METHOD": "GET", "PATH_INFO": "/"},
            lambda *args: None,
        )
        expected = cleanup_error if failure_stage == "close" else stream_error
        with pytest.raises(type(expected), match=str(expected)) as exc_info:
            b"".join(response)
        assert exc_info.value is expected

        response.close()
        response.close()
        rows = store.get_by_service("checkout")
        assert len(rows) == 1
        assert close_calls == [rows[0].trace_id]
        assert rows[0].attributes["status_code"] == 500
        assert rows[0].severity == "error"
        assert get_active_trace_context() is None
    finally:
        store.close()
