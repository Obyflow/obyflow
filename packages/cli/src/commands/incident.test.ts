import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { SqliteStore } from "@obyflow/core";
import { registerIncidentCommand } from "./incident.js";

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerIncidentCommand(program);
  return program;
}

function seedErrors(dbPath: string, count: number): void {
  const store = new SqliteStore(dbPath);
  const now = Date.now();
  for (let i = 0; i < count; i++) {
    store.insert({
      id: `err-${i}`,
      type: "error",
      trace_id: `trace-${i}`,
      request_id: null,
      service: "checkout-service",
      host: null,
      container: null,
      deployment_id: null,
      timestamp: new Date(now - i * 1000).toISOString(),
      duration_ms: null,
      attributes: {},
      severity: "error",
    });
  }
  store.close();
}

describe("obyflow incident summarize", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("rejects --max-traces 0 with a validation error instead of claiming no errors exist", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-incident-"));
    const dbPath = join(dir, "new-test.db");
    seedErrors(dbPath, 3);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = buildProgram();
    await program.parseAsync(
      ["incident", "summarize", "--db", dbPath, "--since", "1h", "--max-traces", "0", "--no-llm"],
      { from: "user" },
    );

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();

    expect(output).not.toContain("No error events found");
    expect(output).toContain("Invalid --max-traces");
    expect(process.exitCode).toBe(1);
    process.exitCode = originalExitCode;
  });

  it("rejects a negative or non-integer --max-traces", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-incident-"));
    const dbPath = join(dir, "new-test.db");
    seedErrors(dbPath, 1);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = buildProgram();
    await program.parseAsync(
      ["incident", "summarize", "--db", dbPath, "--since", "1h", "--max-traces", "-1", "--no-llm"],
      { from: "user" },
    );

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();

    expect(output).toContain("Invalid --max-traces");
    expect(process.exitCode).toBe(1);
    process.exitCode = originalExitCode;
  });

  it("still summarizes normally for a valid --max-traces", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-incident-"));
    const dbPath = join(dir, "new-test.db");
    seedErrors(dbPath, 3);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = buildProgram();
    await program.parseAsync(
      ["incident", "summarize", "--db", dbPath, "--since", "1h", "--max-traces", "5", "--no-llm"],
      { from: "user" },
    );

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();

    expect(output).not.toContain("No error events found");
    expect(output).not.toContain("Invalid --max-traces");
    expect(process.exitCode).toBe(originalExitCode);
    process.exitCode = originalExitCode;
  });
});

describe("obyflow incident resolve", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("resolves an incident by exact full ID and by unique 12-character prefix", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-incident-resolve-"));
    const dbPath = join(dir, "incidents.db");
    const idA = "4bf92f3577b34da6a3ce929d0e0e4736";
    const idB = "9999999977b34da6a3ce929d0e0e4736";
    const store = new SqliteStore(dbPath);
    for (const traceId of [idA, idB]) {
      store.recordIncident({
        traceId,
        windowStart: "2026-01-01T00:00:00.000Z",
        windowEnd: "2026-01-01T00:01:00.000Z",
        services: ["api"],
        fingerprint: `fp-${traceId}`,
        summary: "error spike",
      });
    }
    store.close();

    const originalExitCode = process.exitCode;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      process.exitCode = undefined;
      await buildProgram().parseAsync(
        ["incident", "resolve", "4bf92f3577b3", "--status", "resolved", "--db", dbPath],
        { from: "user" },
      );
      expect(process.exitCode).toBeUndefined();
      expect(logSpy.mock.calls.flat().join("\n")).toContain(`Recorded resolution for ${idA}: resolved`);

      logSpy.mockClear();
      process.exitCode = undefined;
      await buildProgram().parseAsync(
        ["incident", "resolve", idB, "--status", "partial", "--db", dbPath],
        { from: "user" },
      );
      expect(process.exitCode).toBeUndefined();
      expect(logSpy.mock.calls.flat().join("\n")).toContain(`Recorded resolution for ${idB}: partial`);

      const verifyStore = new SqliteStore(dbPath, undefined, { readonly: true });
      const incidents = verifyStore.getRecentIncidents();
      verifyStore.close();
      expect(incidents.find((row) => row.trace_id === idA)?.resolution_status).toBe("resolved");
      expect(incidents.find((row) => row.trace_id === idB)?.resolution_status).toBe("partial");
    } finally {
      logSpy.mockRestore();
      process.exitCode = originalExitCode;
    }
  });

  it("lists matching trace IDs and exits non-zero on an ambiguous prefix", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-incident-resolve-"));
    const dbPath = join(dir, "ambiguous.db");
    const idA = "4bf92f3577b31111a3ce929d0e0e4736";
    const idB = "4bf92f3577b32222a3ce929d0e0e4736";
    const store = new SqliteStore(dbPath);
    for (const traceId of [idA, idB]) {
      store.recordIncident({
        traceId,
        windowStart: "2026-01-01T00:00:00.000Z",
        windowEnd: "2026-01-01T00:01:00.000Z",
        services: ["api"],
        fingerprint: `fp-${traceId}`,
        summary: "error spike",
      });
    }
    store.close();

    const originalExitCode = process.exitCode;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    process.exitCode = undefined;
    try {
      await buildProgram().parseAsync(
        ["incident", "resolve", "4bf92f3577b3", "--status", "resolved", "--db", dbPath],
        { from: "user" },
      );
      const output = logSpy.mock.calls.flat().join("\n");
      expect(output).toContain("Ambiguous trace ID prefix");
      expect(output).toContain(idA);
      expect(output).toContain(idB);
      expect(process.exitCode).toBe(1);
    } finally {
      logSpy.mockRestore();
      process.exitCode = originalExitCode;
    }
  });

  it("reports not found and exits non-zero on an unknown prefix", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-incident-resolve-"));
    const dbPath = join(dir, "empty.db");
    const store = new SqliteStore(dbPath);
    store.close();

    const originalExitCode = process.exitCode;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    process.exitCode = undefined;
    try {
      await buildProgram().parseAsync(
        ["incident", "resolve", "deadbeef1234", "--status", "resolved", "--db", dbPath],
        { from: "user" },
      );
      const output = logSpy.mock.calls.flat().join("\n");
      expect(output).toContain("No recorded incident found for trace deadbeef1234");
      expect(process.exitCode).toBe(1);
    } finally {
      logSpy.mockRestore();
      process.exitCode = originalExitCode;
    }
  });
});
