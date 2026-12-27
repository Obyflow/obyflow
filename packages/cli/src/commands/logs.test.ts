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
});
