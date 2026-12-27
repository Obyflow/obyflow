import { existsSync } from "node:fs";
import { Command } from "commander";
import type { Event } from "@obyflow/core";
import { describe, expect, it, vi } from "vitest";
import { registerExportCommand, toOtlp } from "./export.js";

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

function makeEvent(overrides: Partial<Event>): Event {
  return {
    id: overrides.id ?? "11111111-1111-1111-1111-111111111111",
    type: overrides.type ?? "http.request",
    trace_id: overrides.trace_id ?? "4bf92f3577b34da6a3ce929d0e0e4736",
    span_id: overrides.span_id ?? null,
    parent_span_id: overrides.parent_span_id ?? null,
    request_id: overrides.request_id ?? null,
    service: overrides.service ?? "api",
    host: overrides.host ?? "host-1",
    container: overrides.container ?? null,
    deployment_id: overrides.deployment_id ?? null,
    timestamp: overrides.timestamp ?? "2026-12-27T00:00:00.000Z",
    duration_ms: overrides.duration_ms ?? null,
    attributes: overrides.attributes ?? {},
    resource_attributes: overrides.resource_attributes ?? null,
    severity: overrides.severity ?? "info",
  };
}

describe("toOtlp", () => {
  it("preserves parent/child span links, emits 16-hex span IDs, endTimeUnixNano, and resource attributes", () => {
    const output = toOtlp([
      makeEvent({
        id: "11111111-1111-1111-1111-111111111111",
        span_id: "00f067aa0ba902b7",
        parent_span_id: null,
        duration_ms: 250,
        resource_attributes: {
          "deployment.environment": "prod",
          "service.version": "1.2.0",
        },
      }),
      makeEvent({
        id: "22222222-2222-2222-2222-222222222222",
        span_id: "b7ad6b7169203331",
        parent_span_id: "00f067aa0ba902b7",
        duration_ms: 42.5,
      }),
    ]) as {
      resourceSpans: Array<{
        resource: { attributes: Array<{ key: string; value: { stringValue: string } }> };
        scopeSpans: Array<{ spans: Array<Record<string, unknown>> }>;
      }>;
    };

    const resourceSpan = output.resourceSpans[0];
    expect(resourceSpan.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "api" } },
      { key: "deployment.environment", value: { stringValue: "prod" } },
      { key: "service.version", value: { stringValue: "1.2.0" } },
    ]);

    const [parent, child] = resourceSpan.scopeSpans[0].spans;
    expect(parent.spanId).toBe("00f067aa0ba902b7");
    expect(parent.parentSpanId).toBeUndefined();
    expect(parent.startTimeUnixNano).toBe("1798329600000000000");
    expect(parent.endTimeUnixNano).toBe("1798329600250000000");

    expect(child.spanId).toBe("b7ad6b7169203331");
    expect(child.parentSpanId).toBe("00f067aa0ba902b7");
    expect(child.endTimeUnixNano).toBe("1798329600042500000");
  });

  it("hashes non-hex span IDs and fallback IDs deterministically into 16 hex characters", () => {
    const output = toOtlp([
      makeEvent({
        id: "11111111-1111-1111-1111-111111111111",
        request_id: "req-uuid-1",
      }),
      makeEvent({
        id: "22222222-2222-2222-2222-222222222222",
        span_id: "child-span-id",
        parent_span_id: "req-uuid-1",
      }),
    ]) as {
      resourceSpans: Array<{
        scopeSpans: Array<{ spans: Array<Record<string, unknown>> }>;
      }>;
    };

    const [parent, child] = output.resourceSpans[0].scopeSpans[0].spans;
    expect(parent.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(child.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(child.parentSpanId).toBe(parent.spanId);
    expect(parent.endTimeUnixNano).toBeUndefined();
  });
});
