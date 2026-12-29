import http from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import {
  SqliteStore,
  decodeLogsRequest,
  decodeTracesRequest,
  redactEvent,
  safeValidateEvent,
  type Event,
  type OtlpDecodeResult,
  type RedactionConfig,
} from "@obyflow/core";

export const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_PENDING = 100;

const unzip = promisify(gunzip);

export interface CollectorOptions {
  store: SqliteStore;
  redaction: RedactionConfig;
  token?: string;
  maxPending?: number;
}

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const ROUTES: Record<string, { decode: (body: unknown) => OtlpDecodeResult; field: string }> = {
  "/v1/traces": { decode: decodeTracesRequest, field: "rejectedSpans" },
  "/v1/logs": {
    decode: (body) => decodeLogsRequest(body, randomUUID),
    field: "rejectedLogRecords",
  },
};

export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function isAuthorized(header: string | undefined, token: string): boolean {
  return timingSafeEqual(digest(header ?? ""), digest(`Bearer ${token}`));
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_BODY_BYTES) reject(new HttpError(413, "Body is too large"));
      else resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
    req.on("aborted", () => reject(new HttpError(400, "Request aborted")));
  });
}

async function parseBody(req: http.IncomingMessage): Promise<unknown> {
  if (!req.headers["content-type"]?.startsWith("application/json")) {
    throw new HttpError(415, "Only OTLP/HTTP JSON is supported");
  }
  let body = await readBody(req);
  try {
    if (req.headers["content-encoding"] === "gzip") {
      body = await unzip(body, { maxOutputLength: MAX_BODY_BYTES });
    }
    return JSON.parse(body.toString("utf-8"));
  } catch (err) {
    if (err instanceof RangeError) throw new HttpError(413, "Body is too large");
    throw new HttpError(400, "Body is not valid JSON");
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, {
    "content-type": "application/json",
    ...(status === 429 || status === 503 ? { "retry-after": "1" } : {}),
  });
  res.end(JSON.stringify(body));
}

export function createCollectorServer(options: CollectorOptions): http.Server {
  const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
  let pending = 0;

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (options.token && !isAuthorized(req.headers.authorization, options.token)) {
      throw new HttpError(401, "Missing or invalid bearer token");
    }
    const route = ROUTES[req.url?.split("?")[0] ?? ""];
    if (!route) throw new HttpError(404, "Not found");
    if (req.method !== "POST") throw new HttpError(405, "Method not allowed");

    const body = await parseBody(req);
    let decoded: OtlpDecodeResult;
    try {
      decoded = route.decode(body);
    } catch {
      throw new HttpError(400, "Body is not an OTLP export request");
    }

    const events: Event[] = [];
    let rejected = decoded.rejected;
    for (const candidate of decoded.candidates) {
      try {
        const result = safeValidateEvent(candidate);
        if (result.ok) events.push(redactEvent(result.event, options.redaction));
        else rejected += 1;
      } catch {
        rejected += 1;
      }
    }

    try {
      options.store.insertManyIgnoringDuplicates(events);
    } catch {
      throw new HttpError(503, "Storage is unavailable");
    }

    send(
      res,
      200,
      rejected > 0
        ? {
            partialSuccess: {
              [route.field]: String(rejected),
              errorMessage: `${rejected} record(s) failed validation`,
            },
          }
        : {},
    );
  }

  return http.createServer((req, res) => {
    // Liveness probes need neither ingestion credentials nor a queue slot.
    if (req.method === "GET" && req.url?.split("?")[0] === "/healthz") {
      req.resume();
      send(res, 200, { status: "ok" });
      return;
    }
    if (pending >= maxPending) {
      req.resume();
      send(res, 503, { message: "Collector queue is full" });
      return;
    }
    pending += 1;
    handle(req, res)
      .catch((err: unknown) => {
        req.resume();
        const status = err instanceof HttpError ? err.status : 500;
        send(res, status, { message: err instanceof HttpError ? err.message : "Internal error" });
      })
      .finally(() => {
        pending -= 1;
      });
  });
}
