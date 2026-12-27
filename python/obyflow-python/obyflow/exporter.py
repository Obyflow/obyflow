from __future__ import annotations

import atexit
import ipaddress
import json
import os
import random
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from datetime import datetime
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import urlparse

from .client import SqliteStore
from .events import Event
from .redaction import RedactionConfig, redact_event
from .tracing_headers import is_span_id, is_trace_id

_MAX_BODY_BYTES = 4 * 1024 * 1024
_RETRYABLE_STATUS = {429, 502, 503, 504}
_SEVERITY_NUMBERS = {"debug": 5, "info": 9, "warn": 13, "error": 17, "critical": 21}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _to_any_value(value: Any) -> Dict[str, Any]:
    if value is None:
        return {}
    if isinstance(value, str):
        return {"stringValue": value}
    if isinstance(value, bool):
        return {"boolValue": value}
    if isinstance(value, int):
        return {"intValue": str(value)}
    if isinstance(value, float):
        return {"doubleValue": value}
    if isinstance(value, list):
        return {"arrayValue": {"values": [_to_any_value(v) for v in value]}}
    return {"kvlistValue": {"values": _to_key_values(value)}}


def _to_key_values(record: Dict[str, Any]) -> List[Dict[str, Any]]:
    return [{"key": k, "value": _to_any_value(v)} for k, v in record.items()]


def _unix_nano(timestamp: str, offset_ms: float = 0) -> str:
    parsed = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    millis = int(parsed.timestamp() * 1000)
    return str(millis * 1_000_000 + round(offset_ms * 1_000_000))


def _envelope(event: Event) -> List[Dict[str, Any]]:
    return _to_key_values(
        {
            "obyflow.event.id": event.id,
            "obyflow.event.type": event.type,
            "obyflow.trace_id": event.trace_id,
            "obyflow.span_id": event.span_id,
            "obyflow.parent_span_id": event.parent_span_id,
            "obyflow.request_id": event.request_id,
            "obyflow.host": event.host,
            "obyflow.container": event.container,
            "obyflow.deployment_id": event.deployment_id,
            "obyflow.timestamp": event.timestamp,
            "obyflow.duration_ms": event.duration_ms,
            "obyflow.severity": event.severity,
            "obyflow.attributes": event.attributes,
            "obyflow.resource_attributes": event.resource_attributes,
        }
    )


def _semantic_attributes(event: Event) -> List[Dict[str, Any]]:
    attrs = event.attributes
    aliases: Dict[str, Any] = {}
    if event.type in ("llm_call", "embedding"):
        input_tokens = attrs.get("prompt_tokens")
        aliases = {
            "gen_ai.system": attrs.get("provider"),
            "gen_ai.request.model": attrs.get("model"),
            "gen_ai.usage.input_tokens": attrs.get("input_tokens")
            if input_tokens is None
            else input_tokens,
            "gen_ai.usage.output_tokens": attrs.get("completion_tokens"),
        }
    elif event.type == "vector_op":
        aliases = {
            "db.system.name": attrs.get("db_provider"),
            "db.operation.name": attrs.get("operation"),
        }
    elif event.type == "trace":
        aliases = {
            "http.request.method": attrs.get("method"),
            "url.full": attrs.get("url"),
            "http.response.status_code": attrs.get("status_code"),
        }
    return _to_key_values({k: v for k, v in aliases.items() if v is not None})


def _ids(event: Event) -> Dict[str, str]:
    ids = {}
    if is_trace_id(event.trace_id):
        ids["traceId"] = event.trace_id
    if is_span_id(event.span_id):
        ids["spanId"] = event.span_id
    return ids


def _span(event: Event) -> Dict[str, Any]:
    kind = 1
    if event.type == "trace":
        kind = 3 if event.attributes.get("direction") == "outbound" else 2
    span = {
        **_ids(event),
        "name": event.type,
        "kind": kind,
        "startTimeUnixNano": _unix_nano(event.timestamp),
        "endTimeUnixNano": _unix_nano(event.timestamp, event.duration_ms or 0),
        "attributes": _envelope(event) + _semantic_attributes(event),
        "status": {"code": 2 if event.severity in ("error", "critical") else 0},
    }
    if is_span_id(event.parent_span_id):
        span["parentSpanId"] = event.parent_span_id
    return span


