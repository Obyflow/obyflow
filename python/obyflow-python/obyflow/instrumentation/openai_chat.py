"""Opt-in instrumentation for provider chat and content generation."""
from __future__ import annotations

import inspect
import time
import uuid
from datetime import datetime, timezone
from typing import Any

from ..context import get_active_request_id, get_active_span_id, get_active_trace_id
from ..events import validate_event
from ..resource_attributes import resolve_resource_attributes
from ..redaction import DEFAULT_REDACTION_CONFIG, RedactionConfig, redact_attributes


class _Proxy:
    def __init__(self, target: Any, **overrides: Any):
        self._target = target
        self.__dict__.update(overrides)

    def __enter__(self):
        self._target.__enter__()
        return self

    def __exit__(self, *args):
        return self._target.__exit__(*args)

    async def __aenter__(self):
        await self._target.__aenter__()
        return self

    async def __aexit__(self, *args):
        return await self._target.__aexit__(*args)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._target, name)


def _field(value: Any, name: str, default: Any = None) -> Any:
    return value.get(name, default) if isinstance(value, dict) else getattr(value, name, default)


def _extract_text(value: Any, depth: int = 0) -> str:
    """Follow text-bearing fields only, excluding tool arguments and binary data."""
    if depth > 12:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (list, tuple)):
        return "\n".join(part for item in value if (part := _extract_text(item, depth + 1)))
    if value is None:
        return ""
    for key in ("choices", "candidates", "message", "delta", "content", "parts", "text"):
        part = _extract_text(_field(value, key), depth + 1)
        if part:
            return part
    return ""


class _Call:
    def __init__(self, options: dict, args: tuple, kwargs: dict, provider: str, streaming: bool = False):
        self.options = options
        self.provider = provider
        self.model = kwargs.get("model") or "unknown"
        self.streaming = streaming or bool(kwargs.get("stream"))
        self.trace = get_active_trace_id()
        self.request = get_active_request_id()
        self.parent = get_active_span_id()
        self.started = time.monotonic()
        self.first_token = None
        self.usage = {}
        self.reason = None
        self.done = False
        self.capture = options.get("capture_content") is True
        self.prompt = _extract_text(kwargs.get("messages", kwargs.get("contents"))) if self.capture else ""
        self.response = ""
        self.response_overflow = False

    def observe(self, result: Any) -> None:
        if self.capture and not self.response_overflow:
            part = _extract_text(result)
            if len(self.response) + len(part) > 65536:
                self.response = ""
                self.response_overflow = True
            else:
                self.response += part
        message = _field(result, "message")
        self.model = (_field(result, "model") or _field(message, "model")
                      or _field(result, "model_version") or self.model)
        usage = _field(result, "usage") or _field(message, "usage")
        if usage is not None:
            for key, names in (
                ("prompt_tokens", ("prompt_tokens", "input_tokens")),
                ("completion_tokens", ("completion_tokens", "output_tokens")),
            ):
                for name in names:
                    value = _field(usage, name)
                    if value is not None:
                        self.usage[key] = value
                        break
        gemini_usage = _field(result, "usage_metadata")
        if gemini_usage is not None:
            for key, name in (("prompt_tokens", "prompt_token_count"),
                              ("completion_tokens", "candidates_token_count")):
                value = _field(gemini_usage, name)
                if value is not None:
                    self.usage[key] = value
        self.reason = (_field(result, "stop_reason") or
                       _field(_field(result, "delta"), "stop_reason") or self.reason)
        if self.streaming and self.first_token is None and _field(result, "type") == "content_block_delta":
            self.first_token = (time.monotonic() - self.started) * 1000
        for choice in _field(result, "choices") or []:
            self.reason = _field(choice, "finish_reason") or self.reason
            delta = _field(choice, "delta")
            if self.streaming and self.first_token is None and delta and (
                _field(delta, "content") or _field(delta, "tool_calls") or _field(delta, "refusal")
            ):
                self.first_token = (time.monotonic() - self.started) * 1000
        for candidate in _field(result, "candidates") or []:
            self.reason = _field(candidate, "finish_reason") or self.reason
            if self.streaming and self.first_token is None and _field(candidate, "content"):
                self.first_token = (time.monotonic() - self.started) * 1000
        if self.streaming and self.first_token is None and _field(result, "content"):
            self.first_token = (time.monotonic() - self.started) * 1000

    def finish(self, status: str) -> None:
        if self.done:
            return
        self.done = True
        elapsed = (time.monotonic() - self.started) * 1000
        opts = self.options
        try:
            captured = {}
            if self.capture:
                if self.prompt and len(self.prompt) <= 65536:
                    captured["prompt_text"] = self.prompt
                if self.response and not self.response_overflow:
                    captured["response_text"] = self.response
                config = opts.get("redaction") or DEFAULT_REDACTION_CONFIG
                # Capture always passes through redaction, even if storage redaction is disabled.
                captured = redact_attributes(captured, RedactionConfig(
                    enabled=True, fields=config.fields, applied_at=config.applied_at
                ))
            event = validate_event({
                "id": str(uuid.uuid4()), "type": "llm_call",
                "trace_id": self.trace, "request_id": self.request,
                "span_id": uuid.uuid4().hex[:16], "parent_span_id": self.parent,
                "service": opts["service"], "deployment_id": opts.get("deployment_id"),
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "duration_ms": elapsed, "severity": "error" if status == "error" else None,
                "attributes": {
                    "provider": self.provider, "model": self.model,
                    "prompt_tokens": _field(self.usage, "prompt_tokens"),
                    "completion_tokens": _field(self.usage, "completion_tokens"),
                    "latency_ms": elapsed, "stop_reason": self.reason, "status": status,
                    "time_to_first_token_ms": self.first_token,
                    **captured,
                },
                "resource_attributes": resolve_resource_attributes(opts.get("resource_attributes")),
            })
            opts["store"].insert(event)
        except Exception as exc:  # telemetry must never affect the application
            opts["store"].record_telemetry_failure(
                operation=self.provider + "_chat.insert", service=opts["service"], reason=str(exc)
            )

    def wrap_result(self, result: Any) -> Any:
        if self.streaming and hasattr(result, "__aiter__"):
            return _AsyncStream(result, self)
        if self.streaming and hasattr(result, "__iter__"):
            return _Stream(result, self)
        self.observe(result)
        self.finish("success")
        return result


