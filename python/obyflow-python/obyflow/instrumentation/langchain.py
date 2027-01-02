from __future__ import annotations

import json
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from ..client import SqliteStore
from ..context import get_active_request_id, get_active_span_id, get_active_trace_id
from ..events import validate_event
from ..resource_attributes import ResourceAttributesInput, resolve_resource_attributes
from ..tracing_headers import new_span_id, new_trace_id

_PREVIEW_MAX_CHARS = 500


def _to_preview(value: Any) -> Optional[str]:

    if value is None:
        return None
    if isinstance(value, str):
        text = value
    else:
        try:
            text = json.dumps(value, default=str)
        except (TypeError, ValueError):
            text = str(value)
    if len(text) <= _PREVIEW_MAX_CHARS:
        return text
    return text[:_PREVIEW_MAX_CHARS] + "…"


def _error_message(err: Any) -> str:
    if isinstance(err, BaseException):
        return str(err) or err.__class__.__name__
    return _to_preview(err) or "unknown error"


def _name_of(
    serialized: Optional[Dict[str, Any]], fallback: str, override: Optional[str] = None
) -> str:
    if override:
        return override
    serialized = serialized or {}
    name = serialized.get("name")
    if name:
        return name
    ids = serialized.get("id")
    if isinstance(ids, list) and ids:
        return ids[-1]
    return fallback


def _graph_node(metadata: dict[str, Any] | None) -> str | None:
    node = metadata.get("langgraph_node") if isinstance(metadata, dict) else None
    return node if isinstance(node, str) and node else None


# Parts of a class id that say what kind of module it is, not whose model it is.
_MODULE_NAMES = frozenset(
    {
        "langchain",
        "community",
        "core",
        "chat_models",
        "language_models",
        "llms",
        "models",
        "base",
    }
)


def _provider_from_id(ids: Any) -> str | None:
    """Read the provider from a class id.

    For example ``["langchain", "chat_models", "openai", "ChatOpenAI"]`` or
    ``["langchain_ollama", "chat_models", "ChatOllama"]``.
    """
    if not isinstance(ids, list):
        return None
    for part in reversed(ids[:-1]):
        name = str(part).removeprefix("langchain_")
        if name not in _MODULE_NAMES:
            return name
    return None


def _extract_model_and_provider(
    serialized: Optional[Dict[str, Any]],
    kwargs: Dict[str, Any],
    metadata: Optional[Dict[str, Any]] = None,
) -> Dict[str, str]:
    metadata = metadata or {}
    invocation_params = kwargs.get("invocation_params") or {}
    model = (
        metadata.get("ls_model_name")
        or invocation_params.get("model")
        or invocation_params.get("model_name")
        or _name_of(serialized, "unknown")
    )
    provider = (
        metadata.get("ls_provider")
        or _provider_from_id((serialized or {}).get("id"))
        or _name_of(serialized, "unknown")
    )
    return {"model": model, "provider": provider}


def _extract_llm_result(output: Any) -> Dict[str, Optional[Any]]:

    llm_output = getattr(output, "llm_output", None)
    if llm_output is None and isinstance(output, dict):
        llm_output = output.get("llm_output") or output.get("llmOutput")
    llm_output = llm_output or {}
    token_usage = llm_output.get("token_usage") or llm_output.get("tokenUsage") or {}
    usage = llm_output.get("usage") or {}

    generations = getattr(output, "generations", None)
    if generations is None and isinstance(output, dict):
        generations = output.get("generations")
    first = None
    if generations:
        try:
            first = generations[0][0]
        except (IndexError, TypeError, KeyError):
            first = None

    # Streaming / chat-model integrations may report usage only on the
    # generated message instead of in llm_output.
    message_usage = {}
    if first is not None:
        message = getattr(first, "message", None)
        if message is None and isinstance(first, dict):
            message = first.get("message")
        if message is not None:
            raw_usage = getattr(message, "usage_metadata", None)
            if raw_usage is None and isinstance(message, dict):
                raw_usage = message.get("usage_metadata") or message.get(
                    "usageMetadata"
                )
            if isinstance(raw_usage, dict):
                message_usage = raw_usage

    def _first_present(*values):
        for value in values:
            if value is not None:
                return value
        return None

    prompt_tokens = _first_present(
        token_usage.get("prompt_tokens"),
        token_usage.get("promptTokens"),
        usage.get("input_tokens"),
        message_usage.get("input_tokens"),
    )
    completion_tokens = _first_present(
        token_usage.get("completion_tokens"),
        token_usage.get("completionTokens"),
        usage.get("output_tokens"),
        message_usage.get("output_tokens"),
    )

    stop_reason = None
    if first is not None:
        info = getattr(first, "generation_info", None)
        if info is None and isinstance(first, dict):
            info = first.get("generation_info") or first.get("generationInfo")
        if info:
            stop_reason = info.get("finish_reason") or info.get("finishReason")

    return {
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "stop_reason": stop_reason,
    }


