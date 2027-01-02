from __future__ import annotations

import sys

import pytest

from obyflow.client import SqliteStore
from obyflow.context import TraceContext, reset_trace_context, set_trace_context
from obyflow.instrumentation.langchain import (
    FrameworkInstrumentationContext,
    ObyflowLangChainCallbackHandler,
    create_langchain_callback_handler,
)


def _traced(store: SqliteStore, trace_id: str, request_id: str):

    return set_trace_context(TraceContext(trace_id=trace_id, request_id=request_id))


def test_chain_lifecycle_emits_event_with_duration_and_linkage(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-1", "req-1")
    try:
        handler.on_chain_start(
            {"name": "RetrievalQAChain"}, {"question": "hi"}, run_id="run-1"
        )
        handler.on_chain_end({"answer": "hello"}, run_id="run-1")
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-1")
    assert len(rows) == 1
    assert rows[0].type == "chain"
    assert rows[0].attributes["chain_name"] == "RetrievalQAChain"
    assert rows[0].attributes["framework"] == "langchain"
    assert rows[0].attributes["graph_node"] is None
    assert rows[0].attributes["status"] == "success"
    assert rows[0].attributes["run_id"] == "run-1"
    assert rows[0].duration_ms is not None
    assert rows[0].severity is None


def test_chain_error_sets_error_status_and_severity(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-2", "req-2")
    try:
        handler.on_chain_start(
            {"name": "AgentExecutor"}, {}, run_id="run-2", parent_run_id="parent-1"
        )
        handler.on_chain_error(
            RuntimeError("tool timed out"), run_id="run-2", parent_run_id="parent-1"
        )
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-2")
    assert len(rows) == 1
    assert rows[0].attributes["status"] == "error"
    assert "tool timed out" in rows[0].attributes["output_preview"]
    assert rows[0].attributes["parent_run_id"] == "parent-1"
    assert rows[0].severity == "error"


def test_langgraph_chain_nodes_are_kept_per_run_on_success_and_error(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-graph", "req-graph")
    try:
        handler.on_chain_start(
            {"name": "Runnable"},
            {},
            run_id="search",
            parent_run_id="root",
            metadata={"langgraph_node": "search"},
        )
        handler.on_chain_start(
            {"name": "Runnable"},
            {},
            run_id="answer",
            parent_run_id="root",
            metadata={"langgraph_node": "answer"},
        )
        handler.on_chain_end({}, run_id="answer")
        handler.on_chain_error(RuntimeError("search failed"), run_id="search")
    finally:
        reset_trace_context(token)

    by_run = {
        row.attributes["run_id"]: row.attributes
        for row in store.get_by_trace_id("trace-graph")
    }
    for run_id, status in [("answer", "success"), ("search", "error")]:
        assert by_run[run_id]["framework"] == "langgraph"
        assert by_run[run_id]["graph_node"] == run_id
        assert by_run[run_id]["parent_run_id"] == "root"
        assert by_run[run_id]["status"] == status


@pytest.mark.parametrize("node", [None, "", 42, {"name": "search"}])
def test_invalid_graph_node_metadata_keeps_langchain_default(tmp_path, node):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)
    token = _traced(store, "trace-invalid", "req-invalid")
    try:
        handler.on_chain_start(
            {"name": "Runnable"}, {}, run_id="run", metadata={"langgraph_node": node}
        )
        handler.on_chain_end({}, run_id="run")
    finally:
        reset_trace_context(token)

    event = store.get_by_trace_id("trace-invalid")[0]
    assert event.attributes["framework"] == "langchain"
    assert event.attributes["graph_node"] is None


def test_graph_node_is_recorded_with_an_explicit_framework_override(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx, framework="langchain")
    token = _traced(store, "trace-explicit", "req-explicit")
    try:
        handler.on_chain_start(
            {"name": "Runnable"},
            {},
            run_id="run",
            metadata={"langgraph_node": "answer"},
        )
        handler.on_chain_end({}, run_id="run")
    finally:
        reset_trace_context(token)

    event = store.get_by_trace_id("trace-explicit")[0]
    assert event.attributes["framework"] == "langchain"
    assert event.attributes["graph_node"] == "answer"


def test_langgraph_retriever_chain_events_record_the_node(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)
    token = _traced(store, "trace-retriever", "req-retriever")
    try:
        handler.on_retriever_start(
            {"name": "Retriever"},
            "question",
            run_id="success",
            metadata={"langgraph_node": "search"},
        )
        handler.on_retriever_start(
            {"name": "Retriever"},
            "question",
            run_id="error",
            metadata={"langgraph_node": "fallback"},
        )
        handler.on_retriever_end([], run_id="success")
        handler.on_retriever_error(RuntimeError("missing documents"), run_id="error")
    finally:
        reset_trace_context(token)

    by_run = {
        row.attributes["run_id"]: row.attributes
        for row in store.get_by_trace_id("trace-retriever")
    }
    assert by_run["success"]["framework"] == "langgraph"
    assert by_run["success"]["graph_node"] == "search"
    assert by_run["success"]["status"] == "success"
    assert by_run["error"]["framework"] == "langgraph"
    assert by_run["error"]["graph_node"] == "fallback"
    assert by_run["error"]["status"] == "error"


def test_chain_end_for_untracked_run_id_still_emits_event(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-3", "req-3")
    try:
        handler.on_chain_end({"ok": True}, run_id="orphan-run")
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-3")
    assert len(rows) == 1
    assert rows[0].attributes["run_id"] == "orphan-run"
    assert rows[0].attributes["chain_name"] is None
    assert rows[0].duration_ms is None


def test_standalone_steps_share_a_trace_and_separate_runs_do_not(
    tmp_path, monkeypatch
):
    store = SqliteStore(tmp_path / "obyflow.db")
    events = []
    monkeypatch.setattr(store, "insert", events.append)
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    for run in ("a", "b"):
        handler.on_chain_start({"name": "Agent"}, {}, run_id=run)
        handler.on_tool_start(
            {"name": "search"}, "{}", run_id=f"{run}-tool", parent_run_id=run
        )
        handler.on_retriever_start(
            {"name": "Docs"}, "q", run_id=f"{run}-docs", parent_run_id=f"{run}-tool"
        )
        handler.on_llm_start(
            {"id": ["openai", "OpenAI"]}, ["hi"], run_id=f"{run}-llm", parent_run_id=run
        )
    for run in ("a", "b"):
        handler.on_retriever_end([], run_id=f"{run}-docs", parent_run_id=f"{run}-tool")
        handler.on_tool_error(
            RuntimeError("timeout"), run_id=f"{run}-tool", parent_run_id=run
        )
        # A step can end after the run that started it.
        handler.on_chain_end({}, run_id=run)
        handler.on_llm_end({}, run_id=f"{run}-llm", parent_run_id=run)

    traces = [
        event["trace_id"] if isinstance(event, dict) else event.trace_id
        for event in events
    ]
    assert len(traces) == 8
    assert len(set(traces[:4])) == 1
    assert len(set(traces[4:])) == 1
    assert traces[0] != traces[4]


def test_a_run_keeps_its_trace_when_the_context_is_gone_at_the_end(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-gone", "req-gone")
    try:
        handler.on_chain_start({"name": "Agent"}, {}, run_id="run")
    finally:
        reset_trace_context(token)
    handler.on_tool_start({"name": "search"}, "{}", run_id="tool", parent_run_id="run")
    handler.on_tool_end("ok", run_id="tool", parent_run_id="run")
    handler.on_chain_end({}, run_id="run")

    assert len(store.get_by_trace_id("trace-gone")) == 2


def test_the_active_trace_is_preferred_over_the_trace_of_the_run(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    handler.on_chain_start({"name": "Agent"}, {}, run_id="run")
    token = _traced(store, "trace-active", "req-active")
    try:
        handler.on_tool_start(
            {"name": "search"}, "{}", run_id="tool", parent_run_id="run"
        )
        handler.on_tool_end("ok", run_id="tool", parent_run_id="run")
        handler.on_chain_end({}, run_id="run")
    finally:
        reset_trace_context(token)

    assert len(store.get_by_trace_id("trace-active")) == 2


def test_tool_call_success_and_failure(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-4", "req-4")
    try:
        handler.on_tool_start(
            {"name": "search_orders"}, '{"orderId":"1"}', run_id="tool-1"
        )
        handler.on_tool_end("order not found", run_id="tool-1")

        handler.on_tool_start({"name": "search_orders"}, "{}", run_id="tool-2")
        handler.on_tool_error(RuntimeError("timed out after 30s"), run_id="tool-2")
    finally:
        reset_trace_context(token)

    rows = {r.attributes["run_id"]: r for r in store.get_by_trace_id("trace-4")}
    assert rows["tool-1"].type == "tool_call"
    assert rows["tool-1"].attributes["status"] == "success"
    assert rows["tool-1"].attributes["result_preview"] == "order not found"

    assert rows["tool-2"].attributes["status"] == "error"
    assert "timed out after 30s" in rows["tool-2"].attributes["result_preview"]
    assert rows["tool-2"].severity == "error"


def test_retriever_maps_onto_chain_event_with_result_count(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-5", "req-5")
    try:
        handler.on_retriever_start(
            {"name": "VectorStoreRetriever"}, "why did checkout fail?", run_id="ret-1"
        )
        handler.on_retriever_end(
            [{"page_content": "a"}, {"page_content": "b"}], run_id="ret-1"
        )
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-5")
    assert len(rows) == 1
    assert rows[0].type == "chain"
    assert rows[0].attributes["chain_name"] == "retriever:VectorStoreRetriever"
    assert '"result_count": 2' in rows[0].attributes["output_preview"]


def test_retriever_error_maps_onto_error_chain_event(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-6", "req-6")
    try:
        handler.on_retriever_start(
            {"name": "VectorStoreRetriever"}, "q", run_id="ret-2"
        )
        handler.on_retriever_error(RuntimeError("index unreachable"), run_id="ret-2")
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-6")
    assert rows[0].attributes["status"] == "error"
    assert rows[0].severity == "error"


def test_llm_call_captures_model_provider_and_token_usage(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-7", "req-7")
    try:
        handler.on_llm_start(
            {"id": ["langchain", "llms", "openai", "OpenAI"]},
            ["Summarize this."],
            run_id="llm-1",
            invocation_params={"model": "gpt-4o-mini"},
        )
        handler.on_llm_end(
            {
                "generations": [[{"generation_info": {"finish_reason": "stop"}}]],
                "llm_output": {
                    "token_usage": {"prompt_tokens": 42, "completion_tokens": 8}
                },
            },
            run_id="llm-1",
        )
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-7")
    assert len(rows) == 1
    assert rows[0].type == "llm_call"
    assert rows[0].attributes["model"] == "gpt-4o-mini"
    assert rows[0].attributes["provider"] == "openai"
    assert rows[0].attributes["prompt_tokens"] == 42
    assert rows[0].attributes["completion_tokens"] == 8
    assert rows[0].attributes["stop_reason"] == "stop"


def test_llm_call_falls_back_to_message_usage_metadata(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-usage", "req-usage")
    try:
        handler.on_llm_start(
            {"id": ["langchain", "chat_models", "openai", "ChatOpenAI"]},
            ["Summarize this."],
            run_id="llm-usage",
            invocation_params={"model": "gpt-4o-mini"},
        )
        handler.on_llm_end(
            {
                "generations": [
                    [
                        {
                            "message": {
                                "usage_metadata": {
                                    "input_tokens": 17,
                                    "output_tokens": 5,
                                }
                            }
                        }
                    ]
                ],
                "llm_output": {},
            },
            run_id="llm-usage",
        )
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-usage")
    assert rows[0].attributes["prompt_tokens"] == 17
    assert rows[0].attributes["completion_tokens"] == 5


def test_chat_model_start_captures_model_provider(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-8", "req-8")
    try:
        handler.on_chat_model_start(
            {"id": ["langchain", "chat_models", "anthropic", "ChatAnthropic"]},
            [[{"content": "hi"}]],
            run_id="chat-1",
            invocation_params={"model": "claude-sonnet-5"},
        )
        handler.on_llm_end({"generations": [[{}]]}, run_id="chat-1")
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-8")
    assert rows[0].attributes["model"] == "claude-sonnet-5"
    assert rows[0].attributes["provider"] == "anthropic"


def test_llm_error_sets_status_error_and_error_message(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-9", "req-9")
    try:
        handler.on_llm_start(
            {"id": ["openai", "OpenAI"]},
            ["x"],
            run_id="llm-2",
            invocation_params={"model": "gpt-4o-mini"},
        )
        handler.on_llm_error(RuntimeError("rate limited"), run_id="llm-2")
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-9")
    assert rows[0].attributes["status"] == "error"
    assert "rate limited" in rows[0].attributes["error_message"]
    assert rows[0].attributes["stop_reason"] is None
    assert rows[0].severity == "error"


def test_nested_run_tree_preserves_run_id_and_parent_run_id(tmp_path):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-10", "req-10")
    try:
        handler.on_chain_start({"name": "RetrievalQAChain"}, {}, run_id="root")
        handler.on_retriever_start(
            {"name": "VectorStoreRetriever"},
            "q",
            run_id="child-retriever",
            parent_run_id="root",
        )
        handler.on_retriever_end(
            [{"page_content": "a"}], run_id="child-retriever", parent_run_id="root"
        )
        handler.on_llm_start(
            {"id": ["openai"]},
            ["p"],
            run_id="child-llm",
            parent_run_id="root",
            invocation_params={"model": "gpt-4o-mini"},
        )
        handler.on_llm_end(
            {"generations": [[{}]]}, run_id="child-llm", parent_run_id="root"
        )
        handler.on_chain_end({"answer": "done"}, run_id="root")
    finally:
        reset_trace_context(token)

    rows = {r.attributes["run_id"]: r for r in store.get_by_trace_id("trace-10")}
    assert rows["child-retriever"].attributes["parent_run_id"] == "root"
    assert rows["child-llm"].attributes["parent_run_id"] == "root"
    assert rows["root"].attributes["parent_run_id"] is None


def test_create_langchain_callback_handler_raises_clear_error_when_langchain_core_missing(
    tmp_path, monkeypatch
):
    store = SqliteStore(tmp_path / "obyflow.db")
    for name in ("langchain_core", "langchain_core.callbacks", "langchain_core.callbacks.base"):
        monkeypatch.setitem(sys.modules, name, None)

    with pytest.raises(ImportError, match="langchain-core"):
        create_langchain_callback_handler(service="rag-svc", store=store)


def test_create_langchain_callback_handler_returns_a_real_base_callback_handler(
    tmp_path,
):
    langchain_core_callbacks_base = pytest.importorskip("langchain_core.callbacks.base")
    store = SqliteStore(tmp_path / "obyflow.db")

    handler = create_langchain_callback_handler(service="rag-svc", store=store)

    assert isinstance(handler, langchain_core_callbacks_base.BaseCallbackHandler)
    assert isinstance(handler, ObyflowLangChainCallbackHandler)

    token = _traced(store, "trace-11", "req-11")
    try:
        handler.on_chain_start({"name": "RetrievalQAChain"}, {}, run_id="run-e2e")
        handler.on_chain_end({"answer": "ok"}, run_id="run-e2e")
    finally:
        reset_trace_context(token)

    rows = store.get_by_trace_id("trace-11")
    assert len(rows) == 1
    assert rows[0].type == "chain"


@pytest.mark.parametrize(
    "framework_kwargs,metadata,expected_framework,expected_node",
    [
        ({}, {"langgraph_node": "search"}, "langgraph", "search"),
        ({}, {}, "langchain", None),
        ({"framework": "langchain"}, {"langgraph_node": "search"}, "langchain", "search"),
        ({"framework": "langgraph"}, {}, "langgraph", None),
    ],
)
def test_handle_langchain_framework_uses_run_metadata_unless_overridden(
    tmp_path, framework_kwargs, metadata, expected_framework, expected_node
):
    pytest.importorskip("langchain_core.callbacks.base")
    from langchain_core.runnables import RunnableLambda

    from obyflow import start
    from obyflow.instrumentation.outbound_http import (
        _reset_outbound_http_instrumentation_for_tests,
    )

    handle = start(service="rag-svc", db_path=tmp_path / "obyflow.db")
    try:
        callback = handle.instrument.langchain(**framework_kwargs)
        chain = RunnableLambda(lambda value: value.upper())
        token = _traced(handle.store, "framework-trace", "framework-request")
        try:
            chain.invoke("chain", config={"callbacks": [callback], "metadata": metadata})
        finally:
            reset_trace_context(token)

        rows = handle.get_trace("framework-trace")
        assert len(rows) == 1
        assert rows[0].type == "chain"
        assert rows[0].attributes["framework"] == expected_framework
        assert rows[0].attributes["graph_node"] == expected_node
    finally:
        handle.stop()
        _reset_outbound_http_instrumentation_for_tests()


@pytest.mark.parametrize("use_callable", [False, True])
def test_handle_langchain_records_custom_resource_attributes(tmp_path, use_callable):
    pytest.importorskip("langchain_core.callbacks.base")
    from langchain_core.language_models.fake import FakeListLLM
    from langchain_core.runnables import RunnableLambda
    from langchain_core.tools import StructuredTool

    from obyflow.client import start
    from obyflow.instrumentation.outbound_http import (
        _reset_outbound_http_instrumentation_for_tests,
    )

    custom = {"git_sha": "initial-build", "region": "local-test"}
    handle = start(
        service="rag-svc",
        db_path=tmp_path / "obyflow.db",
        resource_attributes=(lambda: custom) if use_callable else custom,
    )
    try:
        callback = handle.instrument.langchain()
        custom["git_sha"] = "test-build"
        config = {"callbacks": [callback]}
        chain = RunnableLambda(lambda value: value.upper())
        tool = StructuredTool.from_function(
            lambda value: value, name="echo", description="Echo a value"
        )
        llm = FakeListLLM(responses=["test response"])
        token = _traced(handle.store, "resource-trace", "resource-request")
        try:
            chain.invoke("chain", config=config)
            tool.invoke({"value": "tool"}, config=config)
            llm.invoke("prompt", config=config)
        finally:
            reset_trace_context(token)

        rows = handle.get_trace("resource-trace")
        assert {row.type for row in rows} == {"chain", "tool_call", "llm_call"}
        for row in rows:
            assert row.resource_attributes["git_sha"] == "test-build"
            assert row.resource_attributes["region"] == "local-test"
            assert "python_version" in row.resource_attributes
            assert row.service == "rag-svc"
    finally:
        handle.stop()
        _reset_outbound_http_instrumentation_for_tests()


def _model_and_provider(tmp_path, ids, metadata=None, **kwargs):
    store = SqliteStore(tmp_path / "obyflow.db")
    ctx = FrameworkInstrumentationContext(service="rag-svc", store=store)
    handler = ObyflowLangChainCallbackHandler(ctx)

    token = _traced(store, "trace-names", "req-names")
    try:
        handler.on_llm_start({"id": ids}, ["hi"], run_id="llm", metadata=metadata, **kwargs)
        handler.on_llm_end({}, run_id="llm")
        handler.on_chat_model_start({"id": ids}, [[]], run_id="chat", metadata=metadata, **kwargs)
        handler.on_llm_end({}, run_id="chat")
    finally:
        reset_trace_context(token)

    llm, chat = [
        (row.attributes["model"], row.attributes["provider"])
        for row in store.get_by_trace_id("trace-names")
    ]
    assert llm == chat
    return llm


@pytest.mark.parametrize(
    ("ids", "provider"),
    [
        (["langchain_ollama", "chat_models", "ChatOllama"], "ollama"),
        (["langchain_openai", "chat_models", "base", "ChatOpenAI"], "openai"),
        (["langchain_community", "chat_models", "ollama", "ChatOllama"], "ollama"),
        (["langchain", "chat_models", "openai", "ChatOpenAI"], "openai"),
        (["openai", "OpenAI"], "openai"),
        (["langchain", "chat_models", "ChatCustom"], "ChatCustom"),
    ],
)
def test_provider_is_read_from_the_class_id(tmp_path, ids, provider):
    assert _model_and_provider(tmp_path, ids) == (ids[-1], provider)


def test_langsmith_metadata_is_preferred_for_model_and_provider(tmp_path):
    assert _model_and_provider(
        tmp_path,
        ["langchain", "chat_models", "openai", "ChatOpenAI"],
        {"ls_provider": "azure", "ls_model_name": "gpt-4o"},
        invocation_params={"model": "my-deployment"},
    ) == ("gpt-4o", "azure")


def test_empty_metadata_values_are_ignored(tmp_path):
    assert _model_and_provider(
        tmp_path,
        ["openai", "OpenAI"],
        {"ls_provider": "", "ls_model_name": None},
        invocation_params={"model": "gpt-4o"},
    ) == ("gpt-4o", "openai")
