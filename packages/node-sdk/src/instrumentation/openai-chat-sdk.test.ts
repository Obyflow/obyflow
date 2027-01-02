import { describe, expect, it, vi } from "vitest";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import { SqliteStore } from "@obyflow/core";
import { instrumentOpenAI, instrumentAnthropic, instrumentGemini } from "./openai-chat.js";
import { runWithTraceContext } from "../context.js";

const usage = { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 };
const message = { role: "assistant", content: "hi" };
const completion = { id: "c1", object: "chat.completion", created: 0, model: "gpt-4o",
  choices: [{ index: 0, finish_reason: "stop", message }], usage };
const params = { model: "gpt-4o", messages: [{ role: "user" as const, content: "hello" }] };
const context = { traceId: "trace", requestId: "request", spanId: "parent" };

function sdkFetch() {
  let toolRound = 0;
  return vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.stream) {
      const base = { id: "c1", object: "chat.completion.chunk", created: 0, model: "gpt-4o" };
      const chunks = [
        { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { ...base, choices: [], usage },
      ];
      return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    }
    if (body.tools?.length && toolRound++ === 0) {
      return Response.json({ ...completion, choices: [{ index: 0, finish_reason: "tool_calls",
        message: { role: "assistant", content: null, tool_calls: [{ id: "tool1", type: "function",
          function: { name: "lookup", arguments: "{}" } }] } }] });
    }
    return Response.json(completion, { headers: { "x-request-id": "req-sdk" } });
  });
}

