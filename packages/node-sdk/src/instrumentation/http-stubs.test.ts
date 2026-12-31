import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStore } from "@obyflow/core";
import { instrumentHttp, _resetHttpInstrumentationForTests } from "./http.js";

describe("HTTP instrumentation with synthetic requests", () => {
  afterEach(() => _resetHttpInstrumentationForTests());

  const sockets = [undefined, null, {}, { once() { throw new Error("incomplete socket emitter"); } }];
  it.each(sockets)("preserves request and response processing with incomplete socket %j", (socket) => {
    const store = new SqliteStore(":memory:");
    instrumentHttp({ service: "stub", store });
    try {
      for (const server of [http.createServer(), https.createServer()]) {
        const req = { headers: {}, method: "GET", url: "/stub", socket };
        const res = Object.assign(new EventEmitter(), {
          headersSent: true, statusCode: 201, writableFinished: true,
        });
        let called = false;
        server.on("request", () => { called = true; res.emit("finish"); res.emit("close"); });
        expect(server.emit("request", req, res)).toBe(true);
        expect(called).toBe(true);
      }
      const rows = store.getByService("stub");
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(JSON.parse(row.attributes)).toEqual({
        method: "GET", url: "/stub", status_code: 201,
      });
    } finally {
      store.close();
    }
  });
});
