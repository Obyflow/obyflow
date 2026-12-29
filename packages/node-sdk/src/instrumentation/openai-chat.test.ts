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
