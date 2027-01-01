import asyncio
import errno
from pathlib import Path

import pytest
from fastapi import FastAPI
from starlette.requests import ClientDisconnect, Request
from starlette.testclient import TestClient

from obyflow.client import SqliteStore
from obyflow.instrumentation.asgi import ObyflowASGIMiddleware


def _build_app(store: SqliteStore) -> FastAPI:
    app = FastAPI()

    @app.get("/health")
    def health():
        return {"ok": True}

    @app.get("/boom")
    def boom():
        raise RuntimeError("boom")

    app.add_middleware(
        ObyflowASGIMiddleware, service="checkout", store=store, deployment_id=None
    )
    return app


def test_asgi_middleware_records_successful_request(tmp_path: Path):
    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        client = TestClient(_build_app(store))
        response = client.get("/health")
        assert response.status_code == 200

        rows = store.get_by_service("checkout")
        assert len(rows) == 1
        assert rows[0].attributes["status_code"] == 200
        assert "aborted" not in rows[0].attributes
        assert rows[0].severity == "info"
    finally:
        store.close()


@pytest.mark.parametrize(
    ("status", "severity"),
    [(None, "warn"), (202, "warn"), (404, "warn"), (503, "error")],
)
def test_asgi_middleware_records_and_propagates_cancellation(tmp_path: Path, status, severity):
    store = SqliteStore(tmp_path / "obyflow.db")

    async def slow_app(scope, receive, send):
        if status is not None:
            await send({"type": "http.response.start", "status": status, "headers": []})
        await asyncio.sleep(30)

    async def send(message):
        pass

    async def cancel_request():
        middleware = ObyflowASGIMiddleware(slow_app, "checkout", store)
        scope = {"type": "http", "method": "GET", "path": "/hang"}
        task = asyncio.create_task(middleware(scope, None, send))
        await asyncio.sleep(0)
        task.cancel("client disconnected")
        with pytest.raises(asyncio.CancelledError, match="client disconnected"):
            await task

    try:
        asyncio.run(cancel_request())
        rows = store.get_by_service("checkout")
        assert len(rows) == 1
        assert rows[0].attributes["aborted"] is True
        assert rows[0].attributes["status_code"] == status
        assert rows[0].duration_ms > 0
        assert rows[0].severity == severity
    finally:
        store.close()


def test_asgi_middleware_records_server_error_as_error_severity(tmp_path: Path):
    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        client = TestClient(_build_app(store), raise_server_exceptions=False)
        response = client.get("/boom")
        assert response.status_code == 500

        rows = store.get_by_service("checkout")
        assert len(rows) == 1
        assert rows[0].severity == "error"
    finally:
        store.close()


def test_asgi_middleware_records_client_error_as_warning_severity(tmp_path: Path):
    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        client = TestClient(_build_app(store))
        response = client.get("/missing")
        assert response.status_code == 404

        rows = store.get_by_service("checkout")
        assert len(rows) == 1
        assert rows[0].severity == "warn"
    finally:
        store.close()


START = {"type": "http.response.start", "status": 200}
PART = {"type": "http.response.body", "body": b"x", "more_body": True}
END = {"type": "http.response.body", "body": b"x"}
FILE = {"type": "http.response.pathsend", "path": "/x"}
ZERO_COPY = {"type": "http.response.zerocopysend", "file": 0}


@pytest.mark.parametrize(
    ("before", "event", "after", "status", "severity"),
    [
        # Uvicorn reports a lost client in receive() and lets the app finish.
        ([], "http.disconnect", [START, END], None, "warn"),
        ([START, PART], "http.disconnect", [END], 200, "warn"),
        # Background work after a complete response
        ([START, END], "cancel", [], 200, "info"),
        ([START, END], "http.disconnect", [], 200, "info"),
        ([START, FILE], "http.disconnect", [], 200, "info"),
        ([START, ZERO_COPY], "http.disconnect", [], 200, "info"),
    ],
)
def test_asgi_middleware_marks_only_incomplete_responses_as_aborted(
    tmp_path: Path, before, event, after, status, severity
):
    async def app(scope, receive, send):
        for message in before:
            await send(message)
        if event == "cancel":
            await asyncio.sleep(30)
        assert (await receive())["type"] == event
        for message in after:
            await send(message)

    async def receive():
        return {"type": event}

    async def send(message):
        pass

    async def main():
        scope = {"type": "http", "method": "GET", "path": "/", "headers": []}
        task = asyncio.ensure_future(middleware(scope, receive, send))
        await asyncio.sleep(0.05)
        if event == "cancel":
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            await task

    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        middleware = ObyflowASGIMiddleware(app, service="checkout", store=store)
        asyncio.run(main())
        (row,) = store.get_by_service("checkout")
        assert row.attributes["status_code"] == status
        assert row.attributes.get("aborted", False) is (severity != "info")
        assert row.severity == severity
    finally:
        store.close()


