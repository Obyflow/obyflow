from __future__ import annotations

import asyncio
import time
import uuid
from datetime import datetime, timezone
from typing import Optional

from ..client import SqliteStore
from ..context import TraceContext, reset_trace_context, set_trace_context
from ..events import validate_event
from ..resource_attributes import ResourceAttributesInput, resolve_resource_attributes
from ..tracing_headers import (
    extract_inbound_trace_headers,
    new_span_id,
    new_trace_id,
)

RESPONSE_BODY_TYPES = (
    "http.response.body",
    "http.response.pathsend",
    "http.response.zerocopysend",
)


def _is_file_error(message, exc):
    """The server could not open the file the app named; the client is still there."""
    return message["type"] == "http.response.pathsend" and (
        isinstance(exc, FileNotFoundError) or exc.filename is not None
    )


class _Exchange:
    """Follows one request to tell a lost client from a complete response."""

    def __init__(self, receive, send):
        self._receive = receive
        self._send = send
        self._send_error = None
        self._completed = False
        self._delivered = False
        self.status_code = None
        # None until the client is lost or the server sends http.disconnect
        self.aborted = None

    async def receive(self):
        message = await self._receive()
        # Servers also send this after a complete response, and Hypercorn 0.18 does
        # so before the last send() returns, so _delivered would be too late here.
        # Only the first one counts: the app may give up that send afterwards.
        if message["type"] == "http.disconnect" and self.aborted is None:
            self.aborted = not self._completed
        return message

    async def send(self, message):
        # After a disconnect the client no longer sees a status.
        if message["type"] == "http.response.start" and not self.aborted:
            self.status_code = message["status"]
        elif message["type"] in RESPONSE_BODY_TYPES:
            self._completed = not message.get("more_body", False)
        try:
            await self._send(message)
        except BaseException as exc:
            self._completed = self._delivered
            # Servers from ASGI 2.4 on may raise OSError when the client has left.
            if isinstance(exc, OSError) and not _is_file_error(message, exc):
                self.lose_client()
                # A 5xx that cannot be sent still means that the app has failed.
                if self.aborted and message.get("status", 0) < 500:
                    self._send_error = exc
            raise
        # Set after the send: a task can be cancelled while its last part still waits.
        self._delivered = self._completed

    def lose_client(self):
        if not self._delivered:
            self.aborted = True

    def is_disconnect(self, exc):
        if type(exc).__name__ == "ClientDisconnect":
            return self.aborted is not None
        return exc is self._send_error


class ObyflowASGIMiddleware:
    def __init__(
        self,
        app,
        service: str,
        store: SqliteStore,
        deployment_id: Optional[str] = None,
        resource_attributes: Optional[ResourceAttributesInput] = None,
    ):
        self.app = app
        self.service = service
        self.store = store
        self.deployment_id = deployment_id
        self.resource_attributes = resource_attributes

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = {
            k.decode("latin-1").lower(): v.decode("latin-1")
            for k, v in scope.get("headers", [])
        }
        trace_id, parent_span_id = extract_inbound_trace_headers(
            headers, new_trace_id
        )
        request_id = str(uuid.uuid4())
        span_id = new_span_id()
        started_at = time.monotonic()
        timestamp = datetime.now(timezone.utc).isoformat()
        exchange = _Exchange(receive, send)

        token = set_trace_context(
            TraceContext(
                trace_id=trace_id,
                request_id=request_id,
                span_id=span_id,
                parent_span_id=parent_span_id,
            )
        )
        try:
            await self.app(scope, exchange.receive, exchange.send)
        except asyncio.CancelledError:
            # A task can also be cancelled in background work after the response.
            exchange.lose_client()
            raise
        except Exception as exc:
            # Only the disconnect itself is not a server fault.
            if not exchange.is_disconnect(exc):
                exchange.status_code = 500
            raise
        finally:
            reset_trace_context(token)
            duration_ms = (time.monotonic() - started_at) * 1000
            status_code = exchange.status_code or 0
            aborted = exchange.aborted
            if status_code >= 500:
                severity = "error"
            elif aborted or status_code >= 400:
                severity = "warn"
            else:
                severity = "info"
            try:
                event = validate_event(
                    {
                        "id": str(uuid.uuid4()),
                        "type": "trace",
                        "trace_id": trace_id,
                        "span_id": span_id,
                        "parent_span_id": parent_span_id,
                        "request_id": request_id,
                        "service": self.service,
                        "host": None,
                        "container": None,
                        "deployment_id": self.deployment_id,
                        "timestamp": timestamp,
                        "duration_ms": duration_ms,
                        "attributes": {
                            "method": scope.get("method"),
                            "url": scope.get("path"),
                            "status_code": None if aborted and not status_code else status_code,
                            **({"aborted": True} if aborted else {}),
                        },
                        "resource_attributes": resolve_resource_attributes(
                            self.resource_attributes
                        ),
                        "severity": severity,
                    }
                )
                self.store.insert(event)
            except Exception as exc:
                self.store.record_telemetry_failure(
                    operation="asgi.trace_event",
                    service=self.service,
                    reason=str(exc),
                )
