import { randomUUID } from "node:crypto";
import { validateEvent } from "@obyflow/core";
import type { SqliteStore } from "@obyflow/core";
import { getActiveTraceId, getActiveRequestId, getActiveSpanId } from "../context.js";
import { resolveResourceAttributes, type ResourceAttributesInput } from "../resource-attributes.js";

interface Options {
  service: string;
  store: SqliteStore;
  deploymentId?: string | null;
  resourceAttributes?: ResourceAttributesInput;
}

type Resource = { chat: { completions: { create: (...args: any[]) => any } } };

function field(value: unknown, key: string): any {
  return value != null && typeof value === "object"
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

export function instrumentOpenAI<T extends Resource>(client: T, options: Options): T {
  const completions = client.chat.completions;
  const create = (...args: any[]) => {
    const started = performance.now();
    const trace = getActiveTraceId();
    const request = getActiveRequestId();
    const parent = getActiveSpanId();
    let model = field(args[0], "model") || "unknown";
    let usage: unknown;
    let reason: string | null = null;
    let firstToken: number | null = null;
    let done = false;
    function observe(result: unknown) {
      model = field(result, "model") || model;
      usage = field(result, "usage") ?? usage;
      const choices = field(result, "choices");
      if (!Array.isArray(choices)) return;
      for (const choice of choices) {
        reason = field(choice, "finish_reason") || reason;
        const delta = field(choice, "delta");
        if (firstToken === null && (field(delta, "content") || field(delta, "tool_calls") || field(delta, "refusal"))) {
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
            provider: "openai", model, prompt_tokens: field(usage, "prompt_tokens") ?? null,
            completion_tokens: field(usage, "completion_tokens") ?? null,
            latency_ms: elapsed, stop_reason: reason, status, time_to_first_token_ms: firstToken,
          },
          resource_attributes: resolveResourceAttributes(options.resourceAttributes),
        });
        options.store.insert(event);
      } catch (error) {
        options.store.recordTelemetryFailure({
          operation: "openai_chat.insert", service: options.service, reason: String(error),
        });
      }
    }
    function wrap(result: any): any {
      if (result && typeof result[Symbol.asyncIterator] === "function") {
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
      result = completions.create(...args);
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
  const wrappedCompletions = new Proxy(completions, {
    get(target, key, receiver) {
      return key === "create" ? create : Reflect.get(target, key, receiver);
    },
  });
  const chat = new Proxy(client.chat, {
    get(target, key, receiver) {
      return key === "completions" ? wrappedCompletions : Reflect.get(target, key, receiver);
    },
  });
  return new Proxy(client, {
    get(target, key, receiver) {
      return key === "chat" ? chat : Reflect.get(target, key, receiver);
    },
  });
}
