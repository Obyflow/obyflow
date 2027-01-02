# obyflow-python

Python instrumentation SDK for [Obyflow](https://github.com/Obyflow/obyflow) — an AI-native, CLI-first observability platform for tracing, debugging, and understanding modern applications (LLM calls, vector-store queries, LangChain steps, and plain HTTP included).

Events are captured locally to SQLite (no external backend required) and can then be explored, correlated, and investigated with the [`obyflow`](https://www.npmjs.com/package/obyflow) CLI.

## Installation

```bash
pip install obyflow-python
```

Requires Python ≥ 3.9.

### Optional extras

```bash
pip install "obyflow-python[langchain]"   # LangChain callback instrumentation
pip install "obyflow-python[analysis]"    # scikit-learn/numpy-backed ML anomaly detection
```

## Quick start

```python
from obyflow import start
from obyflow.instrumentation.asgi import ObyflowASGIMiddleware

handle = start(service="checkout-api")
app.add_middleware(ObyflowASGIMiddleware, service="checkout-api", store=handle.store)
```

For synchronous WSGI apps (Flask, Django sync views), use `ObyflowWSGIMiddleware` instead:

```python
from obyflow import start
from obyflow.instrumentation.wsgi import ObyflowWSGIMiddleware

handle = start(service="checkout-api")
app.wsgi_app = ObyflowWSGIMiddleware(app.wsgi_app, service="checkout-api", store=handle.store)
```

Unlike the Node SDK, which auto-instruments any `http`-based server via a runtime patch installed by `start()`, Python's inbound HTTP tracing requires this explicit middleware registration by design (Node's global `http.Server.prototype.emit` patch has no equivalent that's safe across Python's various sync/async server models).

If an ASGI task is cancelled or the app receives `http.disconnect` or its `send()` fails with an `OSError` before its response is complete, or a WSGI response is closed before its iterable is exhausted, the trace records the elapsed time and `aborted: true` with severity `warn` or `error`. The trace keeps the response status, or records `status_code` as `null` if the application has not started a response. On servers such as Uvicorn that report a lost client only through `receive()`, a request looks complete if the app never calls it while it responds. It also looks complete if `http.disconnect` arrives while the last part of the response is being sent, because some servers report the end of a complete response that way. If the server cannot open a file the app sends with `http.response.pathsend`, the client is not lost: the error is recorded as a 500, unless the app handles it. A status the app sends after `http.disconnect` is not recorded, so a late 5xx response is a `warn` if the server still accepts it; an exception raised by the app is still recorded as a 500 with severity `error`.

`start()` auto-instruments outbound HTTP, including automatic cross-service trace propagation (`x-obyflow-trace-id` / `x-obyflow-parent-span-id` headers), so traces stay linked across service boundaries with no manual header wiring.

`handle.instrument` is pre-bound to `service`/`store`/`deployment_id`/`resource_attributes`, so vector-store and LangChain instrumentation don't need those threaded through every call site:

```python
handle.instrument.pinecone(index)
handle.instrument.langchain()
```

### OpenAI chat completions

```python
from openai import OpenAI

client = handle.instrument.openai(OpenAI())
completion = client.chat.completions.create(
    model="gpt-4o", messages=[{"role": "user", "content": "Hello"}]
)
```

The proxy supports sync and async clients, their context managers, and streams returned by
`chat.completions.create(..., stream=True)`. Fully consume a stream or explicitly close it
(use a context manager when available) to record its final status. Breaking out of a
Python loop without closing the stream does not guarantee an abort event. OpenAI
`parse()`, the native sync/async `stream()` context-manager helper, and derived
clients returned by `with_options()` are also instrumented. Request
`stream_options={"include_usage": True}` to receive token counts in a streaming
response from `create()`. The wrapper excludes message text by default. When the
wrapped client is used by LangChain, configure the
handler with `handle.instrument.langchain(exclude_llm_providers=["openai"])`
to avoid recording OpenAI calls twice. This excludes all OpenAI calls from that
handler. The optional `httpx2` transport is traced
alongside `httpx` when installed.

### Anthropic and Gemini

```python
from anthropic import Anthropic
from google import genai

claude = handle.instrument.anthropic(Anthropic())
gemini = handle.instrument.gemini(genai.Client())
# Use claude.messages.create(...) or gemini.models.generate_content(...).
# Streaming uses messages.create(..., stream=True) or models.generate_content_stream(...).
```

Anthropic supports both `messages.create(stream=True, ...)` and the native
`messages.stream()` context manager, including `text_stream` and
`get_final_message()`. Gemini chat sessions created with `gemini.chats.create()`
or `gemini.aio.chats.create()` record `send_message()` and `send_message_stream()`.
Anthropic input totals include cache reads and writes. Gemini input includes tool results and output totals
include thinking tokens. Embedded card and SSN scanning applies to captured
`prompt_text` and `response_text` only.

Fully consume or
explicitly close streams to record their outcome. Usage and time to first token are
recorded when supplied by the provider (TTFT is null for non-streaming calls). Prompt
and response text are excluded by default. To avoid duplicate LangChain events for
wrapped clients, explicitly configure `exclude_llm_providers`. This excludes all calls
for each specified provider from that handler, and recognizes the `google_genai` alias
for Gemini.

### Optional text capture

Pass `capture_content=True` to a chat wrapper to collect text.

```python
client = handle.instrument.openai(OpenAI(), capture_content=True)
```

Captured text passes through the configured redactor before storage, even when
storage redaction is disabled. Pattern-based redaction cannot guarantee removal
of arbitrary secrets. Capture includes conversational user and assistant/model
text across all three providers, excluding system/developer instructions, tool
arguments and results, retrieval blocks, and reasoning content. Each response
choice or candidate is redacted independently. The redactor recognizes Luhn-valid
formatted card numbers and formatted SSNs, including within text. This is not comprehensive detection of
all personal data; do not enable text capture for sensitive traffic without
reviewing the risk.
Text over 65,536 characters per direction is omitted. Review your data handling
requirements before enabling capture. Wrapping an already-instrumented client
returns it unchanged, retaining its original capture settings.

### Vector database and manual trace context

For pgvector, use the cursor that `pgvector()` returns. It is a proxy around the psycopg2 or psycopg 3 cursor, which itself stays unchanged:

```python
with handle.instrument.pgvector(connection.cursor()) as cursor:
    cursor.execute("SELECT id, embedding <-> %s::vector AS distance FROM docs ORDER BY distance LIMIT 5", (query,))
    rows = cursor.fetchall()
```

The event is sent when your code has read all rows, and otherwise with the next `execute()`, `close()` or the end of the `with` block. Pass `cursor.raw_cursor` to functions that need a real cursor, such as `sql.Identifier("docs").as_string(cursor.raw_cursor)`. Async cursors are returned unchanged and send no events.

For manual trace-context propagation, use `with_trace_context` as a scoped context manager instead of the lower-level `set_trace_context`/`reset_trace_context` pair:

```python
from obyflow import TraceContext, with_trace_context

with with_trace_context(TraceContext(trace_id="trace_123", request_id="req_123")):
    ...
```

Then, from the same project:

```bash
npx obyflow init
npx obyflow traces
npx obyflow investigate --since 15m
```

## Use with a coding agent (MCP)

Requires Python ≥ 3.10.

```bash
pip install "obyflow-python[mcp]"
```

Add the server to your agent's MCP config, using an absolute database path:

```json
{
  "mcpServers": {
    "obyflow": {
      "command": "obyflow-mcp",
      "args": ["--db", "/path/to/your-app/obyflow.db"]
    }
  }
}
```

If `obyflow-mcp` is installed in a virtual environment, use its absolute path as `command`.

| Tool | What it returns | Arguments (all optional) |
|---|---|---|
| `list_errors` | Recent error and critical events with their trace ids (50 by default) | `since`, `service`, `limit` (max 200) |
| `investigate_trace` | Up to 200 events of one trace, errors and slow spans first, and the number left out | `trace_id`, or `since` and `service` |
| `get_latency` | p50, p90 and p95 latency for each service and operation | `since`, `service` |

`investigate_trace` needs either `trace_id` or `since`. It does not return the evidence or confidence rating that the Node server provides.

The database is opened read-only. Events are redacted using the `obyflow.config.json` next to the database, or the default fields if there is none. Data returned by these tools is sent to your agent's model. See the [security policy](https://github.com/Obyflow/obyflow/blob/main/SECURITY.md).

## What's included

- **Canonical event model** — `Event`, `EmbeddingAttributes`, `VectorOpAttributes`, `ChainAttributes`, `ToolCallAttributes`, `LlmCallAttributes`, with `validate_event`/`safe_validate_event`
- **ASGI middleware** (`ObyflowASGIMiddleware`) — automatic inbound request tracing for FastAPI/Starlette and other ASGI apps
- **WSGI middleware** (`ObyflowWSGIMiddleware`) — automatic inbound request tracing for Flask and Django (sync) apps
- **Outbound HTTP instrumentation** (`instrument_outbound_http`) — wraps outbound calls (requests/httpx/httpx2 when installed) with automatic trace-context propagation
- **LangChain instrumentation** (`ObyflowLangChainCallbackHandler` / `create_langchain_callback_handler`) — chain, tool, and LLM call events
- **Vector database instrumentation** — Pinecone, Qdrant, Weaviate, Chroma, pgvector, and Milvus, plus OpenAI/Anthropic/Cohere embedding calls
- **Statistical anomaly detection** (`compute_baseline_stats`, `classify_severity`) — plain mean/stddev z-scored deviation baselining; a separate, Python-only convenience toolkit, not a port of the TypeScript core's rolling/robust baseline engine (see "Anomaly detection: Node vs Python" below)
- **ML-based anomaly detection** (`detect_ml_anomalies`, `[analysis]` extra) — scikit-learn-backed anomaly scoring over event duration/error-rate features; Python-exclusive, with no TypeScript/core equivalent

## Anomaly detection: Node vs Python

| Capability | Node/CLI (`packages/core`) | Python (`obyflow.analysis`) |
|---|---|---|
| Mean/stddev baselining | Yes | Yes |
| Median/MAD ("robust") baselining | Yes | No |
| Rolling time-windowed buckets | Yes | No |
| Deployment-aware bucketing | Yes | No |
| Configurable z-score threshold | Yes | Yes |
| ML-based detection (IsolationForest) | No | Yes (`detect_ml_anomalies`, `[analysis]` extra) |

`obyflow.analysis.stats`/`obyflow.analysis.anomaly` are a separate, Python-only convenience toolkit rather than a port of the CLI's `packages/core/src/anomaly/baseline.ts` engine. A Python caller of `compute_baseline_stats` should not expect the same rigor (robust/rolling/deployment-aware baselining) the CLI's `investigate`/`ask`/`incident` commands get from core.
- **Redaction** (`redaction.py`) — scrubs sensitive fields (passwords, tokens, credit cards, SSNs, API keys) before events are stored
- **Resource attributes** (`resource_attributes.py`) — every event is auto-tagged with hostname, PID, Python version, and the current git commit SHA (from CI env vars or a local `git rev-parse HEAD`), powering commit-based "what changed" correlation in the CLI with no extra setup
- **Trace context propagation** (`context.py`) — `get_active_trace_id`, `get_active_request_id`, `get_active_span_id`, `get_active_parent_span_id`, `get_active_trace_context`, and the scoped `with_trace_context` context manager for manual instrumentation

## Links

- [Full documentation and repository](https://github.com/Obyflow/obyflow)
- [Changelog](https://github.com/Obyflow/obyflow/blob/main/python/obyflow-python/CHANGELOG.md)
- [`obyflow` CLI](https://www.npmjs.com/package/obyflow)
- [Node.js SDK](https://www.npmjs.com/package/@obyflow/node)
- [Report an issue](https://github.com/Obyflow/obyflow/issues)

## License

MIT © Anupam Kumar
