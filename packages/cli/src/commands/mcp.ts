import { Command } from "commander";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  SqliteStore,
  rowToEvent,
  redactEvent,
  investigateTrace,
  findMostSevereTraceInWindow,
  getLatency,
  selectTraceEvents,
} from "@obyflow/core";
import { parseSince } from "../render/time.js";
import { loadRedactionConfig } from "../render/redaction.js";

const MAX_TRACE_EVENTS = 200;
const MAX_NEARBY_EVENTS = 50;

const sinceSchema = z.string().regex(/^\d+(m|h|d)$/, "Use formats like 15m, 2h, 1d");

function textResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

export function createMcpServer(dbPath: string): McpServer {
  const absoluteDbPath = resolve(dbPath);
  const redaction = loadRedactionConfig(dirname(absoluteDbPath));
  const server = new McpServer({
    name: "obyflow",
    version: createRequire(import.meta.url)("../../package.json").version,
  });

  const withStore = <T>(run: (store: SqliteStore) => T) => {
    if (!existsSync(absoluteDbPath)) {
      return errorResult(`Database not found: ${absoluteDbPath}`);
    }
    const store = new SqliteStore(absoluteDbPath, redaction, { readonly: true });
    try {
      return run(store);
    } finally {
      store.close();
    }
  };

  server.registerTool(
    "list_errors",
    {
      description: "List recent error and critical events recorded by Obyflow, with their trace ids",
      inputSchema: {
        since: sinceSchema.optional().describe("Time window, e.g. 15m, 2h, 1d"),
        service: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async ({ since, service, limit }) =>
      withStore((store) => {
        const rows = store.getErrors({ service, sinceIso: parseSince(since), limit: limit ?? 50 });
        return textResult(rows.map((row) => redactEvent(rowToEvent(row), redaction)));
      }),
  );

  server.registerTool(
    "investigate_trace",
    {
      description:
        "Get the evidence for a root-cause investigation: the trace events, anomalies, changes, similar incidents and a confidence rating. nearby_context holds events of the same service that have no trace id, so they may be unrelated. Pass trace_id, or since to pick the trace with the most errors. Base conclusions only on this data and cite event ids.",
      inputSchema: {
        trace_id: z.string().optional(),
        since: sinceSchema.optional().describe("Used when trace_id is omitted"),
        service: z.string().optional().describe("Used with since"),
      },
    },
    async ({ trace_id, since, service }) =>
      withStore((store) => {
        let traceId = trace_id;
        if (!traceId) {
          const sinceIso = parseSince(since);
          if (!sinceIso) return errorResult("Provide trace_id or since.");
          const found = findMostSevereTraceInWindow(store, sinceIso, service);
          if (!found) return errorResult(`No error events found in the last ${since}.`);
          traceId = found;
        }

        const { trace, evidence, confidence } = investigateTrace(store, traceId, {
          evidenceOptions: { redactionConfig: redaction },
          recordIncident: false,
        });
        if (trace.events.length === 0) return errorResult(`Trace not found: ${traceId}`);

        const allEvents = store.getByTraceId(traceId).map(rowToEvent);
        const events = selectTraceEvents(allEvents, MAX_TRACE_EVENTS).map((event) =>
          redactEvent(event, redaction),
        );

        const nearby = trace.nearby_context;
        const nearbyContext = selectTraceEvents(nearby, MAX_NEARBY_EVENTS).map((event) =>
          redactEvent(event, redaction),
        );

        return textResult({
          trace_id: traceId,
          confidence,
          total_events: trace.events.length,
          omitted_events: allEvents.length - events.length,
          events,
          nearby_context: nearbyContext,
          omitted_nearby_events: nearby.length - nearbyContext.length,
          evidence,
        });
      }),
  );

  server.registerTool(
    "get_latency",
    {
      description:
        "Get p50, p90 and p95 latency in milliseconds for each service and operation. Groups marked low_sample have fewer than 20 calls.",
      inputSchema: {
        since: sinceSchema.optional().describe("Time window, e.g. 15m, 2h, 1d"),
        service: z.string().optional(),
      },
    },
    async ({ since, service }) =>
      withStore((store) =>
        textResult(getLatency(store, { service, sinceIso: parseSince(since) }, redaction)),
      ),
  );

  return server;
}

export function registerMcpCommand(program: Command): void {
  program
    .command("mcp")
    .description("Run an MCP server over stdio so a coding agent can investigate, with no LLM API key")
    .option("--db <path>", "path to the obyflow SQLite database", "obyflow.db")
    .action(async (options: { db: string }) => {
      await createMcpServer(options.db).connect(new StdioServerTransport());
    });
}
