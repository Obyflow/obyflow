import argparse
import json
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Annotated, Any, Dict, List, Optional

from pydantic import Field

try:
    from mcp.server.mcpserver import MCPServer
    from mcp.server.mcpserver.exceptions import ToolError
except ImportError as exc:
    raise ImportError(
        'The Obyflow MCP server needs Python 3.10+ and the mcp extra: '
        'pip install "obyflow-python[mcp]"'
    ) from exc

from .client import _load_redaction_config, row_to_event
from .latency import compute_latency
from .redaction import redact_event

MAX_TRACE_EVENTS = 200

_SINCE_PATTERN = r"^\d+(m|h|d)$"
_UNITS = {"m": "minutes", "h": "hours", "d": "days"}

Since = Annotated[
    Optional[str], Field(pattern=_SINCE_PATTERN, description="Time window, e.g. 15m, 2h, 1d")
]


def _since_iso(since: Optional[str]) -> Optional[str]:
    if not since or not re.match(_SINCE_PATTERN, since):
        return None
    delta = timedelta(**{_UNITS[since[-1]]: int(since[:-1])})
    start = datetime.now(timezone.utc) - delta
    return start.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _select_trace_rows(rows: List[sqlite3.Row]) -> List[sqlite3.Row]:
    if len(rows) <= MAX_TRACE_EVENTS:
        return rows

    def rank(index: int):
        row = rows[index]
        failed = row["severity"] in ("error", "critical") or (
            json.loads(row["attributes"]).get("status") == "error"
        )
        return (not failed, -(row["duration_ms"] or 0))

    chosen = sorted(sorted(range(len(rows)), key=rank)[:MAX_TRACE_EVENTS])
    return [rows[index] for index in chosen]


def _error_rows(
    conn: sqlite3.Connection, service: Optional[str], since_iso: Optional[str], limit: int
) -> List[sqlite3.Row]:
    conditions = ["severity IN ('error', 'critical')"]
    params: List[Any] = []
    if service:
        conditions.append("service = ?")
        params.append(service)
    if since_iso:
        conditions.append("timestamp >= ?")
        params.append(since_iso)
    where = " AND ".join(conditions)
    return conn.execute(
        f"SELECT * FROM events WHERE {where} ORDER BY timestamp DESC LIMIT ?",
        (*params, limit),
    ).fetchall()


def _most_severe_trace(
    conn: sqlite3.Connection, service: Optional[str], since_iso: str  # noqa: FA100
) -> Optional[str]:  # noqa: FA100
    # Count all errors; match Node's tie-break by newest matching error, then trace ID.
    conditions = [
        "severity IN ('error', 'critical')",
        "trace_id IS NOT NULL",
        "trace_id <> ''",
        "timestamp >= ?",
    ]
    params = [since_iso]
    # Unary + disables the service/trace indexes for these expressions, so SQLite
    # can use the timestamp range index rather than scan historical traces.
    if service:
        conditions.append("+service = ?")
        params.append(service)
    where = " AND ".join(conditions)
    row = conn.execute(
        f"SELECT trace_id FROM events WHERE {where} GROUP BY +trace_id "
        "ORDER BY COUNT(*) DESC, MAX(timestamp) DESC, trace_id ASC LIMIT 1",
        params,
    ).fetchone()
    return row["trace_id"] if row else None


def create_mcp_server(db_path: str = "obyflow.db") -> MCPServer:
    path = Path(db_path).resolve()
    redaction = _load_redaction_config(None, path.parent)
    server = MCPServer("obyflow")

    def connect() -> sqlite3.Connection:
        if not path.exists():
            raise ToolError(f"Database not found: {path}")
        conn = sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)
        conn.row_factory = sqlite3.Row
        return conn

    def serialize(rows: List[sqlite3.Row]) -> List[Dict[str, Any]]:
        return [
            redact_event(row_to_event(row), redaction).model_dump(mode="json") for row in rows
        ]

    @server.tool(
        description="List recent error and critical events recorded by Obyflow, "
        "with their trace ids",
        structured_output=False,
    )
    def list_errors(
        since: Since = None,
        service: Optional[str] = None,
        limit: Annotated[int, Field(ge=1, le=200)] = 50,
    ) -> str:
        with closing(connect()) as conn:
            rows = _error_rows(conn, service, _since_iso(since), limit)
            return json.dumps(serialize(rows), indent=2)

    @server.tool(
        description="Get the events of one trace for a root-cause investigation. Pass "
        "trace_id, or since to pick the trace with the most errors. Base conclusions "
        "only on this data and cite event ids.",
        structured_output=False,
    )
    def investigate_trace(
        trace_id: Optional[str] = None,
        since: Since = None,
        service: Optional[str] = None,
    ) -> str:
        with closing(connect()) as conn:
            target = trace_id
            if not target:
                since_iso = _since_iso(since)
                if not since_iso:
                    raise ToolError("Provide trace_id or since.")
                target = _most_severe_trace(conn, service, since_iso)
                if target is None:
                    raise ToolError(f"No error events found in the last {since}.")

            rows = conn.execute(
                "SELECT * FROM events WHERE trace_id = ? ORDER BY timestamp ASC", (target,)
            ).fetchall()
            if not rows:
                raise ToolError(f"Trace not found: {target}")

            selected = _select_trace_rows(rows)
            return json.dumps(
                {
                    "trace_id": target,
                    "total_events": len(rows),
                    "omitted_events": len(rows) - len(selected),
                    "events": serialize(selected),
                },
                indent=2,
            )

    @server.tool(
        description="Get p50, p90 and p95 latency in milliseconds for each service "
        "and operation. Groups marked low_sample have fewer than 20 calls.",
        structured_output=False,
    )
    def get_latency(since: Since = None, service: Optional[str] = None) -> str:
        conditions = ["type IN ('trace', 'llm_call', 'vector_op')"]
        params: List[Any] = []
        if service:
            conditions.append("service = ?")
            params.append(service)
        since_iso = _since_iso(since)
        if since_iso:
            conditions.append("timestamp >= ?")
            params.append(since_iso)
        where = " AND ".join(conditions)
        with closing(connect()) as conn:
            rows = conn.execute(f"SELECT * FROM events WHERE {where}", params)
            events = (redact_event(row_to_event(row), redaction) for row in rows)
            return json.dumps(compute_latency(events), indent=2)

    return server


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="obyflow-mcp",
        description="Run an Obyflow MCP server over stdio",
    )
    parser.add_argument("--db", default="obyflow.db", help="path to the obyflow SQLite database")
    args = parser.parse_args()
    create_mcp_server(args.db).run("stdio")


if __name__ == "__main__":
    main()
