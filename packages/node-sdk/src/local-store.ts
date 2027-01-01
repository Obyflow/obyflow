import { randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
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
/** How long the last write may wait if the process ends, or close() is called, without stop(). */
const EXIT_BUSY_TIMEOUT_MS = 5000;
const WRITER_STOPPED = "WRITER_STOPPED";
/** How long stop() waits for the worker beyond the lock timeout before it ends the thread. */
const WORKER_GRACE_MS = 1000;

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

/** `drops` is the number of dropped events that the batch has a telemetry failure for. */
interface Batch extends WriteRequest {
  drops: number;
}

export type WriteReply = { rejected: string[] } | { error: string; code?: string };

/**
 * A SqliteStore that never makes the application wait for the database. New records go
 * into a bounded queue, and a worker thread writes them. While the database is locked they
 * stay queued and are retried; when the queue is full the oldest events are dropped and counted.
 */
export class LocalStore extends SqliteStore {
  private readonly settings: Required<LocalStoreSettings>;
  private events: string[] = [];
  private failures: TelemetryFailureRow[] = [];
  private inFlight: Batch | null = null;
  private dropped = 0;
  /** Dropped events that the database has no record of yet. */
  private unreportedDrops = 0;
  private draining: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private worker: Worker | null = null;
  private workerFailed = false;
  private workerError = "it stopped";
  private readonly warnings = new Set<string>();
  private onReply: ((reply: WriteReply) => void) | null = null;
  private wake: (() => void) | null = null;
  private stopping: Promise<void> | null = null;
  private outOfTime = false;
  private closed = false;

  private readonly onExit = (): void => {
    this.flushInline(EXIT_BUSY_TIMEOUT_MS);
    const loss = this.release();
    if (!loss) return;
    try {
      // process.emitWarning prints on a later tick, and there is none after "exit".
      writeSync(process.stderr.fd, `(node:${process.pid}) ObyflowWarning: ${loss}\n`);
    } catch {
      // There is nowhere left to report to.
    }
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
    if (this.closed) throw new Error("The event store is stopped");
    this.events.push(JSON.stringify(event));
    if (this.events.length + (this.inFlight?.events.length ?? 0) > this.settings.queueLimit) {
      this.events.shift();
      this.dropped += 1;
      this.unreportedDrops += 1;
      this.warnOnce("The queue of unsaved events is full. The oldest events are being dropped.");
    }
    this.scheduleFlush();
  }

  override insertMany(events: Event[]): void {
    for (const event of events) this.insert(event);
  }

  override recordTelemetryFailure(failure: RecordTelemetryFailureInput): void {
    if (this.closed) return;
    this.failures.push(this.toFailureRow(failure));
    if (this.failures.length > MAX_QUEUED_FAILURES) this.failures.shift();
    this.scheduleFlush();
  }

  private toFailureRow(failure: RecordTelemetryFailureInput): TelemetryFailureRow {
    return {
      id: randomUUID(),
      timestamp: failure.timestamp ?? new Date().toISOString(),
      service: failure.service ?? null,
      operation: failure.operation,
      reason: failure.reason,
    };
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
    const loss = this.release();
    if (loss) this.warnOnce(loss);
    this.worker?.postMessage("close");
  }

  private async stop(): Promise<void> {
    // Usually enough on its own, so a caller that does not await stop() loses nothing.
    this.flushInline(INLINE_BUSY_TIMEOUT_MS);
    if (this.hasQueued()) {
      // The write in progress is still awaited after this, so that the drop count is exact.
      let limit: NodeJS.Timeout | undefined;
      const deadline = setTimeout(() => {
        this.outOfTime = true;
        this.wake?.();
        if (this.worker) limit = this.limitWorker(this.worker);
      }, this.settings.shutdownTimeoutMs);
      this.wake?.();
      const drained = this.drain();
      // The process must not exit while this waits for the worker, which drain() may have started.
      this.worker?.ref();
      await drained;
      clearTimeout(deadline);
      clearTimeout(limit);
    }
    const worker = this.worker;
    if (worker) {
      this.worker = null;
      worker.ref();
      const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
      worker.postMessage("close");
      const limit = this.limitWorker(worker);
      await exited;
      clearTimeout(limit);
    }
    // Events may have arrived during the waits above.
    this.flushInline(INLINE_BUSY_TIMEOUT_MS);
    const loss = this.release();
    if (loss) {
      this.warnOnce(loss);
      // Lets the warning be printed even if the caller exits right after stop().
      await new Promise<void>((resolve) => process.nextTick(resolve));
    }
  }

  /** Ends the worker if it does not answer in time, which also ends any wait for its reply. */
  private limitWorker(worker: Worker): NodeJS.Timeout {
    return setTimeout(() => {
      this.workerError = "it did not answer in time";
      void worker.terminate();
    }, this.settings.busyTimeoutMs + WORKER_GRACE_MS);
  }

  /** Closes the store. Returns a message if events were lost that the database has no record of. */
  private release(): string | null {
    const unsaved = this.events.length + (this.inFlight?.events.length ?? 0);
    this.dropped += unsaved;
    const loss =
      unsaved + this.unreportedDrops > 0
        ? `${this.dropped} event(s) were lost because ${this.dbPath} could not be written.`
        : null;
    this.closed = true;
    this.events = [];
    this.failures = [];
    this.inFlight = null;
    if (this.timer) clearTimeout(this.timer);
    this.wake?.();
    process.removeListener("exit", this.onExit);
    super.close();
    return loss;
  }

  private warnOnce(message: string): void {
    if (this.warnings.has(message)) return;
    this.warnings.add(message);
    process.emitWarning(message, "ObyflowWarning");
  }

  /** A lock is expected to go away, but the application should hear about any other error. */
  private reportWriteError({ error, code }: { error: string; code?: string }): void {
    if (code === WRITER_STOPPED || code?.startsWith("SQLITE_BUSY")) return;
    this.warnOnce(`Events cannot be written to ${this.dbPath} and will be retried: ${error}`);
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
    // stop() writes everything that is left.
    if (this.draining || this.stopping) return;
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
        this.reportWriteError(reply);
        await this.backoff(attempt);
        attempt += 1;
        continue;
      }
      this.inFlight = null;
      this.unreportedDrops -= batch.drops;
      attempt = 0;
      this.reportRejected(reply.rejected);
    }
  }

  private takeBatch(): Batch {
    return {
      events: this.events.splice(0, this.settings.batchSize),
      telemetryFailures: [...this.failures.splice(0), ...this.dropRecord(this.unreportedDrops)],
      drops: this.unreportedDrops,
    };
  }

  /** Goes straight into a write, not into the queue of failures, where it could be pushed out. */
  private dropRecord(count: number): TelemetryFailureRow[] {
    if (count === 0) return [];
    const reason = `local queue full, dropped ${count} event(s)`;
    return [this.toFailureRow({ operation: "local_store", service: this.service, reason })];
  }

  private reportRejected(reasons: string[]): void {
    for (const reason of reasons) {
      this.recordTelemetryFailure({ operation: "local_store", service: this.service, reason });
    }
  }

  /** Writes everything on the calling thread. Leaves the queue as it is if the database is locked. */
  private flushInline(busyTimeoutMs: number): void {
    while (!this.closed && this.hasQueued()) {
      const events = [...(this.inFlight?.events ?? []), ...this.events];
      const telemetryFailures = [
        ...(this.inFlight?.telemetryFailures ?? []),
        ...this.failures,
        ...this.dropRecord(this.unreportedDrops - (this.inFlight?.drops ?? 0)),
      ];
      const reply = this.writeInline({ events, telemetryFailures }, busyTimeoutMs);
      if ("error" in reply) {
        this.reportWriteError(reply);
        return;
      }
      this.inFlight = null;
      this.events = [];
      this.failures = [];
      this.unreportedDrops = 0;
      this.reportRejected(reply.rejected);
    }
  }

  private writeInline(request: WriteRequest, busyTimeoutMs: number): WriteReply {
    try {
      const events = request.events.map((event) => JSON.parse(event) as Event);
      const { telemetryFailures } = request;
      return { rejected: this.writeBuffered({ events, telemetryFailures }, busyTimeoutMs) };
    } catch (err) {
      const { message, code } = err as { message: string; code?: string };
      return { error: message, code };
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
        this.workerError = String(err);
        this.useMainThread();
        resolve({ error: "writer thread did not start", code: WRITER_STOPPED });
      }
    });
  }

  private createWorker(): Worker {
    // The worker sits next to this file: .js when built, .ts when tests run from source.
    const extension = extname(new URL(import.meta.url).pathname);
    return new Worker(new URL(`./local-store-worker${extension}`, import.meta.url), {
      workerData: {
        dbPath: this.dbPath,
        redaction: this.redactionConfig,
        busyTimeoutMs: this.settings.busyTimeoutMs,
      } satisfies LocalStoreWorkerData,
      execArgv: [],
      // Modules that the application preloads must not run again here. Yarn Plug'n'Play is the
      // exception, because without its own preload the worker cannot find its imports.
      env: process.versions.pnp ? process.env : { ...process.env, NODE_OPTIONS: "" },
    });
  }

  private startWorker(): Worker {
    const worker = this.createWorker();
    worker.on("message", (reply: WriteReply) => this.onReply?.(reply));
    worker.on("error", (err) => (this.workerError = String(err)));
    worker.on("exit", () => {
      // stop() has already taken the worker out of use.
      if (this.worker !== worker) return;
      this.worker = null;
      if (this.closed) return;
      this.useMainThread();
      this.onReply?.({ error: "writer thread stopped", code: WRITER_STOPPED });
    });
    worker.unref();
    return worker;
  }

  /** Without the worker, writes happen on the calling thread with a short lock timeout. */
  private useMainThread(): void {
    this.workerFailed = true;
    const reason = `The writer thread failed, so events are written on the main thread: ${this.workerError}`;
    this.recordTelemetryFailure({ operation: "local_store", service: this.service, reason });
    this.warnOnce(reason);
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
