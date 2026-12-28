import { describe, it, expect, vi } from "vitest";
import { SqliteStore, rowToEvent } from "@obyflow/core";
import { instrumentLangChain } from "./langchain.js";
import { runWithTraceContext } from "../context.js";

describe("node-sdk langchain instrumentation", () => {
  it("joins a chain event to the active trace id", async () => {
    const store = new SqliteStore(":memory:");
    const handler = instrumentLangChain({ service: "rag-svc", store });

    await runWithTraceContext({ traceId: "trace-lc-1", requestId: "req-lc-1" }, async () => {
      await handler.handleChainStart({ name: "RetrievalQAChain" }, { question: "hi" }, "run-1");
      await handler.handleChainEnd({ answer: "hello" }, "run-1");
    });

    const rows = store.getByTraceId("trace-lc-1").map(rowToEvent);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe("chain");
    expect(rows[0].attributes.chain_name).toBe("RetrievalQAChain");
    expect(rows[0].request_id).toBe("req-lc-1");
  });

  it("joins a tool_call event to the active trace id and records failure status", async () => {
    const store = new SqliteStore(":memory:");
    const handler = instrumentLangChain({ service: "rag-svc", store });

    await runWithTraceContext({ traceId: "trace-lc-2", requestId: "req-lc-2" }, async () => {
      await handler.handleToolStart({ name: "search_orders" }, "{}", "tool-run-1");
      await handler.handleToolError(new Error("timeout"), "tool-run-1");
    });

    const rows = store.getByTraceId("trace-lc-2").map(rowToEvent);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe("tool_call");
    expect(rows[0].attributes.status).toBe("error");
    expect(rows[0].severity).toBe("error");
  });

  it("joins an llm_call event to the active trace id", async () => {
    const store = new SqliteStore(":memory:");
    const handler = instrumentLangChain({ service: "rag-svc", store });

    await runWithTraceContext({ traceId: "trace-lc-3", requestId: "req-lc-3" }, async () => {
      await handler.handleLLMStart({ id: ["openai", "OpenAI"] }, ["hi"], "llm-run-1", undefined, {
        invocation_params: { model: "gpt-4o-mini" },
      });
      await handler.handleLLMEnd({ generations: [[{}]] }, "llm-run-1");
    });

    const rows = store.getByTraceId("trace-lc-3").map(rowToEvent);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe("llm_call");
    expect(rows[0].attributes.model).toBe("gpt-4o-mini");
  });

  it("does not join events emitted outside any active trace context", async () => {
    const store = new SqliteStore(":memory:");
    const handler = instrumentLangChain({ service: "rag-svc", store });

    await handler.handleChainStart({ name: "StandaloneChain" }, {}, "run-untraced");
    await handler.handleChainEnd({}, "run-untraced");

    const rows = store.getByTraceId("trace-lc-does-not-exist");
    expect(rows).toHaveLength(0);
  });

  it("gives all steps of a standalone run one trace id, and separate runs their own", async () => {
    const store = new SqliteStore(":memory:");
    const insert = vi.spyOn(store, "insert");
    const handler = instrumentLangChain({ service: "rag-svc", store });
    const start = async (run: string) => {
      await handler.handleChainStart({ name: "Agent" }, {}, run);
      await handler.handleToolStart({ name: "search" }, "{}", `${run}-tool`, run);
      await handler.handleRetrieverStart({ name: "Docs" }, "q", `${run}-retriever`, `${run}-tool`);
      await handler.handleLLMStart({ id: ["openai", "OpenAI"] }, ["hi"], `${run}-llm`, run);
    };
    const end = async (run: string) => {
      await handler.handleRetrieverEnd([], `${run}-retriever`, `${run}-tool`);
      await handler.handleToolError(new Error("timeout"), `${run}-tool`, run);
      // A step can end after the run that started it.
      await handler.handleChainEnd({}, run);
      await handler.handleLLMEnd({ generations: [[{}]] }, `${run}-llm`, run);
    };

    await start("a");
    await start("b");
    await end("a");
    await end("b");

    const traces = insert.mock.calls.map(([event]) => event.trace_id);
    expect(traces).toHaveLength(8);
    expect(traces[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(traces.slice(0, 4))).toEqual(new Set([traces[0]]));
    expect(new Set(traces.slice(4))).toEqual(new Set([traces[4]]));
    expect(traces[4]).not.toBe(traces[0]);
  });

  it("keeps the trace id a run started with when its context is gone at the end", async () => {
    const store = new SqliteStore(":memory:");
    const handler = instrumentLangChain({ service: "rag-svc", store });

    await runWithTraceContext({ traceId: "trace-lc-4", requestId: "req-lc-4" }, async () => {
      await handler.handleChainStart({ name: "Agent" }, {}, "run-4");
    });
    await handler.handleToolStart({ name: "search" }, "{}", "tool-4", "run-4");
    await handler.handleToolEnd("ok", "tool-4", "run-4");
    await handler.handleChainEnd({}, "run-4");

    expect(store.getByTraceId("trace-lc-4")).toHaveLength(2);
  });

  it("prefers the active trace id over the one of the run", async () => {
    const store = new SqliteStore(":memory:");
    const handler = instrumentLangChain({ service: "rag-svc", store });

    await handler.handleChainStart({ name: "Agent" }, {}, "run-5");
    await runWithTraceContext({ traceId: "trace-lc-5", requestId: "req-lc-5" }, async () => {
      await handler.handleToolStart({ name: "search" }, "{}", "tool-5", "run-5");
      await handler.handleToolEnd("ok", "tool-5", "run-5");
      await handler.handleChainEnd({}, "run-5");
    });

    expect(store.getByTraceId("trace-lc-5")).toHaveLength(2);
  });

  it("records a telemetry failure and does not throw when persistence fails", async () => {
    const store = new SqliteStore(":memory:");
    vi.spyOn(store, "insert").mockImplementation(() => {
      throw new Error("db locked");
    });
    const handler = instrumentLangChain({ service: "rag-svc", store });

    await runWithTraceContext({ traceId: "trace-lc-fail", requestId: "req-lc-fail" }, async () => {
      await handler.handleChainStart({ name: "RetrievalQAChain" }, { question: "hi" }, "run-fail");
      await handler.handleChainEnd({ answer: "hello" }, "run-fail");
    });

    const failures = store.getTelemetryFailures();
    expect(failures).toHaveLength(1);
    expect(failures[0].operation).toBe("langchain.insert");
    expect(failures[0].reason).toBe("db locked");
  });
});
