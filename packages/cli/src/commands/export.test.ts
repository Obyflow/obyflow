import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore, type Event } from "@obyflow/core";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { registerExportCommand } from "./export.js";

function program(): Command {
  const command = new Command();
  command.exitOverride();
  command.configureOutput({ writeErr: () => {} });
  registerExportCommand(command);
  return command;
}

describe("export options", () => {
  it.each(["abc", "0", "-1", "1.5", "1e3", "9007199254740992"])(
    "rejects invalid limit %s before opening a database",
    async (limit) => {
      const db = "invalid-export-options-test.db";
      await expect(program().parseAsync(["export", "--db", db, "--limit", limit], { from: "user" }))
        .rejects.toMatchObject({ code: "commander.invalidArgument", message: expect.stringContaining("positive integer") });
      expect(existsSync(db)).toBe(false);
    },
  );

  it("rejects an invalid format before opening a database", async () => {
    const db = "invalid-export-options-test.db";
    await expect(program().parseAsync(["export", "--db", db, "--format", "cvs"], { from: "user" }))
      .rejects.toMatchObject({ code: "commander.invalidArgument", message: expect.stringContaining("json, csv, or otlp") });
    expect(existsSync(db)).toBe(false);
  });

  it.each(["json", "csv", "otlp"])("accepts %s with a positive limit", async (format) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await program().parseAsync(["export", "--db", ":memory:", "--format", format, "--limit", "2"], { from: "user" });
      expect(log).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });
});

