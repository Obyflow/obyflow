# Changelog

All notable changes to the `obyflow` CLI are documented in this file. This project follows [Semantic Versioning](https://semver.org/).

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
