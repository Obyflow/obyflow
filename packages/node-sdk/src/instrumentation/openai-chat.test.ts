import { describe, expect, it } from "vitest";
import { SqliteStore } from "@obyflow/core";
import { instrumentOpenAI } from "./openai-chat.js";
import { runWithTraceContext } from "../context.js";

describe("OpenAI chat instrumentation", () => {
  it("records usage and errors without capturing content", async () => {
    const store = new SqliteStore(":memory:");
    const client = { chat: { completions: { create: async (args: { fail?: boolean }) => {
      if (args.fail) throw new Error("provider failed");
      return { model: "gpt-test", usage: { prompt_tokens: 1200, completion_tokens: 300 },
        choices: [{ finish_reason: "stop", message: { content: "private" } }] };
    } } } };
    const wrapped = instrumentOpenAI(client, { service: "test", store });
    await runWithTraceContext({ traceId: "trace", requestId: "request", spanId: "parent" }, async () => {
      await wrapped.chat.completions.create({});
      await expect(wrapped.chat.completions.create({ fail: true })).rejects.toThrow("provider failed");
    });
    const rows = store.getByTraceId("trace");
    expect(rows).toHaveLength(2);
    expect(rows[0].parent_span_id).toBe("parent");
    expect(JSON.parse(rows[0].attributes)).toMatchObject({ provider: "openai", prompt_tokens: 1200, completion_tokens: 300 });
    expect(rows[0].attributes).not.toContain("private");
    expect(JSON.parse(rows[1].attributes)).toMatchObject({ status: "error" });
    store.close();
  });

  it("records streams once on completion or early return", async () => {
    const store = new SqliteStore(":memory:");
    async function* stream() {
      yield { model: "gpt-test", choices: [{ delta: { content: "hi" } }] };
      yield { choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 2 } };
    }
    const client = { chat: { completions: { create: async () => stream() } } };
    const wrapped = instrumentOpenAI(client, { service: "test", store });
    await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
      for await (const chunk of await wrapped.chat.completions.create()) void chunk;
      for await (const chunk of await wrapped.chat.completions.create()) { void chunk; break; }
    });
    const rows = store.getByTraceId("trace");
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0].attributes)).toMatchObject({ status: "success", completion_tokens: 2 });
    expect(JSON.parse(rows[1].attributes)).toMatchObject({ status: "aborted" });
    store.close();
  });
});

describe("Anthropic and Gemini instrumentation", () => {
  it("records Anthropic stream usage and aborts", async () => {
    const { instrumentAnthropic } = await import("./openai-chat.js");
    const store = new SqliteStore(":memory:");
    async function* stream() {
      yield { type: "message_start", message: { model: "claude-test", usage: { input_tokens: 12 } } };
      yield { type: "content_block_delta", delta: { text: "private" } };
      yield { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } };
    }
    const client = instrumentAnthropic({ messages: { create: async () => stream() } }, { service: "test", store });
    await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
      for await (const chunk of await client.messages.create()) void chunk;
      for await (const chunk of await client.messages.create()) { void chunk; break; }
    });
    const rows = store.getByTraceId("trace");
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0].attributes)).toMatchObject({ provider: "anthropic", model: "claude-test",
      prompt_tokens: 12, completion_tokens: 5, stop_reason: "end_turn", status: "success" });
    expect(JSON.parse(rows[0].attributes).time_to_first_token_ms).toBeGreaterThanOrEqual(0);
    expect(rows[0].attributes).not.toContain("private");
    expect(JSON.parse(rows[1].attributes).status).toBe("aborted");
    store.close();
  });

  it("records Gemini response and streamed usage", async () => {
    const { instrumentGemini } = await import("./openai-chat.js");
    const store = new SqliteStore(":memory:");
    async function* stream() {
      yield { candidates: [{ content: { parts: [{ text: "private" }] } }], usageMetadata: { promptTokenCount: 9 } };
      yield { candidates: [{ finishReason: "STOP" }], usageMetadata: { candidatesTokenCount: 4 } };
    }
    const client = instrumentGemini({ models: {
      generateContent: async () => ({ modelVersion: "gemini-test", usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } }),
      generateContentStream: async () => stream(),
    } }, { service: "test", store });
    await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
      await client.models.generateContent();
      for await (const chunk of await client.models.generateContentStream()) void chunk;
    });
    const rows = store.getByTraceId("trace");
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0].attributes)).toMatchObject({ provider: "gemini", prompt_tokens: 3, completion_tokens: 2 });
    expect(JSON.parse(rows[1].attributes)).toMatchObject({ provider: "gemini", prompt_tokens: 9, completion_tokens: 4, stop_reason: "STOP" });
    store.close();
  });
});

it("captures only opt-in text and redacts joined streaming content", async () => {
  const store = new SqliteStore(":memory:");
  async function* stream() {
    yield { choices: [{ delta: { content: "password=" } }] };
    yield { choices: [{ delta: { content: "secret123" } }] };
  }
  const sdk = { chat: { completions: { create: async (_args: object) => stream() } } };
  const plain = instrumentOpenAI(sdk, { service: "test", store });
  const capture = instrumentOpenAI(sdk, { service: "test", store }, { captureContent: true });
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
    for await (const chunk of await plain.chat.completions.create({ messages: [{ content: "private" }] })) void chunk;
    for await (const chunk of await capture.chat.completions.create({ messages: [{ content: "password=secret456" }] })) void chunk;
  });
  const rows = store.getByTraceId("trace");
  expect(JSON.parse(rows[0].attributes).prompt_text).toBeUndefined();
  const attrs = JSON.parse(rows[1].attributes);
  expect(attrs.prompt_text).toContain("[REDACTED]");
  expect(attrs.response_text).toContain("[REDACTED]");
  expect(rows[1].attributes).not.toContain("secret123");
  expect(rows[1].attributes).not.toContain("secret456");
  store.close();
});

it("leaves non-streaming Anthropic TTFT unset", async () => {
  const { instrumentAnthropic } = await import("./openai-chat.js");
  const store = new SqliteStore(":memory:");
  const sdk = instrumentAnthropic({ messages: { create: async () => ({
    model: "claude", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 1, output_tokens: 2 },
  }) } }, { service: "test", store });
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => { await sdk.messages.create(); });
  expect(JSON.parse(store.getByTraceId("trace")[0].attributes).time_to_first_token_ms).toBeNull();
  store.close();
});
