import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import pino from "pino";
import winston from "winston";
import { SqliteStore, buildSpanTree, rowToEvent } from "@obyflow/core";
import { runWithTraceContext } from "../context.js";
import { createPinoDestination, createWinstonTransport } from "./logs.js";

const context = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", requestId: "r", spanId: "00f067aa0ba902b7" };

describe("log hooks", () => {
  let dir: string;
  let store: SqliteStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "obyflow-logs-"));
    store = new SqliteStore(join(dir, "obyflow.db"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function logs() {
    return store.getRecent({ type: "log" }).map(rowToEvent);
  }

  it("records pino logs with the active trace", () => {
    const logger = pino({}, createPinoDestination({ service: "api", store }));
    runWithTraceContext(context, () => logger.error({ password: "x", user: "u1" }, "failed"));
    expect(logs()[0]).toMatchObject({
      trace_id: context.traceId,
      span_id: context.spanId,
      severity: "error",
      attributes: { message: "failed", password: "[REDACTED]", user: "u1" },
    });
  });

  it("records winston logs and leaves ids empty outside a request", async () => {
    const logger = winston.createLogger({
      transports: [createWinstonTransport({ service: "api", store })],
    });
    logger.warn("careful", { user: "u1" });
    await new Promise((resolve) => setImmediate(resolve));
    runWithTraceContext(context, () => logger.info("inside"));
    const byMessage = Object.fromEntries(logs().map((e) => [e.attributes["message"], e]));
    expect(byMessage["careful"]).toMatchObject({
      trace_id: null,
      span_id: null,
      severity: "warn",
      attributes: { user: "u1" },
    });
    expect(byMessage["inside"]!.trace_id).toBe(context.traceId);
  });

  it("skips Obyflow's own loggers and keeps logs out of the span tree", () => {
    const destination = createPinoDestination({ service: "api", store });
    pino({ name: "obyflow" }, destination).info("internal");
    runWithTraceContext(context, () => pino({}, destination).info("mine"));
    expect(logs()).toHaveLength(1);
    expect(buildSpanTree(logs())).toEqual([]);
  });
});