def _log_record(event: Event) -> Dict[str, Any]:
    record = {
        **_ids(event),
        "timeUnixNano": _unix_nano(event.timestamp),
        "severityNumber": _SEVERITY_NUMBERS.get(event.severity or "", 0),
        "body": _to_any_value(event.attributes.get("message")),
        "attributes": _envelope(event),
    }
    if event.severity:
        record["severityText"] = event.severity
    return record


def _request(
    events: List[Event],
    keys: tuple,
    encode: Callable[[Event], Dict[str, Any]],
) -> Dict[str, Any]:
    resource_key, scope_key, record_key = keys
    by_service: Dict[str, List[Event]] = {}
    for event in events:
        by_service.setdefault(event.service, []).append(event)
    return {
        resource_key: [
            {
                "resource": {"attributes": _to_key_values({"service.name": service})},
                scope_key: [
                    {"scope": {"name": "obyflow"}, record_key: [encode(e) for e in items]}
                ],
            }
            for service, items in by_service.items()
        ]
    }


def events_to_traces_request(events: List[Event]) -> Dict[str, Any]:
    return _request(events, ("resourceSpans", "scopeSpans", "spans"), _span)


def events_to_logs_request(events: List[Event]) -> Dict[str, Any]:
    return _request(events, ("resourceLogs", "scopeLogs", "logRecords"), _log_record)


