import { describe, it, expect } from "vitest";
import { SqliteStore } from "./sqlite-store.js";
import type { Event } from "../event-model/event.schema.js";

function makeEvent(overrides: Partial<Event> = {}): Event {
  return {
    id: "evt_1",
    type: "trace",
    trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
    span_id: null,
    parent_span_id: null,
    request_id: null,
    service: "checkout-service",
    host: null,
    container: null,
    deployment_id: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    duration_ms: 12,
    attributes: {},
    severity: null,
    ...overrides,
  };
}

describe("SqliteStore.resolveTraceId", () => {
  it("prioritizes exact matches over longer IDs sharing the same prefix, including short IDs", () => {
    const store = new SqliteStore(":memory:");
    store.insert(makeEvent({ id: "e1", trace_id: "trace-1" }));
    store.insert(makeEvent({ id: "e2", trace_id: "trace-1-extended" }));
    store.insert(makeEvent({ id: "e3", trace_id: "4bf92f3577b3" }));
    store.insert(makeEvent({ id: "e4", trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" }));

    expect(store.resolveTraceId("trace-1")).toEqual({ status: "exact", traceId: "trace-1" });
    expect(store.resolveTraceId("4bf92f3577b3")).toEqual({
      status: "exact",
      traceId: "4bf92f3577b3",
    });
    store.close();
  });

  it("resolves a unique prefix of at least 8 characters to the full trace ID", () => {
    const store = new SqliteStore(":memory:");
    const fullId = "4bf92f3577b34da6a3ce929d0e0e4736";
    store.insert(makeEvent({ id: "e1", trace_id: fullId }));
    store.insert(makeEvent({ id: "e2", trace_id: fullId }));
    store.insert(makeEvent({ id: "e3", trace_id: "9999999977b34da6a3ce929d0e0e4736" }));

    expect(store.resolveTraceId("4bf92f35")).toEqual({ status: "unique", traceId: fullId });
    expect(store.resolveTraceId("4bf92f3577b3")).toEqual({ status: "unique", traceId: fullId });
    store.close();
  });

  it("rejects non-exact prefixes shorter than 8 characters and empty strings", () => {
    const store = new SqliteStore(":memory:");
    store.insert(makeEvent({ id: "e1", trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" }));

    expect(store.resolveTraceId("")).toEqual({ status: "not_found" });
    expect(store.resolveTraceId("4bf92f3")).toEqual({ status: "not_found" });
    store.close();
  });

  it("returns sorted matching IDs when a prefix is ambiguous", () => {
    const store = new SqliteStore(":memory:");
    const idA = "4bf92f3577b30000a3ce929d0e0e4736";
    const idB = "4bf92f3577b34da6a3ce929d0e0e4736";
    store.insert(makeEvent({ id: "e1", trace_id: idB }));
    store.insert(makeEvent({ id: "e2", trace_id: idA }));

    expect(store.resolveTraceId("4bf92f3577b3")).toEqual({
      status: "ambiguous",
      matches: [idA, idB],
    });
    store.close();
  });

  it("matches % and _ literally instead of treating them as SQL wildcards", () => {
    const store = new SqliteStore(":memory:");
    store.insert(makeEvent({ id: "e1", trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" }));
    store.insert(makeEvent({ id: "e2", trace_id: "literal%_prefix_1234" }));

    expect(store.resolveTraceId("4bf92f35____")).toEqual({ status: "not_found" });
    expect(store.resolveTraceId("4bf92f35%%%%")).toEqual({ status: "not_found" });
    expect(store.resolveTraceId("%%%%%%%%")).toEqual({ status: "not_found" });
    expect(store.resolveTraceId("literal%_prefix")).toEqual({
      status: "unique",
      traceId: "literal%_prefix_1234",
    });
    store.close();
  });

  it("matches prefixes case-sensitively", () => {
    const store = new SqliteStore(":memory:");
    store.insert(makeEvent({ id: "e1", trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" }));

    expect(store.resolveTraceId("4BF92F3577B3")).toEqual({ status: "not_found" });
    store.close();
  });

  it("resolves prefixes against the incidents table when scope is 'incidents'", () => {
    const store = new SqliteStore(":memory:");
    const idA = "4bf92f3577b34da6a3ce929d0e0e4736";
    const idB = "4bf92f3577b39999a3ce929d0e0e4736";
    store.recordIncident({
      traceId: idA,
      windowStart: "2026-01-01T00:00:00.000Z",
      windowEnd: "2026-01-01T00:01:00.000Z",
      services: ["api"],
      fingerprint: "fp-a",
      summary: "incident A",
    });

    expect(store.resolveTraceId("4bf92f3577b3")).toEqual({ status: "not_found" });
    expect(store.resolveTraceId("4bf92f3577b3", { scope: "incidents" })).toEqual({
      status: "unique",
      traceId: idA,
    });

    store.recordIncident({
      traceId: idB,
      windowStart: "2026-01-01T00:02:00.000Z",
      windowEnd: "2026-01-01T00:03:00.000Z",
      services: ["api"],
      fingerprint: "fp-b",
      summary: "incident B",
    });
    expect(store.resolveTraceId("4bf92f3577b3", { scope: "incidents" })).toEqual({
      status: "ambiguous",
      matches: [idA, idB],
    });
    store.close();
  });
});
