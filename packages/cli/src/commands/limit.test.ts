import { describe, it, expect } from "vitest";
import { Command } from "commander";
import { registerTracesCommand } from "./traces.js";
import { registerLogsCommand } from "./logs.js";
import { registerErrorsCommand } from "./errors.js";
import { registerMetricsCommand } from "./metrics.js";

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeErr: () => {} });
  registerTracesCommand(program);
  registerLogsCommand(program);
  registerErrorsCommand(program);
  registerMetricsCommand(program);
  return program;
}

describe("CLI --limit validation", () => {
  for (const cmd of ["traces", "logs", "errors", "metrics"]) {
    for (const bad of ["abc", "0", "-1", "2.5"]) {
      it(`${cmd} rejects --limit ${bad}`, async () => {
        const program = buildProgram();
        await expect(
          program.parseAsync([cmd, "--limit", bad], { from: "user" }),
        ).rejects.toThrow("Limit must be a positive integer.");
      });
    }
  }
});
