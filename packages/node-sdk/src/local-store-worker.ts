import { parentPort, workerData } from "node:worker_threads";
import { SqliteStore, type Event } from "@obyflow/core";
import type { LocalStoreWorkerData, WriteReply, WriteRequest } from "./local-store.js";

const { dbPath, redaction, busyTimeoutMs } = workerData as LocalStoreWorkerData;
let store: SqliteStore | undefined;

function write({ events, telemetryFailures }: WriteRequest): WriteReply {
  try {
    store ??= new SqliteStore(dbPath, redaction, { busyTimeoutMs });
    const parsed = events.map((event) => JSON.parse(event) as Event);
    return { rejected: store.writeBuffered({ events: parsed, telemetryFailures }, busyTimeoutMs) };
  } catch (err) {
    const { message, code } = err as { message: string; code?: string };
    return { error: message, code };
  }
}

parentPort?.on("message", (message: WriteRequest | "close") => {
  if (message !== "close") {
    parentPort?.postMessage(write(message));
    return;
  }
  store?.close();
  // Ends only this thread, even if something else in it, such as a preloaded module, is still active.
  process.exit();
});
