import { existsSync } from "node:fs";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { registerExportCommand } from "./export.js";

function program(): Command {
  const command = new Command();
  command.exitOverride();
  command.configureOutput({ writeErr: () => {} });
  registerExportCommand(command);
  return command;
}

describe("export options", () => {
  it.each(["abc", "0", "-1", "1.5", "1e3", "9007199254740992"])(
    "rejects invalid limit %s before opening a database",
    async (limit) => {
      const db = "invalid-export-options-test.db";
      await expect(program().parseAsync(["export", "--db", db, "--limit", limit], { from: "user" }))
        .rejects.toMatchObject({ code: "commander.invalidArgument", message: expect.stringContaining("positive integer") });
      expect(existsSync(db)).toBe(false);
    },
  );

  it("rejects an invalid format before opening a database", async () => {
    const db = "invalid-export-options-test.db";
    await expect(program().parseAsync(["export", "--db", db, "--format", "cvs"], { from: "user" }))
      .rejects.toMatchObject({ code: "commander.invalidArgument", message: expect.stringContaining("json, csv, or otlp") });
    expect(existsSync(db)).toBe(false);
  });

  it.each(["json", "csv", "otlp"])("accepts %s with a positive limit", async (format) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await program().parseAsync(["export", "--db", ":memory:", "--format", format, "--limit", "2"], { from: "user" });
      expect(log).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });
});
