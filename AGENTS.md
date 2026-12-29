# AGENTS.md

Instructions for coding agents working in this repository. [CONTRIBUTING.md](./CONTRIBUTING.md) is the full guide and takes precedence if the two differ.

## Layout

- `packages/core`: event model, storage, correlation, redaction, investigation
- `packages/cli`: the `obyflow` CLI, collector and Node MCP server
- `packages/node-sdk`: Node.js SDK
- `packages/adapters/*`: LangChain and vector database instrumentation
- `packages/llm/*`: LLM provider adapters
- `python/obyflow-python`: Python SDK and Python MCP server

## Commands

Node.js 22 or later and pnpm 10. Run from the repository root:

```bash
pnpm install
pnpm build
pnpm test
pnpm lint
pnpm --filter @obyflow/core test   # one package
```

Building a single package's tests may require `pnpm build` at the root first, so its workspace dependencies are built.

Python, run from `python/obyflow-python` inside a virtual environment:

```bash
pip install -e ".[dev]"
pip install ruff pylint
pytest
ruff check .
pylint <changed files>
```

## Rules

- Keep each change to one concern, with no unrelated formatting.
- Add tests for new behavior and a regression test for each bug fix.
- Avoid `any` in TypeScript unless there is a good reason.
- Pin third-party GitHub Actions to a full commit SHA.

## Cross-SDK parity

Node and Python implement the same behavior separately. A change to the event schema, redaction, resource attributes, instrumentation or MCP tools must be made in both, or have a linked follow-up issue for the other SDK.

## Security

- Treat recorded telemetry as untrusted and potentially sensitive.
- Redact events before an MCP tool returns them.
- MCP tools must not change recorded data or create a missing database.
- The MCP stdio servers write only protocol messages to stdout.
- Do not report vulnerabilities in public issues. Follow [SECURITY.md](./SECURITY.md).

## Pull requests

- Write commit messages in the imperative mood.
- Fill in [the pull request template](./.github/pull_request_template.md), and tick only the checks you ran.
