import asyncio
import json
from types import SimpleNamespace as NS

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


def client(create):
    return NS(chat=NS(completions=NS(create=create)))


def events(handle):
    return [e for e in handle.store.get_by_trace_id("trace") if e.type == "llm_call"]


def test_sync_and_failure(handle):
    result = NS(model="gpt-test", usage=NS(prompt_tokens=1200, completion_tokens=300),
                choices=[NS(finish_reason="stop")])
    def create(**kwargs):
        if kwargs.get("fail"):
            raise ValueError("provider failed")
        return result
    wrapped = handle.instrument.openai(client(create))
    with with_trace_context(TraceContext("trace", "request", "parent")):
        assert wrapped.chat.completions.create(model="gpt-test", messages=["private"]) is result
        with pytest.raises(ValueError, match="provider failed"):
            wrapped.chat.completions.create(model="gpt-test", fail=True)
    rows = events(handle)
    assert len(rows) == 2
    assert rows[0].parent_span_id == "parent"
    assert rows[0].attributes["prompt_tokens"] == 1200
    assert rows[0].attributes["completion_tokens"] == 300
    assert rows[0].attributes["stop_reason"] == "stop"
    assert rows[1].attributes["status"] == "error"
    assert "private" not in str(rows[0].attributes)


def test_stream_completion_and_close(handle):
    class Stream:
        def __iter__(self):
            yield NS(model="gpt-test", choices=[NS(delta=NS(content="hello"), finish_reason=None)])
            yield NS(choices=[NS(delta=NS(), finish_reason="stop")],
                     usage=NS(prompt_tokens=4, completion_tokens=2))
        def close(self):
            pass
    wrapped = handle.instrument.openai(client(lambda **_: Stream()))
    with with_trace_context(TraceContext("trace", "request")):
        assert len(list(wrapped.chat.completions.create(model="gpt-test", stream=True))) == 2
        wrapped.chat.completions.create(model="gpt-test", stream=True).close()
    rows = events(handle)
    assert len(rows) == 2
    assert rows[0].attributes["time_to_first_token_ms"] is not None
    assert rows[0].attributes["completion_tokens"] == 2
    assert rows[1].attributes["status"] == "aborted"


def test_async(handle):
    async def create(**kwargs):
        return NS(model="gpt-test", usage=NS(prompt_tokens=0, completion_tokens=1), choices=[])
    wrapped = handle.instrument.openai(client(create))
    async def run():
        with with_trace_context(TraceContext("trace", "request")):
            await wrapped.chat.completions.create(model="gpt-test")
    asyncio.run(run())
    assert events(handle)[0].attributes["prompt_tokens"] == 0


def test_httpx2_trace_headers(handle):
    httpx2 = pytest.importorskip("httpx2")
    seen = []
    def respond(request):
        seen.append(request.headers)
        return httpx2.Response(200, json={"ok": True})
    with with_trace_context(TraceContext("trace", "request", "parent")), httpx2.Client(
        transport=httpx2.MockTransport(respond)
    ) as http:
        assert http.get("https://example.test/").status_code == 200
    assert seen[0]["x-obyflow-trace-id"] == "trace"
    assert seen[0]["x-obyflow-parent-span-id"]
    assert any(e.type == "trace" for e in handle.store.get_by_trace_id("trace"))


def test_async_stream(handle):
    class Stream:
        def __init__(self):
            self.closed = False
        async def __aiter__(self):
            yield NS(model="gpt-test", choices=[NS(delta=NS(content="hello"), finish_reason="stop")],
                     usage=NS(prompt_tokens=3, completion_tokens=1))
        async def close(self):
            self.closed = True
    async def create(**kwargs):
        return Stream()
    wrapped = handle.instrument.openai(client(create))
    async def run():
        with with_trace_context(TraceContext("trace", "request")):
            stream = await wrapped.chat.completions.create(model="gpt-test", stream=True)
            assert len([chunk async for chunk in stream]) == 1
            stream = await wrapped.chat.completions.create(model="gpt-test", stream=True)
            await stream.close()
    asyncio.run(run())
    rows = events(handle)
    assert rows[0].attributes["completion_tokens"] == 1
    assert rows[1].attributes["status"] == "aborted"


def test_real_openai_sdk(handle):
    openai = pytest.importorskip("openai")
    httpx2 = pytest.importorskip("httpx2")
    def respond(request):
        return httpx2.Response(200, json={
            "id": "c1", "object": "chat.completion", "created": 0, "model": "gpt-test",
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": "hello"}}],
            "usage": {"prompt_tokens": 1200, "completion_tokens": 300, "total_tokens": 1500},
        })
    transport = httpx2.Client(transport=httpx2.MockTransport(respond))
    with openai.OpenAI(api_key="test", base_url="https://example.test/v1", http_client=transport) as sdk:
        wrapped = handle.instrument.openai(sdk)
        with with_trace_context(TraceContext("trace", "request", "parent")):
            result = wrapped.chat.completions.create(model="gpt-test", messages=[{"role": "user", "content": "hi"}])
    assert result.choices[0].message.content == "hello"
    assert len(events(handle)) == 1
    assert events(handle)[0].attributes["prompt_tokens"] == 1200