class RemoteExporter:
    def __init__(
        self,
        endpoint: str,
        redaction: RedactionConfig,
        on_failure: Callable[[str], None],
        token: Optional[str] = None,
        flush_interval: float = 2.0,
        batch_size: int = 200,
        queue_limit: int = 10_000,
        max_retries: int = 5,
        retry_base: float = 0.5,
        request_timeout: float = 10.0,
        shutdown_timeout: float = 5.0,
    ):
        url = urlparse(endpoint)
        if url.scheme not in ("http", "https"):
            raise ValueError("endpoint must be an http or https URL")
        handlers: List[Any] = [_NoRedirect]
        if url.scheme == "http":
            if not _is_loopback(url.hostname or ""):
                raise ValueError(
                    "endpoint must use https unless it is a loopback address"
                )
            handlers.append(urllib.request.ProxyHandler({}))
        self._opener = urllib.request.build_opener(*handlers)
        self._endpoint = endpoint.rstrip("/")
        self._redaction = redaction
        self._on_failure = on_failure
        self._token = token
        self._flush_interval = flush_interval
        self._batch_size = batch_size
        self._queue_limit = queue_limit
        self._max_retries = max_retries
        self._retry_base = retry_base
        self._request_timeout = request_timeout
        self._shutdown_timeout = shutdown_timeout
        self._closed = False
        self._start_worker()
        atexit.register(self.shutdown)

    def _start_worker(self) -> None:
        self._pid = os.getpid()
        self._queue: deque = deque()
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._abort = threading.Event()
        self._in_flight = 0
        self._dropped = 0
        self._thread = threading.Thread(
            target=self._run, name="obyflow-exporter", daemon=True
        )
        self._thread.start()

    def enqueue(self, event: Event) -> None:
        if self._closed:
            self._on_failure("event discarded because the exporter is stopped")
            return
        if self._pid != os.getpid():
            self._start_worker()
        snapshot = event.model_copy(
            update=json.loads(
                json.dumps(
                    {
                        "attributes": event.attributes,
                        "resource_attributes": event.resource_attributes,
                    },
                    default=str,
                ),
                parse_constant=lambda _: None,
            )
        )
        redacted = redact_event(snapshot, self._redaction)
        first_drop = False
        with self._lock:
            self._queue.append(redacted)
            if len(self._queue) > self._queue_limit:
                self._queue.popleft()
                first_drop = self._dropped == 0
                self._dropped += 1
            full_batch = len(self._queue) >= self._batch_size
        if first_drop:
            self._on_failure("export queue full, dropping oldest events")
        if full_batch:
            self._wake.set()

    def _run(self) -> None:
        while True:
            self._wake.wait(self._flush_interval)
            self._wake.clear()
            try:
                self._send_queued()
            except Exception as exc:
                self._on_failure(str(exc))
            if self._stop.is_set() and (self._abort.is_set() or not self._queue):
                return

    def _send_queued(self) -> None:
        with self._lock:
            dropped, self._dropped = self._dropped, 0
        if dropped:
            self._on_failure(f"export queue full, dropped {dropped} event(s)")
        while not self._abort.is_set():
            with self._lock:
                count = min(self._batch_size, len(self._queue))
                batch = [self._queue.popleft() for _ in range(count)]
                self._in_flight = len(batch)
            if not batch:
                return
            self._send_events(
                "/v1/traces",
                [e for e in batch if e.type != "log"],
                events_to_traces_request,
            )
            self._send_events(
                "/v1/logs",
                [e for e in batch if e.type == "log"],
                events_to_logs_request,
            )
            self._in_flight = 0

    def _send_events(
        self,
        path: str,
        events: List[Event],
        encode: Callable[[List[Event]], Dict[str, Any]],
    ) -> None:
        if not events or self._abort.is_set():
            return
        body = json.dumps(encode(events)).encode("utf-8")
        if len(body) > _MAX_BODY_BYTES:
            if len(events) == 1:
                self._on_failure("event discarded because it exceeds the 4 MB body limit")
                return
            half = (len(events) + 1) // 2
            self._send_events(path, events[:half], encode)
            self._send_events(path, events[half:], encode)
            return

        attempt = 0
        while not self._abort.is_set():
            retryable = True
            try:
                response = self._post(path, body)
                if "partialSuccess" in response:
                    self._on_failure(f"collector rejected records: {response[:200]}")
                return
            except urllib.error.HTTPError as exc:
                reason = f"collector responded with HTTP {exc.code}"
                retryable = exc.code in _RETRYABLE_STATUS
                exc.close()
            except Exception as exc:
                reason = str(exc)
            if not retryable or attempt >= self._max_retries:
                self._on_failure(f"dropped {len(events)} event(s): {reason}")
                return
            delay = min(30.0, self._retry_base * 2**attempt)
            self._abort.wait(delay * (0.5 + random.random() / 2))
            attempt += 1

    def _post(self, path: str, body: bytes) -> str:
        headers = {"content-type": "application/json"}
        if self._token:
            headers["authorization"] = f"Bearer {self._token}"
        request = urllib.request.Request(
            self._endpoint + path, data=body, headers=headers, method="POST"
        )
        with self._opener.open(request, timeout=self._request_timeout) as response:
            return response.read(1024).decode("utf-8", "replace")

    def shutdown(self) -> None:
        if self._closed or self._pid != os.getpid():
            return
        self._closed = True
        atexit.unregister(self.shutdown)
        self._stop.set()
        self._wake.set()
        deadline = time.monotonic() + self._shutdown_timeout
        self._thread.join(max(0.0, deadline - time.monotonic()))
        if self._thread.is_alive():
            undelivered = len(self._queue) + self._in_flight
            self._abort.set()
            self._wake.set()
            self._on_failure(
                f"shutdown timed out with {undelivered} event(s) undelivered"
            )


class RemoteStore(SqliteStore):
    def __init__(
        self,
        db_path,
        redaction: RedactionConfig,
        service: str,
        endpoint: str,
        token: Optional[str] = None,
        **settings: Any,
    ):
        super().__init__(db_path, redaction)
        self._failure_lock = threading.Lock()
        self.exporter = RemoteExporter(
            endpoint,
            redaction,
            lambda reason: self.record_telemetry_failure(
                operation="remote_export", reason=reason, service=service
            ),
            token=token,
            **settings,
        )

    def insert(self, event: Event) -> None:
        self.exporter.enqueue(event)

    def insert_many(self, events: List[Event]) -> None:
        for event in events:
            self.exporter.enqueue(event)

    def record_telemetry_failure(
        self,
        operation: str,
        reason: str,
        service: Optional[str] = None,
        timestamp: Optional[str] = None,
    ) -> None:
        with self._failure_lock:
            super().record_telemetry_failure(operation, reason, service, timestamp)

    def close(self) -> None:
        self.exporter.shutdown()
        with self._failure_lock:
            super().close()