class FrameworkInstrumentationContext:
    def __init__(
        self,
        service: str,
        store: SqliteStore,
        deployment_id: Optional[str] = None,
        resource_attributes: Optional[ResourceAttributesInput] = None,
    ):
        if store is None or not hasattr(store, "insert"):
            raise TypeError(
                "FrameworkInstrumentationContext requires a valid store with an insert() method"
            )
        self.service = service
        self.store = store
        self.deployment_id = deployment_id
        self.resource_attributes = resource_attributes

    def emit(
        self,
        event_type: str,
        attributes: Dict[str, Any],
        duration_ms: Optional[float],
        severity: Optional[str] = None,
        trace_id: Optional[str] = None,
    ) -> None:
        trace_id = get_active_trace_id() or trace_id or new_trace_id()
        candidate = {
            "id": str(uuid.uuid4()),
            "type": event_type,
            "trace_id": trace_id,
            "span_id": new_span_id(),
            "parent_span_id": get_active_span_id(),
            "request_id": get_active_request_id(),
            "service": self.service,
            "host": None,
            "container": None,
            "deployment_id": self.deployment_id,
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "duration_ms": duration_ms,
            "attributes": attributes,
            "resource_attributes": resolve_resource_attributes(self.resource_attributes),
            "severity": severity,
        }
        event = validate_event(candidate)
        try:
            self.store.insert(event)
        except Exception as exc:
            self.store.record_telemetry_failure(
                operation="langchain.insert",
                service=self.service,
                reason=str(exc),
            )


def _normalize_provider(provider: str) -> str:
    lower = provider.lower()
    return "gemini" if lower == "google_genai" else lower


