import { readFileSync } from "node:fs";
import { Command, InvalidArgumentError } from "commander";
import chalk from "chalk";
import { z } from "zod";
import { ConfigValidationError, configExists, resolveConfigPath, rowToEvent } from "@obyflow/core";
import { estimateCostUsd, type TokenPriceOverride } from "@obyflow/llm-core";
import { renderTable, type TableColumn } from "../render/table.js";
import { parseSince, parseTimeWindowOption } from "../render/time.js";
import { openExistingStore } from "../open-store.js";
import { parseLimit } from "./limit.js";

const UsageConfigSchema = z.object({
  usage: z.object({
    pricing: z.record(z.string().min(1), z.strictObject({
      inputUsdPerMillionTokens: z.number().nonnegative(),
      outputUsdPerMillionTokens: z.number().nonnegative(),
    })).optional(),
  }).optional(),
});

function loadUsagePricing(path: string): Record<string, TokenPriceOverride> | undefined {
  const raw = readFileSync(path, "utf-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigValidationError(`Config file at ${path} is not valid JSON`, undefined);
  }
  const result = UsageConfigSchema.safeParse(parsed);
  if (!result.success) {
    const details = result.error.issues.map(
      (issue) => `${issue.path.map(String).join(".") || "config"}: ${issue.message}`,
    ).join("; ");
    throw new ConfigValidationError(
      `Config file at ${path} failed validation: ${details}`,
      result.error.issues,
    );
  }
  return result.data.usage?.pricing;
}

interface UsageCommandOptions {
  cwd: string;
  config?: string;
  db: string;
  service?: string;
  since?: string;
  limit?: number;
  format: "table" | "json";
}

interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  hasUnknownCost: boolean;
}

interface UsageRow extends UsageTotals {
  service: string;
}

function parseFormat(value: string): UsageCommandOptions["format"] {
  if (value !== "table" && value !== "json") {
    throw new InvalidArgumentError("Format must be table or json.");
  }
  return value;
}

function formatTokens(n: number): string {
  return n.toLocaleString("en-US");
}

function formatCost(row: UsageTotals): string {
  if (row.costUsd === 0 && row.hasUnknownCost) return "—";
  const suffix = row.hasUnknownCost ? "+" : "";
  return `$${row.costUsd.toFixed(4)}${suffix}`;
}

const columns: TableColumn<UsageRow>[] = [
  { header: "SERVICE", width: 22, get: (r) => r.service },
  { header: "CALLS", width: 8, get: (r) => String(r.calls) },
  { header: "INPUT", width: 12, get: (r) => formatTokens(r.inputTokens) },
  { header: "OUTPUT", width: 12, get: (r) => formatTokens(r.outputTokens) },
  { header: "TOTAL", width: 12, get: (r) => formatTokens(r.totalTokens) },
  { header: "EST. COST", width: 12, get: formatCost },
];

export function registerUsageCommand(program: Command): void {
  program
    .command("usage")
    .description("Summarize LLM token consumption and estimated cost from llm_call events, grouped by service")
    .option("--cwd <path>", "project directory for usage pricing config", ".")
    .option("--config <filename>", "pricing config file name (default: obyflow.config.json)")
    .option("--db <path>", "path to the obyflow SQLite database", "obyflow.db")
    .option("--service <name>", "filter by service name")
    .option("--since <window>", "time window, e.g. 15m, 2h, 1d", parseTimeWindowOption)
    .option("--limit <n>", "count only the newest n matching calls (default: all)", parseLimit)
    .option("--format <format>", "table | json", parseFormat, "table")
    .action((options: UsageCommandOptions) => {
      const configPath = resolveConfigPath(options.cwd, options.config);
      const hasConfig = configExists(configPath);
      if (options.config !== undefined && !hasConfig) {
        program.error(`Config file not found: ${configPath}`);
      }
      const pricing = hasConfig ? loadUsagePricing(configPath) : undefined;
      const store = openExistingStore(program, options.db);
      try {
        const filter = {
          type: "llm_call",
          service: options.service,
          sinceIso: parseSince(options.since),
        };
        // One extra row distinguishes truncation from an exact match without a count query.
        const rows = options.limit === undefined
          ? store.exportEvents(filter).reverse()
          : store.getRecent({ ...filter, limit: options.limit + 1 });
        const truncated = options.limit !== undefined && rows.length > options.limit;
        if (truncated) rows.pop();

        const byService = new Map<string, UsageRow>();

        for (const row of rows) {
          const event = rowToEvent(row);
          const attrs = event.attributes as Record<string, unknown>;
          const model = typeof attrs["model"] === "string" ? (attrs["model"] as string) : "unknown";
          const inputTokens =
            typeof attrs["prompt_tokens"] === "number" ? (attrs["prompt_tokens"] as number) : 0;
          const outputTokens =
            typeof attrs["completion_tokens"] === "number" ? (attrs["completion_tokens"] as number) : 0;
          const cost = estimateCostUsd(
            {
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              total_tokens: inputTokens + outputTokens,
            },
            model,
            pricing && Object.hasOwn(pricing, model) ? pricing[model] : undefined,
          );

          const existing = byService.get(event.service) ?? {
            service: event.service,
            calls: 0,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            costUsd: 0,
            hasUnknownCost: false,
          };

          existing.calls += 1;
          existing.inputTokens += inputTokens;
          existing.outputTokens += outputTokens;
          existing.totalTokens += inputTokens + outputTokens;
          if (cost === null) {
            existing.hasUnknownCost = true;
          } else {
            existing.costUsd += cost;
          }

          byService.set(event.service, existing);
        }

        const usageRows = Array.from(byService.values()).sort(
          (a, b) => b.totalTokens - a.totalTokens,
        );

        const totals = usageRows.reduce<UsageTotals>(
          (acc, r) => {
            acc.calls += r.calls;
            acc.inputTokens += r.inputTokens;
            acc.outputTokens += r.outputTokens;
            acc.totalTokens += r.totalTokens;
            acc.costUsd += r.costUsd;
            acc.hasUnknownCost = acc.hasUnknownCost || r.hasUnknownCost;
            return acc;
          },
          {
            calls: 0,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            costUsd: 0,
            hasUnknownCost: false,
          },
        );

        if (options.format === "json") {
          console.log(JSON.stringify({ services: usageRows, totals, truncated }, null, 2));
          return;
        }

        console.log(renderTable(usageRows, columns));

        if (usageRows.length > 0) {
          console.log(
            chalk.dim(
              `\n${totals.calls} llm_call event(s) across ${usageRows.length} service(s)  ·  ${formatTokens(totals.totalTokens)} tokens  ·  est. cost ${formatCost(totals)}`,
            ),
          );
          if (truncated) {
            console.log(chalk.dim(`Showing the newest ${options.limit} calls; older matching calls were omitted.`));
          }
          if (totals.hasUnknownCost) {
            console.log(
              chalk.dim(
                "Some calls used a model with no known pricing; cost is a partial estimate (marked with +).",
              ),
            );
          }
        }
      } finally {
        store.close();
      }
    });
}
