import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { SqliteStore, rowToEvent } from "@obyflow/core";
import { validateEvent } from "@obyflow/core";
import type { Event, EventType } from "@obyflow/core";
import {
  configExists,
  loadConfig,
  resolveConfigPath,
  DEFAULT_REDACTION_CONFIG,
} from "@obyflow/core";
import type { RedactionConfig } from "@obyflow/core";
import { instrumentHttp } from "./instrumentation/http.js";
import { instrumentOutboundHttp } from "./instrumentation/outbound-http.js";
import {
  instrumentPinecone,
  instrumentQdrant,
  instrumentWeaviate,
  instrumentChroma,
  instrumentPgVector,
  instrumentMilvus,
  instrumentOpenAIEmbeddings,
  instrumentAnthropicEmbeddings,
  instrumentCohereEmbeddings,
} from "./instrumentation/vectordb.js";
import { instrumentOpenAI, instrumentAnthropic, instrumentGemini, type ChatCaptureOptions } from "./instrumentation/openai-chat.js";
import { instrumentLangChain } from "./instrumentation/langchain.js";
import { createPinoDestination, createWinstonTransport } from "./instrumentation/logs.js";
import { RemoteStore, type RemoteExporterSettings } from "./exporter.js";
import { LocalStore } from "./local-store.js";
import type {
  CreateLangChainCallbackHandlerOptions,
  LangChainCallbackHandlerMethods,
} from "@obyflow/adapter-framework";
import type { ResourceAttributesInput } from "./resource-attributes.js";

export interface ObyflowStartOptions {
  service: string;
  dbPath?: string;
  deploymentId?: string | null;
  redaction?: RedactionConfig;
  resourceAttributes?: ResourceAttributesInput;
  endpoint?: string;
  token?: string;
  exporter?: RemoteExporterSettings;
}

export interface ObyflowVectorInstrumentation {
  pinecone: <T extends Record<string, any>>(index: T, collection?: string | null) => T;
  qdrant: <T extends Record<string, any>>(client: T) => T;
  weaviate: <T extends Record<string, any>>(client: T) => T;
  chroma: <T extends Record<string, any>>(collection: T, collectionName?: string | null) => T;
  pgvector: <T extends { query: (...args: any[]) => any }>(client: T) => T;
  milvus: <T extends Record<string, any>>(client: T) => T;
  anthropic: <T extends { messages: object }>(client: T, capture?: ChatCaptureOptions) => T;
  gemini: <T extends { models: object }>(client: T, capture?: ChatCaptureOptions) => T;
  openai: <T extends { chat: { completions: { create: (...args: any[]) => any } } }>(client: T, capture?: ChatCaptureOptions) => T;
  openaiEmbeddings: <T extends { embeddings: { create: (...args: any[]) => any } }>(client: T) => T;
  anthropicEmbeddings: <T extends { embeddings: { create: (...args: any[]) => any } }>(client: T) => T;
  cohereEmbeddings: <T extends { embed: (...args: any[]) => any }>(client: T) => T;
  langchain: (options?: CreateLangChainCallbackHandlerOptions) => LangChainCallbackHandlerMethods;
  pino: () => ReturnType<typeof createPinoDestination>;
  winston: () => ReturnType<typeof createWinstonTransport>;
}

export interface ObyflowHandle {
  store: SqliteStore;
  emit: (partial: Omit<Event, "id" | "timestamp"> & { id?: string; timestamp?: string }) => Event;
  getTrace: (traceId: string) => Event[];
  instrument: ObyflowVectorInstrumentation;
  stop: () => void | Promise<void>;
}

function resolveRedactionConfig(explicit?: RedactionConfig): RedactionConfig {
  if (explicit) return explicit;
  try {
    const path = resolveConfigPath(process.cwd());
    if (configExists(path)) {
      const config = loadConfig(path);
      return config.redaction;
    }
  } catch {
    return DEFAULT_REDACTION_CONFIG;
  }
  return DEFAULT_REDACTION_CONFIG;
}

function openStore(options: ObyflowStartOptions, redaction: RedactionConfig): SqliteStore {
  const dbPath = options.dbPath ?? "obyflow.db";
  if (options.endpoint) {
    return new RemoteStore(dbPath, options.service, {
      ...options.exporter,
      endpoint: options.endpoint,
      token: options.token,
      redaction,
    });
  }
  // SQLite ignores spaces around the path, and an empty path means a private temporary database.
  // The worker thread could not open the same temporary or in-memory database.
  const path = dbPath.trim();
  if (path === "" || path === ":memory:") return new SqliteStore(path, redaction);
  // The worker opens the file later, when the working directory may have changed.
  return new LocalStore(resolve(path), options.service, redaction);
}

export function start(options: ObyflowStartOptions): ObyflowHandle {
  const redaction = resolveRedactionConfig(options.redaction);
  const store = openStore(options, redaction);

  instrumentHttp({
    service: options.service,
    store,
    deploymentId: options.deploymentId ?? null,
    resourceAttributes: options.resourceAttributes,
  });

  instrumentOutboundHttp({
    service: options.service,
    store,
    deploymentId: options.deploymentId ?? null,
    resourceAttributes: options.resourceAttributes,
  });

  const vectorOptions = {
    service: options.service,
    store,
    deploymentId: options.deploymentId ?? null,
    resourceAttributes: options.resourceAttributes,
    redaction,
  };

  function emit(
    partial: Omit<Event, "id" | "timestamp"> & { id?: string; timestamp?: string },
  ): Event {
    const candidate = {
      id: partial.id ?? randomUUID(),
      timestamp: partial.timestamp ?? new Date().toISOString(),
      ...partial,
    };
    const event = validateEvent(candidate);
    store.insert(event);
    return event;
  }

  function getTrace(traceId: string): Event[] {
    return store.getByTraceId(traceId).map(rowToEvent);
  }

  function stop(): void | Promise<void> {
    if (store instanceof RemoteStore || store instanceof LocalStore) return store.shutdown();
    store.close();
  }

  const instrument: ObyflowVectorInstrumentation = {
    pinecone: (index, collection) => instrumentPinecone(index, vectorOptions, collection),
    qdrant: (client) => instrumentQdrant(client, vectorOptions),
    weaviate: (client) => instrumentWeaviate(client, vectorOptions),
    chroma: (collection, collectionName) => instrumentChroma(collection, vectorOptions, collectionName),
    pgvector: (client) => instrumentPgVector(client, vectorOptions),
    milvus: (client) => instrumentMilvus(client, vectorOptions),
    anthropic: (client, capture) => instrumentAnthropic(client, vectorOptions, capture),
    gemini: (client, capture) => instrumentGemini(client, vectorOptions, capture),
    openai: (client, capture) => instrumentOpenAI(client, vectorOptions, capture),
    openaiEmbeddings: (client) => instrumentOpenAIEmbeddings(client, vectorOptions),
    anthropicEmbeddings: (client) => instrumentAnthropicEmbeddings(client, vectorOptions),
    cohereEmbeddings: (client) => instrumentCohereEmbeddings(client, vectorOptions),
    langchain: (handlerOptions) => instrumentLangChain(vectorOptions, handlerOptions),
    pino: () => createPinoDestination(vectorOptions),
    winston: () => createWinstonTransport(vectorOptions),
  };

  return { store, emit, getTrace, instrument, stop };
}

export type { EventType };
