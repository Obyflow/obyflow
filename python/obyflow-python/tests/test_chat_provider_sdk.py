"""Native optional provider SDK contracts, using only synthetic mock HTTP replies."""

import asyncio
import json

import pytest

from obyflow import TraceContext, start, with_trace_context
from obyflow.instrumentation.outbound_http import (
    _reset_outbound_http_instrumentation_for_tests,
)


@pytest.fixture
def handle(tmp_path):
    instance = start(service="test", db_path=tmp_path / "events.db")
    yield instance
    instance.stop()
    _reset_outbound_http_instrumentation_for_tests()


def _events(handle):
    return [
        event for event in handle.store.get_by_trace_id("native-trace")
        if event.type == "llm_call"
    ]


def _payloads():
    """Use separate input/output test secrets and a split output credential."""
    return "password=inputsecret", "password=outputsecret"


def _sse(chunks, *, named=False):
    return "".join(
        (f"event: {chunk['type']}\n" if named else "")
        + "data: " + json.dumps(chunk) + "\n\n"
        for chunk in chunks
    )


def _anthropic_response(http, request):
    assert request.url.host == "example.test"
    body = json.loads(request.content)
    if body["model"] == "cancel-model":
        raise asyncio.CancelledError
    if body["model"] == "error-model":
        return http.Response(400, json={
            "type": "error", "error": {
                "type": "invalid_request_error", "message": "private-error",
            },
        })
    message = {
        "id": "msg-test", "type": "message", "role": "assistant",
        "model": "claude-native", "content": [],
        "stop_reason": None, "stop_sequence": None,
        "usage": {"input_tokens": 50, "cache_read_input_tokens": 99000, "cache_creation_input_tokens": 1000, "output_tokens": 1},
    }
    if body.get("stream"):
        chunks = [
            {"type": "message_start", "message": message},
            {"type": "content_block_start", "index": 0,
             "content_block": {"type": "text", "text": ""}},
            {"type": "content_block_delta", "index": 0,
             "delta": {"type": "text_delta", "text": "password="}},
            {"type": "content_block_delta", "index": 0,
             "delta": {"type": "text_delta", "text": "outputsecret"}},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta",
             "delta": {"stop_reason": "end_turn", "stop_sequence": None},
             "usage": {"output_tokens": 5}},
            {"type": "message_stop"},
        ]
        if body["model"] == "malformed":
            chunks[2]["index"] = 9
        if body["model"] == "broken":
            chunks = chunks[:2] + [{"type": "error", "error": {"type": "api_error", "message": "broken"}}]
        return http.Response(200, text=_sse(chunks, named=True),
                             headers={"content-type": "text/event-stream"})
    message.update(
        content=[
            {"type": "text", "text": _payloads()[1]},
            {"type": "thinking", "thinking": "private-thought", "signature": "test"},
        ],
        stop_reason="end_turn", usage={"input_tokens": 50, "cache_read_input_tokens": 99000, "cache_creation_input_tokens": 1000, "output_tokens": 5},
    )
    return http.Response(200, json=message)


def _gemini_response(http, request):
    assert request.url.host == "example.test"
    if "cancel-model" in request.url.path:
        raise asyncio.CancelledError
    if "error-model" in request.url.path:
        return http.Response(400, json={
            "error": {"code": 400, "status": "INVALID_ARGUMENT", "message": "private-error"},
        })
    usage = {"promptTokenCount": 12, "candidatesTokenCount": 5, "thoughtsTokenCount": 100, "toolUsePromptTokenCount": 20, "totalTokenCount": 137}

    def response(parts, *, final=False):
        candidate = {"index": 0, "content": {"role": "model", "parts": parts}}
        value = {"modelVersion": "gemini-native", "candidates": [candidate]}
        if final:
            candidate["finishReason"] = "STOP"
            value["usageMetadata"] = usage
        return value

    if ":streamGenerateContent" in request.url.path:
        chunks = [
            response([{"text": "private-thought", "thought": True}]),
            response([{"text": "password="}]),
            response([{"text": "outputsecret"}], final=True),
        ]
        if "broken" in request.url.path:
            chunks = chunks[:1] + [{"error": {"code": 400, "message": "broken"}}]
        return http.Response(200, text=_sse(chunks),
                             headers={"content-type": "text/event-stream"})
    return http.Response(200, json=response([
        {"text": _payloads()[1]},
        {"text": "private-thought", "thought": True},
    ], final=True))