describe("real OpenAI SDK helpers", () => {
  it("preserves parse, withOptions, withResponse and asResponse", async () => {
    const store = new SqliteStore(":memory:");
    const fetch = sdkFetch();
    const wrapped = instrumentOpenAI(new OpenAI({ apiKey: "test", fetch }), { service: "test", store });
    await runWithTraceContext(context, async () => {
      expect((await wrapped.withOptions({ maxRetries: 0 }).chat.completions.parse(params)).choices[0].message.content).toBe("hi");
      const { data, response, request_id } = await wrapped.chat.completions.create(params).withResponse();
      expect(data.usage?.prompt_tokens).toBe(1200);
      expect(response.status).toBe(200);
      expect(request_id).toBe("req-sdk");
      const raw = await wrapped.chat.completions.create(params).asResponse();
      expect(raw.bodyUsed).toBe(false);
      expect(raw.headers.get("x-request-id")).toBe("req-sdk");
      expect((await raw.json()).usage).toEqual(usage);
      await vi.waitFor(() => expect(store.getByTraceId("trace")).toHaveLength(3));
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(store.getByTraceId("trace").map(r => JSON.parse(r.attributes))).toEqual(
      Array.from({ length: 3 }, () => expect.objectContaining({ prompt_tokens: 1200, completion_tokens: 300, status: "success" })));
    store.close();
  });

  it("records stream and each actual runTools completion exactly once", async () => {
    const store = new SqliteStore(":memory:");
    const fetch = sdkFetch();
    const wrapped = instrumentOpenAI(new OpenAI({ apiKey: "test", fetch }), { service: "test", store });
    await runWithTraceContext(context, async () => {
      const stream = wrapped.chat.completions.stream({ ...params, stream_options: { include_usage: true } });
      expect((await stream.finalChatCompletion()).choices[0].message.content).toBe("hi");
      const runner = wrapped.chat.completions.runTools({ ...params, tools: [{
        type: "function", function: { name: "lookup", description: "look up a value",
          parameters: { type: "object", properties: {} }, function: () => "result" },
      }] });
      expect((await runner.finalChatCompletion()).choices[0].message.content).toBe("hi");
    });
    const attrs = store.getByTraceId("trace").map(r => JSON.parse(r.attributes));
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(attrs).toHaveLength(3);
    expect(attrs[0]).toMatchObject({ status: "success", prompt_tokens: 1200, completion_tokens: 300 });
    expect(attrs[0].time_to_first_token_ms).toBeGreaterThanOrEqual(0);
    expect(attrs[1].time_to_first_token_ms).toBeNull();
    expect(attrs[2].time_to_first_token_ms).toBeNull();
    store.close();
  });
});

it("keeps the real Anthropic parse helper instrumented", async () => {
  const store = new SqliteStore(":memory:");
  const sdk = new Anthropic({ apiKey: "test", fetch: async () => Response.json({
    id: "msg1", type: "message", role: "assistant", model: "claude",
    content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 50, cache_read_input_tokens: 100000, output_tokens: 2 },
  }) });
  const wrapped = instrumentAnthropic(sdk, { service: "test", store });
  await runWithTraceContext(context, async () => {
    await wrapped.messages.parse({ model: "claude", max_tokens: 10, messages: [{ role: "user", content: "hello" }] });
  });
  expect(store.getByTraceId("trace")).toHaveLength(1);
  expect(JSON.parse(store.getByTraceId("trace")[0].attributes).prompt_tokens).toBe(100050);
  store.close();
});

it("records real OpenAI stream cancellation and provider rejection", async () => {
  const store = new SqliteStore(":memory:");
  const fetch = sdkFetch();
  const wrapped = instrumentOpenAI(new OpenAI({ apiKey: "test", fetch }), { service: "test", store });
  await runWithTraceContext(context, async () => {
    const stream = await wrapped.chat.completions.create({ ...params, stream: true });
    for await (const chunk of stream) { expect(chunk.choices[0].delta.content).toBe("hi"); break; }
    const failing = instrumentOpenAI(new OpenAI({ apiKey: "test", maxRetries: 0,
      fetch: async () => Response.json({ error: { message: "provider error" } }, { status: 400 }) }), { service: "test", store });
    await expect(failing.chat.completions.create(params)).rejects.toThrow();
  });
  expect(store.getByTraceId("trace").map(r => JSON.parse(r.attributes).status)).toEqual(["aborted", "error"]);
  store.close();
});

it("keeps the real Anthropic stream helper instrumented", async () => {
  const store = new SqliteStore(":memory:");
  const sdk = new Anthropic({ apiKey: "test", fetch: async () => {
    const events = [
      { type: "message_start", message: { id: "msg1", type: "message", role: "assistant", content: [],
        model: "claude", stop_reason: null, stop_sequence: null, usage: { input_tokens: 50, cache_read_input_tokens: 99000, cache_creation_input_tokens: 1000, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ];
    return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } });
  } });
  const wrapped = instrumentAnthropic(sdk, { service: "test", store });
  await runWithTraceContext(context, async () => {
    await wrapped.messages.stream({ model: "claude", max_tokens: 10, messages: [{ role: "user", content: "hello" }] }).finalMessage();
  });
  const rows = store.getByTraceId("trace");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0].attributes)).toMatchObject({ status: "success", prompt_tokens: 100050, completion_tokens: 2 });
  store.close();
});

it("classifies real OpenAI SSE provider errors as errors, not cancellation", async () => {
  const store = new SqliteStore(":memory:");
  const wrapped = instrumentOpenAI(new OpenAI({ apiKey: "test", fetch: async () =>
    new Response('data: {"error":{"message":"failed upstream"}}\n\n', { headers: { "content-type": "text/event-stream" } }),
  }), { service: "test", store });
  await runWithTraceContext(context, async () => {
    const stream = await wrapped.chat.completions.create({ ...params, stream: true });
    await expect(async () => { for await (const chunk of stream) void chunk; }).rejects.toThrow();
  });
  const rows = store.getByTraceId("trace");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0].attributes).status).toBe("error");
  store.close();
});

