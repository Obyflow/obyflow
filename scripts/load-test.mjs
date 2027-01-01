import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, URL } from "node:url";

const cli = fileURLToPath(new URL("../packages/cli/dist/index.js", import.meta.url));
const { start } = await import(new URL("../packages/node-sdk/dist/index.js", import.meta.url));
const { SqliteStore } = await import(new URL("../packages/core/dist/index.js", import.meta.url));
const requests = Number(process.argv[2] ?? 5000);
const dir = mkdtempSync(join(tmpdir(), "obyflow-load-"));

const collector = spawn(process.execPath, [cli, "receive", "--port", "0", "--db", join(dir, "c.db")]);
const endpoint = await new Promise((resolve) =>
  collector.stdout.on("data", (data) => {
    const match = String(data).match(/http:\/\/[\d.]+:\d+/);
    if (match) resolve(match[0]);
  }),
);

const server = http.createServer((_req, res) => res.end("ok"));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const agent = new http.Agent({ keepAlive: true });

function hit() {
  const started = process.hrtime.bigint();
  return new Promise((resolve, reject) => {
    http
      .get({ port: server.address().port, agent }, (res) => {
        res.resume();
        res.on("end", () => resolve(Number(process.hrtime.bigint() - started) / 1e6));
      })
      .on("error", reject);
  });
}

async function measure() {
  const durations = [];
  const started = Date.now();
  for (let i = 0; i < requests; i += 1) durations.push(await hit());
  durations.sort((a, b) => a - b);
  return {
    seconds: (Date.now() - started) / 1000,
    p50: durations[Math.ceil(requests * 0.5) - 1],
    p95: durations[Math.ceil(requests * 0.95) - 1],
    p99: durations[Math.ceil(requests * 0.99) - 1],
  };
}

await measure();
const baseline = await measure();
const handle = start({
  service: "load",
  dbPath: join(dir, "local.db"),
  endpoint,
  exporter: { shutdownTimeoutMs: 60_000 },
});
const started = Date.now();
const instrumented = await measure();
await handle.stop();
const delivered = (Date.now() - started) / 1000;

const stored = new SqliteStore(join(dir, "c.db"));
console.log(`requests: ${requests}`);
console.log(`events stored by the collector: ${stored.countAll()}`);
stored.close();
console.log(`events per second, delivered: ${Math.round(requests / delivered)}`);
console.log(`added p50: ${(instrumented.p50 - baseline.p50).toFixed(3)} ms`);
console.log(`added p95: ${(instrumented.p95 - baseline.p95).toFixed(3)} ms`);

// Local mode, while another process holds the write lock of the database for the whole run.
const lockedDb = join(dir, "locked.db");
const local = start({ service: "load", dbPath: lockedDb });
const locker = spawn(process.execPath, [
  "-e",
  `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
  db.exec("BEGIN IMMEDIATE");
  console.log("locked");
  setInterval(() => {}, 1000);`,
  lockedDb,
]);
await new Promise((resolve) => locker.stdout.once("data", resolve));
const contended = await measure();
const unlocked = new Promise((resolve) => locker.once("exit", resolve));
locker.kill("SIGKILL");
await unlocked;
await local.stop();
const kept = new SqliteStore(lockedDb);
console.log(`locked database, added p99: ${(contended.p99 - baseline.p99).toFixed(3)} ms`);
console.log(`locked database, events stored: ${kept.countAll()}, dropped: ${local.store.droppedEvents}`);
kept.close();

agent.destroy();
server.close();
collector.kill();
rmSync(dir, { recursive: true, force: true });
