"""Opt-in instrumentation for OpenAI chat completions."""
from __future__ import annotations

import inspect
import time
import uuid
from datetime import datetime, timezone
from typing import Any

from ..context import get_active_request_id, get_active_span_id, get_active_trace_id
from ..events import validate_event
from ..resource_attributes import resolve_resource_attributes


class _Proxy:
    def __init__(self, target: Any, **overrides: Any):
        self._target = target
        self.__dict__.update(overrides)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._target, name)


def _field(value: Any, name: str, default: Any = None) -> Any:
    return value.get(name, default) if isinstance(value, dict) else getattr(value, name, default)


class _Call:
    def __init__(self, options: dict, args: tuple, kwargs: dict):
        self.options = options
        self.model = kwargs.get("model") or "unknown"
        self.streaming = bool(kwargs.get("stream"))
        self.trace = get_active_trace_id()
        self.request = get_active_request_id()
        self.parent = get_active_span_id()
        self.started = time.monotonic()
        self.first_token = None
        self.usage = None
        self.reason = None
        self.done = False

    def observe(self, result: Any) -> None:
        self.model = _field(result, "model") or self.model
        usage = _field(result, "usage")
        if usage is not None:
            self.usage = usage
        choices = _field(result, "choices") or []
        for choice in choices:
            reason = _field(choice, "finish_reason")
            if reason:
                self.reason = reason
            delta = _field(choice, "delta")
            if self.first_token is None and delta and (
                _field(delta, "content") or _field(delta, "tool_calls")
                or _field(delta, "refusal")
            ):
                self.first_token = (time.monotonic() - self.started) * 1000

    def finish(self, status: str) -> None:
        if self.done:
            return
        self.done = True
        elapsed = (time.monotonic() - self.started) * 1000
        opts = self.options
        try:
            event = validate_event({
                "id": str(uuid.uuid4()), "type": "llm_call",
                "trace_id": self.trace, "request_id": self.request,
                "span_id": uuid.uuid4().hex[:16], "parent_span_id": self.parent,
                "service": opts["service"], "deployment_id": opts.get("deployment_id"),
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "duration_ms": elapsed, "severity": "error" if status == "error" else None,
                "attributes": {
                    "provider": "openai", "model": self.model,
                    "prompt_tokens": _field(self.usage, "prompt_tokens"),
                    "completion_tokens": _field(self.usage, "completion_tokens"),
                    "latency_ms": elapsed, "stop_reason": self.reason, "status": status,
                    "time_to_first_token_ms": self.first_token,
                },
                "resource_attributes": resolve_resource_attributes(opts.get("resource_attributes")),
            })
            opts["store"].insert(event)
        except Exception as exc:  # telemetry must never affect the application
            opts["store"].record_telemetry_failure(
                operation="openai_chat.insert", service=opts["service"], reason=str(exc)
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
            return await self._target.close()
        finally:
            self._call.finish("aborted")

    async def __aenter__(self):
        await self._target.__aenter__()
        return self

    async def __aexit__(self, *args):
        try:
            return await self._target.__aexit__(*args)
        finally:
            self._call.finish("aborted")


def instrument_openai_client(client: Any, context: Any) -> Any:
    """Return a client proxy. Existing client resources are left untouched."""
    options = {
        "service": context.service, "store": context.store,
        "deployment_id": context.deployment_id,
        "resource_attributes": context.resource_attributes,
    }
    completions = client.chat.completions

    def create(*args, **kwargs):
        call = _Call(options, args, kwargs)
        try:
            result = completions.create(*args, **kwargs)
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

    return _Proxy(client, chat=_Proxy(client.chat, completions=_Proxy(completions, create=create)))
