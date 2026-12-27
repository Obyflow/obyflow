import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "@obyflow/core";
import { buildCli } from "./cli.js";

const COMMANDS: string[][] = [
  ["errors"],
  ["errors", "--watch"],
  ["traces"],
  ["logs"],
  ["metrics"],
  ["services"],
  ["usage"],
  ["latency"],
  ["export"],
  ["investigate", "trace-1"],
  ["prune", "--yes"],
  ["ask", "what failed?"],
  ["incident", "summarize"],
  ["incident", "resolve", "trace-1", "--status", "resolved"],
];

describe("commands that read an existing database", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-cli-missing-db-"));
    dbPath = join(dir, "typo.db");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(COMMANDS.map((args) => [args.join(" "), args] as const))("%s fails and creates no file when the database is missing", async (_name, args) => {
    const errors: string[] = [];
    const program = buildCli()
      .exitOverride()
      .configureOutput({ writeErr: (text) => errors.push(text) });

    await expect(
      program.parseAsync([...args, "--db", dbPath], { from: "user" }),
    ).rejects.toMatchObject({ exitCode: 1 });

    expect(errors.join("")).toContain(`Database not found: ${dbPath}`);
    expect(existsSync(dbPath)).toBe(false);
  });

  it("still reads a database that exists", async () => {
    new SqliteStore(dbPath).close();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await buildCli().exitOverride().parseAsync(["errors", "--db", dbPath], { from: "user" });

    expect(log).toHaveBeenCalled();
  });

  it("still creates the database for start", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});

    await buildCli()
      .exitOverride()
      .parseAsync(["start", "--no-interactive", "--cwd", dir, "--db", dbPath], { from: "user" });

    expect(existsSync(dbPath)).toBe(true);
  });

  it("still creates the database for receive", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const once = vi.spyOn(process, "once").mockReturnValue(process);

    await buildCli()
      .exitOverride()
      .parseAsync(["receive", "--db", dbPath, "--port", "0"], { from: "user" });
    await vi.waitFor(() => expect(log).toHaveBeenCalled());

    expect(existsSync(dbPath)).toBe(true);

    const shutdown = once.mock.calls.find(([event]) => event === "SIGTERM")?.[1];
    shutdown?.();
  });
});
