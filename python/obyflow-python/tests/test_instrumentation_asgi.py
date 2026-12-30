import asyncio
from pathlib import Path

import pytest
from fastapi import FastAPI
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
