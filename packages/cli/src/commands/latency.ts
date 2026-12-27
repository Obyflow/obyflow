import { Command } from "commander";
import chalk from "chalk";
import { getLatency, type LatencyGroup } from "@obyflow/core";
import { renderTable, type TableColumn } from "../render/table.js";
import { parseSince, parseTimeWindowOption } from "../render/time.js";
import { loadRedactionConfig } from "../render/redaction.js";
import { openExistingStore } from "../open-store.js";

interface LatencyCommandOptions {
  db: string;
  service?: string;
  since?: string;
}

function formatMs(value: number): string {
  return `${Math.round(value * 10) / 10}ms`;
}

const columns: TableColumn<LatencyGroup>[] = [
  { header: "SERVICE", width: 20, get: (g) => g.service },
  { header: "KIND", width: 8, get: (g) => g.kind },
  { header: "OPERATION", width: 48, get: (g) => g.operation },
  { header: "COUNT", width: 8, get: (g) => String(g.count) },
  { header: "P50", width: 10, get: (g) => formatMs(g.p50) },
  { header: "P90", width: 10, get: (g) => formatMs(g.p90) },
  { header: "P95", width: 10, get: (g) => formatMs(g.p95) },
  {
    header: "NOTE",
    width: 10,
    get: (g) => (g.low_sample ? "low sample" : ""),
    color: (value) => chalk.yellow(value),
  },
];

export function registerLatencyCommand(program: Command): void {
  program
    .command("latency")
    .description("Show p50, p90 and p95 latency for each service and operation")
    .option("--db <path>", "path to the obyflow SQLite database", "obyflow.db")
    .option("--service <name>", "filter by service name")
    .option("--since <window>", "time window, e.g. 15m, 2h, 1d", parseTimeWindowOption)
    .action((options: LatencyCommandOptions) => {
      const store = openExistingStore(program, options.db);
      try {
        const groups = getLatency(
          store,
          { service: options.service, sinceIso: parseSince(options.since) },
          loadRedactionConfig(),
        );
        console.log(renderTable(groups, columns));
      } finally {
        store.close();
      }
    });
}
