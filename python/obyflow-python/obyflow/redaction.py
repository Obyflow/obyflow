from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

from .events import Event

REDACTED_PLACEHOLDER = "[REDACTED]"

_NON_ALNUM = re.compile(r"[^a-z0-9]")
_CC_PATTERN = re.compile(r"^(?:\d[ -]?){13,19}$")
_SSN_PATTERN = re.compile(r"^\d{3}-\d{2}-\d{4}$")
_BEARER_PATTERN = re.compile(r"^Bearer\s+\S{10,}$", re.IGNORECASE)
_BEARER_IN_TEXT = re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{10,}", re.IGNORECASE | re.ASCII)
_HTTP_USERINFO = re.compile(
    r"((?:https?|wss?)://)[^\s/?#\"]+@", re.IGNORECASE | re.ASCII
)
_URL_CREDENTIALS = re.compile(r"://[^\s/?#@:\"]*:[^\s/?#\"]+@")
_ASSIGNED_NAME = re.compile(
    r"(?<![A-Za-z0-9_-])([A-Za-z][A-Za-z0-9_-]*)"
    r"(?:\\{0,8}[\"'])?[ \t]*(?:=(?![=>])|:(?!:|//))[ \t]*"
)
# The closing quote has as many backslashes as the opening one (group 2). Before it,
# a run of backslashes is read in pairs: twice (group 2 + 1) is a backslash in the
# value, and one less before a quote is a quote in the value. A run that does not
# end at a quote is part of the value.
_ESCAPED_QUOTED_VALUE = re.compile(
    r"((\\{1,8})[\"'])(?:(?=\\+[\"'])"
    r"(?:\2\\\2\\|\2\\\2[\"']|(?!\1)\2[\"'])|\\+(?![\\\"'])|[^\\\r\n])*\1"
)
_QUOTED_VALUE = re.compile(r"([\"'])((?:\\.|(?!\1)[^\\\r\n])*)\1")
_UNCLOSED_VALUE = re.compile(r"(\\{0,8}[\"'])(?![\"'\s])[^\r\n]+")
_BARE_VALUE = re.compile(
    r"(?:(?:Basic|Bearer|Digest|Token|ApiKey)[ \t]+)?[^\s&#;,\"']+", re.IGNORECASE
)


def _default_fields() -> List[str]:
    return ["password", "token", "authorization", "creditcard", "ssn", "apikey"]


@dataclass
class RedactionConfig:
    enabled: bool = True
    fields: List[str] = field(default_factory=_default_fields)
    applied_at: str = "ingestion"


DEFAULT_REDACTION_CONFIG = RedactionConfig()


def _normalize_key(key: str) -> str:
    return _NON_ALNUM.sub("", key.lower())


# Minimum normalized-key length required to match via the reverse
# (field-contains-key) direction. Without this floor, very short keys
# like "t" or "s" spuriously match long field names like "token" or
# "ssn" purely because they're single-character substrings.
_MIN_REVERSE_MATCH_LENGTH = 4

# Keys that are substrings of a sensitive field name but are harmless
# metadata in their own right. "author" is contained in "authorization",
# so the reverse (field-contains-key) direction would otherwise redact it.
# Exact and forward matches are unaffected: a custom config that lists
# "author" or "authorization" still redacts those keys.
_NON_SENSITIVE_KEYS = frozenset({"author"})


def _key_matches_field(key: str, fields: List[str]) -> bool:
    normalized_key = _normalize_key(key)
    if not normalized_key:
        return False
    for candidate in fields:
        normalized_field = _normalize_key(candidate)
        if not normalized_field:
            continue
        if normalized_field in normalized_key:
            return True
        if len(normalized_key) < _MIN_REVERSE_MATCH_LENGTH:
            continue
        if normalized_key in _NON_SENSITIVE_KEYS:
            continue
        if normalized_key in normalized_field:
            return True
    return False


def _luhn_check(digits: str) -> bool:
    total = 0
    should_double = False
    for ch in reversed(digits):
        d = int(ch)
        if should_double:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        should_double = not should_double
    return total % 10 == 0


def _looks_like_credit_card(value: str) -> bool:
    trimmed = value.strip()
    if not _CC_PATTERN.match(trimmed):
        return False
    digits = re.sub(r"[ -]", "", trimmed)
    if len(digits) < 13 or len(digits) > 19:
        return False
    return _luhn_check(digits)


def _looks_like_ssn(value: str) -> bool:
    return bool(_SSN_PATTERN.match(value.strip()))


def _looks_like_bearer_token(value: str) -> bool:
    return bool(_BEARER_PATTERN.match(value.strip()))


def _value_looks_sensitive(value: str) -> bool:
    return (
        _looks_like_credit_card(value)
        or _looks_like_ssn(value)
        or _looks_like_bearer_token(value)
    )


def _is_secret_name(name: str, fields: List[str]) -> bool:
    normalized_name = _normalize_key(name)
    return any(
        _normalize_key(candidate) and normalized_name.endswith(_normalize_key(candidate))
        for candidate in fields
    )