it("records each real OpenAI stream once through tee and toReadableStream", async () => {
  const store = new SqliteStore(":memory:");
  const wrapped = instrumentOpenAI(new OpenAI({ apiKey: "test", fetch: sdkFetch() }), { service: "test", store });
  await runWithTraceContext(context, async () => {
    const stream = await wrapped.chat.completions.create({ ...params, stream: true });
    const [left, right] = stream.tee();
    for await (const chunk of left) void chunk;
    for await (const chunk of right) void chunk;
    const readable = (await wrapped.chat.completions.create({ ...params, stream: true })).toReadableStream();
    const reader = readable.getReader();
    while (!(await reader.read()).done) { /* consume all */ }
  });
  const rows = store.getByTraceId("trace");
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(JSON.parse(row.attributes)).toMatchObject({ status: "success", prompt_tokens: 1200, completion_tokens: 300 });
  store.close();
});

it("recognizes legacy OpenAI streamed function call tokens", async () => {
  const store = new SqliteStore(":memory:");
  const wrapped = instrumentOpenAI(new OpenAI({ apiKey: "test", fetch: async () => new Response(
    'data: {"id":"c1","object":"chat.completion.chunk","created":0,"model":"gpt-4o","choices":[{"index":0,"delta":{"function_call":{"arguments":"{}"}}}]}\n\ndata: [DONE]\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ) }), { service: "test", store });
  await runWithTraceContext(context, async () => {
    for await (const chunk of await wrapped.chat.completions.create({ ...params, stream: true })) void chunk;
  });
  expect(JSON.parse(store.getByTraceId("trace")[0].attributes).time_to_first_token_ms).toBeGreaterThanOrEqual(0);
  store.close();
});

it("keeps derived Anthropic clients instrumented", async () => {
  const store = new SqliteStore(":memory:");
  const wrapped = instrumentAnthropic(new Anthropic({ apiKey: "test", fetch: async () => Response.json({
    id: "msg1", type: "message", role: "assistant", model: "claude", content: [{ type: "text", text: "hi" }],
    usage: { input_tokens: 4, output_tokens: 2 },
  }) }), { service: "test", store });
  await runWithTraceContext(context, async () => {
    await wrapped.withOptions({ maxRetries: 0 }).messages.create({ model: "claude", max_tokens: 10, messages: [{ role: "user", content: "hello" }] });
  });
  expect(store.getByTraceId("trace")).toHaveLength(1);
  store.close();
});

it("does not duplicate events when wrapping an already instrumented client", async () => {
  const store = new SqliteStore(":memory:");
  const options = { service: "test", store };
  const wrapped = instrumentOpenAI(instrumentOpenAI(new OpenAI({ apiKey: "test", fetch: sdkFetch() }), options), options);
  await runWithTraceContext(context, async () => { await wrapped.chat.completions.create(params); });
  expect(store.getByTraceId("trace")).toHaveLength(1);
  store.close();
});

it("records Anthropic converted streams and nonempty start-block TTFT", async () => {
  const store = new SqliteStore(":memory:");
  const events = [
    { type: "message_start", message: { model: "claude", content: [], usage: { input_tokens: 4 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "hi" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ];
  const wrapped = instrumentAnthropic(new Anthropic({ apiKey: "test", fetch: async () => new Response(
    events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } },
  ) }), { service: "test", store });
  await runWithTraceContext(context, async () => {
    const stream = await wrapped.messages.create({ model: "claude", max_tokens: 10, messages: [{ role: "user", content: "hi" }], stream: true });
    const reader = stream.toReadableStream().getReader();
    while (!(await reader.read()).done) { /* consume all */ }
  });
  const rows = store.getByTraceId("trace");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0].attributes)).toMatchObject({ status: "success", prompt_tokens: 4, completion_tokens: 2 });
  expect(JSON.parse(rows[0].attributes).time_to_first_token_ms).toBeGreaterThanOrEqual(0);
  store.close();
});

it("classifies Anthropic SSE provider errors as errors", async () => {
  const store = new SqliteStore(":memory:");
  const wrapped = instrumentAnthropic(new Anthropic({ apiKey: "test", fetch: async () => new Response(
    'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"overloaded"}}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ) }), { service: "test", store });
  await runWithTraceContext(context, async () => {
    const stream = await wrapped.messages.create({ model: "claude", max_tokens: 10, messages: [{ role: "user", content: "hi" }], stream: true });
    await expect(async () => { for await (const chunk of stream) void chunk; }).rejects.toThrow();
  });
  const rows = store.getByTraceId("trace");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0].attributes).status).toBe("error");
  store.close();
});

it("records native Gemini nonstreaming and streaming usage, capture and TTFT", async () => {
  const store = new SqliteStore(":memory:");
  const metadata = { promptTokenCount: 1200, candidatesTokenCount: 200, thoughtsTokenCount: 100, totalTokenCount: 1500 };
  const chunks = [
    { candidates: [{ index: 0, content: { role: "model", parts: [{ text: "payment 4242 4242 " }] } }] },
    { candidates: [{ index: 0, content: { role: "model", parts: [{ text: "4242 4242" }, { thought: true, text: "secret thought" }] }, finishReason: "STOP" }], usageMetadata: metadata },
  ];
  const fetch = vi.fn(async (input: RequestInfo | URL) => String(input).includes("streamGenerateContent") ?
    new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } }) :
    Response.json({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "payment 4242 4242 " }, { text: "4242 4242" }] }, finishReason: "STOP" }],
      usageMetadata: metadata }));
  const wrapped = instrumentGemini(new GoogleGenAI({ apiKey: "test", httpOptions: { fetch } }), { service: "test", store }, { captureContent: true });
  const request = { model: "gemini-3-flash", contents: "payment 4242 4242 4242 4242" };
  await runWithTraceContext(context, async () => {
    const result = await wrapped.models.generateContent(request);
    expect(result.text).toContain("payment");
    const stream = await wrapped.models.generateContentStream(request);
    for await (const chunk of stream) void chunk;
    const abortController = new AbortController();
    const interrupted = await wrapped.models.generateContentStream({ ...request, config: { abortSignal: abortController.signal } });
    abortController.abort();
    // Cancel without pulling a chunk; the request's abort signal must still record it.
    expect(store.getByTraceId("trace")).toHaveLength(3);
    await interrupted.return(undefined);
  });
  const rows = store.getByTraceId("trace");
  expect(rows).toHaveLength(3);
  for (const row of rows.slice(0, 2)) expect(JSON.parse(row.attributes)).toMatchObject({
    status: "success", prompt_tokens: 1200, completion_tokens: 300, prompt_text: "payment [REDACTED]", response_text: "payment [REDACTED]",
  });
  expect(JSON.parse(rows[0].attributes).time_to_first_token_ms).toBeNull();
  expect(JSON.parse(rows[1].attributes).time_to_first_token_ms).toBeGreaterThanOrEqual(0);
  expect(JSON.parse(rows[2].attributes).status).toBe("aborted");
  expect(fetch).toHaveBeenCalledTimes(3);
  store.close();
});

