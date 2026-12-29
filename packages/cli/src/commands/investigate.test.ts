import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { SqliteStore } from "@obyflow/core";
import { registerInvestigateCommand } from "./investigate.js";

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerInvestigateCommand(program);
  return program;
}

describe("obyflow investigate", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("reports that a nonexistent trace was not found and exits non-zero", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-investigate-"));
    const dbPath = join(dir, "empty-investigate.db");
    const store = new SqliteStore(dbPath);
    store.close();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = buildProgram();
    await program.parseAsync(
      ["investigate", "trace-does-not-exist", "--db", dbPath, "--no-llm"],
      { from: "user" },
    );

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();

    expect(output).toContain("Trace not found: trace-does-not-exist");
    expect(process.exitCode).toBe(1);
    process.exitCode = originalExitCode;
  });

  it("does not report a false not-found for a trace that has events", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-investigate-"));
    const dbPath = join(dir, "populated.db");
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

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = buildProgram();
    await program.parseAsync(["investigate", "trace-1", "--db", dbPath, "--no-llm"], {
      from: "user",
    });

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();

    expect(output).not.toContain("Trace not found");
    expect(process.exitCode).toBe(originalExitCode);
    process.exitCode = originalExitCode;
  });

  it("resolves a unique 12-character trace ID prefix", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-investigate-"));
    const dbPath = join(dir, "prefix.db");
    const fullId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const store = new SqliteStore(dbPath);
    store.insert({
      id: "e1",
      type: "trace",
      trace_id: fullId,
      request_id: null,
      service: "api",
      host: null,
      container: null,
      deployment_id: null,
      timestamp: new Date().toISOString(),
      duration_ms: 12,
      attributes: { method: "GET", url: "/pay", status_code: 500 },
      severity: "error",
    });
    store.close();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      await buildProgram().parseAsync(
        ["investigate", "4bf92f3577b3", "--db", dbPath, "--no-llm"],
        { from: "user" },
      );

      const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(output).toContain(fullId);
      expect(output).not.toContain("Trace not found");
      expect(process.exitCode).toBeUndefined();
    } finally {
      logSpy.mockRestore();
      process.exitCode = originalExitCode;
    }
  });

  it("lists matching trace IDs and exits non-zero when a prefix is ambiguous", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-investigate-"));
    const dbPath = join(dir, "ambiguous.db");
    const idA = "4bf92f3577b31111a3ce929d0e0e4736";
    const idB = "4bf92f3577b32222a3ce929d0e0e4736";
    const store = new SqliteStore(dbPath);
    for (const [id, traceId] of [["e1", idA], ["e2", idB]] as const) {
      store.insert({
        id,
        type: "trace",
        trace_id: traceId,
        request_id: null,
        service: "api",
        host: null,
        container: null,
        deployment_id: null,
        timestamp: new Date().toISOString(),
        duration_ms: 12,
        attributes: {},
        severity: "error",
      });
    }
    store.close();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      await buildProgram().parseAsync(
        ["investigate", "4bf92f3577b3", "--db", dbPath, "--no-llm"],
        { from: "user" },
      );

      const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(output).toContain("Ambiguous trace ID prefix");
      expect(output).toContain(idA);
      expect(output).toContain(idB);
      expect(process.exitCode).toBe(1);
    } finally {
      logSpy.mockRestore();
      process.exitCode = originalExitCode;
    }
  });
});

describe("obyflow investigate exit status", () => {
  it.each([
    { args: [], message: "Provide a trace id or --since", exitCode: 1 },
    { args: ["--since", "1h"], message: "No error events found", exitCode: undefined },
  ])("reports $message with exit status $exitCode", async ({ args, message, exitCode }) => {
    const dir = mkdtempSync(join(tmpdir(), "obyflow-cli-investigate-"));
    const dbPath = join(dir, "empty.db");
    const store = new SqliteStore(dbPath);
    store.close();
    const originalExitCode = process.exitCode;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    process.exitCode = undefined;
    try {
      await buildProgram().parseAsync(
        ["investigate", "--db", dbPath, "--no-llm", ...args],
        { from: "user" },
      );
      expect(logSpy.mock.calls.map((call) => call.join(" ")).join("\n")).toContain(message);
      expect(process.exitCode).toBe(exitCode);
    } finally {
      process.exitCode = originalExitCode;
      logSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
