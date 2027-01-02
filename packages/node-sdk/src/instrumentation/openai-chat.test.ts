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
      yield { candidates: [{ content: { parts: [{ text: "private" }] } }], usageMetadata: { promptTokenCount: 9, thoughtsTokenCount: 100, candidatesTokenCount: 1 } };
      yield { candidates: [{ finishReason: "STOP" }], usageMetadata: { candidatesTokenCount: 4, thoughtsTokenCount: null } };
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
    expect(JSON.parse(rows[1].attributes)).toMatchObject({ provider: "gemini", prompt_tokens: 9, completion_tokens: 104, stop_reason: "STOP" });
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
    for await (const chunk of await plain.chat.completions.create({ messages: [{ role: "user", content: "private" }] })) void chunk;
    for await (const chunk of await capture.chat.completions.create({ messages: [{ role: "user", content: "password=secret456" }] })) void chunk;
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

it("applies the same capture policy to each provider and masks embedded IDs", async () => {
  const { instrumentAnthropic, instrumentGemini } = await import("./openai-chat.js");
  const store = new SqliteStore(":memory:");
  const options = { service: "test", store };
  const capture = { captureContent: true };
  const card = "4242".repeat(4);
  const ssn = ["123", "45", "6789"].join("-");
  const text = `hello ${card} and ${ssn} password=${card}-privateSuffix` +
    " acct-123-45-6789-password=CANARY user4111111111111111_token=CANARY";
  const openai = instrumentOpenAI({ chat: { completions: { create: async (_args: object) =>
    ({ choices: [{ message: { role: "assistant", content: text } }] }) } } }, options, capture);
  const anthropic = instrumentAnthropic({ messages: { create: async (_args: object) =>
    ({ content: [{ type: "text", text }] }) } }, options, capture);
  const gemini = instrumentGemini({ models: { generateContent: async (_args: object) =>
    ({ candidates: [{ content: { role: "model", parts: [{ text }, { thought: true, text: "hidden-thought" }] } }] }) } }, options, capture);
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
    await openai.chat.completions.create({ messages: [{ role: "system", content: "hidden-system" },
      { role: "tool", content: "hidden-tool" }, { role: "user", content: text }] });
    await anthropic.messages.create({ system: "hidden-system", messages: [{ role: "user", content:
      [{ type: "tool_result", content: "hidden-tool" }, { type: "text", text }] }] });
    await gemini.models.generateContent({ config: { systemInstruction: "hidden-system" }, contents: [
      { role: "user", parts: [{ functionResponse: { response: { text: "hidden-tool" } } }, { text }] },
    ] });
  });
  const rows = store.getByTraceId("trace");
  expect(rows).toHaveLength(3);
  for (const row of rows) {
    const attrs = JSON.parse(row.attributes);
    expect(attrs.prompt_text).toContain("hello [REDACTED] and [REDACTED]");
    expect(attrs.response_text).toContain("hello [REDACTED] and [REDACTED]");
    for (const secret of [card, ssn, "privateSuffix", "CANARY", "hidden-system", "hidden-tool", "hidden-thought"]) {
      expect(row.attributes).not.toContain(secret);
    }
    expect(attrs.time_to_first_token_ms).toBeNull();
  }
  store.close();
});

it("redacts card and SSN across streaming chunks and handles direct generator return", async () => {
  const { instrumentGemini } = await import("./openai-chat.js");
  const store = new SqliteStore(":memory:");
  async function* stream() {
    for (const text of ["payment ", "4242 4242 ", "4242 4242", " SSN ", "123-45-", "6789"]) {
      yield { candidates: [{ content: { parts: [{ text }] } }] };
    }
  }
  const sdk = instrumentGemini({ models: { generateContentStream: () => stream() } },
    { service: "test", store }, { captureContent: true });
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
    for await (const chunk of sdk.models.generateContentStream()) void chunk;
    const partial = sdk.models.generateContentStream();
    await partial.next();
    await partial.return(undefined);
  });
  const rows = store.getByTraceId("trace").map(r => JSON.parse(r.attributes));
  expect(rows).toHaveLength(2);
  expect(rows[0].response_text).toBe("payment [REDACTED] SSN [REDACTED]");
  expect(rows[1].status).toBe("aborted");
  store.close();
});