def _bracketed_end(text: str, start: int) -> int:
    depth = 0
    quote = ""
    index = start
    while index < len(text):
        char = text[index]
        if char == "\\":
            index += 1
        elif quote:
            if char == quote:
                quote = ""
        elif char in "\"'":
            quote = char
        elif char in "{[":
            depth += 1
        elif char in "}]":
            depth -= 1
            if depth == 0:
                return index + 1
        index += 1
    return len(text)


def _mask_value(text: str, start: int, quoted_name: bool) -> Optional[Tuple[str, int]]:
    if text.startswith(("{", "["), start):
        return REDACTED_PLACEHOLDER, _bracketed_end(text, start)
    escaped = _ESCAPED_QUOTED_VALUE.match(text, start)
    if escaped:
        return f"{escaped[1]}{REDACTED_PLACEHOLDER}{escaped[1]}", escaped.end()
    quoted = _QUOTED_VALUE.match(text, start)
    if quoted:
        if not quoted[2]:
            return None
        return f"{quoted[1]}{REDACTED_PLACEHOLDER}{quoted[1]}", quoted.end()
    unclosed = _UNCLOSED_VALUE.match(text, start)
    if unclosed:
        return f"{unclosed[1]}{REDACTED_PLACEHOLDER}", unclosed.end()
    bare = _BARE_VALUE.match(text, start)
    if not bare:
        return None
    length = len(bare[0].rstrip("}]") if quoted_name else bare[0])
    return (REDACTED_PLACEHOLDER, start + length) if length else None


def _redact_json(key: str, text: str, fields: List[str]) -> str:
    try:
        redacted = _redact_value(key, json.loads(text), fields)
    except (ValueError, RecursionError):
        return REDACTED_PLACEHOLDER  # cut off, or not JSON
    return json.dumps(redacted, ensure_ascii=False, separators=(",", ":"))


def _mask_assigned(
    name: str, text: str, start: int, quoted_name: bool, fields: List[str]
) -> Optional[Tuple[str, int]]:
    """Mask the value at ``start`` if ``name`` is sensitive.

    A name in plain text is secret only if it ends with a sensitive field, so
    ``max_tokens=100`` stays. A quoted name is a key of an object that was turned
    into text, for example in a preview. If its value is a string, list or object,
    it is matched like the key of a real object. A bare value is a number or a
    boolean, which is kept there too unless the name is secret.
    """
    if _is_secret_name(name, fields):
        return _mask_value(text, start, quoted_name)
    if not quoted_name or not text.startswith(('"', "'", "\\", "{", "["), start):
        return None
    if not _key_matches_field(name, fields):
        return None
    found = _mask_value(text, start, quoted_name)
    if found is None or not text.startswith(("{", "["), start):
        return found
    return _redact_json(name, text[start : found[1]], fields), found[1]


def _redact_assignments(value: str, fields: List[str]) -> str:
    parts: List[str] = []
    copied = 0
    position = 0
    while match := _ASSIGNED_NAME.search(value, position):
        position = match.end()
        quoted_name = '"' in match[0] or "'" in match[0]
        found = _mask_assigned(match[1], value, position, quoted_name, fields)
        if found is None:
            continue
        parts.extend((value[copied:position], found[0]))
        copied = position = found[1]
    parts.append(value[copied:])
    return "".join(parts)


def _redact_text(value: str, fields: List[str]) -> str:
    value = re.sub(
        r"(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])",
        lambda m: REDACTED_PLACEHOLDER if _looks_like_credit_card(m.group()) else m.group(),
        value,
    )
    value = _BEARER_IN_TEXT.sub(REDACTED_PLACEHOLDER, value)
    value = _HTTP_USERINFO.sub(rf"\g<1>{REDACTED_PLACEHOLDER}@", value)
    value = _URL_CREDENTIALS.sub(f"://{REDACTED_PLACEHOLDER}@", value)
    return _redact_assignments(value, fields)


def _redact_value(
    key: str, value: Any, fields: List[str], sensitive_parent: bool = False
) -> Any:
    if value is None:
        return value
    if (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and _is_secret_name(key, fields)
    ):
        return REDACTED_PLACEHOLDER
    if isinstance(value, list):
        return [_redact_value(key, item, fields, sensitive_parent) for item in value]
    if isinstance(value, dict):
        sensitive = sensitive_parent or _key_matches_field(key, fields)
        return {k: _redact_value(k, v, fields, sensitive) for k, v in value.items()}
    if isinstance(value, str):
        if sensitive_parent or _key_matches_field(key, fields):
            return REDACTED_PLACEHOLDER
        if _value_looks_sensitive(value):
            return REDACTED_PLACEHOLDER
        return _redact_text(value, fields)
    return value


def redact_attributes(
    attributes: Dict[str, Any], config: RedactionConfig = DEFAULT_REDACTION_CONFIG
) -> Dict[str, Any]:
    if not config.enabled:
        return attributes
    return _redact_value("", attributes, config.fields)


def redact_event(event: Event, config: RedactionConfig = DEFAULT_REDACTION_CONFIG) -> Event:
    if not config.enabled:
        return event
    update = {"attributes": redact_attributes(event.attributes, config)}
    if event.resource_attributes:
        update["resource_attributes"] = redact_attributes(event.resource_attributes, config)
    return event.model_copy(update=update)
