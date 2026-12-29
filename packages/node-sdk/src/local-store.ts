import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { Worker } from "node:worker_threads";
import {
  SqliteStore,
  type Event,
  type RecordTelemetryFailureInput,
  type RedactionConfig,
  type TelemetryFailureRow,
} from "@obyflow/core";

const MAX_QUEUED_FAILURES = 1000;
const MAX_RETRY_DELAY_MS = 5000;
/** How long a write on the application's own thread may wait for a lock. */
const INLINE_BUSY_TIMEOUT_MS = 50;
const EXIT_BUSY_TIMEOUT_MS = 1000;

export interface LocalStoreSettings {
  flushIntervalMs?: number;
  batchSize?: number;
  queueLimit?: number;
  busyTimeoutMs?: number;
  retryBaseMs?: number;
  shutdownTimeoutMs?: number;
}

export interface LocalStoreWorkerData {
  dbPath: string;
  redaction: RedactionConfig;
  busyTimeoutMs: number;
}

/** Events are kept as JSON, so later changes to an event by the application have no effect. */
export interface WriteRequest {
  events: string[];
  telemetryFailures: TelemetryFailureRow[];
}

export type WriteReply = { rejected: string[] } | { error: string };

/**
 * A SqliteStore that never makes the application wait for the database. New records go
 * into a bounded queue, and a worker thread writes them. While the database is locked they
 * stay queued and are retried; when the queue is full the oldest events are dropped and counted.
 */
export class LocalStore extends SqliteStore {
  private readonly settings: Required<LocalStoreSettings>;
  private events: string[] = [];
  private failures: TelemetryFailureRow[] = [];
  private inFlight: WriteRequest | null = null;
  private dropped = 0;
  private unreportedDrops = 0;
  private draining: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private worker: Worker | null = null;
  private workerFailed = false;
  private onReply: ((reply: WriteReply) => void) | null = null;
  private wake: (() => void) | null = null;
  private stopping: Promise<void> | null = null;
  private outOfTime = false;
  private closed = false;

  private readonly onExit = (): void => {
    this.flushInline(EXIT_BUSY_TIMEOUT_MS);
  };

  constructor(
    private readonly dbPath: string,
    private readonly service: string,
    private readonly redactionConfig: RedactionConfig,
    settings: LocalStoreSettings = {},
  ) {
    super(dbPath, redactionConfig);
    this.settings = {
      flushIntervalMs: 200,
      batchSize: 200,
      queueLimit: 10_000,
      busyTimeoutMs: 250,
      retryBaseMs: 100,
      shutdownTimeoutMs: 5000,
      ...settings,
    };
    process.on("exit", this.onExit);
  }

  /** Events lost so far because the queue was full or the final flush ran out of time. */
  get droppedEvents(): number {
    return this.dropped;
  }

  override insert(event: Event): void {
    if (this.closed || this.stopping) throw new Error("The event store is stopped");
    this.events.push(JSON.stringify(event));
    if (this.events.length + (this.inFlight?.events.length ?? 0) > this.settings.queueLimit) {
      this.events.shift();
      this.dropped += 1;
      this.unreportedDrops += 1;
    }
    this.scheduleFlush();
  }

  override insertMany(events: Event[]): void {
    for (const event of events) this.insert(event);
  }

  override recordTelemetryFailure(failure: RecordTelemetryFailureInput): void {
    if (this.closed) return;
    this.failures.push({
      id: randomUUID(),
      timestamp: failure.timestamp ?? new Date().toISOString(),
      service: failure.service ?? null,
      operation: failure.operation,
      reason: failure.reason,
    });
    if (this.failures.length > MAX_QUEUED_FAILURES) this.failures.shift();
    this.scheduleFlush();
  }

  /** Keeps queries up to date with events that are still queued, unless the database is locked. */
  protected override beforeRead(): void {
    this.flushInline(INLINE_BUSY_TIMEOUT_MS);
  }

  /** Writes the queue, waiting at most `shutdownTimeoutMs` for a lock, then closes the store. */
  shutdown(): Promise<void> {
    this.stopping ??= this.closed ? Promise.resolve() : this.stop();
    return this.stopping;
  }

  override close(): void {
    if (this.closed) return;
    this.flushInline(EXIT_BUSY_TIMEOUT_MS);
    this.release();
    this.worker?.postMessage("close");
  }

  private async stop(): Promise<void> {
    // Usually enough on its own, so a caller that does not await stop() loses nothing.
    this.flushInline(INLINE_BUSY_TIMEOUT_MS);
    this.worker?.ref();
    if (this.hasQueued()) {
      // The write in progress is still awaited after this, so that the drop count is exact.
      const deadline = setTimeout(() => {
        this.outOfTime = true;
        this.wake?.();
      }, this.settings.shutdownTimeoutMs);
      this.wake?.();
      await this.drain();
      clearTimeout(deadline);
    }
    this.release();
    const worker = this.worker;
    if (worker) {
      const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
      worker.postMessage("close");
      await exited;
    }
  }

