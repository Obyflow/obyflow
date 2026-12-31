import { describe, it, expect, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { SqliteStore } from "@obyflow/core";
import { registerUsageCommand } from "./usage.js";

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeErr: () => {} });
  registerUsageCommand(program);
  return program;
}

function seedLlmCalls(
  dbPath: string,
  calls: Array<{ service: string; model: string; promptTokens: number; completionTokens: number }>,
): void {
  const store = new SqliteStore(dbPath);
  const now = Date.now();
  store.insertMany(
    calls.map((call, i) => ({
      id: `llm-${i}`,
      type: "llm_call",
      trace_id: `trace-${i}`,
      request_id: null,
      service: call.service,
      host: null,
      container: null,
      deployment_id: null,
      timestamp: new Date(now - i * 1000).toISOString(),
      duration_ms: 120,
      attributes: {
        model: call.model,
        provider: "anthropic",
        prompt_tokens: call.promptTokens,
        completion_tokens: call.completionTokens,
      },
      severity: null,
    })),
  );
  store.close();
}

describe("obyflow usage", () => {
  let dir: string;

  afterEach(() => {
    vi.restoreAllMocks();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("uses configured exact model prices without rounding individual calls", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "test.db");
    writeFileSync(join(dir, "obyflow.config.json"), JSON.stringify({
      project: { name: "test" },
      storage: {},
      llm: {},
      redaction: {},
      usage: { pricing: {
        "custom/model": { inputUsdPerMillionTokens: 0.1, outputUsdPerMillionTokens: 0.2 },
        "gpt-4o-mini": { inputUsdPerMillionTokens: 0, outputUsdPerMillionTokens: 0 },
      } },
    }));
    seedLlmCalls(dbPath, [
      ...Array.from({ length: 1000 }, () => ({ service: "custom", model: "custom/model", promptTokens: 200, completionTokens: 30 })),
      { service: "free", model: "gpt-4o-mini", promptTokens: 1_000_000, completionTokens: 1_000_000 },
      { service: "built-in", model: "gpt-4.1", promptTokens: 1_000_000, completionTokens: 0 },
      { service: "unpriced", model: "custom/model-v2", promptTokens: 1_000_000, completionTokens: 0 },
      { service: "unpriced", model: "constructor", promptTokens: 1_000_000, completionTokens: 0 },
    ]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await buildProgram().parseAsync(["usage", "--db", dbPath, "--cwd", dir], { from: "user" });

    const output = log.mock.calls.flat().join("\n");
    expect(output).toMatch(/custom[^\n]*\$0\.0260/);
    expect(output).toMatch(/free[^\n]*\$0\.0000/);
    expect(output).toMatch(/built-in[^\n]*\$2\.0000/);
    expect(output).toMatch(/unpriced[^\n]*—/);
    expect(output).toContain("est. cost $2.0260+");
  });

  it("does not silently use built-in prices when an explicit config is missing", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "test.db");
    seedLlmCalls(dbPath, []);
    await expect(buildProgram().parseAsync(
      ["usage", "--db", dbPath, "--config", join(dir, "missing.json")], { from: "user" },
    )).rejects.toThrow("Config file not found");
  });

  it.each([
    [{ redaction: { fields: ["customerEmail"] } }, "$0.1500"],
    [{ project: { name: "test" } }, "$0.1500"],
    [{ usage: { pricing: { "gpt-4o-mini": { inputUsdPerMillionTokens: 0, outputUsdPerMillionTokens: 0 } } } }, "$0.0000"],
    [{ project: null, usage: { pricing: { "gpt-4o-mini": { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 2 } } } }, "$1.0000"],
  ] as const)("validates only the usage section in a partial config: %j", async (config, cost) => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "test.db");
    writeFileSync(join(dir, "obyflow.config.json"), JSON.stringify(config));
    seedLlmCalls(dbPath, [{ service: "api", model: "gpt-4o-mini", promptTokens: 1_000_000, completionTokens: 0 }]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await buildProgram().parseAsync(["usage", "--db", dbPath, "--cwd", dir], { from: "user" });
    expect(log.mock.calls.flat().join("\n")).toContain(`est. cost ${cost}`);
  });

  it.each([
    ['{"inputUsdPerMillionTokens":-1,"outputUsdPerMillionTokens":1}', "usage.pricing.custom.inputUsdPerMillionTokens"],
    ['{"inputUsdPerMillionTokens":"1","outputUsdPerMillionTokens":1}', "usage.pricing.custom.inputUsdPerMillionTokens"],
    ['{"inputUsdPerMillionTokens":1}', "usage.pricing.custom.outputUsdPerMillionTokens"],
    ['{"inputUsdPerMillionTokens":null,"outputUsdPerMillionTokens":1}', "usage.pricing.custom.inputUsdPerMillionTokens"],
    ['{"inputUsdPerMillionTokens":1,"outputUsdPerMillionTokens":1,"typo":2}', "usage.pricing.custom"],
    ['{"inputUsdPerMillionTokens":1e400,"outputUsdPerMillionTokens":1}', "usage.pricing.custom.inputUsdPerMillionTokens"],
  ])("rejects invalid pricing before opening the database: %s", async (rate, message) => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "missing.db");
    const configPath = join(dir, "prices.json");
    writeFileSync(configPath, `{"usage":{"pricing":{"custom":${rate}}}}`);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(buildProgram().parseAsync(
      ["usage", "--db", dbPath, "--config", configPath], { from: "user" },
    )).rejects.toThrow(message);
    expect(log).not.toHaveBeenCalled();
    expect(existsSync(dbPath)).toBe(false);
  });

  it.each([
    ["{ invalid JSON", "not valid JSON"],
    ['{"usage":null}', "usage"],
    ['{"usage":{"pricing":[]}}', "usage.pricing"],
    ["[]", "config"],
  ])("reports malformed usage config before opening the database: %s", async (raw, message) => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "missing.db");
    const configPath = join(dir, "prices.json");
    writeFileSync(configPath, raw);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(buildProgram().parseAsync(
      ["usage", "--db", dbPath, "--config", configPath], { from: "user" },
    )).rejects.toThrow(message);
    expect(log).not.toHaveBeenCalled();
    expect(existsSync(dbPath)).toBe(false);
  });

  it("aggregates sub-cent costs before rounding service and overall totals", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "test.db");
    const call = { service: "classifier", model: "gpt-4o-mini", promptTokens: 200, completionTokens: 30 };
    seedLlmCalls(dbPath, [
      ...Array.from({ length: 10_000 }, () => call),
      ...Array.from({ length: 2_500 }, () => ({ ...call, service: "other" })),
    ]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await buildProgram().parseAsync(["usage", "--db", dbPath], { from: "user" });

    const output = log.mock.calls.flat().join("\n");
    expect(output).toMatch(/classifier[^\n]*\$0\.4800/);
    expect(output).toMatch(/other[^\n]*\$0\.1200/);
    expect(output).toContain("est. cost $0.6000");
  });

  it("counts all matching calls even when more than 1000 fall within --since", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "test.db");
    const call = { service: "api", model: "m", promptTokens: 100, completionTokens: 50 };
    seedLlmCalls(dbPath, Array.from({ length: 1500 }, () => call));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await buildProgram().parseAsync(["usage", "--db", dbPath, "--since", "1h"], { from: "user" });

    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("1500 llm_call event(s)");
    expect(output).toContain("225,000 tokens");
    expect(output).not.toContain("omitted");
  });

  it.each([["1", "100 tokens", true], ["2", "300 tokens", false]] as const)(
    "counts the newest %s matching calls and reports only actual truncation",
    async (limit, tokens, truncated) => {
      dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
      const dbPath = join(dir, "test.db");
      seedLlmCalls(dbPath, [
        { service: "other", model: "m", promptTokens: 500, completionTokens: 0 },
        { service: "api", model: "m", promptTokens: 100, completionTokens: 0 },
        { service: "api", model: "m", promptTokens: 200, completionTokens: 0 },
      ]);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      await buildProgram().parseAsync(
        ["usage", "--db", dbPath, "--service", "api", "--limit", limit],
        { from: "user" },
      );

      const output = log.mock.calls.flat().join("\n");
      expect(output).toContain(tokens);
      expect(output).toContain(`${limit} llm_call event(s)`);
      expect(output.includes("omitted")).toBe(truncated);
    },
  );

  it.each(["abc", "0", "-1", "1.5", "1e3", "9007199254740992"])(
    "rejects invalid limit %s before opening the database",
    async (limit) => {
      dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
      const dbPath = join(dir, "missing.db");
      await expect(buildProgram().parseAsync(["usage", "--db", dbPath, "--limit", limit], { from: "user" }))
        .rejects.toMatchObject({ code: "commander.invalidArgument", message: expect.stringContaining("positive integer") });
      expect(existsSync(dbPath)).toBe(false);
    },
  );

  it("aggregates token counts per service", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "test.db");
    seedLlmCalls(dbPath, [
      { service: "checkout-api", model: "claude-sonnet-4", promptTokens: 1000, completionTokens: 200 },
      { service: "checkout-api", model: "claude-sonnet-4", promptTokens: 500, completionTokens: 100 },
      { service: "billing-api", model: "gpt-4o", promptTokens: 300, completionTokens: 50 },
    ]);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const program = buildProgram();
    await program.parseAsync(["usage", "--db", dbPath], { from: "user" });

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();

    expect(output).toContain("checkout-api");
    expect(output).toContain("billing-api");
    expect(output).toContain("1,800");
    expect(output).toContain("350");
    expect(output).toContain("3 llm_call event(s) across 2 service(s)");
    expect(output).toContain("2,150 tokens");
  });

  it("filters by service", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "test.db");
    seedLlmCalls(dbPath, [
      { service: "checkout-api", model: "claude-sonnet-4", promptTokens: 1000, completionTokens: 200 },
      { service: "billing-api", model: "gpt-4o", promptTokens: 300, completionTokens: 50 },
    ]);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const program = buildProgram();
    await program.parseAsync(["usage", "--db", dbPath, "--service", "billing-api"], { from: "user" });

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();

    expect(output).toContain("billing-api");
    expect(output).not.toContain("checkout-api");
  });

  it("prices known OpenAI variants and marks unsupported variants as unpriced", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "test.db");
    seedLlmCalls(dbPath, [
      { service: "nano", model: "gpt-5-nano", promptTokens: 1_000_000, completionTokens: 1_000_000 },
      { service: "gpt41", model: "gpt-4.1", promptTokens: 1_000_000, completionTokens: 0 },
      { service: "unknown", model: "gpt-5-new-variant", promptTokens: 1_000_000, completionTokens: 1_000_000 },
    ]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await buildProgram().parseAsync(["usage", "--db", dbPath], { from: "user" });

    const output = log.mock.calls.flat().join("\n");
    expect(output).toMatch(/nano[^\n]*\$0\.4500/);
    expect(output).toMatch(/gpt41[^\n]*\$2\.0000/);
    expect(output).toMatch(/unknown[^\n]*—/);
    expect(output).toContain("est. cost $2.4500+");
    expect(output).toContain("cost is a partial estimate");
  });

  it("outputs one JSON document with full-precision costs and price completeness", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "test.db");
    seedLlmCalls(dbPath, [
      { service: "mixed", model: "gpt-4o-mini", promptTokens: 200, completionTokens: 30 },
      { service: "mixed", model: "unknown", promptTokens: 200, completionTokens: 30 },
      { service: "unpriced", model: "unknown", promptTokens: 100, completionTokens: 10 },
    ]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await buildProgram().parseAsync(["usage", "--db", dbPath, "--format", "json"], { from: "user" });

    expect(log).toHaveBeenCalledTimes(1);
    const result = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(result.truncated).toBe(false);
    expect(result.services).toEqual([
      { service: "mixed", calls: 2, inputTokens: 400, outputTokens: 60, totalTokens: 460,
        costUsd: expect.closeTo(0.000048, 10), hasUnknownCost: true },
      { service: "unpriced", calls: 1, inputTokens: 100, outputTokens: 10, totalTokens: 110,
        costUsd: 0, hasUnknownCost: true },
    ]);
    expect(result.totals).toEqual({
      calls: 3, inputTokens: 500, outputTokens: 70, totalTokens: 570,
      costUsd: expect.closeTo(0.000048, 10), hasUnknownCost: true,
    });
  });

  it("reports JSON truncation and uses the same service filter", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "test.db");
    seedLlmCalls(dbPath, [
      { service: "other", model: "gpt-4o-mini", promptTokens: 300, completionTokens: 0 },
      { service: "api", model: "gpt-4o-mini", promptTokens: 100, completionTokens: 0 },
      { service: "api", model: "gpt-4o-mini", promptTokens: 200, completionTokens: 0 },
    ]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await buildProgram().parseAsync(
      ["usage", "--db", dbPath, "--service", "api", "--limit", "1", "--format", "json"], { from: "user" },
    );
    expect(log).toHaveBeenCalledTimes(1);
    const result = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(result.truncated).toBe(true);
    expect(result.services).toHaveLength(1);
    expect(result.services[0]).toMatchObject({ service: "api", calls: 1, totalTokens: 100, hasUnknownCost: false });
    expect(result.totals).toMatchObject({ calls: 1, totalTokens: 100 });
  });

  it("outputs valid JSON with zero totals for an empty database", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "test.db");
    seedLlmCalls(dbPath, []);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await buildProgram().parseAsync(["usage", "--db", dbPath, "--format", "json"], { from: "user" });
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      services: [],
      totals: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, hasUnknownCost: false },
      truncated: false,
    });
  });

  it("rejects unsupported formats before opening the database", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "missing.db");
    await expect(buildProgram().parseAsync(["usage", "--db", dbPath, "--format", "csv"], { from: "user" }))
      .rejects.toMatchObject({ code: "commander.invalidArgument", message: expect.stringContaining("table or json") });
    expect(existsSync(dbPath)).toBe(false);
  });

  it("prints a no-results message when there are no llm_call events", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-usage-"));
    const dbPath = join(dir, "test.db");
    seedLlmCalls(dbPath, []);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const program = buildProgram();
    await program.parseAsync(["usage", "--db", dbPath], { from: "user" });

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();

    expect(output).toContain("No results.");
  });
});
