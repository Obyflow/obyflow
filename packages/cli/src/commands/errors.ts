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

interface ErrorsCommandOptions {
  db: string;
  service?: string;
  since?: string;
  limit: number;
  detail?: boolean;
  watch?: number | true;
}

const columns: TableColumn<Event>[] = [
  { header: "TRACE ID", width: 14, get: (e) => (e.trace_id ?? "—").slice(0, 12) },
  { header: "SERVICE", width: 20, get: (e) => e.service },
  { header: "TYPE", width: 10, get: (e) => e.type },
  {
    header: "SEVERITY",
    width: 8,
    get: (e) => e.severity ?? "—",
    color: (value) => chalk.red(value),
  },
  { header: "TIMESTAMP", width: 24, get: (e) => e.timestamp },
];

export function registerErrorsCommand(program: Command): void {
  program
    .command("errors")
    .description("List events with severity error or critical, across all event types")
    .option("--db <path>", "path to the obyflow SQLite database", "obyflow.db")
    .option("--service <name>", "filter by service name")
    .option("--since <window>", "time window, e.g. 15m, 2h, 1d", parseTimeWindowOption)
    .option("--limit <n>", "max number of results", parseLimit, 50)
    .option("--detail", "show full detail cards instead of a table")
    .option("--watch [seconds]", "poll and re-render every N seconds (default 2)", parseWatch)
    .action((options: ErrorsCommandOptions) => {
      const redaction = loadRedactionConfig();

      const runOnce = (): void => {
        const store = openExistingStore(program, options.db);
        try {
          const rows = store.getErrors({
            service: options.service,
            sinceIso: parseSince(options.since),
            limit: options.limit,
          });
          const events = rows.map(rowToEvent);

          if (options.detail) {
            console.log(renderDetailCards(events, redaction));
          } else {
            console.log(renderTable(events, columns));
          }

          if (!options.detail && events.length > 0) {
            console.log(chalk.dim(`\n${events.length} error(s). Use --detail for full attributes.`));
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
