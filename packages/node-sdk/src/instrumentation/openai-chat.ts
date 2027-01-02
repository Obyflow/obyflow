import { randomUUID } from "node:crypto";
import { validateEvent, redactAttributes, DEFAULT_REDACTION_CONFIG } from "@obyflow/core";
import type { SqliteStore, RedactionConfig } from "@obyflow/core";
import { getActiveTraceId, getActiveRequestId, getActiveSpanId } from "../context.js";
import { resolveResourceAttributes, type ResourceAttributesInput } from "../resource-attributes.js";

interface Options {
  service: string;
  store: SqliteStore;
  deploymentId?: string | null;
  resourceAttributes?: ResourceAttributesInput;
  redaction?: RedactionConfig;
}

export interface ChatCaptureOptions { captureContent?: boolean }

type Resource = { chat: { completions: { create: (...args: any[]) => any } } };

function field(value: unknown, key: string): any {
  return value != null && typeof value === "object"
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function isErrorPayload(value: unknown): boolean {
  return field(value, "error") != null || field(value, "type") === "error";
}

// Follow provider-specific conversational fields instead of traversing arbitrary objects.
type Provider = "openai" | "anthropic" | "gemini";
const MAX_CAPTURE = 65536;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function messagesContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  // Both chat APIs use a type discriminator. Unknown and retrieval blocks fail closed.
  return value.map(part => field(part, "type") === "text" ? text(field(part, "text")) : "").join("");
}

function geminiPart(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null || typeof value !== "object" || field(value, "thought")) return "";
  // Part is a union, so do not accept text alongside non-text payloads.
  if (Object.entries(value).some(([key, val]) => val != null &&
      !["text", "thought", "thoughtSignature"].includes(key))) return "";
  return text(field(value, "text"));
}

function geminiParts(parts: unknown[]): string | null {
  const texts = parts.map(geminiPart).filter(Boolean);
  // Concatenation can hide a standalone credential at a part boundary.
  if (texts.length > 1 && texts.some(part =>
    redactAttributes({ prompt_text: part }, DEFAULT_REDACTION_CONFIG).prompt_text !== part)) return null;
  return texts.join("");
}

function geminiContent(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return geminiParts(value);
  const role = field(value, "role");
  if (role !== undefined && !["user", "model"].includes(role)) return "";
  const parts = field(value, "parts");
  return Array.isArray(parts) ? geminiParts(parts) : geminiPart(value);
}

function promptText(provider: Provider, payload: unknown): string {
  if (provider === "gemini") {
    const contents = field(payload, "contents");
    if (Array.isArray(contents) && contents.some(item => Array.isArray(field(item, "parts")))) {
      const turns: string[] = [];
      let previousModel = false;
      for (const item of contents) {
        const model = field(item, "role") === "model";
        const text = geminiContent(item) ?? "[REDACTED]";
        if (model && previousModel && turns.length) turns[turns.length - 1] += text;
        else turns.push(text);
        previousModel = model;
      }
      return turns.filter(Boolean).join("\n");
    }
    return geminiContent(contents) ?? "[REDACTED]";
  }
  const messages = field(payload, "messages");
  if (!Array.isArray(messages)) return "";
  return messages.map(message => {
    if (!["user", "assistant"].includes(field(message, "role"))) return "";
    return messagesContent(field(message, "content"));
  }).filter(Boolean).join("\n");
}

function validIndex(index: unknown): index is number {
  return typeof index === "number" && Number.isInteger(index) && index >= 0;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return (signal?.aborted === true && error === signal.reason) ||
    ["AbortError", "APIUserAbortError"].includes(field(error, "name"));
}

// Weakly track returned proxies only; users can still wrap the same raw client
// with different stores or capture settings.
const instrumentedClients = new WeakSet<object>();

