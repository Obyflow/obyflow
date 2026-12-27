from __future__ import annotations

import json
import math
import re
from typing import Any, Dict, Iterable, List, Optional, Tuple

from .events import Event

_LOW_SAMPLE_THRESHOLD = 20
_DIGITS = re.compile(r"\d+", re.ASCII)
_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)
_ID_PATTERNS = (
    re.compile(r"[0-9a-f]{8,}", re.IGNORECASE),
    re.compile(r"[a-z]+_[a-z0-9]{8,}", re.IGNORECASE),
    re.compile(r"[a-z0-9]{20,}", re.IGNORECASE),
)
_URL = re.compile(r"[a-z][a-z0-9+.-]*://(?:[^/@]*@)?([^/]*)(.*)", re.IGNORECASE | re.DOTALL)


def _is_id_segment(segment: str) -> bool:
    if _DIGITS.fullmatch(segment) or _UUID.fullmatch(segment):
        return True
    if not _DIGITS.search(segment):
        return False
    return any(pattern.fullmatch(segment) for pattern in _ID_PATTERNS)


def normalize_route(url: str) -> str:
    without_query = re.split(r"[?#]", url)[0]
    match = _URL.fullmatch(without_query)
    host = match[1] if match else ""
    path = (match[2] or "/") if match else without_query
    return host + "/".join(
        ":id" if _is_id_segment(part) else part for part in path.split("/")
    )


def _text(value: Any) -> Optional[str]:
    return value if isinstance(value, str) and value else None


def _classify(event: Event) -> Optional[Tuple[str, str]]:
    attrs = event.attributes
    if event.type == "trace":
        method = _text(attrs.get("method"))
        target = _text(attrs.get("route")) or _text(attrs.get("url"))
        if not method or not target:
            return None
        kind = "http_out" if attrs.get("direction") == "outbound" else "http_in"
        return kind, f"{method.upper()} {normalize_route(target)}"
    if event.type == "llm_call":
        provider = _text(attrs.get("provider")) or "unknown"
        return "llm", f"{provider} {_text(attrs.get('model')) or 'unknown'}"
    if event.type == "vector_op":
        provider = _text(attrs.get("db_provider")) or "unknown"
        return "vector", f"{provider} {_text(attrs.get('operation')) or 'unknown'}"
    return None


def _duration(event: Event) -> Optional[float]:
    if event.duration_ms is not None:
        return event.duration_ms
    latency = event.attributes.get("latency_ms")
    if isinstance(latency, bool) or not isinstance(latency, (int, float)):
        return None
    return latency if math.isfinite(latency) else None


def _nearest_rank(ordered: List[float], percent: int) -> float:
    return ordered[math.ceil(percent * len(ordered) / 100) - 1]


def compute_latency(events: Iterable[Event]) -> List[Dict[str, Any]]:
    groups: Dict[str, List[float]] = {}
    for event in events:
        classified = _classify(event)
        duration = _duration(event)
        if classified is None or duration is None:
            continue
        key = json.dumps([event.service, *classified])
        groups.setdefault(key, []).append(duration)

    result = []
    for key, durations in groups.items():
        service, kind, operation = json.loads(key)
        ordered = sorted(durations)
        result.append(
            {
                "service": service,
                "kind": kind,
                "operation": operation,
                "count": len(ordered),
                "p50": _nearest_rank(ordered, 50),
                "p90": _nearest_rank(ordered, 90),
                "p95": _nearest_rank(ordered, 95),
                "low_sample": len(ordered) < _LOW_SAMPLE_THRESHOLD,
            }
        )
    return sorted(
        result,
        key=lambda g: (
            g["service"].casefold(),
            g["kind"],
            g["operation"].casefold(),
        ),
    )