class ObyflowLangChainCallbackHandler:
    def __init__(
        self, ctx: FrameworkInstrumentationContext, framework: str | None = None,
        exclude_llm_providers: list[str] | None = None
    ):
        self._ctx = ctx
        self._framework = framework
        self._excluded = {_normalize_provider(provider) for provider in (exclude_llm_providers or [])}
        self._runs: Dict[str, Dict[str, Any]] = {}

    def _start_run(
        self,
        run_id: str,
        kind: str,
        parent_run_id: Optional[str],
        name: Optional[str],
        **meta: Any,
    ) -> None:
        # Without an active trace, all steps of a run share the trace ID of its root.
        parent = self._runs.get(str(parent_run_id)) if parent_run_id else None
        trace_id = get_active_trace_id() or (parent or {}).get("trace_id")
        self._runs[str(run_id)] = {
            "kind": kind,
            "trace_id": trace_id or new_trace_id(),
            "started_at": time.monotonic(),
            "parent_run_id": str(parent_run_id) if parent_run_id else None,
            "name": name,
            "meta": meta,
        }

    def _end_run(self, run_id: str) -> Optional[Dict[str, Any]]:
        run = self._runs.pop(str(run_id), None)
        if run is None:
            return None
        run["latency_ms"] = (time.monotonic() - run["started_at"]) * 1000
        return run

    def on_chain_start(
        self,
        serialized: Optional[Dict[str, Any]],
        inputs: Any,
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        tags: Optional[List[str]] = None,
        metadata: Optional[Dict[str, Any]] = None,
        **kwargs: Any,
    ) -> None:
        self._start_run(
            run_id,
            "chain",
            parent_run_id,
            _name_of(serialized, "chain", kwargs.get("name")),
            input_preview=_to_preview(inputs),
            graph_node=_graph_node(metadata),
        )

    def on_chain_end(
        self,
        outputs: Any,
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        **kwargs: Any,
    ) -> None:
        self._emit_chain_event(run_id, parent_run_id, outputs=outputs, status="success")

    def on_chain_error(
        self,
        error: Any,
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        **kwargs: Any,
    ) -> None:
        self._emit_chain_event(
            run_id, parent_run_id, outputs=_error_message(error), status="error"
        )

    def _emit_chain_event(
        self, run_id: str, parent_run_id: Optional[str], outputs: Any, status: str
    ) -> None:
        run = self._end_run(run_id)
        meta = (run or {}).get("meta", {})
        graph_node = meta.get("graph_node")
        framework = self._framework
        if framework is None:
            framework = "langgraph" if graph_node is not None else "langchain"
        self._ctx.emit(
            "chain",
            {
                "framework": framework,
                "chain_name": (run or {}).get("name"),
                "graph_node": graph_node,
                "run_id": str(run_id),
                "parent_run_id": str(parent_run_id)
                if parent_run_id
                else (run or {}).get("parent_run_id"),
                "input_preview": meta.get("input_preview"),
                "output_preview": _to_preview(outputs),
                "status": status,
            },
            (run or {}).get("latency_ms"),
            severity="error" if status == "error" else None,
            trace_id=(run or {}).get("trace_id"),
        )

    def on_tool_start(
        self,
        serialized: Optional[Dict[str, Any]],
        input_str: str,
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        tags: Optional[List[str]] = None,
        metadata: Optional[Dict[str, Any]] = None,
        **kwargs: Any,
    ) -> None:
        self._start_run(
            run_id,
            "tool_call",
            parent_run_id,
            _name_of(serialized, "tool", kwargs.get("name")),
            args_preview=_to_preview(input_str),
        )

    def on_tool_end(
        self,
        output: Any,
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        **kwargs: Any,
    ) -> None:
        self._emit_tool_event(run_id, parent_run_id, output=output, status="success")

    def on_tool_error(
        self,
        error: Any,
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        **kwargs: Any,
    ) -> None:
        self._emit_tool_event(
            run_id, parent_run_id, output=_error_message(error), status="error"
        )

    def _emit_tool_event(
        self, run_id: str, parent_run_id: Optional[str], output: Any, status: str
    ) -> None:
        run = self._end_run(run_id)
        meta = (run or {}).get("meta", {})
        self._ctx.emit(
            "tool_call",
            {
                "tool_name": (run or {}).get("name") or "unknown",
                "args_preview": meta.get("args_preview"),
                "result_preview": _to_preview(output),
                "status": status,
                "run_id": str(run_id),
                "parent_run_id": str(parent_run_id)
                if parent_run_id
                else (run or {}).get("parent_run_id"),
            },
            (run or {}).get("latency_ms"),
            severity="error" if status == "error" else None,
            trace_id=(run or {}).get("trace_id"),
        )

    def on_retriever_start(
        self,
        serialized: Optional[Dict[str, Any]],
        query: str,
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        tags: Optional[List[str]] = None,
        metadata: Optional[Dict[str, Any]] = None,
        **kwargs: Any,
    ) -> None:
        self._start_run(
            run_id,
            "chain",
            parent_run_id,
            f"retriever:{_name_of(serialized, 'retriever', kwargs.get('name'))}",
            graph_node=_graph_node(metadata),
        )

    def on_retriever_end(
        self,
        documents: Any,
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        **kwargs: Any,
    ) -> None:
        count = len(documents) if isinstance(documents, (list, tuple)) else None
        self._emit_chain_event(
            run_id, parent_run_id, outputs={"result_count": count}, status="success"
        )

    def on_retriever_error(
        self,
        error: Any,
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        **kwargs: Any,
    ) -> None:
        self._emit_chain_event(
            run_id, parent_run_id, outputs=_error_message(error), status="error"
        )

    def on_llm_start(
        self,
        serialized: Optional[Dict[str, Any]],
        prompts: List[str],
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        tags: Optional[List[str]] = None,
        metadata: Optional[Dict[str, Any]] = None,
        **kwargs: Any,
    ) -> None:
        model_provider = _extract_model_and_provider(serialized, kwargs, metadata)
        self._start_run(
            run_id,
            "llm_call",
            parent_run_id,
            _name_of(serialized, "llm", kwargs.get("name")),
            model=model_provider["model"],
            provider=model_provider["provider"],
        )

    def on_chat_model_start(
        self,
        serialized: Optional[Dict[str, Any]],
        messages: List[List[Any]],
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        tags: Optional[List[str]] = None,
        metadata: Optional[Dict[str, Any]] = None,
        **kwargs: Any,
    ) -> None:
        model_provider = _extract_model_and_provider(serialized, kwargs, metadata)
        self._start_run(
            run_id,
            "llm_call",
            parent_run_id,
            _name_of(serialized, "chat_model", kwargs.get("name")),
            model=model_provider["model"],
            provider=model_provider["provider"],
        )

    def on_llm_end(
        self,
        response: Any,
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        **kwargs: Any,
    ) -> None:
        result = _extract_llm_result(response)
        self._emit_llm_event(run_id, parent_run_id, status="success", **result)

    def on_llm_error(
        self,
        error: Any,
        *,
        run_id: str,
        parent_run_id: Optional[str] = None,
        **kwargs: Any,
    ) -> None:
        self._emit_llm_event(
            run_id,
            parent_run_id,
            status="error",
            prompt_tokens=None,
            completion_tokens=None,
            stop_reason=None,
            error_message=_error_message(error),
        )

    def _emit_llm_event(
        self,
        run_id: str,
        parent_run_id: Optional[str],
        *,
        status: str,
        prompt_tokens: Optional[int],
        completion_tokens: Optional[int],
        stop_reason: Optional[str],
        error_message: Optional[str] = None,
    ) -> None:
        run = self._end_run(run_id)
        meta = (run or {}).get("meta", {})
        if _normalize_provider(meta.get("provider") or "") in self._excluded:
            return
        self._ctx.emit(
            "llm_call",
            {
                "model": meta.get("model") or (run or {}).get("name") or "unknown",
                "provider": meta.get("provider") or "unknown",
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "latency_ms": (run or {}).get("latency_ms"),
                "stop_reason": stop_reason,
                "error_message": error_message,
                "status": status,
                "run_id": str(run_id),
                "parent_run_id": str(parent_run_id)
                if parent_run_id
                else (run or {}).get("parent_run_id"),
            },
            (run or {}).get("latency_ms"),
            severity="error" if status == "error" else None,
            trace_id=(run or {}).get("trace_id"),
        )


def create_langchain_callback_handler(
    service: str,
    store: SqliteStore,
    deployment_id: Optional[str] = None,
    framework: str | None = None,
    resource_attributes: ResourceAttributesInput | None = None,
    exclude_llm_providers: list[str] | None = None,
) -> ObyflowLangChainCallbackHandler:
    """Create a handler that detects LangGraph nodes unless framework is overridden."""

    try:
        from langchain_core.callbacks.base import BaseCallbackHandler
    except ImportError as exc:
        raise ImportError(
            "obyflow.instrumentation.langchain.create_langchain_callback_handler() requires "
            "the optional 'langchain-core' dependency. Install it with: "
            "pip install obyflow-python[langchain]"
        ) from exc

    class _ObyflowLangChainCallbackHandler(
        ObyflowLangChainCallbackHandler, BaseCallbackHandler
    ):
        pass

    ctx = FrameworkInstrumentationContext(
        service=service,
        store=store,
        deployment_id=deployment_id,
        resource_attributes=resource_attributes,
    )
    return _ObyflowLangChainCallbackHandler(ctx, framework, exclude_llm_providers)