it("deduplicates wrapped Gemini calls when LangChain reports the alias", async () => {
  const { instrumentGemini } = await import("./openai-chat.js");
  const { instrumentLangChain } = await import("./langchain.js");
  const store = new SqliteStore(":memory:");
  const options = { service: "test", store };
  const sdk = instrumentGemini({ models: { generateContent: async () => ({
    usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 300 },
  }) } }, options);
  const handler = instrumentLangChain(options, { excludeLlmProviders: ["gemini"] });
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
    await handler.handleChatModelStart({}, [], "gemini-run", undefined, {}, [], { ls_provider: "google_genai" });
    await sdk.models.generateContent();
    await handler.handleLLMEnd({}, "gemini-run");
  });
  const rows = store.getByTraceId("trace").filter(r => r.type === "llm_call");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0].attributes)).toMatchObject({ prompt_tokens: 1200, completion_tokens: 300 });
  store.close();
});

it("does not count empty Gemini chunks as first tokens", async () => {
  const { instrumentGemini } = await import("./openai-chat.js");
  const store = new SqliteStore(":memory:");
  async function* stream() {
    yield { candidates: [{ content: { parts: [{ text: "" }] } }] };
    yield { candidates: [{ finishReason: "STOP" }], usageMetadata: { candidatesTokenCount: 0 } };
  }
  const sdk = instrumentGemini({ models: { generateContentStream: async () => stream() } },
    { service: "test", store });
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
    for await (const chunk of await sdk.models.generateContentStream()) void chunk;
  });
  expect(JSON.parse(store.getByTraceId("trace")[0].attributes).time_to_first_token_ms).toBeNull();
  store.close();
});

it("redacts each interleaved OpenAI choice before combining response text", async () => {
  const store = new SqliteStore(":memory:");
  async function* stream() {
    yield { choices: [{ index: 0, delta: { content: "payment 4242 4242 " } }, { index: 1, delta: { content: "other answer " } }] };
    yield { choices: [{ index: 1, delta: { content: "is safe" } }, { index: 0, delta: { content: "4242 4242 and 123-45-" } }] };
    yield { choices: [{ index: 0, delta: { content: "6789" } }] };
  }
  const wrapped = instrumentOpenAI({ chat: { completions: { create: async () => stream() } } },
    { service: "test", store }, { captureContent: true });
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
    for await (const chunk of await wrapped.chat.completions.create()) void chunk;
  });
  expect(JSON.parse(store.getByTraceId("trace")[0].attributes).response_text)
    .toBe("payment [REDACTED] and [REDACTED]\nother answer is safe");
  store.close();
});

it("excludes Anthropic retrieval blocks and unknown prompt content types", async () => {
  const { instrumentAnthropic } = await import("./openai-chat.js");
  const store = new SqliteStore(":memory:");
  const wrapped = instrumentAnthropic({ messages: { create: async (_args: object) => ({
    role: "assistant", content: [{ type: "text", text: "ok" }],
  }) } }, { service: "test", store }, { captureContent: true });
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
    await wrapped.messages.create({ messages: [{ role: "user", content: [
      { type: "search_result", content: [{ type: "text", text: "private retrieved data" }] },
      { type: "unknown_tool", text: "private unknown data" },
      { type: "text", text: "hello" },
    ] }] });
  });
  expect(JSON.parse(store.getByTraceId("trace")[0].attributes).prompt_text).toBe("hello");
  store.close();
});

it("preserves Gemini text continuity within a candidate and separates candidates", async () => {
  const { instrumentGemini } = await import("./openai-chat.js");
  const { DEFAULT_REDACTION_CONFIG } = await import("@obyflow/core");
  const store = new SqliteStore(":memory:");
  const wrapped = instrumentGemini({ models: { generateContent: async (_args: object) => ({
    candidates: [{ index: 0, content: { parts: [{ text: "payment 4242 4242 " }, { text: "4242 4242" }] } },
      { index: 1, content: { parts: [{ text: "other" }] } }],
  }) } }, { service: "test", store, redaction: { ...DEFAULT_REDACTION_CONFIG, enabled: false } }, { captureContent: true });
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
    await wrapped.models.generateContent({ contents: [{ role: "user", parts: [{ text: "payment 4242 4242 " }, { text: "4242 4242" }] }] });
  });
  const attrs = JSON.parse(store.getByTraceId("trace")[0].attributes);
  expect(attrs.prompt_text).toBe("payment [REDACTED]");
  expect(attrs.response_text).toBe("payment [REDACTED]\nother");
  store.close();
});

