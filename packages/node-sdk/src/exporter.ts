import http from "node:http";
import https from "node:https";
import {
  SqliteStore,
  eventsToLogsRequest,
  eventsToTracesRequest,
  redactEvent,
  type Event,
  type RedactionConfig,
} from "@obyflow/core";

const httpRequest = http.request;
const httpsRequest = https.request;

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

export interface RemoteExporterOptions {
  endpoint: string;
  token?: string;
  redaction: RedactionConfig;
  onFailure: (reason: string) => void;
  flushIntervalMs?: number;
  batchSize?: number;
  queueLimit?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  requestTimeoutMs?: number;
  shutdownTimeoutMs?: number;
}

export type RemoteExporterSettings = Partial<
  Pick<
    RemoteExporterOptions,
    | "flushIntervalMs"
    | "batchSize"
    | "queueLimit"
    | "maxRetries"
    | "retryBaseMs"
    | "requestTimeoutMs"
    | "shutdownTimeoutMs"
  >
>;

function isLoopback(hostname: string): boolean {
  return (
    hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname)
  );
}

export class RemoteExporter {
  private readonly endpoint: URL;
  private readonly settings: Required<Omit<RemoteExporterOptions, "token" | "endpoint">>;
  private readonly token?: string;
  private queue: Event[] = [];
  private inFlight = 0;
  private dropped = 0;
  private flushing: Promise<void> | null = null;
  private readonly timer: NodeJS.Timeout;
  private closed = false;
  private aborted = false;
  private request: http.ClientRequest | null = null;
  private wake: (() => void) | null = null;

  private readonly onBeforeExit = (): void => {
    if (this.queue.length > 0 || this.flushing) void this.drain();
  };

  constructor({ endpoint, token, ...settings }: RemoteExporterOptions) {
    this.endpoint = new URL(endpoint.endsWith("/") ? endpoint : `${endpoint}/`);
    if (this.endpoint.protocol !== "http:" && this.endpoint.protocol !== "https:") {
      throw new TypeError("endpoint must be an http or https URL");
    }
    if (this.endpoint.protocol === "http:" && !isLoopback(this.endpoint.hostname)) {
      throw new TypeError("endpoint must use https unless it is a loopback address");
    }
    this.token = token;
    this.settings = {
      flushIntervalMs: 2000,
      batchSize: 200,
      queueLimit: 10_000,
      maxRetries: 5,
      retryBaseMs: 500,
      requestTimeoutMs: 10_000,
      shutdownTimeoutMs: 5000,
      ...settings,
    };
    this.timer = setInterval(() => void this.flush(), this.settings.flushIntervalMs);
    this.timer.unref();
    process.on("beforeExit", this.onBeforeExit);
  }

  enqueue(event: Event): void {
    if (this.closed) {
      this.settings.onFailure("event discarded because the exporter is stopped");
      return;
    }
    const copy = JSON.parse(JSON.stringify(event)) as Event;
    this.queue.push(redactEvent(copy, this.settings.redaction));
    if (this.queue.length > this.settings.queueLimit) {
      this.queue.shift();
      if (this.dropped === 0) this.settings.onFailure("export queue full, dropping oldest events");
      this.dropped += 1;
    }
    if (this.queue.length >= this.settings.batchSize) void this.flush();
  }

