import { describe, expect, it, vi } from "vitest";
import type { Event } from "../event-model/event.schema.js";
import { selectTraceEvents } from "../investigation/select-events.js";
import { SqliteStore } from "../storage/sqlite-store.js";
import { computeLatency, getLatency, normalizeRoute } from "./latency.js";

function event(overrides: Partial<Event> = {}): Event {
  return {
    id: Math.random().toString(),
    type: "trace",
    trace_id: "t",
    request_id: null,
    service: "api",
    host: null,
    container: null,
    deployment_id: null,
    timestamp: new Date().toISOString(),
    duration_ms: 1,
    severity: "info",
    attributes: { method: "GET", url: "/a" },
    ...overrides,
  };
}

describe("computeLatency", () => {
  it("uses nearest rank", () => {
    const events = Array.from({ length: 20 }, (_, i) => event({ duration_ms: 20 - i }));
    expect(computeLatency(events)[0]).toMatchObject({
      count: 20,
      p50: 10,
      p90: 18,
      p95: 19,
      low_sample: false,
    });
  });

  it("handles one event and skips events without a duration", () => {
    const groups = computeLatency([
      event({ duration_ms: 7 }),
      event({ duration_ms: null }),
      event({ type: "llm_call", duration_ms: null, attributes: { provider: "p", model: "m", latency_ms: 5 } }),
    ]);
    expect(groups.map((g) => [g.operation, g.count, g.p95, g.low_sample])).toEqual([
      ["GET /a", 1, 7, true],
      ["p m", 1, 5, true],
    ]);
  });

  it("groups routes by id placeholder and separates direction", () => {
    const groups = computeLatency([
      event({ attributes: { method: "GET", url: "/users/1?x=1" } }),
      event({ attributes: { method: "GET", url: "/users/2" } }),
      event({ attributes: { method: "GET", url: "http://h/users/3", direction: "outbound" } }),
    ]);
    expect(groups.map((g) => [g.kind, g.operation, g.count])).toEqual([
      ["http_in", "GET /users/:id", 2],
      ["http_out", "GET h/users/:id", 1],
    ]);
  });

  it("replaces uuid and prefixed ids but keeps words", () => {
    expect(normalizeRoute("/v1/orders/ord_8f3k2m9q1x/123e4567-e89b-12d3-a456-426614174000")).toBe(
      "/v1/orders/:id/:id",
    );
  });
});

describe("getLatency", () => {
  it("preserves the results without exporting all events", () => {
    const store = new SqliteStore(":memory:");
    try {
      const sinceIso = "2026-01-02T00:00:00.000Z";
      const timestamp = "2026-01-03T00:00:00.000Z";
      const relevant = [
        event({ id: "trace", timestamp, duration_ms: 12 }),
        event({ id: "llm", timestamp, type: "llm_call", duration_ms: null,
          attributes: { provider: "p", model: "m", latency_ms: 7 } }),
        event({ id: "vector", timestamp, type: "vector_op", duration_ms: 8,
          attributes: { db_provider: "pinecone", operation: "query" } }),
      ];
      store.insertMany([
        ...relevant,
        event({ id: "log", timestamp, type: "log", duration_ms: 999 }),
        event({ id: "old", timestamp: "2026-01-01T00:00:00.000Z" }),
        event({ id: "other", timestamp, service: "other" }),
      ]);
      const exportSpy = vi.spyOn(store, "exportEvents");
      const iterateSpy = vi.spyOn(store, "iterateEvents");
      expect(getLatency(store, { service: "api", sinceIso })).toEqual(computeLatency(relevant));
      expect(exportSpy).not.toHaveBeenCalled();
      expect(iterateSpy).toHaveBeenCalledWith({
        service: "api", sinceIso, types: ["trace", "llm_call", "vector_op"],
      });
    } finally {
      store.close();
    }
  });
});

describe("selectTraceEvents", () => {
  it("keeps errors and slow spans in their original order", () => {
    const events = [
      event({ id: "fast", duration_ms: 1 }),
      event({ id: "slow", duration_ms: 500 }),
      event({ id: "failed", duration_ms: 1, severity: "error" }),
    ];
    expect(selectTraceEvents(events, 2).map((e) => e.id)).toEqual(["slow", "failed"]);
  });
});
