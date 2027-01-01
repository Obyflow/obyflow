# Changelog

All notable changes to `obyflow-python` are documented in this file. This project follows [Semantic Versioning](https://semver.org/).

## [1.4.0] - 2027-01-02

### Added
- LangGraph node names are recorded. (#247)
- Package keywords and classifiers.

### Fixed
- ASGI, WSGI and interrupted request recording. (#265, #287, #307)
- LangChain token counts, provider, trace grouping and resource attributes. (#243, #244, #249, #250)
- Vector database results, filters, operators, counts and errors. (#300, #301, #302, #313)
- SQLite transaction safety and invalid numeric values. (#254, #263, #266)
- Severity selection, step failure reasons and preview redaction. (#242, #246, #248)

## [1.3.0] - 2026-12-28

### Added
- Sending events to a collector (`obyflow receive`) with `endpoint` and `token`, and W3C `traceparent` propagation. (#189)
- Application log capture through `handle.instrument.log_handler()`. (#189)
- `get_latency` tool in the MCP server. (#194)

### Changed
- A plain `http` collector endpoint is accepted only for loopback addresses. (#194)
- `investigate_trace` returns errors and slow spans first. (#189)

### Fixed
- Redaction no longer hides harmless keys such as `author`, and covers more secrets. (#186, #194)
- Weaviate and pgvector distances are now reported as higher-is-better similarity scores. (#210, #221)
- `instrument_pgvector_cursor` works with default psycopg2 and psycopg 3 cursors, and no longer takes the rows away from the application. It now returns a proxy, so use the returned cursor. (#220, #222)

### Contributors

Thanks to everyone who contributed to this release: [@kathking](https://github.com/kathking), [@kapilrc](https://github.com/kapilrc), [@Siddardha-CH](https://github.com/Siddardha-CH), and [@AnupamKumar-1](https://github.com/AnupamKumar-1).

## [1.2.0] - 2026-12-25

### Added
- MCP server (`obyflow-mcp`, via the `[mcp]` extra, requires Python ≥ 3.10) exposing `list_errors` and `investigate_trace` tools for coding agents, opening the database read-only, plus a documented [security policy](https://github.com/Obyflow/obyflow/blob/main/SECURITY.md) for how it handles data. (#172)

### Fixed
- Event span-relationship validation now catches invalid parent/child span references. (#133)
- Chroma similarity scores are now derived correctly from distance, instead of using raw distance directly as similarity. (#122)
- 4xx responses are no longer misclassified as high-severity errors in the ASGI/WSGI inbound instrumentation. (#103)

### Contributors

Thanks to everyone who contributed to this release: [@aishpawar06](https://github.com/aishpawar06), Erol, [@Voyagerroc-Pro](https://github.com/Voyagerroc-Pro), and [@AnupamKumar-1](https://github.com/AnupamKumar-1).

## [1.1.2] and earlier

See [GitHub releases](https://github.com/Obyflow/obyflow/releases) for prior history.
