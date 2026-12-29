import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { SqliteStore, createDefaultConfig, saveConfig, DEFAULT_CONFIG_FILENAME } from "@obyflow/core";
import { LLMConfigError } from "@obyflow/llm-core";
import { createLLMAdapter } from "../llm/create-adapter.js";
import { registerAskCommand } from "./ask.js";

// With isolate: false, time-options.test.ts can load ask.js before this mock is registered.
// Reset cached modules before imports so ask.js receives the mock regardless of test file order.
vi.hoisted(() => vi.resetModules());
vi.mock("../llm/create-adapter.js", () => ({ createLLMAdapter: vi.fn() }));

describe("obyflow ask exit status", () => {
  let dir: string;
  let dbPath: string;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-ask-"));
    dbPath = join(dir, "populated.db");
    const store = new SqliteStore(dbPath);
    store.insert({
      id: "e1",
      type: "trace",
      trace_id: "trace-1",
      request_id: null,
      service: "checkout-service",
      host: null,
      container: null,
      deployment_id: null,
      timestamp: new Date().toISOString(),
      duration_ms: 12,
      attributes: {},
      severity: null,
    });
    store.close();
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(createLLMAdapter).mockReset();
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function configureProvider(): void {
    const config = createDefaultConfig("test");
    config.llm.provider = "openai";
    saveConfig(join(dir, DEFAULT_CONFIG_FILENAME), config);
  }

  async function ask(...args: string[]): Promise<void> {
    const program = new Command();
    program.exitOverride();
    registerAskCommand(program);
    await program.parseAsync(["ask", "Why?", "--db", dbPath, "--cwd", dir, ...args], { from: "user" });
  }

  function output(): string {
    return vi.mocked(console.log).mock.calls.map((call) => call.join(" ")).join("\n");
  }

  it("reports a missing provider and exits nonzero", async () => {
    await ask("--trace", "trace-1");
    expect(output()).toContain("No LLM provider configured");
    expect(process.exitCode).toBe(1);
    expect(createLLMAdapter).not.toHaveBeenCalled();
  });

  it("exits nonzero when adapter configuration fails", async () => {
    configureProvider();
    vi.mocked(createLLMAdapter).mockImplementation(() => {
      throw new LLMConfigError("Missing API key");
    });
    await ask("--trace", "trace-1");
    expect(output()).toContain("Missing API key");
    expect(process.exitCode).toBe(1);
  });

  it("exits nonzero when the adapter fails to answer", async () => {
    configureProvider();
    const investigate = vi.fn().mockRejectedValue(new Error("Answer failed"));
    vi.mocked(createLLMAdapter).mockReturnValue({ provider: "openai", model: "test", investigate });
    await ask("--trace", "trace-1");
    expect(investigate).toHaveBeenCalledTimes(1);
    expect(output()).toContain("Answer failed");
    expect(process.exitCode).toBe(1);
  });

  it("preserves successful status when search finds no correlated data", async () => {
    await ask("--service", "nonexistent-service");
    expect(output()).toContain("No correlated trace data found");
    expect(process.exitCode).toBeUndefined();
    expect(createLLMAdapter).not.toHaveBeenCalled();
  });
});
