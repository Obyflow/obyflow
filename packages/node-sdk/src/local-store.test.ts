import http from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_REDACTION_CONFIG, SqliteStore, type Event } from "@obyflow/core";
import { LocalStore, type LocalStoreSettings } from "./local-store.js";
import { start } from "./obyflow.js";
import { _resetHttpInstrumentationForTests } from "./instrumentation/http.js";

vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  writeSync: vi.fn(),
}));

// Another process, because that is what can lock the database of a running application.
const LOCK_SCRIPT = `
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1]);
  db.exec("BEGIN IMMEDIATE");
  console.log("locked");
  setTimeout(() => process.exit(), Number(process.argv[2]));
`;

let clock = Date.parse("2026-01-01T00:00:00.000Z");

function event(id: string, overrides: Partial<Event> = {}): Event {
  return {
    id,
    type: "trace",
    trace_id: "trace-1",
    request_id: null,
    service: "api",
    host: null,
    container: null,
    deployment_id: null,
    timestamp: new Date((clock += 1)).toISOString(),
    duration_ms: 1,
    severity: "info",
    attributes: {},
    ...overrides,
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("LocalStore", () => {
  let dir: string;
  let dbPath: string;
  let store: LocalStore | undefined;
  let locker: ChildProcess | undefined;
  let warnings: string[];

  beforeEach(() => {
    warnings = [];
    vi.mocked(writeSync).mockClear();
    vi.spyOn(process, "emitWarning").mockImplementation((message) => {
      warnings.push(String(message));
    });
    dir = mkdtempSync(join(tmpdir(), "obyflow-local-"));
    dbPath = join(dir, "obyflow.db");
  });

  afterEach(async () => {
    await unlock();
    await store?.shutdown();
    store = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function open(settings: LocalStoreSettings = {}): LocalStore {
    store = new LocalStore(dbPath, "api", DEFAULT_REDACTION_CONFIG, {
      flushIntervalMs: 5,
      busyTimeoutMs: 5,
      retryBaseMs: 5,
      ...settings,
    });
    return store;
  }

  async function lock(durationMs = 60_000): Promise<void> {
    locker = spawn(process.execPath, ["-e", LOCK_SCRIPT, dbPath, String(durationMs)], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    await once(locker.stdout!, "data");
  }

  async function unlock(): Promise<void> {
    if (!locker || locker.exitCode !== null) return;
    const exited = once(locker, "exit");
    locker.kill("SIGKILL");
    await exited;
    locker = undefined;
  }

  /** Reads what is really in the file, without the store's own queue. */
  function saved(): { events: string[]; failures: string[] } {
    const db = new SqliteStore(dbPath, undefined, { readonly: true });
    const events = db.getByService("api").map((row) => row.id);
    const failures = db.getTelemetryFailures().map((row) => row.reason);
    db.close();
    return { events, failures };
  }

  async function eventually(check: () => boolean): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("condition was not met in time");
      await wait(10);
    }
  }

  it("writes queued events in order from the worker thread", async () => {
    const s = open({ batchSize: 2 });
    for (const id of ["a", "b", "c", "d", "e"]) s.insert(event(id));
    await eventually(() => saved().events.length === 5);
    expect(saved()).toEqual({ events: ["a", "b", "c", "d", "e"], failures: [] });
  });

  it("does not wait for a locked database, and saves every event once it is free", async () => {
    const s = open();
    await lock();
    const started = Date.now();
    for (let i = 0; i < 50; i += 1) s.insert(event(`e${i}`));
    s.recordTelemetryFailure({ operation: "test.op", reason: "boom" });
    expect(Date.now() - started).toBeLessThan(500);
    await wait(500);
    expect(saved().events).toEqual([]);

    await unlock();
    await eventually(() => saved().events.length === 50);
    expect(saved().failures).toEqual(["boom"]);
    expect(s.droppedEvents).toBe(0);
  });

  it("keeps serving requests while another connection holds the write lock", async () => {
    const handle = start({ service: "api", dbPath });
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await lock();
    try {
      const started = Date.now();
      for (let i = 0; i < 5; i += 1) {
        await new Promise<void>((resolve, reject) => {
          http
            .get({ port, host: "127.0.0.1", agent: false }, (res) => {
              res.resume();
              res.on("end", resolve);
            })
            .on("error", reject);
        });
      }
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await unlock();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await handle.stop();
      _resetHttpInstrumentationForTests();
    }
    expect(saved().events).toHaveLength(5);
  });

  it("drops the oldest events when the queue is full and records the exact number", async () => {
    const s = open({ queueLimit: 3, flushIntervalMs: 60_000 });
    await lock();
    for (const id of ["a", "b", "c", "d", "e"]) s.insert(event(id));
    expect(s.droppedEvents).toBe(2);
    expect(warnings).toEqual([expect.stringContaining("queue of unsaved events is full")]);
    await unlock();
    await s.shutdown();
    expect(warnings).toHaveLength(1);
    expect(saved()).toEqual({
      events: ["c", "d", "e"],
      failures: ["local queue full, dropped 2 event(s)"],
    });
  });

  it("records every dropped event, however many queries and failures there are during the lock", async () => {
    const s = open({ queueLimit: 1, flushIntervalMs: 60_000 });
    await lock();
    for (const id of ["a", "b", "c"]) {
      s.insert(event(id));
      s.countAll();
    }
    // As many as the queue of failures holds.
    for (let i = 0; i < 1000; i += 1) s.recordTelemetryFailure({ operation: "test.op", reason: "boom" });
    await unlock();
    s.insert(event("d"));
    await s.shutdown();
    expect(s.droppedEvents).toBe(3);
    const db = new SqliteStore(dbPath, undefined, { readonly: true });
    const failures = db.getTelemetryFailures({ limit: 2000 }).map((row) => row.reason);
    db.close();
    expect(failures).toHaveLength(1001);
    expect(failures.filter((reason) => reason !== "boom")).toEqual(["local queue full, dropped 3 event(s)"]);
  });

  it("records drops once when the worker writes them", async () => {
    const s = open({ queueLimit: 1 });
    await lock();
    for (const id of ["a", "b", "c"]) s.insert(event(id));
    await unlock();
    await eventually(() => saved().events.length === 1);
    s.insert(event("d"));
    await eventually(() => saved().events.length === 2);
    expect(saved().failures).toEqual(["local queue full, dropped 2 event(s)"]);
  });

  it("records drops once when a query writes a batch the worker also has", async () => {
    // The long retry delay keeps the first batch waiting until the query writes it.
    const s = open({ queueLimit: 2, retryBaseMs: 60_000 });
    await lock();
    for (const id of ["a", "b", "c"]) s.insert(event(id));
    await wait(300);
    s.insert(event("d"));
    await unlock();
    expect(s.countAll()).toBe(2);
    await s.shutdown();
    expect(s.droppedEvents).toBe(2);
    expect(saved().failures).toEqual([
      "local queue full, dropped 1 event(s)",
      "local queue full, dropped 1 event(s)",
    ]);
  });

  it("includes queued events in queries", () => {
    const s = open({ flushIntervalMs: 60_000 });
    s.insert(event("a"));
    expect(s.getByTraceId("trace-1").map((row) => row.id)).toEqual(["a"]);
    s.insert(event("b"));
    expect(s.countAll()).toBe(2);
    s.recordTelemetryFailure({ operation: "test.op", reason: "boom" });
    expect(s.getTelemetryFailureCount()).toBe(1);
  });

  it("does not save an event twice when a query writes a batch the worker also has", async () => {
    const s = open({ batchSize: 1 });
    for (let i = 0; i < 20; i += 1) {
      s.insert(event(`e${i}`));
      expect(s.countAll()).toBe(i + 1);
    }
    await wait(100);
    expect(saved()).toMatchObject({ failures: [] });
    expect(saved().events).toHaveLength(20);
  });

  it("saves the queue on stop, even when the caller does not await it", async () => {
    const s = open({ flushIntervalMs: 60_000 });
    s.insert(event("a"));
    const stopped = s.shutdown();
    expect(saved().events).toEqual(["a"]);
    await stopped;
    expect(() => s.insert(event("b"))).toThrow("stopped");
    await expect(s.shutdown()).resolves.toBeUndefined();
  });

  it("waits on stop for a short lock", async () => {
    const s = open();
    await lock();
    s.insert(event("a"));
    const stopped = s.shutdown();
    await wait(150);
    await unlock();
    await stopped;
    expect(saved().events).toEqual(["a"]);
    expect(s.droppedEvents).toBe(0);
  });

  it("saves events that arrive while stop is waiting", async () => {
    const s = open();
    s.insert(event("a"));
    await eventually(() => saved().events.length === 1);
    await lock();
    s.insert(event("b"));
    const stopped = s.shutdown();
    s.insert(event("c"));
    await wait(100);
    s.insert(event("d"));
    await unlock();
    await stopped;
    expect(saved().events).toEqual(["a", "b", "c", "d"]);
    expect(s.droppedEvents).toBe(0);
    expect(warnings).toEqual([]);
  });

  it("saves events that arrive while stop waits for the worker to end", async () => {
    const s = open();
    s.insert(event("a"));
    await eventually(() => saved().events.length === 1);
    const stopped = s.shutdown();
    s.insert(event("b"));
    await stopped;
    expect(saved().events).toEqual(["a", "b"]);
    expect(warnings).toEqual([]);
  });

  it("counts events that arrive while stop is waiting if they cannot be saved", async () => {
    const s = open({ shutdownTimeoutMs: 200 });
    await lock();
    s.insert(event("a"));
    const stopped = s.shutdown();
    s.insert(event("b"));
    await wait(50);
    s.insert(event("c"));
    await stopped;
    expect(s.droppedEvents).toBe(3);
    expect(warnings).toEqual([`3 event(s) were lost because ${dbPath} could not be written.`]);
  });

  it("limits how long stop waits for a lock and warns about what was not saved", async () => {
    const s = open({ shutdownTimeoutMs: 100 });
    await lock();
    s.insert(event("a"));
    s.insert(event("b"));
    const started = Date.now();
    await s.shutdown();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(s.droppedEvents).toBe(2);
    expect(warnings).toEqual([`2 event(s) were lost because ${dbPath} could not be written.`]);
  });

  it("includes events dropped from a full queue in the warning if they were never recorded", async () => {
    const s = open({ queueLimit: 1, shutdownTimeoutMs: 100 });
    await lock();
    for (const id of ["a", "b", "c"]) s.insert(event(id));
    await s.shutdown();
    expect(warnings.at(-1)).toContain("3 event(s) were lost");
  });

  it("warns on stderr if the final write fails when the process exits without stop", async () => {
    const s = open({ flushIntervalMs: 60_000 });
    await lock();
    s.insert(event("a"));
    const onExit = process.listeners("exit").at(-1) as (code: number) => void;
    onExit(0);
    expect(s.droppedEvents).toBe(1);
    expect(vi.mocked(writeSync).mock.calls[0][1]).toContain("1 event(s) were lost");
  }, 15_000);

  it("waits for a lock of a few seconds when the process exits without stop", async () => {
    const s = open({ flushIntervalMs: 60_000 });
    await lock(3000);
    s.insert(event("a"));
    const onExit = process.listeners("exit").at(-1) as (code: number) => void;
    onExit(0);
    expect(saved().events).toEqual(["a"]);
    expect(writeSync).not.toHaveBeenCalled();
  }, 15_000);

  it("warns once about a write error that is not a lock, and keeps the events", async () => {
    const s = open();
    const db = (s as unknown as { db: { exec: (sql: string) => void } }).db;
    s.insert(event("a"));
    await eventually(() => saved().events.length === 1);
    db.exec("ALTER TABLE events RENAME TO hidden");
    s.insert(event("b"));
    await eventually(() => warnings.length > 0);
    await wait(100);
    expect(warnings).toEqual([expect.stringContaining("no such table: events")]);
    db.exec("ALTER TABLE hidden RENAME TO events");
    await eventually(() => saved().events.length === 2);
    expect(s.droppedEvents).toBe(0);
  });

  it("records a different event that reuses an id", async () => {
    const s = open();
    s.insert(event("a", { duration_ms: 1 }));
    s.insert(event("a", { duration_ms: 2 }));
    await eventually(() => saved().failures.length === 1);
    expect(saved()).toEqual({
      events: ["a"],
      failures: ["a different event with id a is already stored"],
    });
  });

  it("saves the queue when the process exits without stop", () => {
    const s = open({ flushIntervalMs: 60_000 });
    s.insert(event("a"));
    const onExit = process.listeners("exit").at(-1) as (code: number) => void;
    onExit(0);
    expect(saved().events).toEqual(["a"]);
    expect(writeSync).not.toHaveBeenCalled();
  });

  it("removes its exit listener on stop", async () => {
    const before = process.listenerCount("exit");
    const s = open();
    expect(process.listenerCount("exit")).toBe(before + 1);
    await s.shutdown();
    expect(process.listenerCount("exit")).toBe(before);
  });

  it("records an event that cannot be stored without losing the rest of its batch", async () => {
    const s = open();
    s.insert(event("a"));
    s.insert(event("bad", { service: null as unknown as string }));
    s.insert(event("c"));
    await eventually(() => saved().failures.length === 1);
    expect(saved().events).toEqual(["a", "c"]);
    expect(saved().failures[0]).toContain("events.service");
  });

  it("stores an event as it was when it was recorded, with redaction applied", async () => {
    const s = open();
    const attributes: Record<string, unknown> = { step: 1, password: "hunter2" };
    s.insert(event("a", { attributes }));
    attributes.step = 2;
    await eventually(() => saved().events.length === 1);
    const [row] = s.getByTraceId("trace-1");
    expect(JSON.parse(row.attributes)).toEqual({ step: 1, password: "[REDACTED]" });
  });

  it("keeps saving events if the worker thread stops", async () => {
    const s = open();
    s.insert(event("a"));
    await eventually(() => saved().events.length === 1);
    await (s as unknown as { worker: Worker }).worker.terminate();
    s.insert(event("b"));
    await eventually(() => saved().events.length === 2);
    expect(warnings).toEqual([expect.stringContaining("events are written on the main thread")]);
  });

  it("keeps saving events if the worker thread cannot start", async () => {
    const s = open();
    (s as unknown as { createWorker: () => Worker }).createWorker = () => {
      throw new Error("threads are not allowed");
    };
    s.insert(event("a"));
    await eventually(() => saved().events.length === 1);
    expect(s.getTelemetryFailures()[0].reason).toContain("threads are not allowed");
    expect(warnings).toEqual([expect.stringContaining("threads are not allowed")]);
  });

  it("stops when a module preloaded with NODE_OPTIONS keeps running", async () => {
    const preload = join(dir, "preload.cjs");
    writeFileSync(preload, "setInterval(() => {}, 1000);");
    vi.stubEnv("NODE_OPTIONS", `--require "${preload.replaceAll("\\", "/")}"`);
    const s = open();
    s.insert(event("a"));
    await eventually(() => saved().events.length === 1);
    const started = Date.now();
    await s.shutdown();
    expect(Date.now() - started).toBeLessThan(900);
  });

  it("limits how long stop waits for a worker that does not answer", async () => {
    const s = open({ shutdownTimeoutMs: 100 });
    (s as unknown as { createWorker: () => Worker }).createWorker = () =>
      new Worker("setInterval(() => {}, 1000);", { eval: true });
    await lock();
    s.insert(event("a"));
    const started = Date.now();
    await s.shutdown();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(s.droppedEvents).toBe(1);
    expect(warnings).toContain(`1 event(s) were lost because ${dbPath} could not be written.`);
  });

  it("keeps using the same file after the working directory changes", async () => {
    const original = process.cwd();
    const other = mkdtempSync(join(tmpdir(), "obyflow-other-"));
    process.chdir(dir);
    const handle = start({ service: "api", dbPath: "obyflow.db" });
    try {
      process.chdir(other);
      handle.store.insert(event("a"));
      // Reads the file, because a query on the store would write the event itself.
      await eventually(() => saved().events.length === 1);
      expect(handle.getTrace("trace-1").map((e) => e.id)).toEqual(["a"]);
      expect(existsSync(join(other, "obyflow.db"))).toBe(false);
    } finally {
      process.chdir(original);
      await handle.stop();
      _resetHttpInstrumentationForTests();
      rmSync(other, { recursive: true, force: true });
    }
  });

  it.each(["", "  ", " :memory: "])("keeps events in a temporary database for the path %j", async (path) => {
    const handle = start({ service: "api", dbPath: path });
    handle.store.insert(event("a"));
    // Long enough for a worker thread to take the event, if there were one.
    await wait(500);
    expect(handle.getTrace("trace-1")).toHaveLength(1);
    await handle.stop();
    _resetHttpInstrumentationForTests();
  });

  it("is used for a database file but not for an in-memory database", async () => {
    const file = start({ service: "api", dbPath });
    const memory = start({ service: "api", dbPath: ":memory:" });
    expect(file.store).toBeInstanceOf(LocalStore);
    expect(memory.store).not.toBeInstanceOf(LocalStore);
    expect(memory.store).toBeInstanceOf(SqliteStore);
    await file.stop();
    await memory.stop();
    _resetHttpInstrumentationForTests();
  });
});