def _assert_cancelled(handle):
    rows = handle.store.get_by_trace_id("cancel")
    assert [e.attributes["status"] for e in rows if e.type == "llm_call"] == ["aborted"]


def _assert_events(handle, provider, reason):
    helpers = [e.attributes for e in handle.store.get_by_trace_id("helper") if e.type == "llm_call"]
    expected = ["success", "success", "aborted"]
    expected.extend(["error", "error"])
    if provider == "anthropic":
        expected.append("error")
    assert [e["status"] for e in helpers] == expected
    assert helpers[1]["time_to_first_token_ms"] is not None
    assert helpers[1]["stop_reason"] == reason
    assert helpers[1]["prompt_tokens"] == (100050 if provider == "anthropic" else 32)
    assert helpers[1]["completion_tokens"] == (105 if provider == "gemini" else 5)
    rows = _events(handle)
    assert [event.attributes["status"] for event in rows] == [
        "success", "success", "success", "aborted", "error",
    ]
    for event in rows:
        assert event.parent_span_id == "parent"
        assert event.attributes["provider"] == provider
        assert "private-error" not in str(event.attributes)
        assert "private-thought" not in str(event.attributes)
    for event in rows[:3]:
        attrs = event.attributes
        assert attrs["model"] == ("claude-native" if provider == "anthropic" else "gemini-native")
        assert attrs["prompt_tokens"] == (100050 if provider == "anthropic" else 32)
        assert attrs["completion_tokens"] == (105 if provider == "gemini" else 5)
        assert attrs["stop_reason"] == reason
    assert rows[0].attributes["time_to_first_token_ms"] is None
    assert "prompt_text" not in rows[0].attributes
    assert "response_text" not in rows[0].attributes
    assert rows[1].attributes["time_to_first_token_ms"] is None
    assert rows[2].attributes["time_to_first_token_ms"] is not None
    assert 0 <= rows[2].attributes["time_to_first_token_ms"] <= rows[2].duration_ms
    for event in rows[1:3]:
        attrs = event.attributes
        assert "[REDACTED]" in attrs["prompt_text"]
        assert "[REDACTED]" in attrs["response_text"]
        for secret in ("inputsecret", "outputsecret", "private-system"):
            assert secret not in str(attrs)


