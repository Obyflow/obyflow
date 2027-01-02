from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from typing import Any, Dict, List, Optional, Tuple

from .events import Event

REDACTED_PLACEHOLDER = "[REDACTED]"

_NON_ALNUM = re.compile(r"[^a-z0-9]")
_CC_PATTERN = re.compile(r"^(?:\d[ -]?){13,19}$")
_NUMERIC_RUN = re.compile(r"\d+(?:[ \t\u00a0\u202f-]+\d+)*")
_SSN_PATTERN = re.compile(r"^\d{3}-\d{2}-\d{4}$")
_BEARER_PATTERN = re.compile(r"^Bearer\s+\S{10,}$", re.IGNORECASE)
_CHAT_BEARER = re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]{10,}", re.IGNORECASE)
_BEARER_IN_TEXT = re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{10,}", re.IGNORECASE | re.ASCII)
_HTTP_USERINFO = re.compile(
    r"((?:https?|wss?)://)[^\s/?#\"]+@", re.IGNORECASE | re.ASCII
)
_URL_CREDENTIALS = re.compile(r"://[^\s/?#@:\"]*:[^\s/?#\"]+@")
_ASSIGNED_NAME = re.compile(
    r"(?<![A-Za-z0-9_-])([A-Za-z0-9_./-]+)"
    r"(?:\\{0,8}[\"'])?[ \t\r\n]*(?:=(?![=>])|:(?!:|//))[ \t\r\n]*"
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
        following = text[escaped.end():escaped.end() + 1]
        if following and (following.isalnum() or following in "_\\"):
            return REDACTED_PLACEHOLDER, len(text)
        return f"{escaped[1]}{REDACTED_PLACEHOLDER}{escaped[1]}", escaped.end()
    quoted = _QUOTED_VALUE.match(text, start)
    if quoted:
        following = text[quoted.end():quoted.end() + 1]
        if following and (following.isalnum() or following in "_\\"):
            return REDACTED_PLACEHOLDER, len(text)
        if not quoted[2]:
            return None
        return f"{quoted[1]}{REDACTED_PLACEHOLDER}{quoted[1]}", quoted.end()
    unclosed = _UNCLOSED_VALUE.match(text, start)
    if unclosed:
        remainder = text[unclosed.end():]
        if "\n" in remainder or "\r" in remainder:
            return REDACTED_PLACEHOLDER, len(text)
        return f"{unclosed[1]}{REDACTED_PLACEHOLDER}", unclosed.end()
    bare = _BARE_VALUE.match(text, start)
    if not bare:
        return None
    length = len(bare[0].rstrip("}]") if quoted_name else bare[0])
    return (REDACTED_PLACEHOLDER, start + length) if length else None


class _DuplicateJsonKey(ValueError):
    pass


def _unique_json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise _DuplicateJsonKey("duplicate JSON key")
        result[key] = value
    return result


def _redact_json(key: str, text: str, fields: List[str], chat: bool) -> str:
    try:
        parsed = json.loads(text, object_pairs_hook=_unique_json_object)
        redacted = _redact_value(key, parsed, fields, False, chat)
    except (ValueError, RecursionError):
        return REDACTED_PLACEHOLDER  # cut off, or not JSON
    serialized = json.dumps(redacted, ensure_ascii=False, separators=(",", ":"))
    # Re-serialization changes offsets. Omit a sensitive object if a numeric
    # identifier survives in a key or unquoted value.
    unchanged = serialized == json.dumps(parsed, ensure_ascii=False, separators=(",", ":"))
    if not unchanged:
        # Match the Node fallback for integers outside the safe JS range.
        tokens = re.finditer(r'"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?', text)
        for match in tokens:
            token = match[0]
            if token.startswith('"'):
                continue
            number = float(token)
            if not math.isfinite(number) or (number.is_integer() and abs(number) > 2**53 - 1):
                return REDACTED_PLACEHOLDER
            try:
                if Decimal(token) != Decimal(str(number)):
                    return REDACTED_PLACEHOLDER
            except InvalidOperation:
                return REDACTED_PLACEHOLDER
    if not chat:
        return text if unchanged else serialized
    if _CHAT_BEARER.search(serialized) or re.search(r"\d{3}-\d{2}-\d{4}", serialized):
        return REDACTED_PLACEHOLDER
    for run in _NUMERIC_RUN.finditer(serialized):
        if len(run.group()) >= 11 and _numeric_masks(run.group()):
            return REDACTED_PLACEHOLDER
    return text if unchanged else serialized


def _mask_assigned(
    name: str, text: str, start: int, quoted_name: bool, fields: List[str], chat: bool
) -> Optional[Tuple[str, int]]:
    """Mask the value at ``start`` if ``name`` is sensitive.

    A name in plain text is secret only if it ends with a sensitive field, so
    ``max_tokens=100`` stays. A quoted name is a key of an object that was turned
    into text, for example in a preview. If its value is a string, list or object,
    it is matched like the key of a real object. A bare value is a number or a
    boolean, which is kept there too unless the name is secret.
    """
    base = re.sub(r"(?:_?value|_?header)$", "", name, flags=re.IGNORECASE)
    if _is_secret_name(name, fields) or (base != name and _is_secret_name(base, fields)):
        return _mask_value(text, start, quoted_name)
    if not quoted_name or not text.startswith(('"', "'", "\\", "{", "["), start):
        return None
    if not _key_matches_field(name, fields):
        return None
    found = _mask_value(text, start, quoted_name)
    if found is None or not text.startswith(("{", "["), start):
        return found
    return _redact_json(name, text[start : found[1]], fields, chat), found[1]


def _redact_assignments(value: str, fields: List[str], chat: bool) -> str:
    # Detect both kinds of spans before placeholders can change field names or nesting.
    spans: list[tuple[int, int, str]] = []
    if chat:
        spans.extend(
            (m.start(), m.end(), REDACTED_PLACEHOLDER) for m in _CHAT_BEARER.finditer(value)
        )
        for match in re.finditer(r"(?=(\d{3}-\d{2}-\d{4}))", value):
            spans.append((match.start(1), match.end(1), REDACTED_PLACEHOLDER))
    nested_assignment = (
        r"[:=][ \t]*\r?\n[ \t]*(?:[a-z_?][a-z0-9_?.=]*:|[a-z_?][a-z0-9_?.]*=)"
        r"[a-z_?][a-z0-9_?.=]*[:=]"
    )
    if re.search(nested_assignment, value, re.IGNORECASE):
        return REDACTED_PLACEHOLDER
    position = 0
    while match := _ASSIGNED_NAME.search(value, position):
        position = match.end()
        quoted_name = '"' in match[0] or "'" in match[0]
        found = _mask_assigned(match[1], value, position, quoted_name, fields, chat)
        if found is None:
            continue
        # A bare value or quoted key may consume the next credential name.
        # An ambiguous suffix match could be part of a padded secret.
        if not value.startswith(("{", "["), position):
            following = _ASSIGNED_NAME.search(value, position)
            if (following and following.start() < found[1] <= following.end()
                    and _is_secret_name(following[1], fields)):
                known = any(_normalize_key(key) == _normalize_key(following[1]) for key in fields)
                prefix = value[position:following.start()]
                if (known and re.search(r"[\r\n]\s*$", match[0]) and following.end() < len(value)
                        and re.fullmatch(r"""(?:\\{0,8}["'])?""", prefix)):
                    continue
                return REDACTED_PLACEHOLDER
        # A bare value can swallow the next assignment name and delimiter.
        if chat and value[found[1] - 1] in "=:" and value.startswith(('"', "'"), found[1]):
            return REDACTED_PLACEHOLDER
        spans.append((position, found[1], found[0]))
        position = found[1]
    for run in _NUMERIC_RUN.finditer(value) if chat else ():
        if len(run.group()) < 11:
            continue
        for start, end in _numeric_masks(run.group()):
            spans.append((run.start() + start, run.start() + end, REDACTED_PLACEHOLDER))
    # A bare assignment may cover only the first group of a spaced card.
    parts: list[str] = []
    copied = 0
    for start, end, replacement in sorted(spans, key=lambda span: span[0]):
        if start >= copied:
            parts.extend((value[copied:start], replacement))
        copied = max(copied, end)
    parts.append(value[copied:])
    return "".join(parts)


def _numeric_masks(run: str) -> list[tuple[int, int]]:
    # A numeric run may include adjacent unrelated numbers. Examine each
    # group-aligned window of up to 19 digits, merging overlapping matches.
    groups = list(re.finditer(r"\d+", run))
    # Each possible card end selects one of two alternating Luhn prefix sums.
    sums = ([0], [0])
    ends = {}
    count = 0
    for group in groups:
        for char in group.group():
            digit = int(char)
            doubled = digit * 2 if digit < 5 else digit * 2 - 9
            sums[0].append(sums[0][-1] + (digit if count % 2 else doubled))
            sums[1].append(sums[1][-1] + (doubled if count % 2 else digit))
            count += 1
        ends[count] = group.end()
    masks: list[tuple[int, int]] = []
    offset_digits = 0
    covered_until = 0
    uncovered = set()
    for first in groups:
        end = first.start()
        ssn_end = ends.get(offset_digits + 9)
        if ssn_end and ssn_end - end == 11 and _looks_like_ssn(run[end:ssn_end]):
            end = ssn_end
        for size in range(19, 12, -1):
            stop = offset_digits + size
            prefix = sums[stop % 2]
            if stop in ends and (prefix[stop] - prefix[offset_digits]) % 10 == 0:
                end = ends[stop]
                break
        covered_until = max(covered_until, end)
        next_offset = offset_digits + len(first.group())
        if first.start() >= covered_until:
            uncovered.update(range(offset_digits, next_offset))
        offset_digits = next_offset
        if end == first.start():
            continue
        if masks and masks[-1][1] >= first.start():
            masks[-1] = (masks[-1][0], max(masks[-1][1], end))
        else:
            masks.append((first.start(), end))
    # Include overlapping windows while preserving short separate order numbers.
    if len(uncovered) > 3:
        for start in range(count - 12):
            exposed = False
            for stop in range(start + 1, min(count, start + 19) + 1):
                exposed = exposed or stop - 1 in uncovered
                prefix = sums[stop % 2]
                if exposed and stop - start >= 13 and (prefix[stop] - prefix[start]) % 10 == 0:
                    return [(0, len(run))]
    return masks


def _redact_quoted_keys(value: str, fields: list[str]) -> str:
    result = []
    position = 0
    for match in re.finditer(r"""(["'])([^"'\r\n]+)\1[ \t]*:[ \t]*""", value):
        if match.start() < position or not _is_secret_name(match[2], fields):
            continue
        masked = _mask_value(value, match.end(), True)
        if masked is None:
            continue
        result.extend((value[position:match.end()], masked[0]))
        position = masked[1]
    return "".join(result) + value[position:]


def _redact_text(value: str, fields: List[str], chat: bool) -> str:
    if value.lstrip().startswith(("{", "[")):
        try:
            json.loads(value, object_pairs_hook=_unique_json_object)
        except _DuplicateJsonKey:
            return REDACTED_PLACEHOLDER
        except (ValueError, RecursionError):
            pass

    multiline = re.compile(r"[:=][ \t]*(?:[|>][+-]?[ \t]*)?\r?\n[ \t]+")
    if multiline.search(value):
        for match in _ASSIGNED_NAME.finditer(value):
            delimiter = re.search(r"[:=]", match[0])
            if (delimiter and not re.search(r"""["']""", match[0])
                    and _is_secret_name(match[1], fields)
                    and multiline.match(value, match.start() + delimiter.start())):
                return REDACTED_PLACEHOLDER
    for match in re.finditer(r'"(?:\\.|[^"\\])*"\s*:', value):
        literal = re.sub(r"\s*:$", "", match[0])
        if "\\" not in literal:
            continue
        try:
            if _is_secret_name(json.loads(literal), fields):
                return REDACTED_PLACEHOLDER
        except ValueError:
            pass
    if chat and re.search(
        r"Bearer\s+[A-Za-z0-9._~+/=-]+Bearer\s+[A-Za-z0-9._~+/=-]+", value, re.IGNORECASE
    ):
        return REDACTED_PLACEHOLDER
    if not chat:
        value = _BEARER_IN_TEXT.sub(REDACTED_PLACEHOLDER, value)
    value = _HTTP_USERINFO.sub(rf"\g<1>{REDACTED_PLACEHOLDER}@", value)
    value = _URL_CREDENTIALS.sub(f"://{REDACTED_PLACEHOLDER}@", value)
    return _redact_assignments(_redact_quoted_keys(value, fields), fields, chat)


def _redact_value(
    key: str, value: Any, fields: List[str], sensitive_parent: bool = False, chat: bool = False,
    credential_parent: bool = False,
) -> Any:
    if value is None:
        return value
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        usage_count = _normalize_key(key) == "tokens"
        suffixed = any(_normalize_key(key) == _normalize_key(f) + suffix
                       for f in fields for suffix in ("s", "id", "value", "header"))
        sensitive = (
            (suffixed and not usage_count)
            or (sensitive_parent and key.lower() in ("value", "secret", "pin", "password", "token"))
            or credential_parent
            or _is_secret_name(key, fields)
            or _is_secret_name(
                re.sub(r"(?:_?value|_?header)$", "", key, flags=re.IGNORECASE), fields
            )
        )
        if sensitive:
            return REDACTED_PLACEHOLDER
    if isinstance(value, list):
        credential = credential_parent or _is_secret_name(key, fields) or _is_secret_name(
            re.sub(r"(?:_?value|_?header)$", "", key, flags=re.IGNORECASE), fields
        )
        return [
            _redact_value(key, item, fields, sensitive_parent, chat, credential)
            for item in value
        ]
    if isinstance(value, dict):
        sensitive = sensitive_parent or _key_matches_field(key, fields)
        if credential_parent:
            return REDACTED_PLACEHOLDER
        credential = _is_secret_name(key, fields) or _is_secret_name(
            re.sub(r"(?:_?value|_?header)$", "", key, flags=re.IGNORECASE), fields
        )
        if credential and any(
            not re.fullmatch(
                r"value|length|credentials|secret|password|token|number", k, re.IGNORECASE
            )
            for k in value
        ):
            return REDACTED_PLACEHOLDER
        return {
            k: _redact_value(
                k, v, fields, sensitive, chat or k in ("prompt_text", "response_text"), credential
            )
            for k, v in value.items()
        }
    if isinstance(value, str):
        if sensitive_parent or _key_matches_field(key, fields):
            return REDACTED_PLACEHOLDER
        if _value_looks_sensitive(value):
            return REDACTED_PLACEHOLDER
        return _redact_text(value, fields, chat)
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
