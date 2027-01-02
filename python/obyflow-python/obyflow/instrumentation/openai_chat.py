"""Opt-in instrumentation for provider chat and content generation."""
from __future__ import annotations

import asyncio
import codecs
import inspect
import json
import time
import uuid
from contextvars import ContextVar
from copy import copy
from datetime import datetime, timezone
from typing import Any

from ..context import get_active_request_id, get_active_span_id, get_active_trace_id
from ..events import validate_event
from ..redaction import DEFAULT_REDACTION_CONFIG, RedactionConfig, redact_attributes
from ..resource_attributes import resolve_resource_attributes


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


def _string(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _messages_content(value: Any) -> str:
    if isinstance(value, str):
        return value
    if not isinstance(value, (list, tuple)):
        return ""
    # Both chat APIs use typed content parts. Unknown/retrieval parts fail closed.
    return "".join(_string(_field(part, "text")) for part in value if _field(part, "type") == "text")


def _gemini_part(value: Any) -> str:
    if isinstance(value, str):
        return value
    if _field(value, "thought"):
        return ""
    if isinstance(value, dict):
        fields = value
    else:
        # Google SDK models are Pydantic models with optional union members.
        # Inspect actual populated members and extras; do not traverse arbitrary objects.
        fields = getattr(value, "__dict__", None)
        if not isinstance(fields, dict):
            return ""
        extras = getattr(value, "__pydantic_extra__", None)
        if isinstance(extras, dict):
            fields = {**fields, **extras}
    allowed = ("text", "thought", "thought_signature", "thoughtSignature")
    if any(field is not None and key not in allowed for key, field in fields.items()):
        return ""
    return _string(_field(value, "text"))


def _gemini_content(value: Any) -> str | None:
    if isinstance(value, str):
        return value
    if isinstance(value, (list, tuple)):
        texts = list(filter(None, map(_gemini_part, value)))
        if len(texts) > 1 and any(
            redact_attributes({"prompt_text": part})["prompt_text"] != part for part in texts
        ):
            return None
        return "".join(texts)
    role = _field(value, "role")
    if role is not None and role not in ("user", "model"):
        return ""
    parts = _field(value, "parts")
    return _gemini_content(parts) if isinstance(parts, (list, tuple)) else _gemini_part(value)


def _gemini_prompt(value: Any) -> str:
    text = _gemini_content(value)
    return "[REDACTED]" if text is None else text


def _prompt_text(value: Any, provider: str) -> str:
    if provider == "gemini":
        if isinstance(value, (list, tuple)) and any(
                isinstance(_field(item, "parts"), (list, tuple)) for item in value):
            turns: list[str] = []
            previous_model = False
            for item in value:
                model = _field(item, "role") == "model"
                text = _gemini_prompt(item)
                if model and previous_model and turns:
                    turns[-1] += text
                else:
                    turns.append(text)
                previous_model = model
            return "\n".join(filter(None, turns))
        return _gemini_prompt(value)
    if not isinstance(value, (list, tuple)):
        return ""
    return "\n".join(
        text for message in value
        if _field(message, "role") in ("user", "assistant")
        and (text := _messages_content(_field(message, "content")))
    )


def _valid_index(index: Any) -> bool:
    return isinstance(index, int) and not isinstance(index, bool) and index >= 0


def _index_of(value: Any) -> int:
    return _field(value, "index") if _field(value, "index") is not None else 0


def _response_segments(result: Any, provider: str, text_blocks: set[int]):
    if provider == "openai":
        for choice in _field(result, "choices") or []:
            message = _field(choice, "delta") or _field(choice, "message")
            role = _field(message, "role")
            part = None if role not in (None, "assistant") else (
                _messages_content(_field(message, "content")) + _string(_field(message, "refusal"))
            )
            yield _index_of(choice), part
    elif provider == "gemini":
        for candidate in _field(result, "candidates") or []:
            content = _field(candidate, "content")
            role = _field(content, "role")
            yield _index_of(candidate), None if role not in (None, "model") else _gemini_content(content)
    else:
        kind = _field(result, "type")
        index = _field(result, "index")
        if kind == "content_block_delta" and _valid_index(index) and index in text_blocks:
            delta = _field(result, "delta")
            if _field(delta, "type") == "text_delta":
                yield 0, _string(_field(delta, "text"))
        elif kind == "content_block_start" and _valid_index(index):
            block = _field(result, "content_block")
            text_blocks.discard(index)
            if _field(block, "type") == "text":
                text_blocks.add(index)
                yield 0, _string(_field(block, "text"))
        elif kind == "content_block_stop" and _valid_index(index):
            text_blocks.discard(index)
        elif kind in (None, "message", "message_start"):
            message = _field(result, "message") if kind == "message_start" else result
            role = _field(message, "role")
            yield 0, None if role not in (None, "assistant") else _messages_content(_field(message, "content"))


class _ClientProxy(_Proxy):
    """Marker for already instrumented provider clients."""


class _Call:
    def __init__(self, options: dict, args: tuple, kwargs: dict, provider: str, streaming: bool = False):
        self.options = options
        self.provider = provider
        self.model = kwargs.get("model") or "unknown"
        self.streaming = streaming or bool(kwargs.get("stream"))
        self.start()
        self.first_token = None
        self.usage = {}
        self.parser_pending = False
        self.drained_at = None
        self.reason = None
        self.done = False
        self.capture = options.get("capture_content") is True
        self.lazy = provider == "gemini" and self.streaming
        self.pending_content = kwargs.get("contents") if self.lazy and self.capture else None
        self.prompt = ""
        if self.capture and not self.lazy:
            self.prompt = _prompt_text(kwargs.get("messages", kwargs.get("contents")), provider)
        self.responses: dict[int, str] = {}
        self.excluded_choices: set[int] = set()
        self.text_blocks: set[int] = set()
        self.implicit_index = False
        self.nonzero_index = False
        self.response_size = 0
        self.response_overflow = False

    def start(self) -> None:
        self.trace = get_active_trace_id()
        self.request = get_active_request_id()
        self.parent = get_active_span_id()
        self.started = time.monotonic()

    def start_stream(self):
        self.start()
        if self.pending_content is not None:
            self.prompt = _prompt_text(self.pending_content, self.provider)
            self.pending_content = None

    def _response_indices_valid(self, result: Any) -> bool:
        if self.provider == "anthropic":
            return True
        key = "choices" if self.provider == "openai" else "candidates"
        values = _field(result, key) or []
        if not isinstance(values, (list, tuple)):
            return False
        seen = set()
        for value in values:
            index = _field(value, "index")
            if index is None and len(values) == 1:
                self.implicit_index = True
                index = 0
            elif not _valid_index(index):
                return False
            if index in seen:
                return False
            seen.add(index)
            if index != 0:
                self.nonzero_index = True
        return not (self.implicit_index and self.nonzero_index)

    def _collect(self, result: Any) -> None:
        if not self._response_indices_valid(result):
            # Ambiguous/malformed identities can interleave independent
            # completions and defeat redaction. Omit the entire response.
            self.responses.clear()
            self.response_overflow = True
            return
        for index, part in _response_segments(result, self.provider, self.text_blocks):
            if part is None:
                if index in self.responses:
                    self.response_size -= len(self.responses.pop(index)) + bool(self.responses)
                self.excluded_choices.add(index)
            if not part or index in self.excluded_choices:
                continue
            self.response_size += len(part) + (index not in self.responses and bool(self.responses))
            if self.response_size > 65536:
                self.responses.clear()
                self.response_overflow = True
                break
            self.responses[index] = self.responses.get(index, "") + part

    def observe(self, result: Any) -> None:
        if self.capture and not self.response_overflow:
            self._collect(result)
        message = _field(result, "message")
        self.model = (_field(result, "model") or _field(message, "model")
                      or _field(result, "model_version") or self.model)
        usage = _field(result, "usage") or _field(message, "usage")
        if usage is not None:
            for key, names in (
                ("prompt_tokens", ("prompt_tokens", "input_tokens")),
                ("cache_read_input_tokens", ("cache_read_input_tokens",)),
                ("cache_creation_input_tokens", ("cache_creation_input_tokens",)),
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
                              ("tool_input", "tool_use_prompt_token_count"),
                              ("completion_tokens", "candidates_token_count"),
                              ("thoughts_token_count", "thoughts_token_count")):
                value = _field(gemini_usage, name)
                if value is not None:
                    self.usage[key] = value
        self.reason = (_field(result, "stop_reason") or
                       _field(_field(result, "delta"), "stop_reason") or self.reason)
        if (self.streaming and self.first_token is None and _field(result, "type") == "content_block_delta"
                and any(_field(_field(result, "delta"), key) for key in ("text", "partial_json", "thinking"))):
            self.first_token = (time.monotonic() - self.started) * 1000
        if self.streaming and self.first_token is None and _field(result, "type") == "content_block_start":
            block = _field(result, "content_block")
            if any(_field(block, key) for key in ("text", "name", "thinking")):
                self.first_token = (time.monotonic() - self.started) * 1000
        for choice in _field(result, "choices") or []:
            self.reason = _field(choice, "finish_reason") or self.reason
            delta = _field(choice, "delta")
            if self.streaming and self.first_token is None and delta and (
                _field(delta, "content") or _field(delta, "tool_calls") or _field(delta, "refusal")
                or _field(_field(delta, "function_call"), "name")
                or _field(_field(delta, "function_call"), "arguments")
            ):
                self.first_token = (time.monotonic() - self.started) * 1000
        for candidate in _field(result, "candidates") or []:
            self.reason = _field(candidate, "finish_reason") or self.reason
            parts = _field(_field(candidate, "content"), "parts") or []
            if (self.streaming and self.first_token is None and any(
                    _field(part, "text") or _field(part, "function_call") or _field(part, "inline_data")
                    for part in parts)):
                self.first_token = (time.monotonic() - self.started) * 1000
        if self.streaming and self.first_token is None and _field(result, "content"):
            self.first_token = (time.monotonic() - self.started) * 1000

    def _sum_usage(self, total, *extras):
        values = [self.usage[key] for key in (total, *extras) if key in self.usage]
        if values and all(
            isinstance(value, int) and not isinstance(value, bool) for value in values
        ):
            self.usage[total] = sum(values)

    def finish(self, status: str) -> None:
        if self.done:
            return
        if status == "aborted" and self.drained_at is not None:
            status = "success"
        self.done = True
        if self.provider == "anthropic":
            self._sum_usage(
                "prompt_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"
            )
        elif self.provider == "gemini":
            self._sum_usage("prompt_tokens", "tool_input")
            self._sum_usage("completion_tokens", "thoughts_token_count")
        ended = self.drained_at if self.drained_at is not None else time.monotonic()
        elapsed = (ended - self.started) * 1000
        opts = self.options
        try:
            captured = {}
            if self.capture:
                if self.prompt and len(self.prompt) <= 65536:
                    captured["prompt_text"] = self.prompt
                config = opts.get("redaction") or DEFAULT_REDACTION_CONFIG
                # Capture always passes through redaction, even if storage redaction is disabled.
                forced = RedactionConfig(enabled=True, fields=config.fields, applied_at=config.applied_at)
                captured = redact_attributes(captured, forced)
                if status == "success" and self.responses and not self.response_overflow:
                    # Redact choices in isolation: joining interleaved deltas
                    # before redaction can hide a complete sensitive value.
                    masked = [
                        redact_attributes({"response_text": self.responses[index]}, forced)["response_text"]
                        for index in sorted(self.responses)
                    ]
                    captured["response_text"] = "\n".join(masked)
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
        except Exception as exc:  # noqa: BLE001 - telemetry must never affect the application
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
                # Gemini sends the request lazily on first iteration.
                if self._call.provider == "gemini":
                    self._call.start_stream()
                self._iterator = iter(self._target)
            chunk = next(self._iterator)
        except StopIteration:
            if not self._call.parser_pending:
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
                # Gemini sends the request lazily on first iteration.
                if self._call.provider == "gemini":
                    self._call.start_stream()
                self._iterator = self._target.__aiter__()
            chunk = await self._iterator.__anext__()
        except StopAsyncIteration:
            if not self._call.parser_pending:
                self._call.finish("success")
            raise
        except asyncio.CancelledError:
            self._call.finish("aborted")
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


def _wrap_method(method, options, provider, streaming=False, on_call=None):
    def create(*args, **kwargs):
        call = _Call(options, args, kwargs, provider, streaming)
        try:
            result = method(*args, **kwargs)
        except BaseException:
            call.finish("error")
            raise
        if inspect.isawaitable(result):
            async def resolve():
                if call.capture and not call.lazy:
                    call.prompt = _prompt_text(
                        kwargs.get("messages", kwargs.get("contents")), provider
                    )
                # Async SDK work starts at await, possibly under a different trace.
                call.start()
                if on_call is not None:
                    on_call(call)
                try:
                    value = await result
                except asyncio.CancelledError:
                    call.finish("aborted")
                    raise
                except BaseException:
                    call.finish("error")
                    raise
                return call.wrap_result(value)
            return resolve()
        if on_call is not None:
            on_call(call)
        return call.wrap_result(result)
    return create


def _watch_parser(stream, call):
    # Native helpers accumulate raw chunks before yielding parsed events.
    iterator = getattr(stream, "_iterator", None)
    if iterator is None:
        return stream

    call.parser_pending = True
    validating = False
    final_name = "get_final_completion" if call.provider == "openai" else "get_final_message"
    final = getattr(stream, final_name, None)

    def sync_final(*args, **kwargs):
        nonlocal validating
        validating = True
        try:
            result = final(*args, **kwargs)
        except Exception:
            call.finish("error")
            raise
        call.finish("success" if result is not None else "error")
        return result

    async def async_final(*args, **kwargs):
        nonlocal validating
        validating = True
        try:
            result = await final(*args, **kwargs)
        except Exception:
            call.finish("error")
            raise
        call.finish("success" if result is not None else "error")
        return result

    if callable(final):
        setattr(
            stream, final_name, async_final if inspect.iscoroutinefunction(final) else sync_final
        )


    def finish_parser():
        if validating:
            return
        # Raw EOF can precede validation. Empty streams have no native snapshot.
        try:
            if call.provider == "openai":
                snapshot = stream.current_completion_snapshot
            else:
                snapshot = stream.current_message_snapshot
        except (AssertionError, AttributeError):
            call.finish("error")
        else:
            if snapshot is None:
                call.finish("error")
            elif call.provider == "openai":
                # A later get_final_completion() may still reject structured output.
                call.drained_at = time.monotonic()
            else:
                call.finish("success")

    def sync_events():
        try:
            yield from iterator
            finish_parser()
        except Exception:
            call.finish("error")
            raise

    async def async_events():
        try:
            async for event in iterator:
                yield event
            finish_parser()
        except Exception:
            call.finish("error")
            raise

    stream._iterator = async_events() if hasattr(iterator, "__aiter__") else sync_events()
    return stream


class _StreamManager(_Proxy):
    """Preserve the native stream helpers, including their context-manager API."""

    def __init__(self, target, calls):
        super().__init__(target)
        self._calls = calls

    def __enter__(self):
        try:
            stream = self._target.__enter__()
            return _watch_parser(stream, self._calls[-1]) if self._calls else stream
        except BaseException:
            self._finish("error")
            raise

    def __exit__(self, *args):
        try:
            return self._target.__exit__(*args)
        finally:
            self._finish("aborted")

    async def __aenter__(self):
        try:
            stream = await self._target.__aenter__()
            raw = getattr(stream, "_raw_stream", None)
            if isinstance(raw, _AsyncStream):
                # Delegate explicit and context-manager close to OpenAI. It
                # checks the native type and preserves active exceptions.
                close = stream.close

                async def close_native():
                    stream._raw_stream = raw._target
                    try:
                        return await close()
                    finally:
                        self._finish("aborted")

                stream.close = close_native
            return _watch_parser(stream, self._calls[-1]) if self._calls else stream
        except asyncio.CancelledError:
            self._finish("aborted")
            raise
        except BaseException:
            self._finish("error")
            raise

    async def __aexit__(self, *args):
        try:
            return await self._target.__aexit__(*args)
        finally:
            self._finish("aborted")

    def _finish(self, status):
        for call in self._calls:
            call.finish(status)


def _wrap_stream_helper(helper, resource, options, provider):
    """OpenAI stream() delegates to resource.create; route it through our wrapper."""
    def stream(*args, **kwargs):
        calls = []
        instrumented_create = _wrap_method(resource.create, options, provider, True, calls.append)
        receiver = _Proxy(resource, create=instrumented_create)
        manager = helper.__func__(receiver, *args, **kwargs)
        return _StreamManager(manager, calls)
    return stream


class _AnthropicManager(_Proxy):
    """Keep the SDK's message accumulator and text iterator on the native object."""

    def _enter(self):
        return _Call(self.options, self.args, self.kwargs, "anthropic", True)

    @staticmethod
    def _attach(stream, call, wrapper):
        raw = getattr(stream, "_raw_stream", None)
        if raw is not None:
            stream._raw_stream = wrapper(raw, call)
            _watch_parser(stream, call)
        return stream

    def __enter__(self):
        call = self._enter()
        try:
            stream = self._target.__enter__()
        except BaseException:
            call.finish("error")
            raise
        return self._attach(stream, call, _Stream)

    async def __aenter__(self):
        call = self._enter()
        try:
            stream = await self._target.__aenter__()
        except asyncio.CancelledError:
            call.finish("aborted")
            raise
        except BaseException:
            call.finish("error")
            raise
        return self._attach(stream, call, _AsyncStream)


class _ObservedResponse(_Proxy):
    def __init__(self, target, call):
        super().__init__(target)
        self.call = call

    def _iterate(self, name, *args, **kwargs):
        source = getattr(self._target, name)(*args, **kwargs)
        chunks = []
        size = 0
        overflow = False
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        pending = ""
        data_lines = []
        event_size = 0
        dropping_event = False
        provider_error = False

        def dispatch():
            nonlocal event_size, dropping_event, provider_error
            if data_lines and not dropping_event:
                data = "\n".join(data_lines)
                if data.strip() != "[DONE]":
                    try:
                        event = json.loads(data)
                    except ValueError:
                        provider_error = True
                        event = None
                    if event is not None:
                        if _field(event, "error") is not None or _field(event, "type") == "error":
                            provider_error = True
                        else:
                            try:
                                self.call.observe(event)
                            except (TypeError, ValueError, AttributeError):
                                # Malformed telemetry must not interrupt the caller's stream.
                                pass
            data_lines.clear()
            event_size = 0
            dropping_event = False

        def feed(part, final=False):
            nonlocal pending, event_size, dropping_event
            pending += decoder.decode(part, final=final)
            while "\n" in pending:
                line, pending = pending.split("\n", 1)
                line = line.rstrip("\r")
                if not line:
                    dispatch()
                elif line.startswith("data:"):
                    value = line[5:].removeprefix(" ")
                    event_size += len(value)
                    if event_size > 1048576:
                        dropping_event = True
                        data_lines.clear()
                    if not dropping_event:
                        data_lines.append(value)
            if len(pending) > 1048576:
                # Discard oversized lines until the next newline.
                pending = ""
                dropping_event = True
            if final:
                if pending.startswith("data:") and not dropping_event:
                    data_lines.append(pending[5:].lstrip(" "))
                pending = ""
                dispatch()

        def collect(chunk):
            nonlocal size, overflow
            part = chunk if isinstance(chunk, bytes) else str(chunk).encode()
            if name == "iter_lines":
                part += b"\n"
            if self.call.streaming:
                feed(part)
                return
            size += len(part)
            if size > 1048576:
                overflow = True
                chunks.clear()
            if not overflow:
                chunks.append(part)

        def complete():
            if self.call.streaming:
                feed(b"", final=True)
            elif not overflow:
                body = b"".join(chunks).decode("utf-8", errors="replace")
                try:
                    value = json.loads(body)
                    if _field(value, "error") is not None or _field(value, "type") == "error":
                        self.call.finish("error")
                        return
                    self.call.observe(value)
                except ValueError:
                    pass
            self.call.finish("error" if provider_error else "success")

        def sync():
            try:
                for chunk in source:
                    collect(chunk)
                    yield chunk
                complete()
            except GeneratorExit:
                self.call.finish("aborted")
                raise
            except BaseException:
                self.call.finish("error")
                raise

        async def asynchronous():
            try:
                async for chunk in source:
                    collect(chunk)
                    yield chunk
                complete()
            except (GeneratorExit, asyncio.CancelledError):
                self.call.finish("aborted")
                raise
            except BaseException:
                self.call.finish("error")
                raise

        return asynchronous() if hasattr(source, "__aiter__") else sync()

    def iter_bytes(self, *args, **kwargs):
        return self._iterate("iter_bytes", *args, **kwargs)

    def iter_text(self, *args, **kwargs):
        return self._iterate("iter_text", *args, **kwargs)

    def iter_lines(self, *args, **kwargs):
        return self._iterate("iter_lines", *args, **kwargs)

    def _read_method(self, name, *args, **kwargs):
        try:
            result = getattr(self._target, name)(*args, **kwargs)
        except BaseException:
            self.call.finish("error")
            raise

        def observe(value):
            status = "success"
            try:
                if name == "json":
                    payloads = [value]
                else:
                    try:
                        payloads = [json.loads(value)]
                    except (ValueError, TypeError):
                        body = value.decode("utf-8", errors="replace") if isinstance(value, bytes) else value
                        payloads = []
                        data_lines = []
                        if isinstance(body, str):
                            for line in [*body.splitlines(), ""]:
                                if line.startswith("data:"):
                                    data_lines.append(line[5:].lstrip(" "))
                                elif not line and data_lines:
                                    data = "\n".join(data_lines)
                                    data_lines.clear()
                                    if data.strip() != "[DONE]":
                                        try:
                                            payloads.append(json.loads(data))
                                        except ValueError:
                                            status = "error"
                for payload in payloads:
                    if _field(payload, "error") is not None or _field(payload, "type") == "error":
                        status = "error"
                        continue
                    # Buffered reads cannot reveal when the first token arrived.
                    first_token = self.call.first_token
                    try:
                        self.call.observe(payload)
                    finally:
                        self.call.first_token = first_token
            except (TypeError, ValueError, AttributeError):
                pass  # Malformed telemetry must not affect the response.
            self.call.finish(status)
            return value

        if inspect.isawaitable(result):
            async def resolve():
                try:
                    return observe(await result)
                except asyncio.CancelledError:
                    self.call.finish("aborted")
                    raise
                except BaseException:
                    self.call.finish("error")
                    raise
            return resolve()
        return observe(result)

    def read(self, *args, **kwargs):
        return self._read_method("read", *args, **kwargs)

    def json(self, *args, **kwargs):
        return self._read_method("json", *args, **kwargs)

    def parse(self, *args, **kwargs):
        try:
            result = self._target.parse(*args, **kwargs)
        except BaseException:
            self.call.finish("error")
            raise
        if inspect.isawaitable(result):
            async def resolve():
                try:
                    return self.call.wrap_result(await result)
                except asyncio.CancelledError:
                    self.call.finish("aborted")
                    raise
                except BaseException:
                    self.call.finish("error")
                    raise
            return resolve()
        return self.call.wrap_result(result)

    def close(self):
        try:
            result = self._target.close()
        except BaseException:
            self.call.finish("error")
            raise
        if inspect.isawaitable(result):
            async def resolve():
                try:
                    return await result
                finally:
                    self.call.finish("aborted")
            return resolve()
        self.call.finish("aborted")
        return result


class _ObservedResponseManager(_Proxy):
    def __init__(self, target, call):
        super().__init__(target)
        self.call = call

    def __enter__(self):
        self.call.start()
        try:
            return _ObservedResponse(self._target.__enter__(), self.call)
        except BaseException:
            self.call.finish("error")
            raise

    def __exit__(self, *args):
        try:
            return self._target.__exit__(*args)
        finally:
            self.call.finish("aborted")

    async def __aenter__(self):
        self.call.start()
        try:
            return _ObservedResponse(await self._target.__aenter__(), self.call)
        except asyncio.CancelledError:
            self.call.finish("aborted")
            raise
        except BaseException:
            self.call.finish("error")
            raise

    async def __aexit__(self, *args):
        try:
            return await self._target.__aexit__(*args)
        finally:
            self.call.finish("aborted")


def _wrap_response_resource(resource, options, provider, manager):
    def wrap(method):
        def create(*args, **kwargs):
            call = _Call(options, args, kwargs, provider, bool(kwargs.get("stream")))
            try:
                result = method(*args, **kwargs)
            except BaseException:
                call.finish("error")
                raise
            if manager:
                return _ObservedResponseManager(result, call)
            if inspect.isawaitable(result):
                async def resolve():
                    call.start()
                    try:
                        return _ObservedResponse(await result, call)
                    except asyncio.CancelledError:
                        call.finish("aborted")
                        raise
                    except BaseException:
                        call.finish("error")
                        raise
                return resolve()
            return _ObservedResponse(result, call)
        return create
    overrides = {
        name: wrap(getattr(resource, name))
        for name in ("create", "parse") if callable(getattr(resource, name, None))
    }
    return _Proxy(resource, **overrides)


def _wrap_methods(resource: Any, methods: dict, options: dict, provider: str) -> Any:
    overrides = {}
    for name, streaming in methods.items():
        original = getattr(resource, name, None)
        if callable(original):
            overrides[name] = _wrap_method(original, options, provider, streaming)
    if provider in ("openai", "anthropic"):
        for name in ("with_raw_response", "with_streaming_response"):
            helper_resource = getattr(resource, name, None)
            if helper_resource is not None:
                overrides[name] = _wrap_response_resource(
                    helper_resource, options, provider, name == "with_streaming_response")
    helper = getattr(resource, "stream", None)
    if provider == "openai" and inspect.ismethod(helper) and callable(getattr(resource, "create", None)):
        overrides["stream"] = _wrap_stream_helper(helper, resource, options, provider)
    if provider == "anthropic" and callable(helper):
        def stream(*args, **kwargs):
            return _AnthropicManager(
                helper(*args, **kwargs), options=options, args=args, kwargs=kwargs
            )
        overrides["stream"] = stream
    return _Proxy(resource, **overrides)


def _options(context: Any, capture_content: bool, redaction: RedactionConfig) -> dict:
    return {
        "service": context.service, "store": context.store,
        "capture_content": capture_content, "redaction": redaction,
        "deployment_id": context.deployment_id,
        "resource_attributes": context.resource_attributes,
    }


def _provider_client(client, provider, instrument, context, capture_content, redaction, **resources):
    # Derived clients preserve instrumentation and the original capture configuration.
    for name in ("with_options", "copy"):
        method = getattr(client, name, None)
        if not callable(method):
            continue

        def wrap(method):
            def derive(*args, **kwargs):
                return instrument(method(*args, **kwargs), context, capture_content, redaction)
            return derive
        resources[name] = wrap(method)
    return _ClientProxy(client, _provider=provider, **resources)


def instrument_openai_client(client: Any, context: Any, capture_content: bool = False,
                             redaction: RedactionConfig = DEFAULT_REDACTION_CONFIG) -> Any:
    """Return a client proxy. Existing client resources are left untouched."""
    if isinstance(client, _ClientProxy) and client._provider == "openai":
        return client
    completions = _wrap_methods(client.chat.completions, {"create": False, "parse": False},
                                _options(context, capture_content, redaction), "openai")
    return _provider_client(client, "openai", instrument_openai_client, context, capture_content, redaction,
                            chat=_Proxy(client.chat, completions=completions))


def instrument_anthropic_client(client: Any, context: Any, capture_content: bool = False,
                                redaction: RedactionConfig = DEFAULT_REDACTION_CONFIG) -> Any:
    if isinstance(client, _ClientProxy) and client._provider == "anthropic":
        return client
    messages = _wrap_methods(client.messages, {"create": False, "parse": False},
                             _options(context, capture_content, redaction), "anthropic")
    return _provider_client(client, "anthropic", instrument_anthropic_client, context, capture_content, redaction,
                            messages=messages)


def _async_chat_sessions(sessions, modules, generate_stream):
    # Google iterates the model stream without closing it on early exit.
    # Associate each pull with its own send, even for interleaved sessions.
    pending = ContextVar("gemini_chat_streams", default=None)

    async def generate(**kwargs):
        stream = await generate_stream(**kwargs)
        active = pending.get()
        if active is not None:
            active.append(stream)
        return stream

    modules.generate_content_stream = generate

    def create(**kwargs):
        chat = sessions.create(**kwargs)
        send = chat.send_message_stream

        async def send_stream(*args, **options):
            outer = await send(*args, **options)

            async def relay():
                streams = []
                try:
                    while True:
                        token = pending.set(streams)
                        try:
                            chunk = await outer.__anext__()
                        except StopAsyncIteration:
                            return
                        finally:
                            pending.reset(token)
                        yield chunk
                finally:
                    try:
                        await outer.aclose()
                    finally:
                        for stream in streams:
                            await stream.aclose()
            return relay()

        chat.send_message_stream = send_stream
        return chat
    return _Proxy(sessions, create=create)


def _sync_chat_stream(method):
    def generate(**kwargs):
        yield from method(**kwargs)
    return generate


def _gemini_resources(client, options, asynchronous=False):
    methods = {"generate_content": False, "generate_content_stream": True}
    models = _wrap_methods(client.models, methods, options, "gemini")
    resources = {"models": models}
    chats = getattr(client, "chats", None)
    if chats is not None and hasattr(chats, "_modules"):
        # Google checks isinstance(Models) internally, so keep a concrete SDK object.
        modules = copy(client.models)
        modules.generate_content = models.generate_content
        sessions = copy(chats)
        sessions._modules = modules
        if asynchronous:
            sessions = _async_chat_sessions(sessions, modules, models.generate_content_stream)
        else:
            modules.generate_content_stream = _sync_chat_stream(models.generate_content_stream)
        resources["chats"] = sessions
    return resources


def instrument_gemini_client(client: Any, context: Any, capture_content: bool = False,
                             redaction: RedactionConfig = DEFAULT_REDACTION_CONFIG) -> Any:
    if isinstance(client, _ClientProxy) and client._provider == "gemini":
        return client
    options = _options(context, capture_content, redaction)
    overrides = _gemini_resources(client, options) if hasattr(client, "models") else {}
    if hasattr(client, "aio"):
        overrides["aio"] = _Proxy(client.aio, **_gemini_resources(client.aio, options, True))
    return _ClientProxy(client, _provider="gemini", **overrides)
