import { Command } from "commander";
import chalk from "chalk";
import { rowToEvent } from "@obyflow/core";
import { renderTable, type TableColumn } from "../render/table.js";
import { renderDetailCards } from "../render/detail.js";
import { parseSince, parseTimeWindowOption } from "../render/time.js";
import { loadRedactionConfig } from "../render/redaction.js";
import { runWatchLoop } from "../render/watch.js";
import type { Event } from "@obyflow/core";
import { openExistingStore } from "../open-store.js";
import { parseLimit } from "./limit.js";
import { parseWatch, resolveWatchInterval } from "./watch.js";
import { resolveCliTraceId } from "./trace-id.js";

interface LogsCommandOptions {
  db: string;
  service?: string;
  since?: string;
  limit: number;
  trace?: string;
  detail?: boolean;
  watch?: number | true;
}

const columns: TableColumn<Event>[] = [
  { header: "SERVICE", width: 20, get: (e) => e.service },
  {
    header: "SEVERITY",
    width: 8,
    get: (e) => e.severity ?? "—",
    color: (value, e) => {
      if (e.severity === "error" || e.severity === "critical") return chalk.red(value);
      if (e.severity === "warn") return chalk.yellow(value);
      return value;
    },
  },
  {
    header: "MESSAGE",
    width: 50,
    get: (e) => {
      const msg = e.attributes["message"];
      return typeof msg === "string" ? msg : JSON.stringify(e.attributes);
    },
  },
  { header: "TIMESTAMP", width: 24, get: (e) => e.timestamp },
];

export function registerLogsCommand(program: Command): void {
  program
    .command("logs")
    .description("List log events")
    .option("--db <path>", "path to the obyflow SQLite database", "obyflow.db")
    .option("--service <name>", "filter by service name")
    .option("--since <window>", "time window, e.g. 15m, 2h, 1d", parseTimeWindowOption)
    .option("--limit <n>", "max number of results", parseLimit, 50)
    .option("--trace <id>", "list the logs of one trace, oldest first")
    .option("--detail", "show full detail cards instead of a table")
    .option("--watch [seconds]", "poll and re-render every N seconds (default 2)", parseWatch)
    .action((options: LogsCommandOptions, command: Command) => {
      const redaction = loadRedactionConfig();

      const runOnce = (): void => {
        const store = openExistingStore(program, options.db);
        try {
          const sinceIso = parseSince(options.since);
          let resolvedTraceId: string | undefined;
          if (options.trace) {
            const resolved = resolveCliTraceId(store, options.trace);
            if (!resolved) return;
            resolvedTraceId = resolved;
          }

          const rows = resolvedTraceId
            ? store
                .getByTraceId(resolvedTraceId)
                .filter(
                  (row) =>
                    row.type === "log" &&
                    (!options.service || row.service === options.service) &&
                    (!sinceIso || row.timestamp >= sinceIso),
                )
                .slice(
                  0,
                  command.getOptionValueSource("limit") === "cli"
                    ? options.limit
                    : undefined,
                )
            : store.getRecent({
                type: "log",
                service: options.service,
                sinceIso,
                limit: options.limit,
              });
          const events = rows.map(rowToEvent);

          if (options.detail) {
            console.log(renderDetailCards(events, redaction));
          } else {
            console.log(renderTable(events, columns));
          }

          if (!options.detail && events.length > 0) {
            console.log(chalk.dim(`\n${events.length} log(s). Use --detail for full attributes.`));
          }
        } finally {
          store.close();
        }
      };

      if (options.watch !== undefined) {
        const intervalSeconds = resolveWatchInterval(options.watch);
        runWatchLoop({ intervalSeconds, onTick: runOnce });
      } else {
        runOnce();
      }
    });
}