def test_asgi_middleware_records_a_cut_off_upload_as_aborted(tmp_path: Path):
    async def app(scope, receive, send):
        await Request(scope, receive).body()

    async def receive():
        return {"type": "http.disconnect"}

    async def send(message):
        pass

    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        middleware = ObyflowASGIMiddleware(app, service="checkout", store=store)
        scope = {"type": "http", "method": "POST", "path": "/", "headers": []}
        with pytest.raises(ClientDisconnect):
            asyncio.run(middleware(scope, receive, send))
        (row,) = store.get_by_service("checkout")
        assert row.attributes["status_code"] is None
        assert row.attributes["aborted"] is True
        assert row.severity == "warn"
    finally:
        store.close()


def test_asgi_middleware_marks_a_cancel_during_the_last_send_as_aborted(tmp_path: Path):
    async def app(scope, receive, send):
        await send(START)
        await send(END)

    async def receive():
        return {"type": "http.request"}

    async def main():
        last_send = asyncio.Event()

        async def send(message):
            if message is END:
                last_send.set()
                await asyncio.sleep(30)

        scope = {"type": "http", "method": "GET", "path": "/", "headers": []}
        task = asyncio.ensure_future(middleware(scope, receive, send))
        await last_send.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        middleware = ObyflowASGIMiddleware(app, service="checkout", store=store)
        asyncio.run(main())
        (row,) = store.get_by_service("checkout")
        assert row.attributes["status_code"] == 200
        assert row.attributes["aborted"] is True
        assert row.severity == "warn"
    finally:
        store.close()


def test_asgi_middleware_keeps_an_app_error_after_a_disconnect(tmp_path: Path):
    async def app(scope, receive, send):
        assert (await receive())["type"] == "http.disconnect"
        raise ValueError("real fault")

    async def receive():
        return {"type": "http.disconnect"}

    async def send(message):
        pass

    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        middleware = ObyflowASGIMiddleware(app, service="checkout", store=store)
        scope = {"type": "http", "method": "GET", "path": "/", "headers": []}
        with pytest.raises(ValueError, match="real fault"):
            asyncio.run(middleware(scope, receive, send))
        (row,) = store.get_by_service("checkout")
        assert row.attributes["status_code"] == 500
        assert row.attributes["aborted"] is True
        assert row.severity == "error"
    finally:
        store.close()


@pytest.mark.parametrize(
    ("raised", "status", "severity"),
    [
        (None, 200, "warn"),
        # Starlette turns the failed send into this.
        (ClientDisconnect, 200, "warn"),
        (ValueError, 500, "error"),
    ],
)
def test_asgi_middleware_records_a_failed_send_as_aborted(
    tmp_path: Path, raised, status, severity
):
    async def app(scope, receive, send):
        await send(START)
        try:
            await send(PART)
        except OSError:
            if raised is None:
                raise
            raise raised() from None

    async def receive():
        return {"type": "http.request"}

    async def send(message):
        if message is PART:
            raise ConnectionResetError

    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        middleware = ObyflowASGIMiddleware(app, service="checkout", store=store)
        scope = {"type": "http", "method": "GET", "path": "/", "headers": []}
        with pytest.raises(raised or ConnectionResetError):
            asyncio.run(middleware(scope, receive, send))
        (row,) = store.get_by_service("checkout")
        assert row.attributes["status_code"] == status
        assert row.attributes["aborted"] is True
        assert row.severity == severity
    finally:
        store.close()


