from __future__ import annotations

import time
import uuid
from contextlib import suppress
from datetime import datetime, timezone
from typing import Optional

from ..client import SqliteStore
from ..context import TraceContext, with_trace_context
from ..events import validate_event
from ..resource_attributes import ResourceAttributesInput, resolve_resource_attributes
from ..tracing_headers import (
    extract_inbound_trace_headers,
    new_span_id,
    new_trace_id,
)


def _headers_from_environ(environ: dict) -> dict:
    headers = {}
    for key, value in environ.items():
        if key == "CONTENT_TYPE":
            headers["content-type"] = value
        elif key == "CONTENT_LENGTH":
            headers["content-length"] = value
        elif key.startswith("HTTP_"):
            header_name = key[len("HTTP_"):].replace("_", "-").lower()
            headers[header_name] = value
    return headers


class _ResponseIterable:
    """Close the application response and finish its trace exactly once."""

    def __init__(self, result, context, on_error, finish):
        self._result = result
        self._context = context
        self._on_error = on_error
        self._finish = finish
        self._iterator = None
        self._closed = False

    def __iter__(self):
        return self

    def __next__(self):
        if self._closed:
            raise StopIteration
        try:
            with with_trace_context(self._context):
                if self._iterator is None:
                    self._iterator = iter(self._result)
                return next(self._iterator)
        except StopIteration:
            self.close(aborted=False)
            raise
        except Exception:
            self._on_error()
            # Cleanup must not replace the original streaming exception.
            with suppress(Exception):
                self.close(aborted=False)
            raise

    def close(self, *, aborted=True):
        # A server calling close() before exhaustion stopped consuming the body.
        if self._closed:
            return
        self._closed = True
        try:
            with with_trace_context(self._context):
                close = getattr(self._result, "close", None)
                if callable(close):
                    close()
        except Exception:
            self._on_error()
            raise
        finally:
            self._finish(aborted=aborted)


class ObyflowWSGIMiddleware:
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

    def __call__(self, environ, start_response):
        headers = _headers_from_environ(environ)
        trace_id, parent_span_id = extract_inbound_trace_headers(
            headers, new_trace_id
        )
        request_id = str(uuid.uuid4())
        span_id = new_span_id()
        started_at = time.monotonic()
        timestamp = datetime.now(timezone.utc).isoformat()
        status_code_holder = {"code": None}

        def start_response_wrapper(status, response_headers, exc_info=None):
            try:
                status_code_holder["code"] = int(status.split(" ", 1)[0])
            except (ValueError, AttributeError):
                status_code_holder["code"] = None
            return start_response(status, response_headers, exc_info)

        context = TraceContext(
            trace_id=trace_id,
            request_id=request_id,
            span_id=span_id,
            parent_span_id=parent_span_id,
        )

        def on_error():
            status_code_holder["code"] = 500

        def finish(*, aborted=False):
            duration_ms = (time.monotonic() - started_at) * 1000
            status_code = status_code_holder["code"] or 0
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
                            "method": environ.get("REQUEST_METHOD"),
                            "url": environ.get("PATH_INFO"),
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
                    operation="wsgi.trace_event",
                    service=self.service,
                    reason=str(exc),
                )

        try:
            with with_trace_context(context):
                result = self.app(environ, start_response_wrapper)
        except Exception:
            on_error()
            finish()
            raise
        return _ResponseIterable(result, context, on_error, finish)