@pytest.mark.parametrize("async_client", [False, True])
def test_native_anthropic(handle, async_client):
    anthropic = pytest.importorskip("anthropic")
    http = pytest.importorskip("httpx2")
    transport = http.MockTransport(lambda request: _anthropic_response(http, request))
    params = {
        "model": "claude-native", "max_tokens": 20,
        "messages": [{"role": "user", "content": _payloads()[0]}],
        "system": "private-system",
    }

    async def run():
        native_http = http.AsyncClient(transport=transport)
        native = anthropic.AsyncAnthropic(
            api_key="test", base_url="https://example.test", http_client=native_http,
            max_retries=0,
        )
        async with handle.instrument.anthropic(native) as default:
            captured = handle.instrument.anthropic(native, capture_content=True)
            with with_trace_context(TraceContext("helper", "request")):
                async with captured.messages.stream(**params) as helper:
                    assert (await helper.get_final_message()).stop_reason == "end_turn"
                async with captured.messages.stream(**params) as helper:
                    assert "".join([part async for part in helper.text_stream]) == _payloads()[1]
                async with captured.messages.stream(**params):
                    pass
                with pytest.raises(anthropic.BadRequestError):
                    async with captured.messages.stream(**{**params, "model": "error-model"}):
                        pytest.fail("expected request failure")
                with pytest.raises(anthropic.APIError):
                    async with captured.messages.stream(**{**params, "model": "broken"}) as helper:
                        _ = [event async for event in helper]
                with pytest.raises(IndexError):
                    async with captured.messages.stream(**{**params, "model": "malformed"}) as helper:
                        await helper.get_final_message()
            with (
                with_trace_context(TraceContext("cancel", "request")),
                pytest.raises(asyncio.CancelledError),
            ):
                async with captured.messages.stream(**{**params, "model": "cancel-model"}):
                    pytest.fail("expected cancellation")
            _assert_cancelled(handle)
            assert (await default.messages.create(**params)).content[0].text == _payloads()[1]
            assert (await captured.messages.create(**params)).content[0].text == _payloads()[1]
            stream = await captured.messages.create(**params, stream=True)
            chunks = [chunk async for chunk in stream]
            assert chunks[-1].type == "message_stop"
            assert chunks[2].delta.text == "password="
            async with await captured.messages.create(**params, stream=True) as partial:
                assert (await partial.__anext__()).type == "message_start"
            with pytest.raises(anthropic.BadRequestError):
                await captured.messages.create(**{**params, "model": "error-model"})
        assert native_http.is_closed

    with with_trace_context(TraceContext("native-trace", "request", "parent")):
        if async_client:
            asyncio.run(run())
        else:
            native_http = http.Client(transport=transport)
            native = anthropic.Anthropic(
                api_key="test", base_url="https://example.test", http_client=native_http,
                max_retries=0,
            )
            with handle.instrument.anthropic(native) as default:
                captured = handle.instrument.anthropic(native, capture_content=True)
                with with_trace_context(TraceContext("helper", "request")):
                    with captured.messages.stream(**params) as helper:
                        assert helper.get_final_message().stop_reason == "end_turn"
                    with captured.messages.stream(**params) as helper:
                        assert "".join(helper.text_stream) == _payloads()[1]
                    with captured.messages.stream(**params):
                        pass
                    with (
                        pytest.raises(anthropic.BadRequestError),
                        captured.messages.stream(**{**params, "model": "error-model"}),
                    ):
                        pytest.fail("expected request failure")
                    with (
                        pytest.raises(anthropic.APIError),
                        captured.messages.stream(**{**params, "model": "broken"}) as helper,
                    ):
                        _ = list(helper)
                    with (
                        pytest.raises(IndexError),
                        captured.messages.stream(**{**params, "model": "malformed"}) as helper,
                    ):
                        helper.get_final_message()
                assert default.messages.create(**params).content[0].text == _payloads()[1]
                assert captured.messages.create(**params).content[0].text == _payloads()[1]
                chunks = list(captured.messages.create(**params, stream=True))
                assert chunks[-1].type == "message_stop"
                assert chunks[2].delta.text == "password="
                with captured.messages.create(**params, stream=True) as partial:
                    assert next(partial).type == "message_start"
                with pytest.raises(anthropic.BadRequestError):
                    captured.messages.create(**{**params, "model": "error-model"})
            assert native_http.is_closed
    _assert_events(handle, "anthropic", "end_turn")


