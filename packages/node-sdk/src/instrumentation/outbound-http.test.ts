import { describe, it, expect, afterEach, beforeEach } from "vitest";
import http from "node:http";
import { SqliteStore } from "@obyflow/core";
import {
  instrumentOutboundHttp,
  _resetOutboundHttpInstrumentationForTests,
} from "./outbound-http.js";
import { runWithTraceContext } from "../context.js";

describe("node-sdk outbound http instrumentation", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeEach(async () => {
    server = http.createServer((req, res) => {
      res.setHeader("x-received-trace-id", req.headers["x-obyflow-trace-id"] ?? "");
      res.setHeader("x-received-parent-span-id", req.headers["x-obyflow-parent-span-id"] ?? "");
      res.statusCode = 200;
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    _resetOutboundHttpInstrumentationForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("injects trace and parent-span headers into outgoing requests when a trace context is active", async () => {
    const store = new SqliteStore(":memory:");
    instrumentOutboundHttp({ service: "svc", store });

    let receivedTraceId = "";
    let receivedParentSpanId = "";

    await runWithTraceContext(
      { traceId: "trace-outbound", requestId: "req-outbound", spanId: "span-root" },
      () =>
        new Promise<void>((resolve, reject) => {
          const req = http.request(`${baseUrl}/`, (res) => {
            receivedTraceId = String(res.headers["x-received-trace-id"] ?? "");
            receivedParentSpanId = String(res.headers["x-received-parent-span-id"] ?? "");
            res.on("data", () => {});
            res.on("end", () => resolve());
          });
          req.on("error", reject);
          req.end();
        }),
    );

    expect(receivedTraceId).toBe("trace-outbound");
    expect(receivedParentSpanId).not.toBe("");

    const rows = store.getByTraceId("trace-outbound");
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0].parent_span_id).toBe("span-root");
    const attrs = JSON.parse(rows[0].attributes as unknown as string);
    expect(attrs.direction).toBe("outbound");
  });

  it("does not inject headers or throw when no trace context is active", async () => {
    const store = new SqliteStore(":memory:");
    instrumentOutboundHttp({ service: "svc", store });

    let receivedTraceId = "set";

    await new Promise<void>((resolve, reject) => {
      const req = http.request(`${baseUrl}/`, (res) => {
        receivedTraceId = String(res.headers["x-received-trace-id"] ?? "");
        res.on("data", () => {});
        res.on("end", () => resolve());
      });
      req.on("error", reject);
      req.end();
    });

    expect(receivedTraceId).toBe("");
  });

  it("releases the connection when the application does not read the response", async () => {
    const store = new SqliteStore(":memory:");
    instrumentOutboundHttp({ service: "svc", store });

    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      await runWithTraceContext(
        { traceId: "trace-unread", requestId: "req-unread", spanId: "span-root" },
        () =>
          Promise.all(
            [1, 2, 3].map(
              () =>
                new Promise<void>((resolve, reject) => {
                  const req = http.request(`${baseUrl}/`, { method: "POST", agent });
                  req.on("error", reject);
                  req.on("close", () => resolve());
                  req.end();
                }),
            ),
          ),
      );
    } finally {
      agent.destroy();
    }

    const rows = store.getByTraceId("trace-unread");
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      const attrs = JSON.parse(row.attributes as unknown as string);
      expect(attrs.status_code).toBe(200);
    }
  });

  it("keeps the response body for an application that reads it later", async () => {
    const store = new SqliteStore(":memory:");
    instrumentOutboundHttp({ service: "svc", store });

    const body = await runWithTraceContext(
      { traceId: "trace-late", requestId: "req-late", spanId: "span-root" },
      () =>
        new Promise<string>((resolve, reject) => {
          const req = http.request(`${baseUrl}/`, (res) => {
            setTimeout(() => {
              let text = "";
              res.on("data", (chunk) => (text += chunk));
              res.on("end", () => resolve(text));
            }, 20);
          });
          req.on("error", reject);
          req.end();
        }),
    );

    expect(body).toBe("ok");
  });

  it("delivers the response when the event cannot be built", async () => {
    const store = new SqliteStore(":memory:");
    instrumentOutboundHttp({
      service: "svc",
      store,
      resourceAttributes: () => {
        throw new Error("no attributes");
      },
    });

    const statusCode = await runWithTraceContext(
      { traceId: "trace-throwing", requestId: "req-throwing", spanId: "span-root" },
      () =>
        new Promise<number | undefined>((resolve, reject) => {
          const req = http.request(`${baseUrl}/`, (res) => {
            res.resume();
            resolve(res.statusCode);
          });
          req.on("error", reject);
          req.end();
        }),
    );

    expect(statusCode).toBe(200);
  });

  it("records an error and still raises it when the application does not handle it", () => {
    const store = new SqliteStore(":memory:");
    instrumentOutboundHttp({ service: "svc", store });

    const req = runWithTraceContext(
      { traceId: "trace-unhandled", requestId: "req-unhandled", spanId: "span-root" },
      () => http.request(`${baseUrl}/`),
    );
    const failure = new Error("connection failed");
    try {
      expect(() => req.emit("error", failure)).toThrow(failure);
    } finally {
      req.on("error", () => {});
      req.destroy();
    }

    const rows = store.getByTraceId("trace-unhandled");
    expect(rows[0].severity).toBe("error");
    const attrs = JSON.parse(rows[0].attributes as unknown as string);
    expect(attrs.error).toBe("connection failed");
  });

  it("records a connection error that the application handles", async () => {
    const store = new SqliteStore(":memory:");
    instrumentOutboundHttp({ service: "svc", store });

    const closedServer = http.createServer();
    await new Promise<void>((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
    const address = closedServer.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => closedServer.close(() => resolve()));

    const handled = await runWithTraceContext(
      { traceId: "trace-refused", requestId: "req-refused", spanId: "span-root" },
      () =>
        new Promise<NodeJS.ErrnoException>((resolve) => {
          const req = http.request({ host: "127.0.0.1", port });
          req.on("error", resolve);
          req.end();
        }),
    );

    expect(handled.code).toBe("ECONNREFUSED");
    const rows = store.getByTraceId("trace-refused");
    expect(rows).toHaveLength(1);
    const attrs = JSON.parse(rows[0].attributes as unknown as string);
    expect(attrs.status_code).toBeNull();
    expect(attrs.error).toBe(handled.message);
  });
});
