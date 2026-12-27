from __future__ import annotations

import json
import logging
import threading
import uuid
from datetime import datetime, timezone
from typing import Optional

from ..client import SqliteStore
from ..context import get_active_trace_context
from ..events import validate_event
from ..resource_attributes import ResourceAttributesInput, resolve_resource_attributes

_STANDARD_ATTRIBUTES = frozenset(
    vars(logging.LogRecord("", 0, "", 0, "", (), None))
) | {"message", "asctime", "taskName"}


def _severity(level: int) -> str:
    if level >= logging.CRITICAL:
        return "critical"
    if level >= logging.ERROR:
        return "error"
    if level >= logging.WARNING:
        return "warn"
    if level >= logging.INFO:
        return "info"
    return "debug"


class ObyflowLogHandler(logging.Handler):
    def __init__(
        self,
        service: str,
        store: SqliteStore,
        deployment_id: Optional[str] = None,
        resource_attributes: Optional[ResourceAttributesInput] = None,
        level: int = logging.NOTSET,
    ):
        super().__init__(level)
        self.service = service
        self.store = store
        self.deployment_id = deployment_id
        self.resource_attributes = resource_attributes
        self._local = threading.local()

    def emit(self, record: logging.LogRecord) -> None:
        if record.name == "obyflow" or record.name.startswith("obyflow."):
            return
        if getattr(self._local, "emitting", False):
            return
        self._local.emitting = True
        try:
            fields = {
                k: v for k, v in vars(record).items() if k not in _STANDARD_ATTRIBUTES
            }
            fields["logger"] = record.name
            if record.exc_info:
                fields["exception"] = logging.Formatter().formatException(record.exc_info)
            attributes = json.loads(
                json.dumps(fields, default=str), parse_constant=lambda _: None
            )
            attributes["message"] = record.getMessage()
            context = get_active_trace_context()
            self.store.insert(
                validate_event(
                    {
                        "id": str(uuid.uuid4()),
                        "type": "log",
                        "trace_id": context.trace_id if context else None,
                        "span_id": context.span_id if context else None,
                        "parent_span_id": None,
                        "request_id": context.request_id if context else None,
                        "service": self.service,
                        "deployment_id": self.deployment_id,
                        "timestamp": datetime.fromtimestamp(
                            record.created, timezone.utc
                        ).isoformat(),
                        "attributes": attributes,
                        "resource_attributes": resolve_resource_attributes(
                            self.resource_attributes
                        ),
                        "severity": _severity(record.levelno),
                    }
                )
            )
        except Exception as exc:
            self.store.record_telemetry_failure(
                operation="log.event", service=self.service, reason=str(exc)
            )
        finally:
            self._local.emitting = False
