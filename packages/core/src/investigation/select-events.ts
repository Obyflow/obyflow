import { Event } from "../event-model/event.schema.js";

function isError(event: Event): boolean {
  return (
    event.severity === "error" ||
    event.severity === "critical" ||
    event.attributes["status"] === "error"
  );
}

export function selectTraceEvents(events: Event[], limit: number): Event[] {
  if (events.length <= limit) return events;
  const chosen = new Set(
    [...events]
      .sort(
        (a, b) =>
          Number(isError(b)) - Number(isError(a)) || (b.duration_ms ?? 0) - (a.duration_ms ?? 0),
      )
      .slice(0, limit),
  );
  return events.filter((event) => chosen.has(event));
}