class _Stream(_Proxy):
    def __init__(self, target: Any, call: _Call):
        super().__init__(target)
        self._call = call
        self._iterator = None

    def __iter__(self):
        return self

    def __next__(self):
        try:
            if self._iterator is None:
                self._iterator = iter(self._target)
            chunk = next(self._iterator)
        except StopIteration:
            self._call.finish("success")
            raise
        except BaseException:
            self._call.finish("error")
            raise
        self._call.observe(chunk)
        return chunk

    def close(self):
        try:
            return self._target.close()
        finally:
            self._call.finish("aborted")

    def __enter__(self):
        self._target.__enter__()
        return self

    def __exit__(self, *args):
        try:
            return self._target.__exit__(*args)
        finally:
            self._call.finish("aborted")


class _AsyncStream(_Proxy):
    def __init__(self, target: Any, call: _Call):
        super().__init__(target)
        self._call = call
        self._iterator = None

    def __aiter__(self):
        return self

    async def __anext__(self):
        try:
            if self._iterator is None:
                self._iterator = self._target.__aiter__()
            chunk = await self._iterator.__anext__()
        except StopAsyncIteration:
            self._call.finish("success")
            raise
        except BaseException:
            self._call.finish("error")
            raise
        self._call.observe(chunk)
        return chunk

    async def close(self):
        try:
            close = getattr(self._target, "close", None) or getattr(self._target, "aclose", None)
            if close is not None:
                result = close()
                return await result if inspect.isawaitable(result) else result
        finally:
            self._call.finish("aborted")

    async def aclose(self):
        return await self.close()

    async def __aenter__(self):
        await self._target.__aenter__()
        return self

    async def __aexit__(self, *args):
        try:
            return await self._target.__aexit__(*args)
        finally:
            self._call.finish("aborted")


def _wrap_methods(resource: Any, methods: dict, options: dict, provider: str) -> Any:
    overrides = {}
    for name, streaming in methods.items():
        original = getattr(resource, name, None)
        if not callable(original):
            continue

        def make_create(method, is_streaming):
            def create(*args, **kwargs):
                call = _Call(options, args, kwargs, provider, is_streaming)
                try:
                    result = method(*args, **kwargs)
                except BaseException:
                    call.finish("error")
                    raise
                if inspect.isawaitable(result):
                    async def resolve():
                        try:
                            value = await result
                        except BaseException:
                            call.finish("error")
                            raise
                        return call.wrap_result(value)
                    return resolve()
                return call.wrap_result(result)
            return create

        overrides[name] = make_create(original, streaming)
    return _Proxy(resource, **overrides)


def _options(context: Any, capture_content: bool, redaction: RedactionConfig) -> dict:
    return {
        "service": context.service, "store": context.store,
        "capture_content": capture_content, "redaction": redaction,
        "deployment_id": context.deployment_id,
        "resource_attributes": context.resource_attributes,
    }


def instrument_openai_client(client: Any, context: Any, capture_content: bool = False,
                                redaction: RedactionConfig = DEFAULT_REDACTION_CONFIG) -> Any:
    """Return a client proxy. Existing client resources are left untouched."""
    completions = _wrap_methods(client.chat.completions, {"create": False}, _options(context, capture_content, redaction), "openai")
    return _Proxy(client, chat=_Proxy(client.chat, completions=completions))


def instrument_anthropic_client(client: Any, context: Any, capture_content: bool = False,
                                redaction: RedactionConfig = DEFAULT_REDACTION_CONFIG) -> Any:
    messages = _wrap_methods(client.messages, {"create": False}, _options(context, capture_content, redaction), "anthropic")
    return _Proxy(client, messages=messages)


def instrument_gemini_client(client: Any, context: Any, capture_content: bool = False,
                                redaction: RedactionConfig = DEFAULT_REDACTION_CONFIG) -> Any:
    methods = {"generate_content": False, "generate_content_stream": True}
    options = _options(context, capture_content, redaction)
    overrides = {}
    if hasattr(client, "models"):
        overrides["models"] = _wrap_methods(client.models, methods, options, "gemini")
    if hasattr(client, "aio"):
        overrides["aio"] = _Proxy(client.aio, models=_wrap_methods(client.aio.models, methods, options, "gemini"))
    return _Proxy(client, **overrides)
