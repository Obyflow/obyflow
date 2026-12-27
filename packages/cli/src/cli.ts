import { Command } from "commander";
import { ConfigValidationError } from "@obyflow/core";
import { createRequire } from "node:module";
import { registerInitCommand } from "./commands/init.js";
import { registerStartCommand } from "./commands/start.js";
import { registerConfigCommand } from "./commands/config.js";
import { registerTracesCommand } from "./commands/traces.js";
import { registerLogsCommand } from "./commands/logs.js";
import { registerMetricsCommand } from "./commands/metrics.js";
import { registerErrorsCommand } from "./commands/errors.js";
import { registerServicesCommand } from "./commands/services.js";
import { registerUsageCommand } from "./commands/usage.js";
import { registerInvestigateCommand } from "./commands/investigate.js";
import { registerAskCommand } from "./commands/ask.js";
import { registerIncidentCommand } from "./commands/incident.js";
import { registerExportCommand } from "./commands/export.js";
import { registerPruneCommand } from "./commands/prune.js";
import { registerMcpCommand } from "./commands/mcp.js";
import { registerLatencyCommand } from "./commands/latency.js";
import { registerReceiveCommand } from "./commands/receive.js";

export function buildCli(): Command {
  const program = new Command();

  program
    .name("obyflow")
    .description("AI-native, CLI-first observability and debugging platform")
    .version(createRequire(import.meta.url)("../package.json").version);

  registerInitCommand(program);
  registerStartCommand(program);
  registerConfigCommand(program);
  registerTracesCommand(program);
  registerLogsCommand(program);
  registerMetricsCommand(program);
  registerErrorsCommand(program);
  registerServicesCommand(program);
  registerUsageCommand(program);
  registerInvestigateCommand(program);
  registerAskCommand(program);
  registerIncidentCommand(program);
  registerExportCommand(program);
  registerPruneCommand(program);
  registerMcpCommand(program);
  registerLatencyCommand(program);
  registerReceiveCommand(program);

  return program;
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  try {
    await buildCli().parseAsync(argv);
  } catch (err) {
    if (!(err instanceof ConfigValidationError)) throw err;
    console.error(err.message);
    process.exitCode = 1;
  }
}
