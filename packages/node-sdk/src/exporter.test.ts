import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_REDACTION_CONFIG, type Event } from "@obyflow/core";
import { RemoteExporter, RemoteStore, type RemoteExporterSettings } from "./exporter.js";

function event(id: string): Event {
  return {
    id,
    type: "trace",
    trace_id: null,
    request_id: null,
    service: "api",
    host: null,
    container: null,
    deployment_id: null,
    timestamp: new Date().toISOString(),
    duration_ms: 1,
    severity: "info",
    attributes: { password: "hunter2" },
  };
}

describe("RemoteExporter", () => {
  let server: http.Server | undefined;

  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  async function serve(handler: (body: string, res: http.ServerResponse) => void): Promise<string> {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => handler(body, res));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  function create(endpoint: string, settings: RemoteExporterSettings = {}) {
    const failures: string[] = [];
    const exporter = new RemoteExporter({
      endpoint,
      redaction: DEFAULT_REDACTION_CONFIG,
      onFailure: (reason) => failures.push(reason),
      retryBaseMs: 1,
      ...settings,
    });
    return { exporter, failures };
  }

  it("retries a retryable response and redacts before sending", async () => {
    const bodies: string[] = [];
    const endpoint = await serve((body, res) => {
      bodies.push(body);
      res.writeHead(bodies.length === 1 ? 503 : 200).end("{}");
    });
    const { exporter, failures } = create(endpoint);
    exporter.enqueue(event("a"));
    await exporter.shutdown();
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).not.toContain("hunter2");
    expect(failures).toEqual([]);
  });

  it("gives up after the retry limit when the collector is down", async () => {
    const { exporter, failures } = create("http://127.0.0.1:1", { maxRetries: 2 });
    exporter.enqueue(event("a"));
    await exporter.shutdown();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("dropped 1 event(s)");
  });

  it("does not block on a slow collector and limits the shutdown flush", async () => {
    const endpoint = await serve(() => {});
    const { exporter, failures } = create(endpoint, { batchSize: 1, shutdownTimeoutMs: 100 });
    const started = Date.now();
    exporter.enqueue(event("a"));
    expect(Date.now() - started).toBeLessThan(50);
    await exporter.shutdown();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(failures[0]).toContain("shutdown timed out with 1 event(s)");
  });

  it("drops the oldest events when the queue is full", async () => {
    let sent = "";
    const endpoint = await serve((body, res) => {
      sent += body;
      res.end("{}");
    });
    const { exporter, failures } = create(endpoint, { queueLimit: 2 });
    for (const id of ["first", "second", "third"]) exporter.enqueue(event(id));
    await exporter.shutdown();
    expect(sent).not.toContain('"first"');
    expect(sent).toContain('"third"');
    expect(failures.some((f) => f.includes("dropped 1 event(s)"))).toBe(true);
  });

  it("records export failures in the local database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "obyflow-remote-"));
    const store = new RemoteStore(join(dir, "obyflow.db"), "api", {
      endpoint: "http://127.0.0.1:1",
      redaction: DEFAULT_REDACTION_CONFIG,
      maxRetries: 0,
    });
    store.insert(event("a"));
    await store.exporter.shutdown();
    expect(store.getTelemetryFailureCount({ service: "api" })).toBe(1);
    expect(store.countAll()).toBe(0);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("allows plain http only for a loopback collector", async () => {
    expect(() => create("http://collector.example.com")).toThrow("must use https");
    expect(() => create("http://10.0.0.5:4318")).toThrow("must use https");
    for (const endpoint of ["http://localhost:4318", "http://[::1]:4318", "https://example.com"]) {
      await create(endpoint).exporter.shutdown();
    }
  });
});
