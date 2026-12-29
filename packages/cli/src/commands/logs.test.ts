import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { SqliteStore } from "@obyflow/core";
import { registerLogsCommand } from "./logs.js";

describe("obyflow logs --trace", () => {
  let dir: string;

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists only the logs of that trace, oldest first", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-logs-"));
    const dbPath = join(dir, "obyflow.db");
    const store = new SqliteStore(dbPath);
    for (const [id, traceId, second] of [["later", "t1", 2], ["other", "t2", 1], ["earlier", "t1", 1]] as const) {
      store.insert({
        id,
        type: "log",
        trace_id: traceId,
        request_id: null,
        service: "api",
        host: null,
        container: null,
        deployment_id: null,
        timestamp: `2026-01-01T00:00:0${second}.000Z`,
        duration_ms: null,
        severity: "info",
        attributes: { message: `message-${id}` },
      });
    }
    store.close();

    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const program = new Command();
    registerLogsCommand(program);
    await program.parseAsync(["logs", "--db", dbPath, "--trace", "t1"], { from: "user" });

    const text = output.mock.calls.flat().join("\n");
    expect(text).not.toContain("message-other");
    expect(text.indexOf("message-earlier")).toBeLessThan(text.indexOf("message-later"));
  });

  it("resolves a unique 12-character trace ID prefix", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-logs-"));
    const dbPath = join(dir, "obyflow.db");
    const fullId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const store = new SqliteStore(dbPath);
    store.insert({
      id: "log-1",
      type: "log",
      trace_id: fullId,
      request_id: null,
      service: "api",
      host: null,
      container: null,
      deployment_id: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      duration_ms: null,
      severity: "error",
      attributes: { message: "payment failed" },
    });
    store.close();

    const originalExitCode = process.exitCode;
    process.exitCode = undefined;
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const program = new Command();
      registerLogsCommand(program);
      await program.parseAsync(["logs", "--db", dbPath, "--trace", "4bf92f3577b3"], {
        from: "user",
      });

      const text = output.mock.calls.flat().join("\n");
      expect(text).toContain("payment failed");
      expect(process.exitCode).toBeUndefined();
    } finally {
      process.exitCode = originalExitCode;
    }
  });

  it("lists matching trace IDs and exits non-zero on an ambiguous prefix", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-logs-"));
    const dbPath = join(dir, "obyflow.db");
    const idA = "4bf92f3577b31111a3ce929d0e0e4736";
    const idB = "4bf92f3577b32222a3ce929d0e0e4736";
    const store = new SqliteStore(dbPath);
    for (const [id, traceId] of [["l1", idA], ["l2", idB]] as const) {
      store.insert({
        id,
        type: "log",
        trace_id: traceId,
        request_id: null,
        service: "api",
        host: null,
        container: null,
        deployment_id: null,
        timestamp: "2026-01-01T00:00:01.000Z",
        duration_ms: null,
        severity: "info",
        attributes: { message: `msg-${id}` },
      });
    }
    store.close();

    const originalExitCode = process.exitCode;
    process.exitCode = undefined;
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const program = new Command();
      registerLogsCommand(program);
      await program.parseAsync(["logs", "--db", dbPath, "--trace", "4bf92f3577b3"], {
        from: "user",
      });

      const text = output.mock.calls.flat().join("\n");
      expect(text).toContain("Ambiguous trace ID prefix");
      expect(text).toContain(idA);
      expect(text).toContain(idB);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = originalExitCode;
    }
  });

  it("reports Trace not found and exits non-zero on an unknown trace ID", async () => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-logs-"));
    const dbPath = join(dir, "obyflow.db");
    const store = new SqliteStore(dbPath);
    store.close();

    const originalExitCode = process.exitCode;
    process.exitCode = undefined;
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const program = new Command();
      registerLogsCommand(program);
      await program.parseAsync(["logs", "--db", dbPath, "--trace", "deadbeef1234"], {
        from: "user",
      });

      const text = output.mock.calls.flat().join("\n");
      expect(text).toContain("Trace not found: deadbeef1234");
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = originalExitCode;
    }
  });
});