@pytest.mark.parametrize("async_client", [False, True])
def test_native_gemini(handle, async_client):
    genai = pytest.importorskip("google.genai")
    http = pytest.importorskip("httpx2")
    transport = http.MockTransport(lambda request: _gemini_response(http, request))
    sync_http = http.Client(transport=transport)
    async_http = http.AsyncClient(transport=transport)
    native = genai.Client(
        api_key="test", vertexai=False,
        http_options=genai.types.HttpOptions(
            base_url="https://example.test",
            httpx_client=sync_http, httpx_async_client=async_http,
        ),
    )
    params = {
        "model": "gemini-native",
        "contents": genai.types.Content(
            role="user", parts=[genai.types.Part(text=_payloads()[0])],
        ),
        "config": genai.types.GenerateContentConfig(system_instruction="private-system"),
    }
    default = handle.instrument.gemini(native)
    captured = handle.instrument.gemini(native, capture_content=True)

    async def run():
        async with default.aio as wrapped:
            chat = captured.aio.chats.create(model=params["model"])
            with with_trace_context(TraceContext("helper", "request")):
                await chat.send_message(_payloads()[0])
                with with_trace_context(TraceContext("deferred", "other")):
                    pending = await chat.send_message_stream("again")
                assert [chunk async for chunk in pending]
                assert len([m for m in chat.get_history() if m.role == "user"]) == 2
                pending = await chat.send_message_stream("stop")
                await pending.__anext__()
                await pending.aclose()
                await pending.aclose()
                emitted = [e.attributes["status"] for e in handle.store.get_by_trace_id("helper")
                           if e.type == "llm_call"]
                assert emitted == ["success", "success", "aborted"]
                bad = captured.aio.chats.create(model="error-model")
                with pytest.raises(genai.errors.ClientError):
                    await bad.send_message("error")
                broken = captured.aio.chats.create(model="broken")
                stream = await broken.send_message_stream("test")
                await stream.__anext__()
                with pytest.raises(genai.errors.ClientError):
                    await stream.__anext__()
            with with_trace_context(TraceContext("cancel", "request")):
                cancelled = captured.aio.chats.create(model="cancel-model")
                with pytest.raises(asyncio.CancelledError):
                    pending = await cancelled.send_message_stream("cancel")
                    await pending.__anext__()
            _assert_cancelled(handle)
            assert (await wrapped.models.generate_content(**params)).text == _payloads()[1]
            assert (await captured.aio.models.generate_content(**params)).text == _payloads()[1]
            with with_trace_context(TraceContext("deferred", "other")):
                stream = await captured.aio.models.generate_content_stream(**params)
            chunks = [chunk async for chunk in stream]
            assert chunks[-1].text == "outputsecret"
            stream = await captured.aio.models.generate_content_stream(**params)
            await stream.__anext__()
            await stream.aclose()
            with pytest.raises(genai.errors.ClientError):
                await captured.aio.models.generate_content(**{**params, "model": "error-model"})
        assert not async_http.is_closed
        await async_http.aclose()

    with with_trace_context(TraceContext("native-trace", "request", "parent")):
        if async_client:
            asyncio.run(run())
            native.close()
            sync_http.close()
        else:
            with default as wrapped:
                chat = captured.chats.create(model=params["model"])
                with with_trace_context(TraceContext("helper", "request")):
                    chat.send_message(_payloads()[0])
                    with with_trace_context(TraceContext("deferred", "other")):
                        pending = chat.send_message_stream("again")
                    assert [chunk for chunk in pending]
                    assert len([m for m in chat.get_history() if m.role == "user"]) == 2
                    pending = chat.send_message_stream("stop")
                    next(pending)
                    pending.close()
                    bad = captured.chats.create(model="error-model")
                    with pytest.raises(genai.errors.ClientError):
                        bad.send_message("error")
                    broken = captured.chats.create(model="broken")
                    stream = broken.send_message_stream("test")
                    next(stream)
                    with pytest.raises(genai.errors.ClientError):
                        next(stream)
                assert wrapped.models.generate_content(**params).text == _payloads()[1]
                assert captured.models.generate_content(**params).text == _payloads()[1]
                with with_trace_context(TraceContext("deferred", "other")):
                    pending = captured.models.generate_content_stream(**params)
                chunks = list(pending)
                assert chunks[-1].text == "outputsecret"
                stream = captured.models.generate_content_stream(**params)
                next(stream)
                stream.close()
                with pytest.raises(genai.errors.ClientError):
                    captured.models.generate_content(**{**params, "model": "error-model"})
            assert not sync_http.is_closed
            sync_http.close()
            asyncio.run(native.aio.aclose())
            asyncio.run(async_http.aclose())
    assert not handle.store.get_by_trace_id("deferred")
    _assert_events(handle, "gemini", "STOP")


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
@pytest.mark.parametrize("use_async", [False, True])
def test_empty_native_helper(handle, provider, use_async):
    sdk = pytest.importorskip(provider)
    http = pytest.importorskip("httpx2")
    data = "data: [DONE]\n\n" if provider == "openai" else ": ping\n\n"
    transport = http.MockTransport(lambda _: http.Response(
        200, text=data, headers={"content-type": "text/event-stream"}))
    name = "OpenAI" if provider == "openai" else "Anthropic"
    wrap = getattr(handle.instrument, provider)

    def manager(client):
        params = {"model": "test", "messages": [{"role": "user", "content": "hi"}]}
        if provider == "openai":
            return client.chat.completions.stream(**params)
        return client.messages.stream(**params, max_tokens=5)

    def final(stream):
        return (stream.get_final_completion() if provider == "openai"
                else stream.get_final_message())

    async def run():
        native = getattr(sdk, "Async" + name)(api_key="test", http_client=http.AsyncClient(transport=transport))
        async with native, manager(wrap(native)) as stream:
            await final(stream)

    with with_trace_context(TraceContext("native-trace", "request")), pytest.raises(AssertionError):
        if use_async:
            asyncio.run(run())
        else:
            native = getattr(sdk, name)(api_key="test", http_client=http.Client(transport=transport))
            with native, manager(wrap(native)) as stream:
                final(stream)
    assert [event.attributes["status"] for event in _events(handle)] == ["error"]