it("records cancellation from a real OpenAI ReadableStream consumer exactly once", async () => {
  const store = new SqliteStore(":memory:");
  const wrapped = instrumentOpenAI(new OpenAI({ apiKey: "test", fetch: sdkFetch() }), { service: "test", store });
  await runWithTraceContext(context, async () => {
    const stream = await wrapped.chat.completions.create({ ...params, stream: true });
    const reader = stream.toReadableStream().getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
  });
  const rows = store.getByTraceId("trace");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0].attributes).status).toBe("aborted");
  store.close();
});

it("records independent Gemini sessions, history and early return", async () => {
  const store = new SqliteStore(":memory:");
  const reply = { candidates: [{ content: { role: "model", parts: [{ text: "hi" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 10, toolUsePromptTokenCount: 20, candidatesTokenCount: 5, thoughtsTokenCount: 100 } };
  const fetch = async (url: RequestInfo | URL) => String(url).includes("streamGenerateContent")
    ? new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } })
    : Response.json(reply);
  const sdk = new GoogleGenAI({ apiKey: "test", httpOptions: { fetch } });
  const client = instrumentGemini(sdk, { service: "test", store });
  const chat = client.chats.create({ model: "gemini-3-flash" });
  const other = client.chats.create({ model: "gemini-3-flash" });
  await runWithTraceContext(context, async () => {
    const unread = await other.sendMessageStream({ message: "skip" });
    await unread.return(undefined);
    await unread.return(undefined);
    await chat.sendMessage({ message: "hello" });
    const stream = await chat.sendMessageStream({ message: "again" });
    await runWithTraceContext({ ...context, traceId: "iteration" }, async () => {
      for await (const chunk of stream) expect(chunk.text).toBe("hi");
    });
    expect(chat.getHistory()).toHaveLength(4);
    for await (const chunk of await other.sendMessageStream({ message: "stop" })) {
      expect(chunk.text).toBe("hi");
      break;
    }
  });
  const events = store.getByTraceId("trace").map(row => JSON.parse(row.attributes));
  expect(events.map(e => e.status)).toEqual(["aborted", "success", "success", "aborted"]);
  expect(events[1]).toMatchObject({ prompt_tokens: 30, completion_tokens: 105 });
  await runWithTraceContext({ ...context, traceId: "consumer" }, async () => {
    for (const pull of [false, true]) {
      const stream = await client.chats.create({ model: "gemini-3-flash" }).sendMessageStream({ message: "test" });
      if (pull) await stream.next();
      const reason = new Error("stop");
      await expect(stream.throw(reason)).rejects.toBe(reason);
    }
  });
  expect(store.getByTraceId("consumer").map(row => JSON.parse(row.attributes).status))
    .toEqual(["aborted", "aborted"]);
  expect(store.getByTraceId("iteration")).toHaveLength(0);
  const native = sdk.chats.create({ model: "gemini-3-flash" });
  for await (const chunk of await native.sendMessageStream({ message: "stop" })) {
    expect(chunk.text).toBe("hi");
    break;
  }
  expect(other.getHistory()).toEqual(native.getHistory());
  await Promise.all(["first", "second"].map(traceId =>
    runWithTraceContext({ ...context, traceId }, () => chat.sendMessage({ message: traceId }))));
  for (const id of ["first", "second"]) expect(store.getByTraceId(id)).toHaveLength(1);
  store.close();
});

it.each([false, true])("records Gemini chat request errors and cancellation, stream=%s", async streaming => {
  const store = new SqliteStore(":memory:");
  const fetch = async () => Response.json({ error: { message: "failed", code: 400 } }, { status: 400 });
  const client = instrumentGemini(new GoogleGenAI({ apiKey: "test", httpOptions: { fetch } }), { service: "test", store });
  const chat = client.chats.create({ model: "gemini-3-flash" });
  await runWithTraceContext(context, async () => {
    for (const abortSignal of [undefined, AbortSignal.abort()]) {
      const request = { message: "test", config: { abortSignal } };
      await expect(streaming ? chat.sendMessageStream(request) : chat.sendMessage(request)).rejects.toThrow();
    }
  });
  expect(store.getByTraceId("trace").map(row => JSON.parse(row.attributes).status)).toEqual(["error", "aborted"]);
  store.close();
});

it("records one error when the Gemini chat connection drops after a chunk", async () => {
  const store = new SqliteStore(":memory:");
  const chunk = { candidates: [{ content: { role: "model", parts: [{ text: "partial" }] } }] };
  let sent = false;
  const fetch = async () => new Response(new ReadableStream({
    pull(controller) {
      if (sent) controller.error(new Error("disconnected"));
      else controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
      sent = true;
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const client = instrumentGemini(new GoogleGenAI({ apiKey: "test", httpOptions: { fetch } }), { service: "test", store });
  await runWithTraceContext(context, async () => {
    const stream = await client.chats.create({ model: "gemini-3-flash" }).sendMessageStream({ message: "test" });
    expect((await stream.next()).done).toBe(false);
    await expect(stream.next()).rejects.toThrow();
  });
  expect(store.getByTraceId("trace").map(row => JSON.parse(row.attributes).status)).toEqual(["error"]);
  store.close();
});

it("protects Gemini credentials at text part boundaries", async () => {
  const store = new SqliteStore(":memory:");
  const client = instrumentGemini({ models: { generateContent: async (_params: object) => ({}) } },
    { service: "test", store }, { captureContent: true });
  await runWithTraceContext(context, async () => {
    for (const contents of [["Headers", "Bearer syntheticcanary"], ["Order 7", "4242424242424242"]]) {
      await client.models.generateContent({ model: "gemini", contents });
    }
  });
  expect(store.getByTraceId("trace").map(row => JSON.parse(row.attributes).prompt_text))
    .toEqual(["[REDACTED]", "[REDACTED]"]);
  store.close();
});

it("masks credentials split across Gemini chat stream chunks", async () => {
  const store = new SqliteStore(":memory:");
  const chunks = ["Headers", "Bear", "er syntheticcanary", " Order 7", "42424242", "42424242"];
  const fetch = async () => new Response(chunks.map(text =>
    `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text }] } }] })}\n\n`
  ).join(""), { headers: { "content-type": "text/event-stream" } });
  const client = instrumentGemini(new GoogleGenAI({ apiKey: "test", httpOptions: { fetch } }),
    { service: "test", store }, { captureContent: true });
  await runWithTraceContext(context, async () => {
    const chat = client.chats.create({ model: "gemini-3-flash" });
    for await (const chunk of await chat.sendMessageStream({ message: "test" })) void chunk;
    for await (const chunk of await chat.sendMessageStream({ message: "again" })) void chunk;
  });
  expect(JSON.parse(store.getByTraceId("trace")[0].attributes).prompt_text).not.toContain("syntheticcanary");
  expect(JSON.parse(store.getByTraceId("trace")[0].attributes).response_text)
    .toBe("Headers[REDACTED] Order [REDACTED]");
  store.close();
});

it("protects each Gemini stream boundary and preserves literal placeholders", async () => {
  const store = new SqliteStore(":memory:");
  async function* generateContentStream({ contents }: { contents: string[] }) {
    for (const text of contents) yield { candidates: [{ index: 0, content: { role: "model", parts: [{ text }] } }] };
  }
  const client = instrumentGemini({ models: { generateContentStream } },
    { service: "test", store }, { captureContent: true });
  const expected: string[] = [];
  await runWithTraceContext(context, async () => {
    for (const [text, masked] of [
      ["1password=CANARY", "1password=[REDACTED]"],
      ["1000000074111 1111 1111 1111", "[REDACTED]"],
      ['{"password":\n "CANARY"}', '{"password":\n "[REDACTED]"}'],
    ] as const) {
      for (let i = 1; i < text.length; i++) {
        const contents = [text.slice(0, i), text.slice(i)];
        for await (const chunk of client.models.generateContentStream({ contents })) void chunk;
        expected.push(masked);
      }
    }
    const contents = ["before", "[REDACTED]", "after"];
    for await (const chunk of client.models.generateContentStream({ contents })) void chunk;
    expected.push(contents.join(""));
  });
  const rows = store.getByTraceId("trace");
  expect(rows.map(row => JSON.parse(row.attributes).response_text)).toEqual(expected);
  expect(rows.every(row => !row.attributes.includes("CANARY"))).toBe(true);
  store.close();
});

it("records Anthropic structured parse failures", async () => {
  const store = new SqliteStore(":memory:");
  const fetch = async () => Response.json({
    id: "msg", type: "message", role: "assistant", model: "claude",
    content: [{ type: "text", text: "not json" }], stop_reason: "end_turn",
    stop_sequence: null, usage: { input_tokens: 4, output_tokens: 2 },
  });
  const client = instrumentAnthropic(new Anthropic({ apiKey: "test", fetch }), { service: "test", store });
  await runWithTraceContext(context, async () => {
    await expect(client.messages.parse({
      model: "claude", max_tokens: 20, messages: [{ role: "user", content: "hello" }],
      output_config: { format: { type: "json_schema", schema: { type: "object" } } },
    })).rejects.toThrow();
  });
  expect(store.getByTraceId("trace").map(row => JSON.parse(row.attributes).status)).toEqual(["error"]);
  store.close();
});

it("observes raw SSE usage without consuming the caller response", async () => {
  const store = new SqliteStore(":memory:");
  const client = instrumentOpenAI(new OpenAI({ apiKey: "test", fetch: sdkFetch() }), { service: "test", store });
  await runWithTraceContext(context, async () => {
    const raw = await client.chat.completions.create({
      ...params, stream: true, stream_options: { include_usage: true },
    }).asResponse();
    expect(raw.bodyUsed).toBe(false);
    expect(await raw.text()).toContain("[DONE]");
    await vi.waitFor(() => expect(store.getByTraceId("trace")).toHaveLength(1));
  });
  expect(JSON.parse(store.getByTraceId("trace")[0].attributes)).toMatchObject({
    status: "success", prompt_tokens: 1200, completion_tokens: 300,
  });
  store.close();
});

it("records raw SSE errors and consumer cancellation", async () => {
  const store = new SqliteStore(":memory:");
  const fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"error":{"message":"bad"}}\n\n'));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const client = instrumentOpenAI(new OpenAI({ apiKey: "test", fetch }), { service: "test", store },
    { captureContent: true });
  await runWithTraceContext(context, async () => {
    const raw = await client.chat.completions.create({ ...params, stream: true }).asResponse();
    expect(await raw.text()).toContain('{"error"');
    const second = await client.chat.completions.create({ ...params, stream: true }).asResponse();
    await second.body!.cancel();
  });
  const rows = store.getByTraceId("trace").map(row => JSON.parse(row.attributes));
  expect(rows.map(row => row.status)).toEqual(["error", "aborted"]);
  expect(rows.every(row => row.response_text === undefined)).toBe(true);
  store.close();
});

it.each([
  { stream: false, payload: '{"error":{"message":"bad"}}', status: "error" },
  { stream: false, payload: '{"type":"error"}', status: "error" },
  { stream: true, payload: '{"type":"error"}', status: "error" },
  { stream: true, payload: '{"error":false}', status: "error" },
  { stream: true, payload: '{broken', status: "error" },
  { stream: false, payload: '{"error":null}', status: "success" },
])("classifies raw $payload with stream=$stream without consuming it", async ({ stream, payload, status }) => {
  const store = new SqliteStore(":memory:");
  const body = stream ? `data: ${payload}\n\ndata: [DONE]\n\n` : payload;
  const contentType = stream ? "text/event-stream" : "application/json";
  const fetch = async () => new Response(body, { headers: { "content-type": contentType } });
  const client = instrumentOpenAI(new OpenAI({ apiKey: "test", fetch }), { service: "test", store },
    { captureContent: true });
  try {
    await runWithTraceContext(context, async () => {
      const raw = await client.chat.completions.create({ ...params, stream }).asResponse();
      expect(raw.bodyUsed).toBe(false);
      expect(raw.headers.get("content-type")).toBe(contentType);
      expect(await raw.text()).toBe(body);
    });
    await vi.waitFor(() => expect(store.getByTraceId("trace")).toHaveLength(1));
    const attributes = JSON.parse(store.getByTraceId("trace")[0].attributes);
    expect(attributes.status).toBe(status);
    expect(attributes.response_text).toBeUndefined();
  } finally {
    store.close();
  }
});
