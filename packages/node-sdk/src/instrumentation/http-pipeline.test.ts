import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { describe, expect, it, afterEach } from "vitest";
import { SqliteStore } from "@obyflow/core";
import { instrumentHttp, _resetHttpInstrumentationForTests } from "./http.js";

function pipelineRequests(urls: string[]): string {
  return urls.map((url) => `GET ${url} HTTP/1.1\r\nHost: localhost\r\n\r\n`).join("");
}

describe("pipelined inbound requests", () => {
  afterEach(() => _resetHttpInstrumentationForTests());

  it("records all outstanding responses by disconnect without per-request socket listeners", async () => {
    const store = new SqliteStore(":memory:");
    instrumentHttp({ service: "pipeline", store });

    const urls = ["/active", ...Array.from({ length: 14 }, (_, i) => `/queued-${i}`)];
    let markAllRequests!: () => void;
    let markClosed!: () => void;
    const allRequests = new Promise<void>((resolve) => { markAllRequests = resolve; });
    const closed = new Promise<void>((resolve) => { markClosed = resolve; });

    const listenerCounts: number[] = [];
    let rowsAtClose = 0;
    const server = http.createServer((req, res) => {
      if (listenerCounts.length === 0) {
        req.socket.once("close", () => {
          rowsAtClose = store.getByService("pipeline").length;
          markClosed();
        });
      }
      listenerCounts.push(req.socket.listenerCount("close"));
      // Ending a response while it is queued does not mean it reached the client.
      if (req.url === urls[urls.length - 1]) {
        res.writeHead(503);
        res.end("buffered");
      }
      if (listenerCounts.length === urls.length) markAllRequests();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const client = net.createConnection({ host: "127.0.0.1", port });

    try {
      await once(client, "connect");
      client.write(pipelineRequests(urls));
      await allRequests;
      client.destroy();
      await closed;
      // Node 22 can omit queued response close events; newer Node versions
      // may emit them after the socket close. Either way, the fallback records all.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(rowsAtClose).toBe(urls.length);
      expect(new Set(listenerCounts).size).toBe(1);
      const rows = store.getByService("pipeline");
      expect(rows).toHaveLength(urls.length);
      const attrs = rows.map((row) => JSON.parse(row.attributes));
      expect(new Set(attrs.map((a) => a.url))).toEqual(new Set(urls));
      expect(attrs.every((a) => a.aborted === true)).toBe(true);
      expect(attrs.find((a) => a.url === "/active")?.status_code).toBeNull();
      expect(attrs.find((a) => a.url === urls[urls.length - 1])?.status_code).toBe(503);
    } finally {
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("does not record a completed keep-alive response again when later requests abort", async () => {
    const store = new SqliteStore(":memory:");
    instrumentHttp({ service: "pipeline-reuse", store });

    const urls = ["/done", "/active", "/queued"];
    let markPending!: () => void;
    let markClosed!: () => void;
    const pending = new Promise<void>((resolve) => { markPending = resolve; });
    const closed = new Promise<void>((resolve) => { markClosed = resolve; });
    const server = http.createServer((req, res) => {
      if (req.url === "/done") {
        req.socket.once("close", markClosed);
        res.end("ok");
      }
      if (req.url === "/queued") markPending();
    });
    let serverSocket!: net.Socket;
    let initialCloseListeners = 0;
    server.once("connection", (socket) => {
      serverSocket = socket;
      initialCloseListeners = socket.listenerCount("close");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const client = net.createConnection({ host: "127.0.0.1", port });

    try {
      await once(client, "connect");
      const completed = once(client, "data");
      client.write(pipelineRequests(urls.slice(0, 1)));
      await completed;
      // Only the HTTP server's original listeners and our test's own close
      // observer should remain while the keep-alive socket is idle.
      expect(serverSocket.listenerCount("close")).toBe(initialCloseListeners + 1);
      client.write(pipelineRequests(urls.slice(1)));
      await pending;
      client.destroy();
      await closed;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const rows = store.getByService("pipeline-reuse");
      expect(rows).toHaveLength(urls.length);
      const attrs = rows.map((row) => JSON.parse(row.attributes));
      expect(attrs.find((a) => a.url === "/done")).toEqual({
        method: "GET", url: "/done", status_code: 200,
      });
      for (const url of urls.slice(1)) {
        expect(attrs.find((a) => a.url === url)).toEqual({
          method: "GET", url, status_code: null, aborted: true,
        });
      }
    } finally {
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });
});