@pytest.mark.parametrize("async_client", [False, True])
def test_anthropic_response_helpers(handle, async_client):
    anthropic = pytest.importorskip("anthropic")
    http = pytest.importorskip("httpx2")
    transport = http.MockTransport(lambda request: _anthropic_response(http, request))
    params = {"model": "claude-native", "max_tokens": 10,
              "messages": [{"role": "user", "content": "hello"}]}

    async def run():
        native = anthropic.AsyncAnthropic(api_key="test", base_url="https://example.test",
                                           http_client=http.AsyncClient(transport=transport))
        async with handle.instrument.anthropic(native) as client:
            response = await client.messages.with_raw_response.create(**params)
            assert (await response.parse()).stop_reason == "end_turn"
            async with client.messages.with_streaming_response.create(**params) as response:
                assert (await response.parse()).stop_reason == "end_turn"
            async with client.messages.with_streaming_response.create(**params) as response:
                assert (await response.json())["stop_reason"] == "end_turn"
            async with client.messages.with_streaming_response.create(**params) as response:
                assert b"".join([chunk async for chunk in response.iter_bytes()])

    with with_trace_context(TraceContext("native-trace", "request")):
        if async_client:
            asyncio.run(run())
        else:
            native = anthropic.Anthropic(api_key="test", base_url="https://example.test",
                                         http_client=http.Client(transport=transport))
            with handle.instrument.anthropic(native) as client:
                response = client.messages.with_raw_response.create(**params)
                assert response.parse().stop_reason == "end_turn"
                with client.messages.with_streaming_response.create(**params) as response:
                    assert response.parse().stop_reason == "end_turn"
                with client.messages.with_streaming_response.create(**params) as response:
                    assert response.json()["stop_reason"] == "end_turn"
                with client.messages.with_streaming_response.create(**params) as response:
                    assert b"".join(response.iter_bytes())
    assert len(_events(handle)) == 4


@pytest.mark.parametrize("async_client", [False, True])
def test_response_helper_uses_entering_trace(handle, async_client):
    anthropic = pytest.importorskip("anthropic")
    http = pytest.importorskip("httpx2")
    transport = http.MockTransport(lambda request: _anthropic_response(http, request))
    params = {"model": "claude-native", "max_tokens": 10,
              "messages": [{"role": "user", "content": "hello"}]}

    async def run():
        native = anthropic.AsyncAnthropic(api_key="test", base_url="https://example.test",
                                           http_client=http.AsyncClient(transport=transport))
        async with handle.instrument.anthropic(native) as client:
            with with_trace_context(TraceContext("created", "request")):
                manager = client.messages.with_streaming_response.create(**params)
            with with_trace_context(TraceContext("entered", "request")):
                async with manager as response:
                    await response.parse()

    if async_client:
        asyncio.run(run())
    else:
        native = anthropic.Anthropic(api_key="test", base_url="https://example.test",
                                     http_client=http.Client(transport=transport))
        with handle.instrument.anthropic(native) as client:
            with with_trace_context(TraceContext("created", "request")):
                manager = client.messages.with_streaming_response.create(**params)
            with with_trace_context(TraceContext("entered", "request")), manager as response:
                response.parse()
    assert any(e.type == "llm_call" for e in handle.store.get_by_trace_id("entered"))
    assert not any(e.type == "llm_call" for e in handle.store.get_by_trace_id("created"))
