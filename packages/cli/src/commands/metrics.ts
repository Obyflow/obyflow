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

interface MetricsCommandOptions {
  db: string;
  service?: string;
  since?: string;
  limit: number;
  detail?: boolean;
  watch?: number | true;
}

function formatValue(e: Event): string {
  const value = e.attributes["value"];
  const unit = e.attributes["unit"];
  if (value === undefined) return JSON.stringify(e.attributes);
  return unit ? `${value} ${unit}` : String(value);
}

const columns: TableColumn<Event>[] = [
  { header: "SERVICE", width: 20, get: (e) => e.service },
  {
    header: "METRIC",
    width: 24,
    get: (e) => {
      const name = e.attributes["name"];
      return typeof name === "string" ? name : "—";
    },
  },
  { header: "VALUE", width: 14, get: formatValue },
  { header: "TIMESTAMP", width: 24, get: (e) => e.timestamp },
];

export function registerMetricsCommand(program: Command): void {
  program
    .command("metrics")
    .description("List metric events")
    .option("--db <path>", "path to the obyflow SQLite database", "obyflow.db")
    .option("--service <name>", "filter by service name")
    .option("--since <window>", "time window, e.g. 15m, 2h, 1d", parseTimeWindowOption)
    .option("--limit <n>", "max number of results", parseLimit, 50)
    .option("--detail", "show full detail cards instead of a table")
    .option("--watch [seconds]", "poll and re-render every N seconds (default 2)", parseWatch)
    .action((options: MetricsCommandOptions) => {
      const redaction = loadRedactionConfig();

      const runOnce = (): void => {
        const store = openExistingStore(program, options.db);
        try {
          const rows = store.getRecent({
            type: "metric",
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
            console.log(chalk.dim(`\n${events.length} metric(s). Use --detail for full attributes.`));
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
