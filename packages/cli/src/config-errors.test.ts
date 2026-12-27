import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "@obyflow/core";
import { runCli } from "./cli.js";

describe("CLI configuration errors", () => {
  let dir: string;
  let path: string;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-config-errors-"));
    path = join(dir, "obyflow.config.json");
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  async function expectConfigError(args: string[], contents: string, fragments: string[]) {
    writeFileSync(path, contents, "utf-8");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await runCli(["node", "obyflow", ...args, "--cwd", dir]);

    expect(process.exitCode).toBe(1);
    expect(errors).toHaveBeenCalledTimes(1);
    const output = errors.mock.calls[0].join(" ");
    for (const fragment of fragments) expect(output).toContain(fragment);
    expect(output).not.toMatch(/\n\s+at\s+/);
    expect(readFileSync(path, "utf-8")).toBe(contents);
  }

  it("reports the invalid provider and allowed values without rewriting config", async () => {
    await expectConfigError(
      ["config", "set", "llm.provider", "opnai"],
      JSON.stringify(createDefaultConfig("demo")),
      ["opnai", "anthropic", "openai", "gemini", "ollama", "none"],
    );
  });

  it.each([["config", "list"], ["start", "--no-interactive"]])(
    "reports malformed JSON without a stack (%s %s)",
    async (...args) => {
      await expectConfigError(args, "{bad", [path, "not valid JSON"]);
    },
  );

  it("reports invalid schema fields and their path", async () => {
    const config = createDefaultConfig("demo");
    config.project.name = "";
    await expectConfigError(["config", "list"], JSON.stringify(config), [path, "project.name"]);
  });

  it("reports invalid values other than providers without rewriting config", async () => {
    await expectConfigError(
      ["config", "set", "storage.dbPath", "null"],
      JSON.stringify(createDefaultConfig("demo")),
      [path, "storage.dbPath"],
    );
  });

  it("retains successful config listing", async () => {
    const contents = JSON.stringify(createDefaultConfig("demo"));
    writeFileSync(path, contents, "utf-8");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await runCli(["node", "obyflow", "config", "list", "--cwd", dir]);
    expect(process.exitCode).toBeUndefined();
    expect(errors).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join(" ")).toContain('"name": "demo"');
    expect(readFileSync(path, "utf-8")).toBe(contents);
  });
});