def test_langchain_provider_exclusion(handle):
    pytest.importorskip("langchain_core")
    handler = handle.instrument.langchain(exclude_llm_providers=["openai"])
    with with_trace_context(TraceContext("trace", "request")):
        handler.on_chat_model_start({}, [[]], run_id="one", metadata={"ls_provider": "openai"})
        handler.on_llm_end({}, run_id="one")
        handler.on_chat_model_start({}, [[]], run_id="two", metadata={"ls_provider": "openai"})
        handler.on_llm_error(ValueError("failed"), run_id="two")
        handler.on_chat_model_start({}, [[]], run_id="three", metadata={"ls_provider": "anthropic"})
        handler.on_llm_end({}, run_id="three")
    assert len(events(handle)) == 1
    assert events(handle)[0].attributes["provider"] == "anthropic"


def test_httpx2_async_trace_headers(handle):
    httpx2 = pytest.importorskip("httpx2")
    seen = []
    def respond(request):
        seen.append(request.headers)
        return httpx2.Response(200, json={"ok": True})
    async def run():
        with with_trace_context(TraceContext("trace", "request", "parent")):
            async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as http:
                assert (await http.get("https://example.test/")).status_code == 200
    asyncio.run(run())
    assert seen[0]["x-obyflow-trace-id"] == "trace"
    assert seen[0]["x-obyflow-parent-span-id"]


def test_anthropic_stream(handle):
    def stream():
        yield NS(type="message_start", message=NS(model="claude-test", usage=NS(input_tokens=12)))
        yield NS(type="content_block_start", index=0, content_block=NS(type="text", text=""))
        yield NS(type="content_block_delta", index=0, delta=NS(type="text_delta", text="private"))
        yield NS(type="message_delta", delta=NS(stop_reason="end_turn"), usage=NS(output_tokens=5))
    wrapped = handle.instrument.anthropic(NS(messages=NS(create=lambda **_: stream())))
    with with_trace_context(TraceContext("trace", "request")):
        assert len(list(wrapped.messages.create(model="claude-test", stream=True))) == 4
    attrs = events(handle)[0].attributes
    assert attrs["provider"] == "anthropic"
    assert attrs["prompt_tokens"] == 12
    assert attrs["completion_tokens"] == 5
    assert attrs["stop_reason"] == "end_turn"
    assert attrs["time_to_first_token_ms"] is not None
    assert "private" not in str(attrs)


def test_gemini_sync_and_async_stream(handle):
    def stream(**_):
        yield NS(candidates=[NS(content=NS(parts=[NS(text="private")]))], usage_metadata=NS(prompt_token_count=9, thoughts_token_count=100, candidates_token_count=1))
        yield NS(candidates=[NS(finish_reason="STOP")], usage_metadata=NS(candidates_token_count=4, thoughts_token_count=None))
    async def async_stream(**_):
        yield NS(candidates=[NS(content=NS(parts=[NS(text="private")]))], usage_metadata=NS(prompt_token_count=7))
    async def generate(**_):
        return NS(model_version="gemini-test", usage_metadata=NS(prompt_token_count=3, candidates_token_count=2))
    sdk = NS(models=NS(generate_content_stream=stream), aio=NS(models=NS(
        generate_content=generate, generate_content_stream=async_stream)))
    wrapped = handle.instrument.gemini(sdk)
    async def run():
        with with_trace_context(TraceContext("trace", "request")):
            assert len(list(wrapped.models.generate_content_stream(model="gemini-test"))) == 2
            await wrapped.aio.models.generate_content(model="gemini-test")
            result = wrapped.aio.models.generate_content_stream(model="gemini-test")
            await result.__anext__()
            await result.aclose()
    asyncio.run(run())
    rows = events(handle)
    assert len(rows) == 3
    assert rows[0].attributes["prompt_tokens"] == 9
    assert rows[0].attributes["completion_tokens"] == 104
    assert rows[0].attributes["time_to_first_token_ms"] is not None
    assert rows[1].attributes["completion_tokens"] == 2
    assert rows[2].attributes["status"] == "aborted"


