import { describe, it, expect, afterEach, beforeEach } from "vitest";
import http, { get as namedGet, request as namedRequest } from "node:http";
import https, { get as namedHttpsGet, request as namedHttpsRequest } from "node:https";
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
      res.setHeader("x-received-traceparent", req.headers.traceparent ?? "");
      res.setHeader("x-received-test", req.headers["x-test"] ?? "");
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
    server.closeAllConnections();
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

  it.each([
    { label: "Expect: 100-continue", headers: { Expect: "100-continue", "X-Obyflow-Trace-Id": "stale" } },
    { label: "raw header array", headers: ["Host", "localhost", "X-Test", "one", "X-Test", "two", "X-Obyflow-Trace-Id", "stale"] },
    { label: "nested header array", headers: [["X-Test", "one"], ["X-Test", "two"], ["X-Obyflow-Trace-Id", "stale"]] },
  ])("injects headers before Node sends them ($label)", async ({ headers }) => {
    const store = new SqliteStore(":memory:");
    instrumentOutboundHttp({ service: "svc", store });
    // Raw arrays bypass Node's automatic Host header. Supply it for HTTP/1.1.
    const requestHeaders = Array.isArray(headers) && Array.isArray(headers[0])
      ? [["Host", new URL(baseUrl).host], ...headers]
      : headers;
    const originalHeaders = JSON.stringify(requestHeaders);
    const traceId = "a".repeat(32);

    const received = await runWithTraceContext(
      { traceId, requestId: "req-outbound", spanId: "b".repeat(16) },
      () => new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
        // Node accepts nested header pairs at runtime, but @types/node omits that overload.
        const req = http.request(baseUrl, { headers: requestHeaders as http.RequestOptions["headers"] }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.headers));
        });
        req.on("error", reject);
        req.end();
      }),
    );

    expect(received["x-received-trace-id"]).toBe(traceId);
    expect(received["x-received-parent-span-id"]).toMatch(/^[0-9a-f]{16}$/);
    expect(received["x-received-traceparent"]).toBe(
      `00-${traceId}-${received["x-received-parent-span-id"]}-01`,
    );
    if (Array.isArray(headers)) expect(received["x-received-test"]).toBe("one, two");
    expect(JSON.stringify(requestHeaders)).toBe(originalHeaders);
  });


  it("supports cross-realm-style URL objects and records the target port with raw headers", async () => {
    const store = new SqliteStore(":memory:");
    instrumentOutboundHttp({ service: "svc", store });
    const target = new URL(`${baseUrl}/p`);
    const urlLike = Object.create({
      get href() { return target.href; },
      get protocol() { return target.protocol; },
      get hostname() { return target.hostname; },
      get port() { return target.port; },
      get pathname() { return target.pathname; },
      get search() { return target.search; },
      get hash() { return target.hash; },
      get username() { return target.username; },
      get password() { return target.password; },
      get host() { return target.host; },
    }) as URL;
    expect(urlLike instanceof URL).toBe(false);
    const traceId = "c".repeat(32);
    const received = await runWithTraceContext(
      { traceId, requestId: "req-url-like", spanId: "d".repeat(16) },
      () => new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
        const req = http.request(urlLike, { headers: ["Host", target.host, "X-Test", "one"] }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.headers));
        });
        req.on("error", reject);
        req.end();
      }),
    );
    expect(received["x-received-trace-id"]).toBe(traceId);
    const rows = store.getByTraceId(traceId);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const attrs = JSON.parse(rows[0].attributes as unknown as string);
    expect(attrs.url).toBe(`${baseUrl}/p`);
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

  it("restores default and named imports when unpatched", () => {
    const originals = [http.request, http.get, https.request, https.get];
    instrumentOutboundHttp({ service: "svc", store: new SqliteStore(":memory:") });
    const patched = [http.request, http.get, https.request, https.get];
    expect([namedRequest, namedGet, namedHttpsRequest, namedHttpsGet]).toEqual(patched);
    patched.forEach((fn, i) => expect(fn).not.toBe(originals[i]));

    _resetOutboundHttpInstrumentationForTests();
    expect([http.request, http.get, https.request, https.get]).toEqual(originals);
    expect([namedRequest, namedGet, namedHttpsRequest, namedHttpsGet]).toEqual(originals);
  });

  it.each([
    { label: "http.request", send: (url: string, agent: http.Agent) => http.request(url, { method: "POST", agent }).end() },
    { label: "named request", send: (url: string, agent: http.Agent) => namedRequest(url, { agent }).end() },
    { label: "http.get", send: (url: string, agent: http.Agent) => http.get(url, { agent }) },
    { label: "named get", send: (url: string, agent: http.Agent) => namedGet(url, { agent }) },
  ])("records $label once and releases the connection for unread responses", async ({ send }) => {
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
                  const req = send(`${baseUrl}/`, agent);
                  req.on("error", reject);
                  req.on("close", () => resolve());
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
      expect(attrs.direction).toBe("outbound");
      expect(attrs.url).toBe(`${baseUrl}/`);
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

  it.each(["request", "get"] as const)("records and rethrows an unhandled http.%s error", (method) => {
    const store = new SqliteStore(":memory:");
    instrumentOutboundHttp({ service: "svc", store });

    const req = runWithTraceContext(
      { traceId: "trace-unhandled", requestId: "req-unhandled", spanId: "span-root" },
      () => http[method](`${baseUrl}/`),
    );
    const failure = new Error("connection failed");
    try {
      expect(() => req.emit("error", failure)).toThrow(failure);
    } finally {
      req.on("error", () => {});
      req.destroy();
    }

    const rows = store.getByTraceId("trace-unhandled");
    expect(rows).toHaveLength(1);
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
