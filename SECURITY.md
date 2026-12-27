# Security Policy

## Supported versions

Security fixes are made against the latest release and the `main` branch.

## Reporting a vulnerability

Please don't open a public issue, discussion or pull request for a suspected vulnerability.

Report it privately through [GitHub security advisories](https://github.com/Obyflow/obyflow/security/advisories/new). Include:

- The affected package and version
- Steps to reproduce or a proof of concept
- The impact you expect

Don't include real secrets or personal data in the report.

## Data handling

- Events are stored in a local SQLite database. Anyone who can read the file can read its contents.
- Redaction matches known field names and value patterns. It can miss sensitive data, such as secrets written in free-text messages without a recognizable name or format.
- Don't commit `obyflow.db` to version control.

## Collector

`obyflow receive` opens a network port.

- It listens on `127.0.0.1` unless `--host` is set, and any other address requires a bearer token.
- One token is shared by all services.
- It does not terminate TLS. Put a TLS reverse proxy in front of it for remote traffic.
- SDKs redact events before sending them, and the collector redacts them again.
- SDKs refuse a plain `http` endpoint unless it is a loopback address.

## MCP servers

`obyflow mcp` (Node) and `obyflow-mcp` (Python) run over stdio and open no network port.

- Data returned by their tools is sent to your coding agent's model provider.
- Events are redacted before they are returned, unless redaction is disabled in `obyflow.config.json`.
- Recorded events can contain text controlled by your application's users, which may attempt prompt injection. Review your agent's actions before approving them.
- The Python server opens the database read-only.
