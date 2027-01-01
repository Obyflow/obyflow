# obyflow

**AI-native, CLI-first observability for tracing, debugging, and understanding modern applications** — LLM calls, vector-store queries, and framework (LangChain) steps included.

Obyflow captures structured events locally (SQLite, no external backend required), correlates them into traces, and uses an LLM of your choice to turn raw evidence into a plain-English investigation of what went wrong.

Works with LangChain, LangGraph, Pinecone, Qdrant, Weaviate, Chroma, Milvus and pgvector. Instrument Node.js or Python apps.

```bash
npx obyflow init                                # detect the project, write obyflow.config.json
npx obyflow start                                # initialize local SQLite storage
npx obyflow config llm --provider anthropic      # pick an LLM provider for investigations
npx obyflow investigate --since 1h               # AI-assisted root-cause investigation
npx obyflow ask "why did checkout fail today?"
```

## Install

```bash
npm install -g obyflow
# or just use npx, no install needed:
npx obyflow --help
```

Requires Node.js ≥ 22.

## What it does

- **Structured event model** — 10 typed event kinds (`trace`, `log`, `metric`, `error`, `embedding`, `vector_op`, `chain`, `tool_call`, `llm_call`, `custom`)
- **Trace correlation** — joins events by trace/span/request id into a single correlated trace across services
- **Anomaly detection** — statistical baselining (mean/stddev and median/MAD) with z-scored deviations
- **Evidence graph & diagnosis engines** — purpose-built diagnosis for LangChain/LangGraph/LlamaIndex chain failures and vector-DB retrieval issues
- **"What changed" correlation** — correlates incidents against deployments, git commits, config changes, feature flags, and dependency changes
- **Confidence scoring** — HIGH/MEDIUM/LOW investigation confidence based on evidence volume and correlation strength
- **Incident memory** — fingerprints incidents and surfaces similar past incidents, learning from recorded resolutions
- **Telemetry health checks** — detects dropped events and coverage gaps in your instrumentation
- **AI-assisted investigation** — evidence-backed root-cause summaries with grounding validation (flags LLM citations that don't match real evidence) and token-budget-aware context trimming
- **Token usage & cost tracking** — per-service token consumption and estimated USD cost, built-in pricing tables for Claude/GPT/Gemini
- **Resilient LLM calls** — automatic retry with exponential backoff on rate limits and transient failures
- **Redaction** — configurable field-level and pattern-based redaction (passwords, tokens, credit cards, SSNs, API keys) applied at ingestion or evidence time
- **Pluggable LLM providers** — Anthropic, OpenAI, Gemini, Ollama, or `none` (evidence-only mode, no LLM key required)
- **Data export** — JSON, CSV, or OpenTelemetry OTLP
- **Live-updating views** — `--watch` to poll and re-render traces/logs/metrics/errors as new events arrive

## Commands

```bash
npx obyflow init                                # detect the project, write obyflow.config.json
npx obyflow start                                # initialize local SQLite storage
npx obyflow config llm --provider anthropic      # pick an LLM provider for investigations
npx obyflow traces                               # list recent traces
npx obyflow logs                                 # list log events
npx obyflow metrics                              # list metric events
npx obyflow latency --since 1h                   # p50, p90 and p95 per service and operation
npx obyflow receive                              # collect traces and logs from other services
npx obyflow errors                               # list error/critical severity events
npx obyflow services                             # list observed services with event/error counts
npx obyflow usage                                # summarize tokens and estimated cost for all matching calls by service
npx obyflow usage --since 1h --limit 500         # newest 500 calls in the last hour; reports if older calls were omitted
npx obyflow usage --format json                  # machine-readable per-service and overall totals
npx obyflow investigate <traceId>                # AI-assisted root-cause investigation
npx obyflow investigate --since 1h               # investigate the worst incident in a time window
npx obyflow ask "why did checkout fail today?"
npx obyflow incident summarize                   # summarize the most severe incidents in a time window
npx obyflow incident resolve <traceId> --status resolved   # record how an incident was actually resolved
npx obyflow export --format csv --out events.csv # export events as JSON, CSV, or OTLP
npx obyflow prune --older-than 30d --dry-run      # preview deletion counts
npx obyflow prune --older-than 30d --yes          # delete old events and telemetry failure records
npx obyflow config list                          # show the current config
npx obyflow mcp --db obyflow.db                  # run an MCP server for your coding agent
```

The JSON usage report contains `services`, `totals`, and `truncated` (true when
`--limit` omitted older matching calls). Service and overall totals include
`calls`, `inputTokens`, `outputTokens`, `totalTokens`, `costUsd` (unrounded,
known costs only), and `hasUnknownCost` (true if any counted calls are unpriced).
Each service row also includes its `service` name. Even an empty report has
an empty services array and zero totals. The default format is unchanged.

The read commands (`traces`, `logs`, `metrics`, `errors`, `usage`, `export`) accept `--db <path>`, `--service <name>`, and `--since <window>` (e.g. `15m`, `2h`, `1d`); `traces`/`logs`/`metrics`/`errors` also support `--detail` and `--watch [seconds]`. Run `npx obyflow <command> --help` for the full flag list on any command.

For custom models or deployment-specific prices, edit the optional
`usage.pricing` section of the project's `obyflow.config.json`:

```json
{
  "usage": {
    "pricing": {
      "custom/model-v1": {
        "inputUsdPerMillionTokens": 0.10,
        "outputUsdPerMillionTokens": 0.20
      }
    }
  }
}
```

These are illustrative USD rates **per million tokens**, not per request.
Model keys match the recorded model name exactly (case-sensitive), take
precedence over built-in prices, and may use zero rates for free models.
Other models still use built-in pricing when known, otherwise they are
reported as unpriced. Rates must be finite nonnegative numbers, and both are
required. Costs remain unrounded until display. Rates affect only the
`usage` report and do not modify stored events or model calls.

Use `obyflow usage --cwd path/to/project` to select a project config or
`obyflow usage --config path/to/obyflow.config.json` to select a specific file.
If no default config exists or the file has no `usage` section, usage uses the
built-in prices. A missing explicit file, malformed JSON, or invalid `usage`
section is an error rather than a silent fallback. The `usage` command validates
only its own section; malformed usage pricing does not invalidate redaction
or the shared project config used by other commands.

The prune command removes events and telemetry failure records strictly older than the specified cutoff. Use `--dry-run` to show the counts without deleting anything; `--yes` confirms deletion. Incident history is retained so Obyflow can find similar past incidents.

## Collector health checks

`npx obyflow receive --db obyflow.db` accepts `GET /healthz` for liveness probes (for example, `curl http://127.0.0.1:4318/healthz`). It returns HTTP 200 and `{"status":"ok"}` without a bearer token, even when the ingestion queue is full. Ingestion routes still require authentication when a token is configured. This checks that the HTTP server responds, not database or ingestion readiness.

The collector binds to `127.0.0.1` by default. To allow a probe from outside the collector's host or container, bind it to an appropriate reachable address (for example, `--host 0.0.0.0`). A non-loopback bind requires `--token` or `OBYFLOW_TOKEN` to protect ingestion; the health endpoint itself remains unauthenticated. Restrict network access and use a TLS reverse proxy for remote traffic.

## Use with a coding agent (MCP)

Let your coding agent investigate with its own model. No LLM provider, API key or model needs to be configured in Obyflow. Add this to your agent's MCP config, using an absolute database path:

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

It provides `list_errors`, `investigate_trace` and `get_latency`. Data returned by these tools is sent to your agent's model. See the [MCP guide](https://github.com/Obyflow/obyflow#use-with-a-coding-agent-mcp) for details.

## Instrumenting your app

This CLI reads events written by the Obyflow SDKs. Instrument your app with:

- **Node.js**: [`@obyflow/node`](https://www.npmjs.com/package/@obyflow/node)
- **Python**: [`obyflow-python`](https://pypi.org/project/obyflow-python/)

```ts
import { start } from "@obyflow/node";
const obyflow = start({ service: "checkout-api" });
```

## Links

- [Full documentation and repository](https://github.com/Obyflow/obyflow)
- [Changelog](https://github.com/Obyflow/obyflow/blob/main/packages/cli/CHANGELOG.md)
- [Report an issue](https://github.com/Obyflow/obyflow/issues)
- [Contributing guide](https://github.com/Obyflow/obyflow/blob/main/CONTRIBUTING.md)

## License

MIT © Anupam Kumar
