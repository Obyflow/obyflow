from __future__ import annotations

import re
import secrets
from typing import Callable, Dict, Optional, Tuple

_TRACE_ID = re.compile(r"[0-9a-f]{32}")
_SPAN_ID = re.compile(r"[0-9a-f]{16}")
_ZERO_ID = re.compile(r"[0-]+")
_TRACEPARENT = re.compile(
    r"([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}(-.*)?"
)


def is_trace_id(value: Optional[str]) -> bool:
    return bool(value and _TRACE_ID.fullmatch(value) and not _ZERO_ID.fullmatch(value))


def is_span_id(value: Optional[str]) -> bool:
    return bool(value and _SPAN_ID.fullmatch(value) and not _ZERO_ID.fullmatch(value))


def new_trace_id() -> str:
    return secrets.token_hex(16)


def new_span_id() -> str:
    return secrets.token_hex(8)


def format_traceparent(trace_id: str, span_id: str) -> Optional[str]:
    if is_trace_id(trace_id) and is_span_id(span_id):
        return f"00-{trace_id}-{span_id}-01"
    return None


def _usable_id(value: Optional[str]) -> Optional[str]:
    if value and value.strip() and not _ZERO_ID.fullmatch(value):
        return value
    return None


def _parse_traceparent(value: Optional[str]) -> Optional[Tuple[str, str]]:
    match = _TRACEPARENT.fullmatch((value or "").strip())
    if not match:
        return None
    version, trace_id, span_id, extra = match.groups()
    if version == "ff" or (version == "00" and extra is not None):
        return None
    if not is_trace_id(trace_id) or not is_span_id(span_id):
        return None
    return trace_id, span_id


def _normalize_headers(headers: Dict[str, str]) -> Dict[str, str]:
    return {key.lower(): value for key, value in headers.items()}


def extract_inbound_trace_headers(
    headers: Dict[str, str],
    generate_id: Callable[[], str],
) -> Tuple[str, Optional[str]]:
    normalized = _normalize_headers(headers)
    from_traceparent = _parse_traceparent(normalized.get("traceparent"))
    if from_traceparent:
        return from_traceparent
    trace_id = _usable_id(normalized.get("x-obyflow-trace-id")) or generate_id()
    parent_span_id = _usable_id(normalized.get("x-obyflow-parent-span-id"))
    return trace_id, parent_span_id
