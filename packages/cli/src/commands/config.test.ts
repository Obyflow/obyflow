import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { registerInitCommand } from "./init.js";
import { registerConfigCommand } from "./config.js";

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerInitCommand(program);
  registerConfigCommand(program);
  return program;
}

describe("obyflow config", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("set persists a value and get reads it back", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const program = buildProgram();
    await program.parseAsync(["init", "--cwd", dir], { from: "user" });
    await program.parseAsync(
      ["config", "set", "storage.dbPath", "custom.db", "--cwd", dir],
      { from: "user" },
    );
    logSpy.mockClear();
    await program.parseAsync(["config", "get", "storage.dbPath", "--cwd", dir], {
      from: "user",
    });

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();
    expect(output).toContain("custom.db");
  });

  it("config llm --provider anthropic updates and persists the provider", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const program = buildProgram();
    await program.parseAsync(["init", "--cwd", dir], { from: "user" });
    await program.parseAsync(
      ["config", "llm", "--provider", "anthropic", "--cwd", dir],
      { from: "user" },
    );
    logSpy.mockRestore();

    const config = JSON.parse(readFileSync(join(dir, "obyflow.config.json"), "utf-8"));
    expect(config.llm.provider).toBe("anthropic");
  });

  it("exits nonzero for an unknown llm provider and leaves the config unchanged", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-"));
    const originalExitCode = process.exitCode;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const program = buildProgram();

    try {
      await program.parseAsync(["init", "--cwd", dir], { from: "user" });
      process.exitCode = undefined;
      const configPath = join(dir, "obyflow.config.json");
      const before = readFileSync(configPath, "utf-8");
      await program.parseAsync(
        ["config", "llm", "--provider", "foo", "--cwd", dir],
        { from: "user" },
      );

      const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(output).toContain('Invalid provider "foo"');
      expect(readFileSync(configPath, "utf-8")).toBe(before);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = originalExitCode;
      logSpy.mockRestore();
    }
  });

  it("config list falls back to defaults without writing a file when none exists", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const program = buildProgram();
    await program.parseAsync(["config", "list", "--cwd", dir], { from: "user" });

    logSpy.mockRestore();
    expect(existsSync(join(dir, "obyflow.config.json"))).toBe(false);
  });

  it("config get reports an unknown key", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const program = buildProgram();
    await program.parseAsync(["init", "--cwd", dir], { from: "user" });
    await program.parseAsync(["config", "get", "not.a.real.key", "--cwd", dir], {
      from: "user",
    });

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();
    expect(output).toContain("Unknown config key");
  });

  it("config get with an unknown key exits with code 1", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = buildProgram();
    await program.parseAsync(["init", "--cwd", dir], { from: "user" });
    await program.parseAsync(["config", "get", "llm.provder", "--cwd", dir], {
      from: "user",
    });

    logSpy.mockRestore();
    expect(process.exitCode).toBe(1);
    process.exitCode = originalExitCode;
  });

  it("config get still reads a whole section", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = buildProgram();
    await program.parseAsync(["init", "--cwd", dir], { from: "user" });
    logSpy.mockClear();
    await program.parseAsync(["config", "get", "llm", "--cwd", dir], { from: "user" });

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();
    expect(process.exitCode).toBeUndefined();
    expect(output).toContain("provider");
    process.exitCode = originalExitCode;
  });

  it("config set rejects an unknown key and writes nothing", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = buildProgram();
    await program.parseAsync(["config", "set", "llm.provder", "openai", "--cwd", dir], {
      from: "user",
    });

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();
    expect(process.exitCode).toBe(1);
    expect(output).toContain("Unknown config key: llm.provder");
    expect(output).toContain("llm.provider");
    expect(existsSync(join(dir, "obyflow.config.json"))).toBe(false);
    process.exitCode = originalExitCode;
  });
});
