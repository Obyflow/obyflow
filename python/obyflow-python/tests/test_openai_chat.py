import asyncio
from types import SimpleNamespace as NS

import pytest

from obyflow import TraceContext, start, with_trace_context
from obyflow.instrumentation.outbound_http import _reset_outbound_http_instrumentation_for_tests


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
    with with_trace_context(TraceContext("trace", "request", "parent")):
        with httpx2.Client(transport=httpx2.MockTransport(respond)) as http:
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
        yield NS(type="content_block_delta", delta=NS(text="private"))
        yield NS(type="message_delta", delta=NS(stop_reason="end_turn"), usage=NS(output_tokens=5))
    wrapped = handle.instrument.anthropic(NS(messages=NS(create=lambda **_: stream())))
    with with_trace_context(TraceContext("trace", "request")):
        assert len(list(wrapped.messages.create(model="claude-test", stream=True))) == 3
    attrs = events(handle)[0].attributes
    assert attrs["provider"] == "anthropic"
    assert attrs["prompt_tokens"] == 12
    assert attrs["completion_tokens"] == 5
    assert attrs["stop_reason"] == "end_turn"
    assert attrs["time_to_first_token_ms"] is not None
    assert "private" not in str(attrs)


def test_gemini_sync_and_async_stream(handle):
    def stream(**_):
        yield NS(candidates=[NS(content=NS(text="private"))], usage_metadata=NS(prompt_token_count=9))
        yield NS(candidates=[NS(finish_reason="STOP")], usage_metadata=NS(candidates_token_count=4))
    async def async_stream(**_):
        yield NS(candidates=[NS(content=NS(text="private"))], usage_metadata=NS(prompt_token_count=7))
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
    assert rows[0].attributes["completion_tokens"] == 4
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
        list(plain.chat.completions.create(messages=[{"content": "private"}], stream=True))
        list(captured.chat.completions.create(messages=[{"content": "password=secret456"}], stream=True))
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
    with with_trace_context(TraceContext("trace", "request")):
        with handle.instrument.anthropic(client) as wrapped:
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