describe("export output path", () => {
  const event: Event = {
    id: "event-1",
    type: "trace",
    trace_id: "trace-1",
    request_id: null,
    service: "checkout",
    host: null,
    container: null,
    deployment_id: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    duration_ms: 12,
    severity: null,
    attributes: {},
  };

  function createStore(db: string) {
    const store = new SqliteStore(db);
    try {
      store.insert(event);
    } finally {
      store.close();
    }
  }

  async function expectDatabaseProtected(alias: "same path" | "hard link" | "symbolic link") {
    const dir = mkdtempSync(join(tmpdir(), "obyflow-export-"));
    const db = join(dir, "events.db");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      createStore(db);
      const out = alias === "same path" ? db : join(dir, "export.json");
      if (alias === "hard link") linkSync(db, out);
      if (alias === "symbolic link") symlinkSync(db, out, "file");
      await expect(program().parseAsync(["export", "--db", db, "--out", out], { from: "user" }))
        .rejects.toMatchObject({ exitCode: 1, message: expect.stringContaining("output file is the source database") });
      expect(log).not.toHaveBeenCalled();
      const store = new SqliteStore(db);
      try {
        expect(store.countAll()).toBe(1);
        expect(store.exportEvents()[0]?.id).toBe(event.id);
      } finally {
        store.close();
      }
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.each(["same path", "hard link"] as const)("refuses to overwrite the database via %s", expectDatabaseProtected);

  // Windows symlink creation can require elevated privileges or Developer Mode.
  it.skipIf(process.platform === "win32")("refuses to overwrite the database via a symbolic link", async () => {
    await expectDatabaseProtected("symbolic link");
  });

  it("still overwrites an ordinary export file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "obyflow-export-"));
    const db = join(dir, "events.db");
    const out = join(dir, "events.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      createStore(db);
      writeFileSync(out, "old export");
      await program().parseAsync(["export", "--db", db, "--out", out], { from: "user" });
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual([expect.objectContaining({ id: event.id })]);
      const store = new SqliteStore(db);
      try {
        expect(store.countAll()).toBe(1);
      } finally {
        store.close();
      }
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CSV export", () => {
  it("includes span IDs and resource attributes after the existing columns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "obyflow-export-"));
    const db = join(dir, "events.db");
    const out = join(dir, "events.csv");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const event: Event = {
      id: "event-1",
      type: "trace",
      trace_id: "trace-1",
      request_id: null,
      service: "checkout",
      host: null,
      container: null,
      deployment_id: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      duration_ms: 12,
      severity: null,
      attributes: { route: "/pay" },
    };
    try {
      const store = new SqliteStore(db);
      try {
        store.insert({
          ...event,
          span_id: "1111111111111111",
          parent_span_id: "2222222222222222",
          resource_attributes: { git_sha: "abc123", region: "eu,west" },
        });
        store.insert({
          ...event,
          id: "event-2",
          timestamp: "2026-01-01T00:00:01.000Z",
          span_id: null,
          parent_span_id: null,
          resource_attributes: null,
        });
      } finally {
        store.close();
      }
      await program().parseAsync(["export", "--format", "csv", "--db", db, "--out", out], { from: "user" });
      const [header, ...rows] = readFileSync(out, "utf8").split("\n");
      expect(header).toBe(
        "id,type,trace_id,request_id,service,host,container,deployment_id,timestamp,duration_ms,severity,attributes," +
          "span_id,parent_span_id,resource_attributes",
      );
      const common = (id: string, second: string) =>
        `${id},trace,trace-1,,checkout,,,,2026-01-01T00:00:0${second}.000Z,12,,"{""route"":""/pay""}",`;
      expect(rows).toHaveLength(2);
      expect(rows).toContain(
        `${common("event-1", "0")}1111111111111111,2222222222222222,"{""git_sha"":""abc123"",""region"":""eu,west""}"`,
      );
      expect(rows).toContain(`${common("event-2", "1")},,`);
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("OTLP export", () => {
  async function exportSpans(events: Partial<Event>[]) {
    const dir = mkdtempSync(join(tmpdir(), "obyflow-export-"));
    const db = join(dir, "events.db");
    const out = join(dir, "spans.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const store = new SqliteStore(db);
      try {
        events.forEach((event, i) => store.insert({
          id: `event-${i}`,
          service: "checkout",
          type: "trace",
          trace_id: "0123456789abcdef0123456789abcdef",
          request_id: "shared-request",
          timestamp: new Date(1700000000001 + i).toISOString(),
          duration_ms: null,
          host: null,
          container: null,
          deployment_id: null,
          attributes: {},
          severity: null,
          ...event,
        }));
      } finally {
        store.close();
      }
      await program().parseAsync(["export", "--format", "otlp", "--db", db, "--out", out], { from: "user" });
      return JSON.parse(readFileSync(out, "utf8")).resourceSpans;
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("preserves span IDs and parent links and adds durations without losing nanoseconds", async () => {
    const [resource] = await exportSpans([
      { span_id: "1111111111111111", parent_span_id: "0000000000000000", duration_ms: 0.125 },
      { span_id: "2222222222222222", parent_span_id: "1111111111111111", duration_ms: 0 },
    ]);
    const [parent, child] = resource.scopeSpans[0].spans;
    expect(parent).toMatchObject({
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "1111111111111111",
      startTimeUnixNano: "1700000000001000000",
      endTimeUnixNano: "1700000000001125000",
    });
    expect(parent).not.toHaveProperty("parentSpanId");
    expect(child).toMatchObject({ spanId: "2222222222222222", parentSpanId: parent.spanId });
    expect(child.endTimeUnixNano).toBe(child.startTimeUnixNano);
  });

  it("keeps logs linked to the active span without reusing its ID", async () => {
    const spanId = "00f067aa0ba902b7";
    const [resource] = await exportSpans([
      { type: "log", span_id: spanId },
      { type: "trace", span_id: spanId },
      { type: "log", span_id: spanId },
    ]);
    const [first, active, second] = resource.scopeSpans[0].spans;
    expect(active.spanId).toBe(spanId);
    expect(first.parentSpanId).toBe(spanId);
    expect(second.parentSpanId).toBe(spanId);
    expect(new Set([first.spanId, active.spanId, second.spanId]).size).toBe(3);
  });

  it("maps SDK UUIDs consistently and gives events without span IDs distinct IDs", async () => {
    const uuid = "11111111-1111-4111-8111-111111111111";
    const [resource] = await exportSpans([
      { span_id: uuid, trace_id: uuid },
      { span_id: null, parent_span_id: uuid, trace_id: uuid },
      { span_id: "0000000000000000", trace_id: uuid },
    ]);
    const [parent, child, other] = resource.scopeSpans[0].spans;
    expect(parent.traceId).toBe(uuid.replaceAll("-", ""));
    expect(child.parentSpanId).toBe(parent.spanId);
    for (const span of [parent, child, other]) {
      expect(span.spanId).toMatch(/^(?!0{16}$)[0-9a-f]{16}$/);
      expect(span).not.toHaveProperty("endTimeUnixNano");
    }
    expect(new Set([parent.spanId, child.spanId, other.spanId]).size).toBe(3);
  });

  it("groups spans by resource even when one service runs on different hosts", async () => {
    const resources = await exportSpans([
      { resource_attributes: { hostname: "a", pid: 42 } },
      { resource_attributes: { pid: 42, hostname: "a" } },
      { resource_attributes: { hostname: "b" } },
    ]);
    expect(resources).toHaveLength(2);
    expect(resources[0].resource.attributes).toEqual(expect.arrayContaining([
      { key: "service.name", value: { stringValue: "checkout" } },
      { key: "hostname", value: { stringValue: "a" } },
      { key: "pid", value: { intValue: "42" } },
    ]));
    expect(resources[0].scopeSpans[0].spans).toHaveLength(2);
    expect(resources[1].scopeSpans[0].spans).toHaveLength(1);
  });
});