def test_asgi_middleware_keeps_a_response_complete_when_the_disconnect_overlaps_its_last_send(
    tmp_path: Path,
):
    async def app(scope, receive, send):
        await send(START)
        await asyncio.gather(send(END), receive())

    async def receive():
        return {"type": "http.disconnect"}

    async def send(message):
        # Hypercorn 0.18 closes the connection, and reports it, before this returns.
        await asyncio.sleep(0.01)

    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        middleware = ObyflowASGIMiddleware(app, service="checkout", store=store)
        scope = {"type": "http", "method": "GET", "path": "/", "headers": []}
        asyncio.run(middleware(scope, receive, send))
        (row,) = store.get_by_service("checkout")
        assert row.attributes["status_code"] == 200
        assert "aborted" not in row.attributes
        assert row.severity == "info"
    finally:
        store.close()


def test_asgi_middleware_keeps_a_response_complete_when_the_app_still_reads_the_body(
    tmp_path: Path,
):
    async def app(scope, receive, send):
        await send(START)
        await asyncio.gather(send(END), Request(scope, receive).body())

    async def receive():
        return {"type": "http.disconnect"}

    async def send(message):
        await asyncio.sleep(0.01)

    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        middleware = ObyflowASGIMiddleware(app, service="checkout", store=store)
        scope = {"type": "http", "method": "POST", "path": "/", "headers": []}
        with pytest.raises(ClientDisconnect):
            asyncio.run(middleware(scope, receive, send))
        (row,) = store.get_by_service("checkout")
        assert row.attributes["status_code"] == 200
        assert row.severity == "info"
    finally:
        store.close()


@pytest.mark.parametrize("last", [END, FILE])
def test_asgi_middleware_marks_a_disconnect_after_a_last_send_that_did_not_finish(
    tmp_path: Path, last
):
    async def app(scope, receive, send):
        await send(START)
        with pytest.raises((asyncio.TimeoutError, FileNotFoundError)):
            await asyncio.wait_for(send(last), 0.01)
        await receive()

    async def receive():
        return {"type": "http.disconnect"}

    async def send(message):
        if message is FILE:
            raise FileNotFoundError
        if message is END:
            await asyncio.sleep(30)

    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        middleware = ObyflowASGIMiddleware(app, service="checkout", store=store)
        scope = {"type": "http", "method": "GET", "path": "/", "headers": []}
        asyncio.run(middleware(scope, receive, send))
        (row,) = store.get_by_service("checkout")
        assert row.attributes["status_code"] == 200
        assert row.attributes["aborted"] is True
        assert row.severity == "warn"
    finally:
        store.close()


@pytest.mark.parametrize(
    "error",
    [
        FileNotFoundError(),
        PermissionError(errno.EACCES, "denied", "/x"),
        OSError(errno.EMFILE, "too many open files", "/x"),
    ],
)
def test_asgi_middleware_records_an_unreadable_file_as_a_server_error(
    tmp_path: Path, error
):
    async def app(scope, receive, send):
        await send(START)
        await send(FILE)

    async def receive():
        return {"type": "http.request"}

    async def send(message):
        if message is FILE:
            raise error

    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        middleware = ObyflowASGIMiddleware(app, service="checkout", store=store)
        scope = {"type": "http", "method": "GET", "path": "/", "headers": []}
        with pytest.raises(type(error)):
            asyncio.run(middleware(scope, receive, send))
        (row,) = store.get_by_service("checkout")
        assert row.attributes["status_code"] == 500
        assert "aborted" not in row.attributes
        assert row.severity == "error"
    finally:
        store.close()


def test_asgi_middleware_keeps_an_app_error_whose_500_cannot_be_sent(tmp_path: Path):
    async def app(scope, receive, send):
        await receive()
        try:
            raise ValueError("real fault")
        except ValueError:
            # Starlette's ServerErrorMiddleware answers like this.
            await send({"type": "http.response.start", "status": 500})
            raise

    async def receive():
        return {"type": "http.disconnect"}

    async def send(message):
        raise ConnectionResetError

    store = SqliteStore(tmp_path / "obyflow.db")
    try:
        middleware = ObyflowASGIMiddleware(app, service="checkout", store=store)
        scope = {"type": "http", "method": "GET", "path": "/", "headers": []}
        with pytest.raises(ConnectionResetError):
            asyncio.run(middleware(scope, receive, send))
        (row,) = store.get_by_service("checkout")
        assert row.attributes["status_code"] == 500
        assert row.attributes["aborted"] is True
        assert row.severity == "error"
    finally:
        store.close()
