import { describe, it, expect } from "vitest";
import { Command } from "commander";
import { registerTracesCommand } from "./traces.js";
import { registerLogsCommand } from "./logs.js";
import { registerErrorsCommand } from "./errors.js";
import { registerMetricsCommand } from "./metrics.js";
import { parseWatch, resolveWatchInterval } from "./watch.js";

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

const commands = ["traces", "logs", "errors", "metrics"];

describe("CLI --watch validation", () => {
  it("accepts positive intervals and keeps the two-second default", () => {
    expect(parseWatch("2")).toBe(2);
    expect(parseWatch("0.5")).toBe(0.5);
    expect(parseWatch("15")).toBe(15);
    expect(resolveWatchInterval(true)).toBe(2);
    expect(resolveWatchInterval(5)).toBe(5);
  });

  for (const bad of ["abc", "0", "-1", "2.5s", "Infinity", "NaN"]) {
    it(`rejects --watch=${bad}`, () => {
      expect(() => parseWatch(bad)).toThrow("Watch interval must be a positive number of seconds.");
    });
  }

  for (const cmd of commands) {
    it(`${cmd} rejects a non-numeric --watch value`, async () => {
      const program = buildProgram();
      await expect(
        program.parseAsync([cmd, "--watch=abc"], { from: "user" }),
      ).rejects.toThrow("Watch interval must be a positive number of seconds.");
    });

    it(`${cmd} uses the shared watch parser`, () => {
      const program = buildProgram();
      const command = program.commands.find((entry) => entry.name() === cmd);
      const option = command?.options.find((entry) => entry.long === "--watch");
      expect(option?.parseArg).toBe(parseWatch);
    });
  }
});