function instrumentMethod(
  method: (...args: any[]) => any, receiver: object, options: Options, provider: Provider, capture: ChatCaptureOptions,
) {
  return (...args: any[]) => {
    const started = performance.now();
    const trace = getActiveTraceId();
    const request = getActiveRequestId();
    const parent = getActiveSpanId();
    let model = field(args[0], "model") || "unknown";
    let usage: unknown;
    const parts = new Map<string, number>();
    function updateParts(source: unknown, keys: string[]) {
      for (const key of keys) {
        const value = field(source, key);
        if (typeof value === "number") parts.set(key, value);
      }
    }
    function inputTokens() {
      if (provider === "anthropic") return totalParts();
      const prompt = field(usage, "prompt_tokens");
      const tools = field(usage, "toolInput");
      return provider === "gemini" && tools != null ? (prompt ?? 0) + tools : prompt ?? null;
    }
    function totalParts() {
      return parts.size ? [...parts.values()].reduce((sum, value) => sum + value, 0) : null;
    }
    let reason: string | null = null;
    let firstToken: number | null = null;
    let done = false;
    let streamSignal: AbortSignal | undefined;
    let advancing = 0;
    const requestSignal: AbortSignal | undefined = provider === "gemini"
      ? field(field(args[0], "config"), "abortSignal")
      : args[1]?.signal;
    // The SDK also aborts its controller while unwinding provider errors. Let
    // an in-flight iterator settle before classifying the outcome.
    const onAbort = () => { if (advancing === 0) finish("aborted"); };
    let streaming = Boolean(field(args[0], "stream")) || provider === "gemini" && method.name === "generateContentStream";
    const prompt = capture.captureContent === true ? promptText(provider, args[0]) : "";
    const responses = new Map<number, string>();
    const excludedChoices = new Set<number>();
    const textBlocks = new Set<number>();
    let implicitChoiceIndex = false;
    let explicitNonzeroIndex = false;
    let responseLength = 0;
    let responseOverflow = false;
    function omitResponse() {
      responses.clear();
      responseOverflow = true;
    }
    function choiceIndexes(choices: unknown[]): number[] | undefined {
      const seen = new Set<number>();
      const indices: number[] = [];
      for (const choice of choices) {
        let index = field(choice, "index");
        if (index == null && choices.length === 1) {
          implicitChoiceIndex = true;
          index = 0;
        } else if (!validIndex(index)) {
          omitResponse();
          return undefined;
        } else if (index !== 0) {
          explicitNonzeroIndex = true;
        }
        if (seen.has(index) || (implicitChoiceIndex && explicitNonzeroIndex)) {
          omitResponse();
          return undefined;
        }
        seen.add(index);
        indices.push(index);
      }
      return indices;
    }
    function append(index: number, part: string) {
      if (responseOverflow || excludedChoices.has(index) || !part) return;
      const addedLength = part.length + (responses.size > 0 && !responses.has(index) ? 1 : 0);
      if (responseLength + addedLength > MAX_CAPTURE) {
        omitResponse();
        return;
      }
      responseLength += addedLength;
      responses.set(index, (responses.get(index) ?? "") + part);
    }
    function exclude(index: number) {
      if (responses.has(index)) {
        responseLength -= responses.get(index)!.length + (responses.size > 1 ? 1 : 0);
        responses.delete(index);
      }
      excludedChoices.add(index);
    }
    function collect(result: unknown) {
      if (provider === "openai") {
        const choices = field(result, "choices");
        if (!Array.isArray(choices)) return;
        const indices = choiceIndexes(choices);
        if (!indices) return;
        choices.forEach((choice, position) => {
          const index = indices[position]!;
          const message = field(choice, "delta") ?? field(choice, "message");
          const role = field(message, "role");
          if (role !== undefined && role !== "assistant") exclude(index);
          append(index, messagesContent(field(message, "content")) + text(field(message, "refusal")));
        });
      } else if (provider === "gemini") {
        const candidates = field(result, "candidates");
        if (!Array.isArray(candidates)) return;
        const indices = choiceIndexes(candidates);
        if (!indices) return;
        candidates.forEach((candidate, position) => {
          const index = indices[position]!;
          const content = field(candidate, "content");
          const role = field(content, "role");
          if (role !== undefined && role !== "model") exclude(index);
          const part = geminiContent(content);
          if (part === null) exclude(index);
          else append(index, part);
        });
      } else {
        const type = field(result, "type");
        if (type === "message_start") {
          const message = field(result, "message");
          const role = field(message, "role");
          if (role !== undefined && role !== "assistant") exclude(0);
          append(0, messagesContent(field(message, "content")));
        } else if (type === "content_block_start") {
          const block = field(result, "content_block");
          const index = field(result, "index");
          if (validIndex(index)) {
            textBlocks.delete(index);
            if (field(block, "type") === "text") {
              textBlocks.add(index);
              append(0, text(field(block, "text")));
            }
          }
        } else if (type === "content_block_delta" && field(field(result, "delta"), "type") === "text_delta"
            && textBlocks.has(field(result, "index"))) {
          append(0, text(field(field(result, "delta"), "text")));
        } else if (type === "content_block_stop") {
          textBlocks.delete(field(result, "index"));
        } else if (type === undefined || type === "message") {
          const role = field(result, "role");
          if (role !== undefined && role !== "assistant") exclude(0);
          append(0, messagesContent(field(result, "content")));
        }
      }
    }
    function observe(result: unknown) {
      if (done) return;
      if (capture.captureContent === true && !responseOverflow) collect(result);
      const message = field(result, "message");
      model = field(result, "model") || field(message, "model") || field(result, "modelVersion") || model;
      const nextUsage = field(result, "usage") ?? field(message, "usage");
      const geminiUsage = field(result, "usageMetadata");
      if (provider === "anthropic") updateParts(nextUsage, ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]);
      if (provider === "gemini") updateParts(geminiUsage, ["candidatesTokenCount", "thoughtsTokenCount"]);
      if (nextUsage) usage = {
        ...(usage as object), ...nextUsage,
        prompt_tokens: field(nextUsage, "prompt_tokens") ?? field(nextUsage, "input_tokens") ?? field(usage, "prompt_tokens"),
        completion_tokens: field(nextUsage, "completion_tokens") ?? field(nextUsage, "output_tokens") ?? field(usage, "completion_tokens"),
      };
      if (geminiUsage) usage = {
        toolInput: field(geminiUsage, "toolUsePromptTokenCount") ?? field(usage, "toolInput"),
        prompt_tokens: field(geminiUsage, "promptTokenCount") ?? field(usage, "prompt_tokens"),
        completion_tokens: field(geminiUsage, "candidatesTokenCount") ?? field(usage, "completion_tokens"),
      };
      reason = field(result, "stop_reason") || field(result, "delta")?.stop_reason || reason;
      if (streaming && firstToken === null && field(result, "type") === "content_block_delta"
          && (field(field(result, "delta"), "text") || field(field(result, "delta"), "partial_json")
              || field(field(result, "delta"), "thinking"))) {
        firstToken = performance.now() - started;
      }
      if (streaming && firstToken === null && field(result, "type") === "content_block_start") {
        const block = field(result, "content_block");
        if (field(block, "text") || field(block, "name") || field(block, "thinking")) {
          firstToken = performance.now() - started;
        }
      }
      const candidates = field(result, "candidates");
      if (Array.isArray(candidates)) {
        for (const candidate of candidates) {
          reason = field(candidate, "finishReason") || reason;
          const parts = field(field(candidate, "content"), "parts");
          if (streaming && firstToken === null && Array.isArray(parts) && parts.some((part) =>
            field(part, "text") || field(part, "functionCall") || field(part, "inlineData"))) {
            firstToken = performance.now() - started;
          }
        }
      }
      if (streaming && Array.isArray(field(result, "content")) && field(result, "content").length && firstToken === null) {
        firstToken = performance.now() - started;
      }
      const choices = field(result, "choices");
      if (!Array.isArray(choices)) return;
      for (const choice of choices) {
        reason = field(choice, "finish_reason") || reason;
        const delta = field(choice, "delta");
        if (streaming && firstToken === null && (field(delta, "content") || field(delta, "tool_calls")?.length || field(delta, "refusal")
            || field(field(delta, "function_call"), "name") || field(field(delta, "function_call"), "arguments"))) {
          firstToken = performance.now() - started;
        }
      }
    }
    function finish(status: string) {
      if (done) return;
      done = true;
      streamSignal?.removeEventListener("abort", onAbort);
      const elapsed = performance.now() - started;
      try {
        const redaction = { ...(options.redaction ?? DEFAULT_REDACTION_CONFIG), enabled: true };
        const captured: Record<string, unknown> = {};
        if (capture.captureContent === true) {
          if (prompt && prompt.length <= MAX_CAPTURE) {
            Object.assign(captured, redactAttributes({ prompt_text: prompt }, redaction));
          }
          if (status === "success" && responseLength > 0 && !responseOverflow) {
            // Redact each independent completion before joining; interleaved
            // choices can otherwise break a sensitive token's continuity.
            captured.response_text = [...responses.entries()].sort(([a], [b]) => a - b)
              .map(([, response]) => redactAttributes({ response_text: response }, redaction).response_text)
              .join("\n");
          }
        }
        const event = validateEvent({
          id: randomUUID(), type: "llm_call", trace_id: trace, request_id: request,
          span_id: randomUUID().replaceAll("-", "").slice(0, 16), parent_span_id: parent,
          service: options.service, host: null, container: null, deployment_id: options.deploymentId ?? null,
          timestamp: new Date().toISOString(), duration_ms: elapsed,
          severity: status === "error" ? "error" : null,
          attributes: {
            provider, model, prompt_tokens: inputTokens(),
            completion_tokens: provider === "gemini" ? totalParts() : field(usage, "completion_tokens") ?? null,
            latency_ms: elapsed, stop_reason: reason, status, time_to_first_token_ms: firstToken,
            ...captured,
          },
          resource_attributes: resolveResourceAttributes(options.resourceAttributes),
        });
        options.store.insert(event);
      } catch (error) {
        options.store.recordTelemetryFailure({
          operation: provider + "_chat.insert", service: options.service, reason: String(error),
        });
      }
    }
    function wrap(result: any): any {
      if (result && typeof result[Symbol.asyncIterator] === "function") {
        streaming = true;
        streamSignal = result.controller?.signal ?? requestSignal;
        if (streamSignal?.aborted) onAbort();
        else streamSignal?.addEventListener("abort", onAbort, { once: true });

        const terminalError = (error: unknown) => {
          finish(requestSignal?.aborted || isAbortError(error, streamSignal) ? "aborted" : "error");
        };
        function observeIterator(source: AsyncIterator<unknown>): AsyncIterableIterator<unknown> {
          const invoke = async (method: "next" | "return" | "throw", args: unknown[]) => {
            advancing++;
            try {
              const operation = source[method];
              if (!operation) {
                if (method === "throw") throw args[0];
                finish("aborted");
                return { value: args[0], done: true as const };
              }
              const next = await Reflect.apply(operation, source, args) as IteratorResult<unknown>;
              if (method === "return") finish("aborted");
              else if (next.done) finish(streamSignal?.aborted ? "aborted" : "success");
              else observe(next.value);
              return next;
            } catch (error) {
              terminalError(error);
              throw error;
            } finally {
              advancing--;
              if (streamSignal?.aborted && advancing === 0) finish("aborted");
            }
          };
          return {
            next: (...values: unknown[]) => invoke("next", values),
            return: (...values: unknown[]) => invoke("return", values),
            throw: (...values: unknown[]) => invoke("throw", values),
            [Symbol.asyncIterator]() { return this; },
          };
        }
        // Official OpenAI and Anthropic Stream instances use this iterator
        // factory for normal iteration, tee and ReadableStream conversion.
        // Decorate the instance rather than proxying private-branded methods.
        const factory = Object.getOwnPropertyDescriptor(result, "iterator");
        if (factory?.writable && typeof factory.value === "function" && result.controller &&
            (typeof result.tee === "function" || typeof result.toReadableStream === "function")) {
          const createIterator = factory.value;
          result.iterator = function (...values: unknown[]) {
            return observeIterator(Reflect.apply(createIterator, this, values));
          };
          return result;
        }
        // Generic async iterable and async generator support.
        let iterator: AsyncIterableIterator<unknown> | undefined;
        const getIterator = () => iterator ??= observeIterator(result[Symbol.asyncIterator]());
        return new Proxy(result, {
          get(target, key) {
            if (key === Symbol.asyncIterator) return getIterator;
            if (typeof target.next === "function" && key === "next") {
              return (...values: [] | [unknown]) => getIterator().next(...values);
            }
            if (typeof target.return === "function" && key === "return") {
              return (value: unknown) => getIterator().return!(value);
            }
            if (typeof target.throw === "function" && key === "throw") {
              return (error: unknown) => getIterator().throw!(error);
            }
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
      observe(result);
      finish("success");
      return result;
    }
    let result;
    try {
      result = method.apply(receiver, args);
    } catch (error) {
      finish(requestSignal?.aborted || isAbortError(error, requestSignal) ? "aborted" : "error");
      throw error;
    }
    if (result && typeof result.then === "function") {
      // Resolve SDK promises lazily: asResponse() must leave the caller's body unread.
      let resolved: Promise<any> | undefined;
      const parsed = () => resolved ??= Promise.resolve(result).then(wrap, (error) => {
        finish(requestSignal?.aborted || isAbortError(error, requestSignal) ? "aborted" : "error");
        throw error;
      });
      if (typeof result.asResponse !== "function") return parsed();
      return new Proxy(result, {
        get(target, key) {
          if (key === "then" || key === "catch" || key === "finally") {
            return (...values: any[]) => Reflect.apply(Reflect.get(parsed(), key), parsed(), values);
          }
          if (key === "withResponse" && typeof target.withResponse === "function") {
            return async () => {
              const [response, data] = await Promise.all([target.withResponse(), parsed()]);
              return { ...response, data };
            };
          }
          if (key === "asResponse") {
            return async () => {
              try {
                const raw = await target.asResponse();
                if (!resolved && !done) {
                  if (streaming && raw.body && !raw.bodyUsed) {
                    const reader = raw.body.getReader();
                    const decoder = new TextDecoder();
                    let pending = "";
                    let dataLines: string[] = [];
                    let telemetryError = false;
                    streamSignal = requestSignal;
                    if (streamSignal?.aborted) onAbort();
                    else streamSignal?.addEventListener("abort", onAbort, { once: true });
                    const consume = (line: string) => {
                      line = line.replace(/\r$/, "");
                      if (line.startsWith("data:")) {
                        dataLines.push(line.slice(5).replace(/^ /, ""));
                        if (dataLines.join("\n").length > 1048576) {
                          telemetryError = true;
                          dataLines = [];
                        }
                      } else if (!line && dataLines.length) {
                        const data = dataLines.join("\n");
                        dataLines = [];
                        if (data === "[DONE]") return;
                        try {
                          const event = JSON.parse(data);
                          if (isErrorPayload(event)) telemetryError = true;
                          else observe(event);
                        } catch { telemetryError = true; }
                      }
                    };
                    const body = new ReadableStream<Uint8Array>({
                      async pull(controller) {
                        try {
                          const chunk = await reader.read();
                          if (chunk.done) {
                            pending += decoder.decode();
                            consume(pending);
                            consume("");
                            finish(requestSignal?.aborted ? "aborted" : telemetryError ? "error" : "success");
                            controller.close();
                            return;
                          }
                          pending += decoder.decode(chunk.value, { stream: true });
                          if (pending.length > 1048576) { telemetryError = true; pending = ""; dataLines = []; }
                          const lines = pending.split("\n");
                          pending = lines.pop() ?? "";
                          for (const line of lines) consume(line);
                          controller.enqueue(chunk.value);
                        } catch (error) {
                          finish(requestSignal?.aborted || isAbortError(error, requestSignal) ? "aborted" : "error");
                          controller.error(error);
                          void reader.cancel().catch(() => {});
                        }
                      },
                      async cancel(reason) {
                        finish("aborted");
                        await reader.cancel(reason);
                      },
                    });
                    const observed = new Response(body, { status: raw.status, statusText: raw.statusText, headers: raw.headers });
                    for (const key of ["url", "redirected", "type"] as const) {
                      Object.defineProperty(observed, key, { value: raw[key] });
                    }
                    return observed;
                  } else if (streaming || raw.bodyUsed) {
                    finish("aborted");
                  } else {
                    // Read only a clone, keeping raw headers and body available to the caller.
                    void raw.clone().json().then((body: unknown) => {
                      if (done) return;
                      if (isErrorPayload(body)) {
                        finish("error");
                        return;
                      }
                      observe(body);
                      finish("success");
                    }, () => finish("success"));
                  }
                }
                return raw;
              } catch (error) {
                finish(requestSignal?.aborted || isAbortError(error, requestSignal) ? "aborted" : "error");
                throw error;
              }
            };
          }
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }
    return wrap(result);
  };
}

function wrapMethods<T extends object>(
  resource: T, methods: string[], options: Options, provider: Provider, capture: ChatCaptureOptions,
): T {
  const wrapped = new Map<string, (...args: any[]) => any>();
  return new Proxy(resource, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof key !== "string" || !methods.includes(key) || typeof value !== "function") return value;
      if (!wrapped.has(key)) wrapped.set(key, instrumentMethod(value as (...args: any[]) => any, target, options, provider, capture));
      return wrapped.get(key);
    },
  });
}

function replaceResource<T extends object>(client: T, key: string, resource: object): T {
  return new Proxy(client, {
    get(target, prop) {
      if (prop === key) return resource;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function instrumentOpenAI<T extends Resource>(client: T, options: Options, capture: ChatCaptureOptions = {}): T {
  if (instrumentedClients.has(client)) return client;
  const completions = wrapMethods(client.chat.completions, ["create"], options, "openai", capture);
  // Helpers call the client's own completions.create(). Route only their receiver
  // through the wrapper so each underlying request (including tool loops) is observed.
  const resource = new Proxy(completions, {
    get(target, prop, receiver) {
      const original = Reflect.get(client.chat.completions, prop, client.chat.completions);
      if (prop === "parse" && typeof original === "function") {
        return instrumentMethod(original, client.chat.completions, options, "openai", capture);
      }
      if ((prop === "stream" || prop === "runTools") && typeof original === "function") {
        return (...args: any[]) => original.apply(new Proxy(client.chat.completions, {
          get(raw, key) {
            return key === "_client" ? wrapped : Reflect.get(raw, key, raw);
          },
        }), args);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const wrapped = replaceResource(client, "chat", replaceResource(client.chat, "completions", resource));
  const proxy = new Proxy(wrapped, {
    get(target, prop, receiver) {
      if (prop === "withOptions" && typeof Reflect.get(client, prop, client) === "function") {
        return (...args: unknown[]) => instrumentOpenAI((Reflect.get(client, prop, client) as (...args: unknown[]) => T).apply(client, args), options, capture);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  instrumentedClients.add(proxy);
  return proxy;
}

export function instrumentAnthropic<T extends { messages: object }>(client: T, options: Options, capture: ChatCaptureOptions = {}): T {
  if (instrumentedClients.has(client)) return client;
  const wrapped = replaceResource(client, "messages", wrapMethods(client.messages, ["create", "parse"], options, "anthropic", capture));
  const proxy = new Proxy(wrapped, {
    get(target, prop, receiver) {
      if (prop === "withOptions" && typeof Reflect.get(client, prop, client) === "function") {
        return (...args: unknown[]) => instrumentAnthropic((Reflect.get(client, prop, client) as (...args: unknown[]) => T).apply(client, args), options, capture);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  instrumentedClients.add(proxy);
  return proxy;
}

export function instrumentGemini<T extends { models: object }>(client: T, options: Options, capture: ChatCaptureOptions = {}): T {
  if (instrumentedClients.has(client)) return client;
  const models = wrapMethods(client.models, ["generateContent", "generateContentStream"], options, "gemini", capture);
  let wrapped = replaceResource(client, "models", models);
  const chats = field(client, "chats");
  if (typeof chats?.create === "function") {
    const create = (...args: unknown[]) => {
      const session = chats.create(...args);
      // Google stores its own models reference on each new chat.
      if (session && session.modelsModule === client.models) {
        Reflect.set(session, "modelsModule", models);
        // Returning an unstarted chat generator skips Google's inner iteration.
        const process = session.processStreamResponse;
        if (typeof process === "function") {
          Reflect.set(session, "processStreamResponse", (inner: AsyncGenerator, ...rest: unknown[]) => {
            const outer: AsyncGenerator = process.call(session, inner, ...rest);
            let started = false;
            const next = outer.next.bind(outer);
            const close = outer.return.bind(outer);
            outer.next = (...values) => {
              started = true;
              return next(...values);
            };
            outer.return = async value => {
              const unopened = !started;
              started = true;
              const result = close(value);
              if (unopened) await inner.return(undefined);
              return result;
            };
            const fail = outer.throw.bind(outer);
            outer.throw = error => {
              const unopened = !started;
              started = true;
              const result = fail(error);
              if (unopened) return result.catch(async reason => {
                try {
                  // Consumer termination matches the SDK’s post-pull return path.
                  await inner.return(undefined);
                } catch {
                  // Preserve the native generator's rejection.
                }
                throw reason;
              });
              return result;
            };
            return outer;
          });
        }
      }
      return session;
    };
    wrapped = replaceResource(wrapped, "chats", replaceResource(chats, "create", create));
  }
  instrumentedClients.add(wrapped);
  return wrapped;
}