it("omits capture when the aggregate multi-choice response exceeds the limit", async () => {
  const store = new SqliteStore(":memory:");
  const wrapped = instrumentOpenAI({ chat: { completions: { create: async () => ({
    choices: [{ index: 0, message: { role: "assistant", content: "a".repeat(32768) } },
      { index: 1, message: { role: "assistant", content: "b".repeat(32768) } }],
  }) } } }, { service: "test", store }, { captureContent: true });
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => { await wrapped.chat.completions.create(); });
  expect(JSON.parse(store.getByTraceId("trace")[0].attributes).response_text === undefined).toBe(true);
  store.close();
});

it("does not capture nonconversational Anthropic response blocks or their deltas", async () => {
  const { instrumentAnthropic } = await import("./openai-chat.js");
  const store = new SqliteStore(":memory:");
  async function* stream() {
    yield { type: "content_block_start", index: 0, content_block: { type: "tool_result", content: [{ type: "text", text: "retrieved" }] } };
    yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "private" } };
    yield { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } };
    yield { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hello" } };
  }
  const wrapped = instrumentAnthropic({ messages: { create: async () => stream() } },
    { service: "test", store }, { captureContent: true });
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
    for await (const chunk of await wrapped.messages.create()) void chunk;
  });
  expect(JSON.parse(store.getByTraceId("trace")[0].attributes).response_text).toBe("hello");
  store.close();
});

it.each([
  [[{ delta: { content: "one" } }, { index: 1, delta: { content: "two" } }]],
  [[{ index: 0, delta: { content: "one" } }, { index: 0, delta: { content: "two" } }]],
  [[{ index: -1, delta: { content: "one" } }]],
  [[{ index: 1, delta: { content: "one" } }], [{ delta: { content: "two" } }]],
  [[{ index: null, delta: { content: "one" } }], [{ index: 1, delta: { content: "two" } }]],
].map(chunks => ({ chunks })))("omits ambiguous stream captures even with usable usage metadata", async ({ chunks }) => {
  const store = new SqliteStore(":memory:");
  async function* stream() {
    for (const choices of chunks) yield { choices };
    yield { choices: [], usage: { prompt_tokens: 4, completion_tokens: 2 } };
  }
  const wrapped = instrumentOpenAI({ chat: { completions: { create: async () => stream() } } },
    { service: "test", store }, { captureContent: true });
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => {
    for await (const chunk of await wrapped.chat.completions.create()) void chunk;
  });
  const attrs = JSON.parse(store.getByTraceId("trace")[0].attributes);
  expect(attrs.response_text).toBeUndefined();
  expect(attrs).toMatchObject({ status: "success", prompt_tokens: 4, completion_tokens: 2 });
  store.close();
});

it("omits ambiguous Gemini candidate text without losing usage", async () => {
  const { instrumentGemini } = await import("./openai-chat.js");
  const store = new SqliteStore(":memory:");
  const wrapped = instrumentGemini({ models: { generateContent: async () => ({
    candidates: [{ content: { parts: [{ text: "one" }] } }, { index: 1, content: { parts: [{ text: "two" }] } }],
    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
  }) } }, { service: "test", store }, { captureContent: true });
  await runWithTraceContext({ traceId: "trace", requestId: "request" }, async () => { await wrapped.models.generateContent(); });
  const attrs = JSON.parse(store.getByTraceId("trace")[0].attributes);
  expect(attrs.response_text).toBeUndefined();
  expect(attrs).toMatchObject({ status: "success", prompt_tokens: 4, completion_tokens: 2 });
  store.close();
});
