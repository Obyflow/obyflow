import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { SqliteStore, DEFAULT_REDACTION_CONFIG, rowToEvent } from "@obyflow/core";
import { createCollectorServer } from "./server.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const nodeSdk = join(root, "packages/node-sdk/dist/index.js");
const python = process.env["OBYFLOW_TEST_PYTHON"] ?? "python3";
const env = { ...process.env, PYTHONPATH: join(root, "python/obyflow-python") };
const available =
  existsSync(nodeSdk) && spawnSync(python, ["-c", "import obyflow"], { env }).status === 0;

const PYTHON_SERVICE = `
import sys, threading
from wsgiref.simple_server import make_server, WSGIRequestHandler
import obyflow

handle = obyflow.start("python-svc", db_path=sys.argv[1], endpoint=sys.argv[2])

def app(environ, start_response):
    start_response("200 OK", [("Content-Type", "text/plain")])
    return [b"ok"]

class Quiet(WSGIRequestHandler):
    def log_message(self, *args):
        pass

wrapped = obyflow.ObyflowWSGIMiddleware(app, "python-svc", handle.store)
server = make_server("127.0.0.1", 0, wrapped, handler_class=Quiet)
print(server.server_port, flush=True)
server.handle_request()
handle.stop()
`;

const NODE_SERVICE = `
import http from "node:http";
const { start } = await import(process.argv[1]);
const handle = start({ service: "node-svc", dbPath: process.argv[2], endpoint: process.argv[3] });
const server = http.createServer(async (req, res) => {
  await (await fetch("http://127.0.0.1:" + process.argv[4] + "/inner")).text();
  res.end("ok");
});
server.listen(0, "127.0.0.1", () => {
  http.get({ port: server.address().port, path: "/outer", agent: false }, (res) => {
    res.resume();
    res.on("end", async () => {
      server.close();
      await handle.stop();
    });
  });
});
`;

describe.skipIf(!available)("two services", () => {
  it("shows a Node call into a Python service as one trace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "obyflow-two-"));
    const store = new SqliteStore(join(dir, "collector.db"));
    const server = createCollectorServer({ store, redaction: DEFAULT_REDACTION_CONFIG });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const run = promisify(execFile);
    const pythonRun = run(python, ["-c", PYTHON_SERVICE, join(dir, "py.db"), endpoint], {
      env,
      timeout: 20_000,
    });
    const port = await new Promise<string>((resolve) =>
      pythonRun.child.stdout!.once("data", (data) => resolve(String(data).trim())),
    );
    await run(
      process.execPath,
      ["--input-type=module", "-e", NODE_SERVICE, pathToFileURL(nodeSdk).href, join(dir, "node.db"), endpoint, port],
      { timeout: 20_000 },
    );
    await pythonRun;

    const events = store.exportEvents().map(rowToEvent);
    const inner = events.find((e) => e.service === "python-svc")!;
    const call = events.find((e) => e.attributes["direction"] === "outbound")!;
    const outer = events.find((e) => e.attributes["url"] === "/outer")!;
    expect(new Set(events.map((e) => e.trace_id)).size).toBe(1);
    expect(inner.parent_span_id).toBe(call.span_id);
    expect(call.parent_span_id).toBe(outer.span_id);

    server.closeAllConnections();
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);
});
