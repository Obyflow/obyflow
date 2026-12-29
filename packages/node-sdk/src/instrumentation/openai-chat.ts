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

// Only follow text-bearing fields. Tool arguments, binary parts and metadata are excluded.
function extractText(value: unknown, depth = 0): string {
  if (depth > 12) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => extractText(item, depth + 1)).filter(Boolean).join("\n");
  if (!value || typeof value !== "object") return "";
  for (const key of ["choices", "candidates", "message", "delta", "content", "parts", "text"]) {
    const part = extractText(field(value, key), depth + 1);
    if (part) return part;
  }
  return "";
}

function instrumentMethod(
  method: (...args: any[]) => any, receiver: object, options: Options, provider: string, capture: ChatCaptureOptions, timing?: { started: number; firstToken: number | null },
) {
  return (...args: any[]) => {
    const started = timing?.started ?? performance.now();
    const trace = getActiveTraceId();
    const request = getActiveRequestId();
    const parent = getActiveSpanId();
    let model = field(args[0], "model") || "unknown";
    let usage: unknown;
    let reason: string | null = null;
    let firstToken: number | null = timing?.firstToken ?? null;
    let done = false;
    let streaming = Boolean(field(args[0], "stream")) || provider === "gemini" && method.name === "generateContentStream";
    const prompt = capture.captureContent === true
      ? extractText(field(args[0], "messages") ?? field(args[0], "contents"))
      : "";
    let response = "";
    let responseOverflow = false;
    function observe(result: unknown) {
      if (capture.captureContent === true && !responseOverflow) {
        const part = extractText(result);
        if (response.length + part.length > 65536) {
          response = "";
          responseOverflow = true;
        } else if (part) {
          response += part;
        }
      }
      const message = field(result, "message");
      model = field(result, "model") || field(message, "model") || field(result, "modelVersion") || model;
      const nextUsage = field(result, "usage") ?? field(message, "usage");
      const geminiUsage = field(result, "usageMetadata");
      if (nextUsage) usage = {
        ...(usage as object), ...nextUsage,
        prompt_tokens: field(nextUsage, "prompt_tokens") ?? field(nextUsage, "input_tokens") ?? field(usage, "prompt_tokens"),
        completion_tokens: field(nextUsage, "completion_tokens") ?? field(nextUsage, "output_tokens") ?? field(usage, "completion_tokens"),
      };
      if (geminiUsage) usage = {
        prompt_tokens: field(geminiUsage, "promptTokenCount") ?? field(usage, "prompt_tokens"),
        completion_tokens: field(geminiUsage, "candidatesTokenCount") ?? field(usage, "completion_tokens"),
      };
      reason = field(result, "stop_reason") || field(result, "delta")?.stop_reason || reason;
      if (streaming && firstToken === null && field(result, "type") === "content_block_delta") {
        firstToken = performance.now() - started;
      }
      const candidates = field(result, "candidates");
      if (Array.isArray(candidates)) {
        for (const candidate of candidates) {
          reason = field(candidate, "finishReason") || reason;
          if (streaming && firstToken === null && field(candidate, "content")) firstToken = performance.now() - started;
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
        if (streaming && firstToken === null && (field(delta, "content") || field(delta, "tool_calls") || field(delta, "refusal"))) {
          firstToken = performance.now() - started;
        }
      }
    }
    function finish(status: string) {
      if (done) return;
      done = true;
      const elapsed = performance.now() - started;
      try {
        const event = validateEvent({
          id: randomUUID(), type: "llm_call", trace_id: trace, request_id: request,
          span_id: randomUUID().replaceAll("-", "").slice(0, 16), parent_span_id: parent,
          service: options.service, host: null, container: null, deployment_id: options.deploymentId ?? null,
          timestamp: new Date().toISOString(), duration_ms: elapsed,
          severity: status === "error" ? "error" : null,
          attributes: {
            provider, model, prompt_tokens: field(usage, "prompt_tokens") ?? null,
            completion_tokens: field(usage, "completion_tokens") ?? null,
            latency_ms: elapsed, stop_reason: reason, status, time_to_first_token_ms: firstToken,
            ...(capture.captureContent === true
              ? redactAttributes({
                  ...(prompt && prompt.length <= 65536 ? { prompt_text: prompt } : {}),
                  ...(response && !responseOverflow ? { response_text: response } : {}),
                }, { ...(options.redaction ?? DEFAULT_REDACTION_CONFIG), enabled: true })
              : {}),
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
        return new Proxy(result, {
          get(target, key) {
            if (key === Symbol.asyncIterator) {
              return async function* () {
                let complete = false;
                try {
                  for await (const chunk of target) {
                    observe(chunk);
                    yield chunk;
                  }
                  complete = true;
                  finish("success");
                } catch (error) {
                  finish("error");
                  throw error;
                } finally {
                  if (!complete) finish("aborted");
                }
              };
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
      finish("error");
      throw error;
    }
    if (result && typeof result.then === "function") {
      const resolved = Promise.resolve(result).then(wrap, (error) => {
        finish("error");
        throw error;
      });
      // Keep SDK helpers such as withResponse available on the returned promise.
      return new Proxy(resolved, {
        get(target, key) {
          if (key === "withResponse" && typeof result.withResponse === "function") {
            return async () => {
              const [response, data] = await Promise.all([result.withResponse(), resolved]);
              return { ...response, data };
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
  resource: T, methods: string[], options: Options, provider: string, capture: ChatCaptureOptions,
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
  const completions = wrapMethods(client.chat.completions, ["create"], options, "openai", capture);
  const resource = new Proxy(completions, {
    get(target, prop, receiver) {
      const original = Reflect.get(client.chat.completions, prop, client.chat.completions);
      if (prop === "parse" && typeof original === "function") {
        return instrumentMethod(original, client.chat.completions, options, "openai", capture);
      }
      if ((prop === "stream" || prop === "runTools") && typeof original === "function") {
        return (...args: any[]) => {
          const start = performance.now();
          const runner = original.apply(client.chat.completions, args);
          let recorded = false;
          let firstToken: number | null = null;
          const record = (result: unknown, error?: unknown) => {
            const method = () => { if (error) throw error; return result; };
            try {
              instrumentMethod(method, {}, options, "openai", capture, { started: start, firstToken })({ ...args[0], stream: false });
            } catch { /* runner errors are already propagated by the SDK */ }

          };
          runner.on("content", () => { if (firstToken === null) firstToken = performance.now() - start; });
          runner.on("chatCompletion", (completion: unknown) => { recorded = true; record(completion); });
          runner.on("error", (error: unknown) => { if (!recorded) record(null, error); });
          return runner;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const wrapped = replaceResource(client, "chat", replaceResource(client.chat, "completions", resource));
  return new Proxy(wrapped, {
    get(target, prop, receiver) {
      if (prop === "withOptions" && typeof Reflect.get(client, prop, client) === "function") {
        return (...args: unknown[]) => instrumentOpenAI((Reflect.get(client, prop, client) as (...args: unknown[]) => T).apply(client, args), options, capture);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

export function instrumentAnthropic<T extends { messages: object }>(client: T, options: Options, capture: ChatCaptureOptions = {}): T {
  return replaceResource(client, "messages", wrapMethods(client.messages, ["create"], options, "anthropic", capture));
}

export function instrumentGemini<T extends { models: object }>(client: T, options: Options, capture: ChatCaptureOptions = {}): T {
  return replaceResource(client, "models", wrapMethods(client.models, ["generateContent", "generateContentStream"], options, "gemini", capture));
}