  flush(): Promise<void> {
    this.flushing ??= this.sendQueued()
      .catch((err: unknown) => {
        this.settings.onFailure(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        this.flushing = null;
      });
    return this.flushing;
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    process.removeListener("beforeExit", this.onBeforeExit);
    await this.drain();
  }

  private async drain(): Promise<void> {
    let deadline: NodeJS.Timeout | undefined;
    const expired = new Promise<void>((resolve) => {
      deadline = setTimeout(() => {
        const undelivered = this.queue.length + this.inFlight;
        this.aborted = true;
        this.queue = [];
        this.request?.destroy();
        this.wake?.();
        if (undelivered > 0) {
          this.settings.onFailure(`shutdown timed out with ${undelivered} event(s) undelivered`);
        }
        resolve();
      }, this.settings.shutdownTimeoutMs);
    });
    const drained = (async () => {
      while (!this.aborted && (this.queue.length > 0 || this.flushing)) await this.flush();
    })();
    await Promise.race([drained, expired]);
    clearTimeout(deadline);
    if (!this.closed) this.aborted = false;
  }

  private async sendQueued(): Promise<void> {
    if (this.dropped > 0) {
      this.settings.onFailure(`export queue full, dropped ${this.dropped} event(s)`);
      this.dropped = 0;
    }
    while (this.queue.length > 0 && !this.aborted) {
      const batch = this.queue.splice(0, this.settings.batchSize);
      this.inFlight = batch.length;
      const logs = batch.filter((e) => e.type === "log");
      const spans = batch.filter((e) => e.type !== "log");
      await this.sendEvents("v1/traces", spans, eventsToTracesRequest);
      await this.sendEvents("v1/logs", logs, eventsToLogsRequest);
      this.inFlight = 0;
    }
  }

  private async sendEvents(
    path: string,
    events: Event[],
    encode: (events: Event[]) => unknown,
  ): Promise<void> {
    if (events.length === 0 || this.aborted) return;
    const body = JSON.stringify(encode(events));
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
      if (events.length === 1) {
        this.settings.onFailure("event discarded because it exceeds the 4 MB body limit");
        return;
      }
      const half = Math.ceil(events.length / 2);
      await this.sendEvents(path, events.slice(0, half), encode);
      await this.sendEvents(path, events.slice(half), encode);
      return;
    }

    for (let attempt = 0; !this.aborted; attempt += 1) {
      let reason: string;
      try {
        const response = await this.post(path, body);
        if (response.status >= 200 && response.status < 300) {
          if (response.body.includes("partialSuccess")) {
            this.settings.onFailure(`collector rejected records: ${response.body.slice(0, 200)}`);
          }
          return;
        }
        reason = `collector responded with HTTP ${response.status}`;
        if (!RETRYABLE_STATUS.has(response.status)) attempt = this.settings.maxRetries;
      } catch (err) {
        reason = err instanceof Error ? err.message : String(err);
      }
      if (this.aborted) return;
      if (attempt >= this.settings.maxRetries) {
        this.settings.onFailure(`dropped ${events.length} event(s): ${reason}`);
        return;
      }
      await this.backoff(attempt);
    }
  }

  private backoff(attempt: number): Promise<void> {
    const delay = Math.min(30_000, this.settings.retryBaseMs * 2 ** attempt);
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, delay * (0.5 + Math.random() / 2));
      timer.unref();
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private post(path: string, body: string): Promise<{ status: number; body: string }> {
    const url = new URL(path, this.endpoint);
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = send(url, {
        method: "POST",
        agent: false,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
      });
      const timeout = setTimeout(
        () => req.destroy(new Error("collector request timed out")),
        this.settings.requestTimeoutMs,
      );
      timeout.unref();
      this.request = req;
      req.on("socket", (socket) => socket.unref());
      req.on("error", reject);
      req.on("close", () => {
        clearTimeout(timeout);
        reject(new Error("collector connection closed"));
      });
      req.on("response", (res) => {
        let text = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk: string) => {
          if (text.length < 1024) text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
        res.on("error", reject);
      });
      req.end(body);
    });
  }
}

export class RemoteStore extends SqliteStore {
  readonly exporter: RemoteExporter;

  constructor(
    dbPath: string,
    service: string,
    options: Omit<RemoteExporterOptions, "onFailure">,
  ) {
    super(dbPath, options.redaction);
    this.exporter = new RemoteExporter({
      ...options,
      onFailure: (reason) =>
        this.recordTelemetryFailure({ operation: "remote_export", service, reason }),
    });
  }

  override insert(event: Event): void {
    this.exporter.enqueue(event);
  }

  override insertMany(events: Event[]): void {
    for (const event of events) this.exporter.enqueue(event);
  }

  async shutdown(): Promise<void> {
    await this.exporter.shutdown();
    this.close();
  }
}
