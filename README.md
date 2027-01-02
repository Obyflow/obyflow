# Obyflow

**AI-native, CLI-first observability for modern applications.** Trace and debug LLM calls, vector-store queries, and LangChain steps from your terminal.

Works with LangChain, LangGraph, Pinecone, Qdrant, Weaviate, Chroma, Milvus and pgvector, from Node.js or Python.

Obyflow stores structured events locally in SQLite, connects them into traces, and can use an LLM of your choice to help investigate what went wrong.

[![npm version](https://img.shields.io/npm/v/obyflow.svg)](https://www.npmjs.com/package/obyflow)
[![PyPI version](https://img.shields.io/pypi/v/obyflow-python.svg)](https://pypi.org/project/obyflow-python/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**Works with your coding agent:** investigate errors over [MCP](#use-with-a-coding-agent-mcp), with no LLM API key in Obyflow.

![Obyflow interactive terminal](./docs/obyflow-terminal.png)

## Quick start

You need Node.js ≥ 22 for the CLI, and Python ≥ 3.9 if your app is in Python.

**1. Install the CLI and set up your project**

```bash
npm install -g obyflow
cd your-app
obyflow init
obyflow start
```

**2. Instrument your app**

Node.js (`npm install @obyflow/node`):

```ts
import { start } from "@obyflow/node";

const obyflow = start({ service: "checkout-api" });
```

Python with FastAPI (`pip install obyflow-python`):

```python
from obyflow import start
from obyflow.instrumentation.asgi import ObyflowASGIMiddleware

handle = start(service="checkout-api")
app.add_middleware(ObyflowASGIMiddleware, service="checkout-api", store=handle.store)
```

**3. Run your app, then investigate**

```bash
obyflow traces
obyflow errors
obyflow investigate --since 1h
```

No LLM key is needed to see the evidence. For an AI summary, choose a provider (`anthropic`, `openai`, `gemini` or `ollama`):

```bash
obyflow config llm --provider anthropic
export ANTHROPIC_API_KEY=<your-api-key>
```

More on instrumentation: [Python SDK](./python/obyflow-python/README.md) (Flask, Django, LangChain, vector databases) and [Node.js SDK](https://www.npmjs.com/package/@obyflow/node).

## Features

- **Tracing** for HTTP, LLM calls, LangChain steps, embeddings and vector databases, across services.
- **Root-cause analysis** with evidence, anomaly detection and a confidence rating.
- **Change and incident history** to see what changed and find similar past problems.
- **Usage tracking** for tokens and estimated cost, with [custom model prices](./packages/cli/README.md) and JSON output.
- **Local-first** storage in SQLite, with redaction of sensitive values.
- **Export** to JSON, CSV or OpenTelemetry OTLP.

## Packages

| Package | Use it for |
|---|---|
| [`obyflow`](https://www.npmjs.com/package/obyflow) | CLI, collector and MCP server |
| [`@obyflow/node`](https://www.npmjs.com/package/@obyflow/node) | Instrumenting Node.js apps |
| [`obyflow-python`](https://pypi.org/project/obyflow-python/) | Instrumenting Python apps |

## CLI

| Command | What it does |
|---|---|
| `obyflow traces` / `logs` / `errors` | Browse recorded events |
| `obyflow logs --trace <id>` | List the logs of one trace |
| `obyflow latency --since 1h` | Show p50, p90 and p95 latency per service and operation |
| `obyflow receive` | Collect traces and logs from other services |
| `obyflow investigate <traceId>` | Investigate one trace |
| `obyflow ask "why did checkout fail?"` | Ask a question (needs an LLM provider) |
| `obyflow incident summarize` | Summarize the most severe incidents |
| `obyflow usage` | Show token usage and estimated cost (`--format json` for machine-readable output) |
| `obyflow export --format csv --out events.csv` | Export events |
| `obyflow prune --older-than 30d --dry-run` | Preview old events and telemetry failure records to delete |

Run `obyflow --help` for every command, or see the [CLI guide](./packages/cli/README.md).

## Use with a coding agent (MCP)

[Watch the CLI and Codex MCP walkthrough (2 min 58 s)](https://github.com/user-attachments/assets/ed04e5cb-80ab-4170-8597-df8d63c40934). This captioned replay uses synthetic data to trace a checkout timeout in the terminal and through the Codex app server.

Let your coding agent investigate with its own model. Obyflow needs no LLM provider or API key for this. Add this to your agent's MCP config, using an absolute database path:

```json
{
  "mcpServers": {
    "obyflow": {
      "command": "npx",
      "args": ["obyflow", "mcp", "--db", "/path/to/your-app/obyflow.db"]
    }
  }
}
```

With Antigravity CLI, you can add the server from the terminal instead:

```bash
# Node.js
agy mcp add obyflow -- npx obyflow mcp --db /path/to/your-app/obyflow.db

# Python
agy mcp add obyflow -- /path/to/your-app/.venv/bin/obyflow-mcp --db /path/to/your-app/obyflow.db
```

Run one of these, then check it with `agy mcp list`, or `/mcp` inside `agy`.

Then ask: "Use obyflow to investigate the worst error in the last hour."

Without Node.js, run `pip install "obyflow-python[mcp]"` (Python ≥ 3.10) and use `obyflow-mcp` as the command, with `["--db", "/path/to/your-app/obyflow.db"]` as the arguments. See the [Python guide](./python/obyflow-python/README.md#use-with-a-coding-agent-mcp).

| Tool | Node (`obyflow mcp`) | Python (`obyflow-mcp`) |
|---|---|---|
| `list_errors` | Recent errors with trace ids | Recent errors with trace ids |
| `investigate_trace` | Events, evidence and confidence rating | Events only |
| `get_latency` | Latency percentiles | Latency percentiles |

These tools only read the database, so an investigation made over MCP is not added to the incident history. Run `obyflow investigate <traceId>` before `obyflow incident resolve <traceId>`.

Data returned by these tools is sent to your agent's model. See the [security policy](./SECURITY.md).

`investigate_trace` returns up to 200 events, choosing errors and slow spans first, and reports how many were left out. In Node, events of the same service that have no trace id are listed apart from the trace, in `nearby_context` (up to 50). If the database is on another machine, run the server there over SSH with key login:

```json
{ "command": "ssh", "args": ["user@host", "obyflow", "mcp", "--db", "/path/to/obyflow.db"] }
```

## Services on several machines

By default each SDK writes to a local SQLite file. To follow requests across machines, run one collector and point the SDKs at it.

```bash
obyflow receive --db obyflow.db
```

It listens on `127.0.0.1:4318`. Any other `--host` requires `--token` or `OBYFLOW_TOKEN`. The collector does not terminate TLS, so put a TLS reverse proxy in front of it for remote traffic. The SDKs accept a plain `http` endpoint only for a loopback address such as `127.0.0.1` or `localhost`, and require `https` for every other host. Old events and telemetry failure records are removed only when you run `obyflow prune --yes`. Incident history is retained for finding similar past incidents.

```ts
const obyflow = start({
  service: "checkout-api",
  endpoint: "https://collector.example.com",
  token: process.env.OBYFLOW_TOKEN,
});

process.on("SIGTERM", async () => {
  await obyflow.stop();
  process.exit(0);
});
```

```python
handle = start(
    service="checkout-api",
    endpoint="https://collector.example.com",
    token=os.environ["OBYFLOW_TOKEN"],
)
```

With an `endpoint`, events are sent in batches and are not stored locally, so `getTrace` returns nothing. The local database records only export failures. Events can be lost if the collector stays unavailable.

Without an `endpoint`, the Node.js SDK writes to the local file from a background thread, so a locked database does not slow your app down. Events wait in memory until they are written, usually well under a second. This has two limits:

- **Signals:** a process that is ended by a signal such as `SIGTERM`, or `SIGINT` from Ctrl+C, loses the events still in memory, unless you handle the signal and call `stop()` as shown below. `SIGKILL` cannot be handled.
- **Long locks:** if the database stays locked, up to 10,000 events are kept, then the oldest are dropped. `stop()`, or a process that ends without calling it, waits up to 5 seconds for the lock, then drops what is left and prints a warning with the number of lost events.

```ts
const obyflow = start({ service: "checkout-api" });

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    await obyflow.stop();
    process.exit(0);
  });
}
```

Outbound requests carry the W3C `traceparent` header along with the `x-obyflow-*` headers.

### OpenAI chat completions

Wrap the client returned to your application to record direct OpenAI chat calls.

```ts
import OpenAI from "openai";

const client = obyflow.instrument.openai(new OpenAI());
const completion = await client.chat.completions.create({
  model: "gpt-4o",
  messages: [{ role: "user", content: "Hello" }],
});
```

The wrapper records model, token usage, latency, finish reason and status. Streaming
calls are recorded when iteration completes or is stopped. Request and response
text are excluded by default. For streaming usage, request
`stream_options: { include_usage: true }`. Close or fully consume streams so
their events can be recorded. When the same client is used by LangChain, configure its handler with
`obyflow.instrument.langchain({ excludeLlmProviders: ["openai"] })` to avoid
recording OpenAI calls twice. This excludes all OpenAI calls from that handler,
so use it only when the OpenAI client is wrapped. The Node wrapper also supports
`parse()`, `stream()`, `runTools()`, `withOptions()` and `withResponse()`.
`asResponse()` returns the raw response without consuming its body. For raw
non-streaming JSON responses, usage is read from a clone asynchronously. Raw
streaming responses are observed through a pass-through stream for usage and TTFT.
Cancelling the raw response body cancels the underlying reader and records an abort.

### Anthropic and Gemini

```ts
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";

const claude = obyflow.instrument.anthropic(new Anthropic());
const gemini = obyflow.instrument.gemini(new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }));
// Use claude.messages.create(...) or gemini.models.generateContent(...).
// Streaming uses messages.create({ ..., stream: true }) or models.generateContentStream(...).
```

Gemini chat sessions created with `gemini.chats.create()` also record
`sendMessage()` and `sendMessageStream()`. Anthropic input totals include cache
reads and writes. Gemini input includes tool results and output includes thinking tokens. Embedded card
and SSN scanning applies to captured `prompt_text` and `response_text` only.

Consume streams fully or stop iteration to record completion or abortion. Usage and time to first token are recorded for streams when available (TTFT is
null for non-streaming calls). These wrappers exclude prompt and response text
by default. To avoid duplicate LangChain events for wrapped clients, explicitly
configure `excludeLlmProviders`; the handler excludes all calls for each
specified provider and recognizes the `google_genai` alias for Gemini.

### Optional text capture

Pass `{ captureContent: true }` as the second argument to any chat wrapper:

```ts
const client = obyflow.instrument.openai(new OpenAI(), { captureContent: true });
```

Captured text is processed by the configured redactor before storage, even when
storage redaction is disabled. Redaction detects configured patterns and cannot
guarantee removal of arbitrary secrets. Capture includes conversational user and
assistant/model text across all three providers, excluding system/developer
instructions, tool arguments and results, retrieval blocks, and reasoning content.
Each response choice or candidate is redacted independently. The redactor recognizes
Luhn-valid formatted card numbers and formatted SSNs, including within text. This is not comprehensive detection of all personal data;
do not enable capture for sensitive traffic without reviewing the risk. Text over
65,536 characters per direction is omitted. Review your
redaction configuration and data handling requirements before enabling capture.
Wrapping an already-instrumented client returns it unchanged, retaining its original
capture settings.

### Application logs

```ts
const pinoLogger = pino({}, obyflow.instrument.pino());
const winstonLogger = winston.createLogger({ transports: [obyflow.instrument.winston()] });
```

```python
logging.getLogger().addHandler(handle.instrument.log_handler())
```

### Sending OTLP from other apps

`obyflow receive` accepts OTLP/HTTP JSON on `/v1/traces` and `/v1/logs`, with optional gzip, up to 4 MB per request. Protobuf and gRPC are not supported.

`GET /healthz` returns HTTP 200 with `{"status":"ok"}` without authentication, even when the ingestion queue is full. Use it as a liveness probe, not a storage readiness check.

| OTLP | Obyflow |
|---|---|
| `service.name`, `deployment.id`, `host.name`, `container.id` | `service`, `deployment_id`, `host`, `container` |
| `gen_ai.system` or `gen_ai.provider.name`, `gen_ai.request.model` or `gen_ai.response.model` | `llm_call` `provider`, `model` |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` | `prompt_tokens`, `completion_tokens` |
| `gen_ai.operation.name` = `embeddings` | `embedding` event |
| `db.system.name`, `db.operation.name` for a vector database | `vector_op` `db_provider`, `operation` |
| `http.request.method`, `http.route`, `url.path` or `url.full`, `http.response.status_code` | `method`, `route`, `url`, `status_code` |
| Span status, HTTP status, log severity number | `severity` |

The SDKs send these attributes too, and carry the full event in `obyflow.*` attributes. A batch sent twice is stored once. Logs from other sources without an `obyflow.event.id` attribute may be duplicated.

## Anomaly detection: Node vs Python

The CLI and the Python SDK's `analysis/` module use separate engines. See the [comparison](./python/obyflow-python/README.md#anomaly-detection-node-vs-python).

## Versioning

`@obyflow/node` and `obyflow-python` are versioned independently and are not required to share a version number. Compatibility between them is defined by the event schema and instrumentation contract they implement, not by matching package versions.

| SDK | Package | Current version |
|---|---|---|
| Node.js | `@obyflow/node` | see `packages/node-sdk/package.json` |
| Python | `obyflow-python` | see `python/obyflow-python/pyproject.toml` |

Any change to the shared event schema, redaction rules, or resource-attribute detection must be applied to both SDKs (see "Cross-SDK parity" in [CONTRIBUTING.md](./CONTRIBUTING.md#cross-sdk-parity)) regardless of their individual version numbers.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) to build from source, run tests and open a pull request.

If Obyflow is useful to you, consider giving the repo a ⭐.

## License

[MIT](./LICENSE) © Anupam Kumar