  private release(): void {
    this.dropped += this.events.length + (this.inFlight?.events.length ?? 0);
    this.closed = true;
    this.events = [];
    this.failures = [];
    this.inFlight = null;
    if (this.timer) clearTimeout(this.timer);
    this.wake?.();
    process.removeListener("exit", this.onExit);
    super.close();
  }

  private hasQueued(): boolean {
    return (
      this.inFlight !== null ||
      this.events.length > 0 ||
      this.failures.length > 0 ||
      this.unreportedDrops > 0
    );
  }

  private scheduleFlush(): void {
    if (this.draining) return;
    if (this.events.length >= this.settings.batchSize) {
      void this.drain();
      return;
    }
    this.timer ??= setTimeout(() => void this.drain(), this.settings.flushIntervalMs).unref();
  }

  private drain(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.draining ??= this.writeQueued().finally(() => {
      this.draining = null;
      if (!this.stopping && !this.closed && this.hasQueued()) this.scheduleFlush();
    });
    return this.draining;
  }

  private async writeQueued(): Promise<void> {
    let attempt = 0;
    while (!this.closed && !this.outOfTime && this.hasQueued()) {
      const batch = (this.inFlight ??= this.takeBatch());
      const reply = await this.send(batch);
      // A query may have written this batch in the meantime.
      if (this.inFlight !== batch) continue;
      if ("error" in reply) {
        await this.backoff(attempt);
        attempt += 1;
        continue;
      }
      this.inFlight = null;
      attempt = 0;
      this.reportRejected(reply.rejected);
    }
  }

  private takeBatch(): WriteRequest {
    this.reportDrops();
    return {
      events: this.events.splice(0, this.settings.batchSize),
      telemetryFailures: this.failures.splice(0),
    };
  }

  private reportDrops(): void {
    if (this.unreportedDrops === 0) return;
    const reason = `local queue full, dropped ${this.unreportedDrops} event(s)`;
    this.unreportedDrops = 0;
    this.recordTelemetryFailure({ operation: "local_store", service: this.service, reason });
  }

  private reportRejected(reasons: string[]): void {
    for (const reason of reasons) {
      this.recordTelemetryFailure({ operation: "local_store", service: this.service, reason });
    }
  }

  /** Writes everything on the calling thread. Leaves the queue as it is if the database is locked. */
  private flushInline(busyTimeoutMs: number): void {
    while (!this.closed && this.hasQueued()) {
      this.reportDrops();
      const events = [...(this.inFlight?.events ?? []), ...this.events];
      const telemetryFailures = [...(this.inFlight?.telemetryFailures ?? []), ...this.failures];
      const reply = this.writeInline({ events, telemetryFailures }, busyTimeoutMs);
      if ("error" in reply) return;
      this.inFlight = null;
      this.events = [];
      this.failures = [];
      this.reportRejected(reply.rejected);
    }
  }

  private writeInline(request: WriteRequest, busyTimeoutMs: number): WriteReply {
    try {
      const events = request.events.map((event) => JSON.parse(event) as Event);
      const { telemetryFailures } = request;
      return { rejected: this.writeBuffered({ events, telemetryFailures }, busyTimeoutMs) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  private send(request: WriteRequest): Promise<WriteReply> {
    if (this.workerFailed) {
      return Promise.resolve(this.writeInline(request, INLINE_BUSY_TIMEOUT_MS));
    }
    return new Promise((resolve) => {
      this.onReply = resolve;
      try {
        this.worker ??= this.startWorker();
        this.worker.postMessage(request);
      } catch (err) {
        this.onWorkerError(err);
        this.workerFailed = true;
        resolve({ error: "writer thread did not start" });
      }
    });
  }

  private startWorker(): Worker {
    // The worker sits next to this file: .js when built, .ts when tests run from source.
    const extension = extname(new URL(import.meta.url).pathname);
    const worker = new Worker(new URL(`./local-store-worker${extension}`, import.meta.url), {
      workerData: {
        dbPath: this.dbPath,
        redaction: this.redactionConfig,
        busyTimeoutMs: this.settings.busyTimeoutMs,
      } satisfies LocalStoreWorkerData,
      execArgv: [],
    });
    worker.on("message", (reply: WriteReply) => this.onReply?.(reply));
    worker.on("error", (err) => this.onWorkerError(err));
    worker.on("exit", () => {
      this.worker = null;
      if (this.closed) return;
      // Without the thread, write from here with a short lock timeout.
      this.workerFailed = true;
      this.onReply?.({ error: "writer thread stopped" });
    });
    worker.unref();
    return worker;
  }

  private onWorkerError(err: unknown): void {
    this.recordTelemetryFailure({
      operation: "local_store",
      service: this.service,
      reason: `writer thread failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  private backoff(attempt: number): Promise<void> {
    const { retryBaseMs } = this.settings;
    // While stopping, retry often so that the time left is not spent waiting.
    const delay = this.stopping ? retryBaseMs : Math.min(MAX_RETRY_DELAY_MS, retryBaseMs * 2 ** attempt);
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, delay);
      if (!this.stopping) timer.unref();
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
