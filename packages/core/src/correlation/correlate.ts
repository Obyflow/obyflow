import { Event } from "../event-model/event.schema.js";
import { SqliteStore, rowToEvent } from "../storage/sqlite-store.js";
import { computeTimeWindow, isWithinWindow, TimeWindow } from "./join-keys.js";

export interface SpanNode {
  span_id: string;
  event: Event;
  children: SpanNode[];
}

export interface CorrelatedTrace {
  trace_id: string;
  services: string[];
  deployment_ids: string[];
  window: TimeWindow;
  events: Event[];
  /**
   * Events without a trace id that the same services recorded around this trace. They may or may
   * not belong to it, so they are not in `events` or in anything derived from `events`.
   */
  nearby_context: Event[];
  logs: Event[];
  metrics: Event[];
  errors: Event[];
  chains: Event[];
  tool_calls: Event[];
  llm_calls: Event[];
  embeddings: Event[];
  vector_ops: Event[];
  span_tree: SpanNode[];
  correlation_strategy: "span_hierarchy" | "time_window";
}

export function buildSpanTree(events: Event[]): SpanNode[] {
  const bySpanId = new Map<string, SpanNode>();
  for (const event of events) {
    if (event.span_id && event.type !== "log") {
      bySpanId.set(event.span_id, { span_id: event.span_id, event, children: [] });
    }
  }

  const roots: SpanNode[] = [];
  for (const node of bySpanId.values()) {
    const parentId = node.event.parent_span_id;
    if (parentId && bySpanId.has(parentId)) {
      bySpanId.get(parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortByStart = (nodes: SpanNode[]) => {
    nodes.sort(
      (a, b) => new Date(a.event.timestamp).getTime() - new Date(b.event.timestamp).getTime(),
    );
    for (const node of nodes) sortByStart(node.children);
  };
  sortByStart(roots);

  return roots;
}

const DEFAULT_WINDOW_PADDING_MS = 5000;

export function correlateTrace(
  store: SqliteStore,
  traceId: string,
  windowPaddingMs: number = DEFAULT_WINDOW_PADDING_MS,
): CorrelatedTrace {
  const directEvents = store.getByTraceId(traceId).map(rowToEvent);

  if (directEvents.length === 0) {
    const now = new Date().toISOString();
    return {
      trace_id: traceId,
      services: [],
      deployment_ids: [],
      window: { start: now, end: now },
      events: [],
      nearby_context: [],
      logs: [],
      metrics: [],
      errors: [],
      chains: [],
      tool_calls: [],
      llm_calls: [],
      embeddings: [],
      vector_ops: [],
      span_tree: [],
      correlation_strategy: "time_window",
    };
  }

  const services = Array.from(new Set(directEvents.map((e) => e.service)));
  const deploymentIds = Array.from(
    new Set(
      directEvents
        .map((e) => e.deployment_id)
        .filter((id): id is string => id !== null),
    ),
  );
  const window = computeTimeWindow(directEvents, windowPaddingMs);

  const hasSpanHierarchy = directEvents.some(
    (e) => e.span_id && (e.parent_span_id || directEvents.some((o) => o.parent_span_id === e.span_id)),
  );

  const byTimestamp = (a: Event, b: Event) =>
    new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();

  const nearbyContext: Event[] = [];
  if (!hasSpanHierarchy) {
    for (const service of services) {
      const rows = store.getByServiceWindow(service, window.start, window.end);
      for (const row of rows) {
        // An event with another trace id belongs to a different request.
        if (row.trace_id) continue;
        const event = rowToEvent(row);
        if (isWithinWindow(event.timestamp, window)) nearbyContext.push(event);
      }
    }
  }
  nearbyContext.sort(byTimestamp);

  const events = [...directEvents].sort(byTimestamp);

  const byType = (type: Event["type"]) => events.filter((e) => e.type === type);

  return {
    trace_id: traceId,
    services,
    deployment_ids: deploymentIds,
    window,
    events,
    nearby_context: nearbyContext,
    logs: byType("log"),
    metrics: byType("metric"),
    errors: events.filter((e) => e.severity === "error" || e.severity === "critical"),
    chains: byType("chain"),
    tool_calls: byType("tool_call"),
    llm_calls: byType("llm_call"),
    embeddings: byType("embedding"),
    vector_ops: byType("vector_op"),
    span_tree: buildSpanTree(directEvents),
    correlation_strategy: hasSpanHierarchy ? "span_hierarchy" : "time_window",
  };
}