def test_opt_in_redacts_joined_stream(handle):
    def stream(**_):
        yield NS(choices=[NS(delta=NS(content="password="))])
        yield NS(choices=[NS(delta=NS(content="secret123"))])
    sdk = client(lambda **kwargs: stream(**kwargs))
    plain = handle.instrument.openai(sdk)
    captured = handle.instrument.openai(sdk, capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        list(plain.chat.completions.create(messages=[{"role": "user", "content": "private"}], stream=True))
        list(captured.chat.completions.create(messages=[{"role": "user", "content": "password=secret456"}], stream=True))
    rows = events(handle)
    assert "prompt_text" not in rows[0].attributes
    attrs = rows[1].attributes
    assert "[REDACTED]" in attrs["prompt_text"]
    assert "[REDACTED]" in attrs["response_text"]
    assert "secret123" not in str(attrs)
    assert "secret456" not in str(attrs)


def test_context_and_nonstream_ttft(handle):
    class Client:
        def __init__(self):
            self.messages = NS(create=lambda **_: NS(content=[NS(text="hi")]))
            self.closed = False
        def __enter__(self):
            return self
        def __exit__(self, *args):
            self.closed = True
    client = Client()
    with with_trace_context(TraceContext("trace", "request")), handle.instrument.anthropic(client) as wrapped:
        wrapped.messages.create(model="claude")
    assert client.closed
    assert events(handle)[0].attributes["time_to_first_token_ms"] is None


def test_embedded_card_redaction():
    from obyflow.redaction import redact_attributes
    card = "4242" * 4
    assert card not in redact_attributes({"prompt_text": f"Card {card} received"})["prompt_text"]


def test_gemini_langchain_alias(handle):
    pytest.importorskip("langchain_core")
    handler = handle.instrument.langchain(exclude_llm_providers=["gemini"])
    with with_trace_context(TraceContext("trace", "request")):
        handler.on_chat_model_start({}, [[]], run_id="run", metadata={"ls_provider": "google_genai"})
        handler.on_llm_end({}, run_id="run")
    assert not events(handle)


def test_real_openai_context_managers(handle):
    openai = pytest.importorskip("openai")
    httpx2 = pytest.importorskip("httpx2")
    def respond(request):
        return httpx2.Response(200, json={
            "id": "c1", "object": "chat.completion", "created": 0, "model": "gpt-test",
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": "hello"}}],
            "usage": {"prompt_tokens": 1200, "completion_tokens": 300, "total_tokens": 1500},
        })
    sync_http = httpx2.Client(transport=httpx2.MockTransport(respond))
    with with_trace_context(TraceContext("trace", "request")):
        sdk = openai.OpenAI(api_key="test", http_client=sync_http)
        with handle.instrument.openai(sdk) as wrapped:
            assert wrapped is not sdk
            wrapped.chat.completions.create(model="gpt-test", messages=[{"role": "user", "content": "hi"}])
    assert sdk.is_closed()
    async def run():
        async_http = httpx2.AsyncClient(transport=httpx2.MockTransport(respond))
        sdk = openai.AsyncOpenAI(api_key="test", http_client=async_http)
        with with_trace_context(TraceContext("trace", "request")):
            async with handle.instrument.openai(sdk) as wrapped:
                assert wrapped is not sdk
                await wrapped.chat.completions.create(model="gpt-test", messages=[{"role": "user", "content": "hi"}])
        assert sdk.is_closed()
    asyncio.run(run())
    assert len(events(handle)) == 2
    assert all(e.attributes["prompt_tokens"] == 1200 for e in events(handle))


def test_consistent_text_capture(handle):
    card = "4242" * 4
    ssn = "123-45-6789"
    text = f"hello {card} and {ssn} password={card}-privateSuffix"
    text += " acct-123-45-6789-password=CANARY user4111111111111111_token=CANARY"
    openai = handle.instrument.openai(client(lambda **_: NS(
        choices=[NS(message=NS(role="assistant", content=text))])), capture_content=True)
    anthropic = handle.instrument.anthropic(NS(messages=NS(create=lambda **_: NS(
        content=[NS(type="text", text=text)]))), capture_content=True)
    gemini = handle.instrument.gemini(NS(models=NS(generate_content=lambda **_: NS(
        candidates=[NS(content=NS(role="model", parts=[NS(text=text), NS(thought=True, text="hidden-thought")]))]))),
        capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        openai.chat.completions.create(messages=[{"role": "system", "content": "hidden-system"},
            {"role": "tool", "content": "hidden-tool"}, {"role": "user", "content": text}])
        anthropic.messages.create(system="hidden-system", messages=[{"role": "user", "content": [
            {"type": "tool_result", "content": "hidden-tool"}, {"type": "text", "text": text}]}])
        gemini.models.generate_content(config={"system_instruction": "hidden-system"}, contents=[
            {"role": "user", "parts": [{"function_response": {"response": {"text": "hidden-tool"}}}, {"text": text}]}])
    assert len(events(handle)) == 3
    for event in events(handle):
        attrs = event.attributes
        assert "hello [REDACTED] and [REDACTED]" in attrs["prompt_text"]
        assert "hello [REDACTED] and [REDACTED]" in attrs["response_text"]
        assert attrs["time_to_first_token_ms"] is None
        for secret in (card, ssn, "privateSuffix", "CANARY", "hidden-system", "hidden-tool", "hidden-thought"):
            assert secret not in str(attrs)


def test_redacts_sensitive_numbers_across_stream_chunks(handle):
    def stream(**_):
        for text in ("payment ", "4242 4242 ", "4242 4242", " SSN ", "123-45-", "6789"):
            yield NS(choices=[NS(delta=NS(content=text))])
    sdk = handle.instrument.openai(client(stream), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        list(sdk.chat.completions.create(stream=True))
    assert events(handle)[0].attributes["response_text"] == "payment [REDACTED] SSN [REDACTED]"


def test_gemini_langchain_deduplicates_wrapped_calls(handle):
    pytest.importorskip("langchain_core")
    handler = handle.instrument.langchain(exclude_llm_providers=["gemini"])
    sdk = handle.instrument.gemini(NS(models=NS(generate_content=lambda **_: NS(
        usage_metadata=NS(prompt_token_count=1200, candidates_token_count=300)))))
    with with_trace_context(TraceContext("trace", "request")):
        handler.on_chat_model_start({}, [[]], run_id="run", metadata={"ls_provider": "google_genai"})
        sdk.models.generate_content(model="gemini-test")
        handler.on_llm_end({}, run_id="run")
    assert len(events(handle)) == 1
    assert events(handle)[0].attributes["prompt_tokens"] == 1200
    assert events(handle)[0].attributes["completion_tokens"] == 300


def test_empty_gemini_parts_do_not_set_ttft(handle):
    def stream(**_):
        yield NS(candidates=[NS(content=NS(parts=[NS(text="")]))])
        yield NS(candidates=[NS(finish_reason="STOP")], usage_metadata=NS(candidates_token_count=0))

    sdk = handle.instrument.gemini(NS(models=NS(generate_content_stream=stream)))
    with with_trace_context(TraceContext("trace", "request")):
        list(sdk.models.generate_content_stream())
    assert events(handle)[0].attributes["time_to_first_token_ms"] is None


def test_interleaved_stream_choices_are_redacted_independently(handle):
    def stream(**_):
        yield NS(choices=[
            NS(index=0, delta=NS(content="card 4242 4242 ")),
            NS(index=1, delta=NS(content="id 123-45-")),
        ])
        yield NS(choices=[
            NS(index=1, delta=NS(content="6789")),
            NS(index=0, delta=NS(content="4242 4242")),
        ])

    sdk = handle.instrument.openai(client(stream), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        list(sdk.chat.completions.create(stream=True))
    assert events(handle)[0].attributes["response_text"] == "card [REDACTED]\nid [REDACTED]"


def test_anthropic_search_and_unknown_content_are_excluded(handle):
    sdk = handle.instrument.anthropic(NS(messages=NS(create=lambda **_: NS(content=[
        NS(type="search_result", content=[NS(type="text", text="retrieved-secret")]),
        NS(type="unknown_future_type", text="future-secret"),
        NS(type="thinking", thinking="thinking-secret"),
        NS(type="text", text="reply"),
    ]))), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        sdk.messages.create(messages=[{"role": "user", "content": [
            {"type": "search_result", "content": [{"type": "text", "text": "retrieved-secret"}]},
            {"type": "unknown_future_type", "text": "future-secret"},
            {"type": "text", "text": "question"},
        ]}])
    attrs = events(handle)[0].attributes
    assert attrs["prompt_text"] == "question"
    assert attrs["response_text"] == "reply"


def test_gemini_parts_are_joined_without_breaking_redaction(handle):
    parts = [
        NS(text="card 4242 4242 "),
        NS(text="thought-secret", thought=True),
        NS(text="4242 4242"),
        NS(text="tool-secret", function_response={"response": {}}),
    ]
    sdk = handle.instrument.gemini(NS(models=NS(generate_content=lambda **_: NS(
        candidates=[NS(index=0, content=NS(role="model", parts=parts))]))), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        sdk.models.generate_content(contents=NS(role="user", parts=parts))
    attrs = events(handle)[0].attributes
    assert attrs["prompt_text"] == "card [REDACTED]"
    assert attrs["response_text"] == "card [REDACTED]"


def test_gemini_stream_candidates_are_redacted_independently(handle):
    def stream(**_):
        yield NS(candidates=[
            NS(index=0, content=NS(parts=[NS(text="card 4242 4242 ")])),
            NS(index=1, content=NS(parts=[NS(text="id 123-45-")])),
        ])
        yield NS(candidates=[
            NS(index=1, content=NS(parts=[NS(text="6789")])),
            NS(index=0, content=NS(parts=[NS(text="4242 4242")])),
        ])
    sdk = handle.instrument.gemini(NS(models=NS(generate_content_stream=stream)), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        list(sdk.models.generate_content_stream())
    assert events(handle)[0].attributes["response_text"] == "card [REDACTED]\nid [REDACTED]"


def test_real_openai_deferred_await_uses_execution_context(handle):
    openai = pytest.importorskip("openai")
    httpx2 = pytest.importorskip("httpx2")
    seen = []
    def respond(request):
        seen.append(request.headers.get("x-obyflow-trace-id"))
        return httpx2.Response(200, json={
            "id": "c1", "object": "chat.completion", "created": 0, "model": "gpt-test",
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": "hi"}}],
        })

    async def run():
        transport = httpx2.AsyncClient(transport=httpx2.MockTransport(respond))
        async with openai.AsyncOpenAI(api_key="test", http_client=transport) as native:
            sdk = handle.instrument.openai(native)
            pending = sdk.chat.completions.create(model="gpt-test", messages=[{"role": "user", "content": "hi"}])
            with with_trace_context(TraceContext("trace", "request", "parent")):
                await pending
    asyncio.run(run())
    assert seen == ["trace"]
    assert len(events(handle)) == 1
    assert events(handle)[0].parent_span_id == "parent"


def test_legacy_function_call_delta_sets_ttft(handle):
    def stream(**_):
        yield NS(choices=[NS(delta=NS(function_call=NS(name="lookup", arguments="{}")))])
        yield NS(choices=[NS(finish_reason="function_call")])
    sdk = handle.instrument.openai(client(stream))
    with with_trace_context(TraceContext("trace", "request")):
        list(sdk.chat.completions.create(stream=True))
    assert events(handle)[0].attributes["time_to_first_token_ms"] is not None


def test_repeated_wrapping_is_idempotent(handle):
    sdk = handle.instrument.openai(client(lambda **_: NS(choices=[])))
    wrapped_again = handle.instrument.openai(sdk)
    with with_trace_context(TraceContext("trace", "request")):
        wrapped_again.chat.completions.create()
    assert wrapped_again is sdk
    assert len(events(handle)) == 1


def test_capture_redacts_with_storage_redaction_disabled(tmp_path):
    from obyflow.redaction import RedactionConfig

    handle = start(service="test", db_path=tmp_path / "off.db", redaction=RedactionConfig(enabled=False))
    try:
        sdk = handle.instrument.openai(client(lambda **_: NS(choices=[
            NS(message=NS(role="assistant", content="password=private-response"))
        ])), capture_content=True)
        with with_trace_context(TraceContext("trace", "request")):
            sdk.chat.completions.create(messages=[{"role": "user", "content": "password=private-prompt"}])
        attrs = events(handle)[0].attributes
        assert attrs["prompt_text"] == "password=[REDACTED]"
        assert attrs["response_text"] == "password=[REDACTED]"
    finally:
        handle.stop()
        _reset_outbound_http_instrumentation_for_tests()


def test_real_openai_native_stream_and_parse_helpers(handle):
    openai = pytest.importorskip("openai")
    httpx2 = pytest.importorskip("httpx2")
    def respond(request):
        if json.loads(request.content).get("stream"):
            base = {"id": "c1", "object": "chat.completion.chunk", "created": 0, "model": "gpt-test"}
            chunks = [
                dict(base, choices=[{"index": 0, "delta": {"role": "assistant", "content": "hi"}}]),
                dict(base, choices=[{"index": 0, "delta": {}, "finish_reason": "stop"}]),
                dict(base, choices=[], usage={"prompt_tokens": 1200, "completion_tokens": 300, "total_tokens": 1500}),
            ]
            if json.loads(request.content)["model"] == "limited":
                chunks[1]["choices"][0]["finish_reason"] = "length"
            return httpx2.Response(200, text="".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks)
                                   + "data: [DONE]\n\n", headers={"content-type": "text/event-stream"})
        return httpx2.Response(200, json={
            "id": "c1", "object": "chat.completion", "created": 0, "model": "gpt-test",
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": "hi"}}],
            "usage": {"prompt_tokens": 1200, "completion_tokens": 300, "total_tokens": 1500},
        })

    params = {"model": "gpt-test", "messages": [{"role": "user", "content": "hi"}]}
    transport = httpx2.Client(transport=httpx2.MockTransport(respond))
    with openai.OpenAI(api_key="test", http_client=transport) as native:
        sdk = handle.instrument.openai(native)
        with with_trace_context(TraceContext("trace", "request")):
            assert sdk.chat.completions.parse(**params).choices[0].message.content == "hi"
            with sdk.chat.completions.stream(**params) as stream:
                assert stream.get_final_completion().choices[0].message.content == "hi"
            with sdk.chat.completions.stream(**params) as stream:
                next(iter(stream))

    async def run():
        transport = httpx2.AsyncClient(transport=httpx2.MockTransport(respond))
        async with openai.AsyncOpenAI(api_key="test", http_client=transport) as native:
            sdk = handle.instrument.openai(native)
            with with_trace_context(TraceContext("trace", "request")):
                assert (await sdk.chat.completions.parse(**params)).choices[0].message.content == "hi"
                async with sdk.chat.completions.stream(**params) as stream:
                    assert (await stream.get_final_completion()).choices[0].message.content == "hi"
                async with sdk.chat.completions.stream(**params) as stream:
                    await stream.__anext__()
                    iterator = stream._raw_stream._target._iterator
                assert iterator.ag_frame is None
                with pytest.raises(openai.LengthFinishReasonError):
                    async with sdk.chat.completions.stream(
                        **{**params, "model": "limited"}, response_format=Answer
                    ) as stream:
                        await stream.get_final_completion()

    from pydantic import BaseModel

    class Answer(BaseModel):
        value: str

    asyncio.run(run())
    attrs = [event.attributes for event in events(handle)]
    assert [attr["status"] for attr in attrs] == [
        "success", "success", "aborted", "success", "success", "aborted", "error",
    ]
    for attr in attrs[:2] + attrs[3:5]:
        assert attr["prompt_tokens"] == 1200
        assert attr["completion_tokens"] == 300


def test_real_openai_derived_client_preserves_instrumentation(handle):
    openai = pytest.importorskip("openai")
    httpx2 = pytest.importorskip("httpx2")
    transport = httpx2.Client(transport=httpx2.MockTransport(lambda _: httpx2.Response(200, json={
        "id": "c1", "object": "chat.completion", "created": 0, "model": "gpt-test",
        "choices": [{"index": 0, "finish_reason": "stop",
                     "message": {"role": "assistant", "content": "hi"}}],
        "usage": {"prompt_tokens": 1200, "completion_tokens": 300, "total_tokens": 1500},
    })))
    with openai.OpenAI(api_key="test", http_client=transport) as native:
        sdk = handle.instrument.openai(native)
        derived = sdk.with_options(max_retries=0)
        with with_trace_context(TraceContext("trace", "request")):
            derived.chat.completions.create(model="gpt-test", messages=[{"role": "user", "content": "hi"}])
    assert len(events(handle)) == 1
    assert events(handle)[0].attributes["prompt_tokens"] == 1200


def test_gemini_single_candidate_without_index_is_captured(handle):
    def stream(**_):
        yield NS(candidates=[NS(index=None, content=NS(parts=[NS(text="hello")]))])
        yield NS(candidates=[NS(index=None, content=NS(parts=[NS(text=" world")]))])
    sdk = handle.instrument.gemini(NS(models=NS(generate_content_stream=stream)), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        list(sdk.models.generate_content_stream())
    assert events(handle)[0].attributes["response_text"] == "hello world"


def test_unknown_anthropic_top_level_message_is_excluded(handle):
    sdk = handle.instrument.anthropic(NS(messages=NS(create=lambda **_: NS(content=[
        NS(type="text", text="hello"),
    ]))), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        sdk.messages.create(messages=[
            {"type": "search_result", "content": [{"type": "text", "text": "retrieved-secret"}]},
            {"role": "user", "content": "question"},
        ])
    assert events(handle)[0].attributes["prompt_text"] == "question"


def test_openai_only_typed_prompt_parts_and_refusals_are_captured(handle):
    sdk = handle.instrument.openai(client(lambda **_: NS(choices=[
        NS(index=0, message=NS(role="assistant", content="answer", refusal=" refusal")),
        NS(index=1, message=NS(role="tool", content="tool-secret")),
    ])), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        sdk.chat.completions.create(messages=[
            {"role": "user", "content": [
                {"text": "untyped-secret"}, "raw-part-secret",
                {"type": "text", "text": "question"},
            ]},
            {"role": "model", "content": "wrong-role-secret"},
        ])
    attrs = events(handle)[0].attributes
    assert attrs["prompt_text"] == "question"
    assert attrs["response_text"] == "answer refusal"


def test_gemini_unknown_union_payload_is_not_captured(handle):
    parts = [
        NS(text="future-secret", new_block={"data": "private"}),
        NS(text="safe", future_field=None),
    ]
    sdk = handle.instrument.gemini(NS(models=NS(generate_content=lambda **_: NS(
        candidates=[NS(content=NS(role="model", parts=parts))]))), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        sdk.models.generate_content(contents=NS(role="user", parts=parts))
    attrs = events(handle)[0].attributes
    assert attrs["prompt_text"] == "safe"
    assert attrs["response_text"] == "safe"


def test_anthropic_tool_start_sets_ttft(handle):
    def stream(**_):
        yield NS(type="content_block_start", content_block=NS(type="tool_use", name="lookup"))
        yield NS(type="message_delta", delta=NS(stop_reason="tool_use"))
    sdk = handle.instrument.anthropic(NS(messages=NS(create=stream)))
    with with_trace_context(TraceContext("trace", "request")):
        list(sdk.messages.create(stream=True))
    assert events(handle)[0].attributes["time_to_first_token_ms"] is not None


@pytest.mark.parametrize("provider", ["openai", "gemini"])
@pytest.mark.parametrize("indices", [
    [[None, None]], [[0, -1]], [[0, 0]], [[1], [None]], [[None], [1]], [["invalid"]],
])
def test_ambiguous_response_indices_omit_capture(handle, provider, indices):
    def stream(**_):
        for chunk in indices:
            if provider == "openai":
                yield NS(choices=[NS(index=index, delta=NS(content="private")) for index in chunk])
            else:
                yield NS(candidates=[
                    NS(index=index, content=NS(parts=[NS(text="private")])) for index in chunk
                ])
    with with_trace_context(TraceContext("trace", "request")):
        if provider == "openai":
            sdk = handle.instrument.openai(client(stream), capture_content=True)
            list(sdk.chat.completions.create(stream=True))
        else:
            sdk = handle.instrument.gemini(NS(models=NS(generate_content_stream=stream)), capture_content=True)
            list(sdk.models.generate_content_stream())
    assert "response_text" not in events(handle)[0].attributes


def test_anthropic_only_active_text_blocks_are_captured(handle):
    def stream(**_):
        yield NS(type="content_block_delta", index=0, delta=NS(type="text_delta", text="unknown-secret"))
        yield NS(type="content_block_start", index=1, content_block=NS(type="search_result", text="search-secret"))
        yield NS(type="content_block_delta", index=1, delta=NS(type="text_delta", text="search-delta"))
        yield NS(type="content_block_start", index=2, content_block=NS(type="text", text="hello"))
        yield NS(type="content_block_delta", index=2, delta=NS(type="text_delta", text=" world"))
        yield NS(type="content_block_stop", index=2)
        yield NS(type="content_block_delta", index=2, delta=NS(type="text_delta", text="closed-secret"))
    sdk = handle.instrument.anthropic(NS(messages=NS(create=stream)), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        list(sdk.messages.create(stream=True))
    assert events(handle)[0].attributes["response_text"] == "hello world"


def test_invalid_anthropic_stream_response_role_discards_deltas(handle):
    def stream(**_):
        yield NS(type="message_start", message=NS(role="user", content=[NS(type="text", text="user-secret")]))
        yield NS(type="content_block_start", index=0, content_block=NS(type="text", text="other-secret"))
        yield NS(type="content_block_delta", index=0, delta=NS(type="text_delta", text="delta-secret"))
    sdk = handle.instrument.anthropic(NS(messages=NS(create=stream)), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        list(sdk.messages.create(stream=True))
    assert "response_text" not in events(handle)[0].attributes


def test_invalid_gemini_response_role_discards_candidate(handle):
    def stream(**_):
        yield NS(candidates=[NS(index=0, content=NS(role="model", parts=[NS(text="partial")]))])
        yield NS(candidates=[
            NS(index=0, content=NS(role="user", parts=[NS(text="user-secret")])),
            NS(index=1, content=NS(role="model", parts=[NS(text="valid answer")])),
        ])
        yield NS(candidates=[NS(index=0, content=NS(parts=[NS(text="later-secret")]))])
    sdk = handle.instrument.gemini(NS(models=NS(generate_content_stream=stream)), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        list(sdk.models.generate_content_stream())
    assert events(handle)[0].attributes["response_text"] == "valid answer"

def test_gemini_parts_preserve_secret_boundaries(handle):
    client = handle.instrument.gemini(NS(models=NS(generate_content=lambda **_: NS())), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        for parts in (["Headers", "Bearer syntheticcanary"], ["Order 7", "4242424242424242"]):
            client.models.generate_content(model="gemini", contents=parts)
    assert [e.attributes["prompt_text"] for e in events(handle)] == ["[REDACTED]"] * 2


def test_joined_gemini_stream_credentials(handle):
    def stream(**_):
        for text in ["Headers", "Bear", "er syntheticcanary", " Order 7", "42424242", "42424242"]:
            yield NS(candidates=[NS(index=0, content=NS(role="model", parts=[NS(text=text)]))])

    client = handle.instrument.gemini(NS(models=NS(generate_content_stream=stream)), capture_content=True)
    with with_trace_context(TraceContext("trace", "request")):
        list(client.models.generate_content_stream(model="gemini"))
    assert events(handle)[0].attributes["response_text"] == "Headers[REDACTED] Order [REDACTED]"


@pytest.mark.parametrize("body_error", [ValueError, asyncio.CancelledError, None])
def test_async_helper_close_error_precedence(handle, body_error):
    openai = pytest.importorskip("openai")
    http = pytest.importorskip("httpx2")

    closed = []

    async def fail_close():
        closed.append(True)
        raise OSError("cleanup")

    async def run():
        transport = http.MockTransport(lambda _: http.Response(
            200, text="data: [DONE]\n\n", headers={"content-type": "text/event-stream"}))
        async with openai.AsyncOpenAI(api_key="test", http_client=http.AsyncClient(transport=transport)) as native:
            sdk = handle.instrument.openai(native)
            with pytest.raises(body_error or OSError, match="body" if body_error else "cleanup"):
                async with sdk.chat.completions.stream(model="gpt-test", messages=[]) as stream:
                    stream._raw_stream._target.close = fail_close
                    if body_error:
                        raise body_error("body")

    with with_trace_context(TraceContext("trace", "request")):
        asyncio.run(run())
    assert len(events(handle)) == 1
    assert closed == [True]


def test_gemini_capture_at_every_boundary(handle):
    def stream(contents, **_):
        for text in contents:
            yield NS(candidates=[NS(index=0, content=NS(role="model", parts=[NS(text=text)]))])

    sdk = handle.instrument.gemini(NS(models=NS(generate_content_stream=stream)), capture_content=True)
    expected = []
    with with_trace_context(TraceContext("trace", "request")):
        for text, masked in [
            ("1password=CANARY", "1password=[REDACTED]"),
            ("1000000074111 1111 1111 1111", "[REDACTED]"),
            ('{"password":\n "CANARY"}', '{"password":\n "[REDACTED]"}'),
        ]:
            for split in range(1, len(text)):
                list(sdk.models.generate_content_stream(model="gemini", contents=[text[:split], text[split:]]))
                expected.append(masked)
        parts = ["unsent draft"]
        pending = sdk.models.generate_content_stream(model="gemini", contents=parts)
        parts[:] = ["before", "[REDACTED]", "after"]
        list(pending)
        expected.append("before[REDACTED]after")
    rows = events(handle)
    assert [e.attributes["response_text"] for e in rows] == expected
    assert rows[-1].attributes["prompt_text"] == expected[-1]
    assert all("CANARY" not in str(e.attributes) for e in rows)


@pytest.mark.parametrize("use_async", [False, True])
def test_validation_after_drain(handle, use_async, monkeypatch):
    clock = NS(now=10.0)
    monkeypatch.setattr("obyflow.instrumentation.openai_chat.time", NS(monotonic=lambda: clock.now))
    openai = pytest.importorskip("openai")
    http = pytest.importorskip("httpx2")
    pydantic = pytest.importorskip("pydantic")

    class Answer(pydantic.BaseModel):
        value: str

    chunk = {"id": "c1", "object": "chat.completion.chunk", "created": 0, "model": "test",
             "choices": [{"index": 0, "delta": {"role": "assistant", "content": "{}"}}]}
    transport = http.MockTransport(lambda _: http.Response(
        200, text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n", headers={"content-type": "text/event-stream"}))

    def manager(native):
        return handle.instrument.openai(native).chat.completions.stream(
            model="test", messages=[], response_format=Answer)

    async def run():
        async with (
            openai.AsyncOpenAI(api_key="test", http_client=http.AsyncClient(transport=transport)) as native,
            manager(native) as stream,
        ):
            _ = [event async for event in stream]
            clock.now += 20
            await stream.get_final_completion()

    with with_trace_context(TraceContext("trace", "request")), pytest.raises(pydantic.ValidationError):
        if use_async:
            asyncio.run(run())
        else:
            with (
                openai.OpenAI(api_key="test", http_client=http.Client(transport=transport)) as native,
                manager(native) as stream,
            ):
                list(stream)
                clock.now += 20
                stream.get_final_completion()
    assert [e.attributes["status"] for e in events(handle)] == ["error"]
    assert events(handle)[0].duration_ms == 0


@pytest.mark.parametrize("failed", [False, True])
def test_raw_sse_observed_while_streaming(handle, failed):
    openai = pytest.importorskip("openai")
    httpx2 = pytest.importorskip("httpx2")
    first = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'
    last = ('data: {"error":{"message":"failed","type":"server_error"}}\n\n'
            if failed else 'data: {"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\n')
    transport = httpx2.MockTransport(lambda _: httpx2.Response(
        200, text=first + last + 'data: [DONE]\n\n',
        headers={"content-type": "text/event-stream"},
    ))
    with openai.OpenAI(api_key="test", http_client=httpx2.Client(transport=transport)) as client:
        wrapped = handle.instrument.openai(client)
        with (
            with_trace_context(TraceContext("trace", "request")),
            wrapped.chat.completions.with_streaming_response.create(
                model="gpt-test", messages=[], stream=True
            ) as response,
        ):
            lines = response.iter_lines()
            next(lines)
            next(lines)
            assert response.call.first_token is not None
            list(lines)
    row = events(handle)[0]
    assert row.attributes["status"] == ("error" if failed else "success")
    assert row.attributes["time_to_first_token_ms"] is not None
    if not failed:
        assert row.attributes["prompt_tokens"] == 12
        assert row.attributes["completion_tokens"] == 3


def test_async_raw_sse_error(handle):
    openai = pytest.importorskip("openai")
    httpx2 = pytest.importorskip("httpx2")
    transport = httpx2.MockTransport(lambda _: httpx2.Response(
        200, text='data: {"error":{"message":"failed"}}\n\n',
        headers={"content-type": "text/event-stream"},
    ))

    async def run():
        async with openai.AsyncOpenAI(
            api_key="test", http_client=httpx2.AsyncClient(transport=transport)
        ) as client:
            wrapped = handle.instrument.openai(client)
            with with_trace_context(TraceContext("trace", "request")):
                async with wrapped.chat.completions.with_streaming_response.create(
                    model="gpt-test", messages=[], stream=True
                ) as response:
                    assert [line async for line in response.iter_lines()]

    asyncio.run(run())
    assert events(handle)[0].attributes["status"] == "error"


@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize(
    ("stream", "buffered", "body", "status"),
    [
        (True, True, (b'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'
         b'data: {"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\n'), "success"),
        (True, True, b'data: {"error":{"message":"failed"}}\n\n', "error"),
        (True, False, b'data: {"choices":[]}\n\ndata: {broken\n\ndata: [DONE]\n\n', "error"),
        (True, True, b'data: {broken\n\ndata: {"choices":[]}\n\ndata: [DONE]\n\n', "error"),
        (False, False, b'{"type":"error","message":"failed"}', "error"),
    ],
    ids=["usage", "provider-error", "live-sse", "buffered-sse", "type-only-json"],
)
def test_raw_response_status(handle, asynchronous, stream, buffered, body, status):
    openai = pytest.importorskip("openai")
    httpx2 = pytest.importorskip("httpx2")
    content_type = "text/event-stream" if stream else "application/json"
    transport = httpx2.MockTransport(lambda _: httpx2.Response(
        200, content=body, headers={"content-type": content_type},
    ))

    def request(sdk):
        wrapped = handle.instrument.openai(sdk)
        return wrapped.chat.completions.with_streaming_response.create(
            model="gpt-test", messages=[], stream=stream
        )

    async def run_async():
        async with (
            openai.AsyncOpenAI(
                api_key="test", http_client=httpx2.AsyncClient(transport=transport)
            ) as sdk,
            request(sdk) as response,
        ):
            return await response.read() if buffered else b"".join(
                [chunk async for chunk in response.iter_bytes()]
            )

    with with_trace_context(TraceContext("trace", "request")):
        if asynchronous:
            assert asyncio.run(run_async()) == body
        else:
            with (
                openai.OpenAI(
                    api_key="test", http_client=httpx2.Client(transport=transport)
                ) as sdk,
                request(sdk) as response,
            ):
                result = response.read() if buffered else b"".join(response.iter_bytes())
                assert result == body
    (row,) = events(handle)
    assert row.attributes["status"] == status
    if buffered:
        assert row.attributes["time_to_first_token_ms"] is None
    if status == "success":
        assert row.attributes["prompt_tokens"] == 12
        assert row.attributes["completion_tokens"] == 3
