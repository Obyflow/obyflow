# Changelog

All notable changes to the `obyflow` CLI are documented in this file. This project follows [Semantic Versioning](https://semver.org/).

## [1.3.0] - 2026-12-28

This release also covers the `@obyflow/*` packages.

### Added
- `obyflow receive` collects traces and logs from other services over OTLP/HTTP JSON, and the Node SDK can send events to it with `endpoint` and `token`. (#189)
- Application log capture for pino and winston, `obyflow logs --trace <id>`, and `obyflow latency` with p50, p90 and p95 per service and operation. (#189)
- CSV exports include span IDs and resource attributes. (#215)

### Changed
- `obyflow usage` now counts all matching LLM calls by default instead of the newest 1000. (#193)
- Commands that read a database now fail with a clear message when it does not exist. (#195)
- `obyflow prune` also removes old telemetry failure records. (#218)
- The SDKs accept a plain `http` collector endpoint only for loopback addresses. (#194)

### Fixed
- The published `obyflow` 1.2.0 package could not be installed because its dependencies still used `workspace:*`.
- OTLP exports keep span hierarchy and timing, and log records stay distinct from their active span. (#187, #190)
- Invalid `--limit`, `--format`, `--watch` and time window values are now rejected. (#185, #203, #206, #217)
- Invalid configuration is reported without a stack trace. (#205)
- Redaction no longer hides harmless keys such as `author`, and covers more secrets. (#186, #194)
- Weaviate and pgvector distances are now reported as higher-is-better similarity scores. (#210, #221)

### Contributors

Thanks to everyone who contributed to this release: [@quietcircuit-labs](https://github.com/quietcircuit-labs), [@kathking](https://github.com/kathking), [@yuanyuanyuan430](https://github.com/yuanyuanyuan430), [@zakehowell](https://github.com/zakehowell), [@Hasini885](https://github.com/Hasini885), [@Anshieee](https://github.com/Anshieee), [@lowlevelbtw](https://github.com/lowlevelbtw), [@Pyara-Singh](https://github.com/Pyara-Singh), [@kapilrc](https://github.com/kapilrc), [@Siddardha-CH](https://github.com/Siddardha-CH), [@Djekia](https://github.com/Djekia), [@9jaDevo](https://github.com/9jaDevo), and [@AnupamKumar-1](https://github.com/AnupamKumar-1).

## [1.2.0] - 2026-12-25

### Added
- MCP server (`obyflow mcp --db <path>`) exposing `list_errors` and `investigate_trace` tools, so a coding agent can investigate traces with its own model — no LLM provider, API key, or model needs to be configured in Obyflow. (#170, #171)

### Fixed
- Groundedness checks now validate `evidence_refs` against the evidence actually sent to the model, not the untrimmed evidence object, so a reference to an item trimmed out of the prompt no longer counts as grounded. Affects the Anthropic, OpenAI, Gemini, and Ollama adapters. (#175)
- `--since`/`--until` now reject invalid time windows (e.g. `1hr`, `yesterday`) instead of silently misparsing them. (#97)
- Chroma similarity scores are now derived correctly from distance, instead of using raw distance (which is inverted relative to the other vector-store adapters). (#120)

### Contributors

Thanks to everyone who contributed to this release: [@aishpawar06](https://github.com/aishpawar06), [@ysfce](https://github.com/ysfce), [@xuu33030](https://github.com/xuu33030), and [@AnupamKumar-1](https://github.com/AnupamKumar-1).

## [1.1.2] and earlier

See [GitHub releases](https://github.com/Obyflow/obyflow/releases) for prior history.
