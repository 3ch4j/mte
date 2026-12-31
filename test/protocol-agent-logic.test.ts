// Regression tests for protocol & agent logic fixes on branch fix/protocol-agent-logic.
// Grouped into L1 (contract basics), L2 (format & framing), L3 (errors & recovery), L4 (agent loop & session state).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { createContextTracker, isReasoningRejectError } from "../src/context.ts";
import { connectMcpServer } from "../src/mcp.ts";
import { createProvider, httpError, type Message, type Provider } from "../src/provider.ts";
import { isRequestReasoningParamError, sentReasoningParamsOf } from "../src/reasoning.ts";
import { createSessionRuntime, createSubagentRunner } from "../src/runtime.ts";
import { buildSessionContext, createSession, formatCompactionMessage, SUMMARY_HEADER } from "../src/session.ts";
import type { TaskBridge } from "../src/tasks.ts";
import type { Tool } from "../src/tools/guard.ts";
import { createTranscriptWriter, validateTranscript } from "../src/transcript.ts";

let root = "";
let cwd = "";
let home = "";
let servers: ReturnType<typeof Bun.serve>[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mte-proto-")));
  cwd = join(root, "work");
  home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  servers = [];
});

afterEach(() => {
  for (const s of servers) s.stop(true);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch {}
});

const sseResponse = (chunks: string[]) =>
  new Response(chunks.join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });

const event = (name: string, payload: unknown) => `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
const data = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;

const serveSse = (handler: (req: Request, body: any) => Response | Promise<Response>) => {
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      let body: any;
      if (req.method === "POST") {
        try {
          body = await req.json();
        } catch {
          body = undefined;
        }
      }
      return handler(req, body);
    },
  });
  servers.push(srv);
  return `http://127.0.0.1:${srv.port}`;
};

const runStream = async (
  protocol: "chat-completions" | "anthropic" | "responses" | "gemini",
  baseUrl: string,
  messages: Message[],
  opts: {
    apiKey?: string;
    reasoningFormat?: "openai" | "deepseek" | "openrouter";
    reasoningEffort?: "default" | "none" | "low" | "medium" | "high";
    extraBody?: Record<string, unknown>;
  } = {},
) => {
  const provider = createProvider({
    baseUrl,
    apiKey: opts.apiKey ?? "secret-key-999",
    model: "test-model",
    protocol,
    reasoningFormat: opts.reasoningFormat,
    reasoningEffort: opts.reasoningEffort ?? "default",
    extraBody: opts.extraBody,
    maxRetries: 0,
  });
  const texts: string[] = [];
  const reasonings: string[] = [];
  let done: any;
  for await (const ev of provider(messages, [], new AbortController().signal)) {
    if (ev.type === "text") texts.push(ev.delta);
    else if (ev.type === "reasoning") reasonings.push(ev.delta);
    else done = ev;
  }
  return { texts, reasonings, done };
};

const dummyTaskBridge: TaskBridge = {
  get: () => [],
  set: async () => {},
};

const makeRuntime = (
  overrides: {
    session?: Awaited<ReturnType<typeof createSession>>;
    provider?: Provider;
    entryId?: WeakMap<Message, string>;
    previousSummary?: string;
  } = {},
) => {
  const cfg = loadConfig({
    OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
    OPENAI_API_KEY: "test-key-12345678",
    MODEL: "m-1",
  });
  const provider: Provider =
    overrides.provider ??
    async function* () {
      yield { type: "done", message: { role: "assistant", content: "ok" }, finishReason: "stop" };
    };
  const tracker = createContextTracker({ contextWindow: cfg.contextWindow, system: "sys" });
  const entryId = overrides.entryId ?? new WeakMap<Message, string>();
  let previousSummary: string | undefined = overrides.previousSummary;
  const events: AgentEvent[] = [];
  const runtime = createSessionRuntime({
    cwd,
    home,
    cfg,
    provider,
    getSystem: () => "sys",
    getSession: () => overrides.session,
    getTracker: () => tracker,
    getFingerprint: () => ({ model: cfg.model }),
    getTranscriptSync: () => undefined,
    getTranscriptWriter: () => createTranscriptWriter(() => undefined),
    getEntryId: () => entryId,
    getPreviousSummary: () => previousSummary,
    setPreviousSummary: (s) => {
      previousSummary = s;
    },
    getPendingCheckpoint: () => undefined,
    clearPendingCheckpoint: () => {},
    getLastRollbackReason: () => undefined,
    setLastRollbackReason: () => {},
    getPlanMode: () => false,
    getCurrentTasks: () => [],
    archiveMessages: async () => {},
    warnSession: () => {},
    emitContext: (ev) => events.push(ev),
  });
  return { runtime, events, entryId };
};

describe("L1 protocol & agent logic: contract basics", () => {
  test("responses merges extraBody.reasoning and extraBody.include with active thinking effort and normalizes empty tool args", async () => {
    const captured: any[] = [];
    const base = serveSse((_req, body) => {
      captured.push(body);
      return sseResponse([
        event("response.completed", {
          type: "response.completed",
          response: { status: "completed", usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } },
        }),
      ]);
    });
    const messages: Message[] = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "ping", arguments: "" } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "pong" },
    ];
    await runStream("responses", `${base}/v1`, messages, {
      reasoningEffort: "high",
      extraBody: {
        reasoning: { effort: "low", summary: "auto" },
        include: ["message.input_image.image_url", "reasoning.encrypted_content"],
      },
    });
    await runStream("responses", `${base}/v1`, messages, {
      reasoningEffort: "none",
      extraBody: {
        reasoning: { summary: "auto" },
      },
    });
    expect(captured).toHaveLength(2);
    expect(captured[0].reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(captured[0].include).toEqual(["message.input_image.image_url", "reasoning.encrypted_content"]);
    const fnCall = captured[0].input.find((item: any) => item.type === "function_call");
    expect(fnCall.arguments).toBe("{}");
    expect(captured[1].reasoning).toEqual({ effort: "none" });
  });

  test("chat-completions merges extraBody.reasoning for openrouter (dropping max_tokens and ignoring none) and deepseek disabled thinking", async () => {
    const captured: any[] = [];
    const base = serveSse((_req, body) => {
      captured.push(body);
      return sseResponse([
        data({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]);
    });
    await runStream("chat-completions", `${base}/v1`, [{ role: "user", content: "hi" }], {
      reasoningFormat: "openrouter",
      reasoningEffort: "high",
      extraBody: { reasoning: { effort: "low", max_tokens: 2048, exclude: true } },
    });
    await runStream("chat-completions", `${base}/v1`, [{ role: "user", content: "hi" }], {
      reasoningFormat: "openrouter",
      reasoningEffort: "none",
      extraBody: { reasoning: { max_tokens: 2048, exclude: true } },
    });
    await runStream("chat-completions", `${base}/v1`, [{ role: "user", content: "hi" }], {
      reasoningFormat: "deepseek",
      reasoningEffort: "none",
      extraBody: { thinking: { type: "enabled", budget_tokens: 4096 } },
    });
    expect(captured[0].reasoning).toEqual({ effort: "high", exclude: true });
    expect(captured[1].reasoning).toEqual({ effort: "none" });
    expect(captured[2].thinking).toEqual({ type: "disabled" });
  });

  test("anthropic maps refusal and model_context_window_exceeded stop reasons", async () => {
    let n = 0;
    const base = serveSse(() => {
      const reason = n++ === 0 ? "refusal" : "model_context_window_exceeded";
      return sseResponse([
        event("message_start", { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } }),
        event("message_delta", { type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 1 } }),
        event("message_stop", { type: "message_stop" }),
      ]);
    });
    const r1 = await runStream("anthropic", `${base}/v1`, [{ role: "user", content: "hi" }]);
    const r2 = await runStream("anthropic", `${base}/v1`, [{ role: "user", content: "hi" }]);
    expect(r1.done.finishReason).toBe("content_filter");
    expect(r2.done.finishReason).toBe("length");
  });

  test("gemini maps safety finish reasons to content_filter and pads a leading model turn with user", async () => {
    const captured: any[] = [];
    const reasons = ["SAFETY", "PROHIBITED_CONTENT"];
    let idx = 0;
    const base = serveSse((_req, body) => {
      captured.push(body);
      const fr = reasons[idx++] ?? "STOP";
      return sseResponse([data({ candidates: [{ content: { parts: [] }, finishReason: fr }] })]);
    });
    const r1 = await runStream("gemini", `${base}/v1beta`, [{ role: "assistant", content: "orphan" }]);
    const r2 = await runStream("gemini", `${base}/v1beta`, [{ role: "user", content: "hi" }]);
    expect(captured[0].contents[0]).toEqual({ role: "user", parts: [{ text: " " }] });
    expect(captured[0].contents[1]).toEqual({ role: "model", parts: [{ text: "orphan" }] });
    expect(r1.done.finishReason).toBe("content_filter");
    expect(r2.done.finishReason).toBe("content_filter");
  });

  test("isReasoningRejectError recognizes HTTP 422 reasoning errors and still excludes effort errors", () => {
    expect(isReasoningRejectError({ status: 422, body: "invalid reasoning_details signature" })).toBe(true);
    expect(isReasoningRejectError(new Error("HTTP 422: thinking block signature mismatch"))).toBe(true);
    expect(isReasoningRejectError({ status: 422, body: "unsupported reasoning_effort value" })).toBe(false);
    expect(isReasoningRejectError(new Error("HTTP 422: invalid effort"))).toBe(false);
  });

  test("deepseek and anthropic strip contradictory extraBody effort keys when reasoningEffort is none", async () => {
    const capturedChat: any[] = [];
    const chatBase = serveSse((_req, body) => {
      capturedChat.push(body);
      return sseResponse([
        data({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]);
    });
    await runStream("chat-completions", `${chatBase}/v1`, [{ role: "user", content: "hi" }], {
      reasoningFormat: "deepseek",
      reasoningEffort: "none",
      extraBody: { reasoning_effort: "high", thinking: { type: "enabled" } },
    });
    expect(capturedChat[0].thinking).toEqual({ type: "disabled" });
    expect("reasoning_effort" in capturedChat[0]).toBe(false);

    const capturedAnthropic: any[] = [];
    const anthropicBase = serveSse((_req, body) => {
      capturedAnthropic.push(body);
      return sseResponse([
        event("message_start", { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } }),
        event("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 1 },
        }),
        event("message_stop", { type: "message_stop" }),
      ]);
    });
    const extraOnlyEffort = { output_config: { effort: "high" } };
    const extraWithSibling = { output_config: { effort: "high", format: { type: "json_schema" } } };
    await runStream("anthropic", `${anthropicBase}/v1`, [{ role: "user", content: "hi" }], {
      reasoningEffort: "none",
      extraBody: extraOnlyEffort,
    });
    await runStream("anthropic", `${anthropicBase}/v1`, [{ role: "user", content: "hi" }], {
      reasoningEffort: "none",
      extraBody: extraWithSibling,
    });
    expect(capturedAnthropic[0].thinking).toEqual({ type: "disabled" });
    expect("output_config" in capturedAnthropic[0]).toBe(false);
    expect(capturedAnthropic[1].thinking).toEqual({ type: "disabled" });
    expect(capturedAnthropic[1].output_config).toEqual({ format: { type: "json_schema" } });
    // Ensure caller's extraBody objects were never mutated.
    expect(extraOnlyEffort.output_config).toEqual({ effort: "high" });
    expect(extraWithSibling.output_config).toEqual({ effort: "high", format: { type: "json_schema" } });
  });

  test("isReasoningRejectError excludes request-parameter reasoning errors while keeping replay signature errors", () => {
    const requestParamCases = [
      "unsupported parameter: reasoning.max_tokens",
      "unknown field reasoning.exclude",
      "invalid reasoning.summary value",
      "unsupported thinking.type value",
      "invalid thinkingConfig",
      JSON.stringify({ detail: [{ loc: ["body", "reasoning", "max_tokens"], msg: "Extra inputs are not permitted" }] }),
      JSON.stringify({
        detail: [{ loc: ["body", "thinking", "budget_tokens"], msg: "Extra inputs are not permitted" }],
      }),
    ];
    for (const msg of requestParamCases) {
      expect(isReasoningRejectError({ status: 400, body: msg })).toBe(false);
      expect(isReasoningRejectError({ status: 422, body: msg })).toBe(false);
    }
    expect(isReasoningRejectError(new Error("HTTP 400: reasoning.signature mismatch"))).toBe(true);
    expect(
      isReasoningRejectError({
        status: 422,
        body: JSON.stringify({
          detail: [{ loc: ["body", "messages", 1, "reasoning_content"], msg: "Extra inputs are not permitted" }],
        }),
      }),
    ).toBe(true);
  });
});

describe("L2 protocol & agent logic: format and framing", () => {
  test("responses tracks text deltas per item so a done-only second message is still emitted", async () => {
    const base = serveSse(() =>
      sseResponse([
        event("response.output_text.delta", {
          type: "response.output_text.delta",
          output_index: 0,
          item_id: "msg_1",
          delta: "first ",
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { id: "msg_1", type: "message", content: [{ type: "output_text", text: "first " }] },
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 1,
          item: { id: "msg_2", type: "message", content: [{ type: "output_text", text: "second" }] },
        }),
        event("response.completed", { type: "response.completed", response: { status: "completed" } }),
      ]),
    );
    const { texts, done } = await runStream("responses", `${base}/v1`, [{ role: "user", content: "hi" }]);
    expect(texts).toEqual(["first ", "second"]);
    expect(done.message.content).toBe("first second");
  });

  test("responses matches function_call in output_item.done via call_id without duplicating", async () => {
    const base = serveSse(() =>
      sseResponse([
        event("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: "item_old", type: "function_call", call_id: "call_xyz", name: "read", arguments: "" },
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 9,
          item: {
            id: "item_new",
            type: "function_call",
            call_id: "call_xyz",
            name: "read",
            arguments: '{"path":"x.ts"}',
          },
        }),
        event("response.completed", { type: "response.completed", response: { status: "completed" } }),
      ]),
    );
    const { done } = await runStream("responses", `${base}/v1`, [{ role: "user", content: "hi" }]);
    expect(done.message.tool_calls).toHaveLength(1);
    expect(done.message.tool_calls[0]).toEqual({
      id: "call_xyz",
      type: "function",
      function: { name: "read", arguments: '{"path":"x.ts"}' },
    });
  });

  test("anthropic flushes an open slot before overwriting when content_block_stop is omitted and index is reused", async () => {
    const base = serveSse(() =>
      sseResponse([
        event("message_start", { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } }),
        event("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "plan", signature: "sig_abc" },
        }),
        event("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_1", name: "one", input: { a: 1 } },
        }),
        event("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_2", name: "two", input: { b: 2 } },
        }),
        event("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 2 },
        }),
        event("message_stop", { type: "message_stop" }),
      ]),
    );
    const { done } = await runStream("anthropic", `${base}/v1`, [{ role: "user", content: "hi" }]);
    expect(done.message.native_reasoning).toEqual({
      protocol: "anthropic",
      blocks: [{ type: "thinking", thinking: "plan", signature: "sig_abc" }],
    });
    expect(done.message.tool_calls).toEqual([
      { id: "toolu_1", type: "function", function: { name: "one", arguments: '{"a":1}' } },
      { id: "toolu_2", type: "function", function: { name: "two", arguments: '{"b":2}' } },
    ]);
  });

  test("anthropic upgrades end_turn stop reason to tool_calls when tool_use blocks are present", async () => {
    const base = serveSse(() =>
      sseResponse([
        event("message_start", { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } }),
        event("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a.ts" } },
        }),
        event("content_block_stop", { type: "content_block_stop", index: 0 }),
        event("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 2 },
        }),
        event("message_stop", { type: "message_stop" }),
      ]),
    );
    const { done } = await runStream("anthropic", `${base}/v1`, [{ role: "user", content: "hi" }]);
    expect(done.finishReason).toBe("tool_calls");
    expect(done.message.tool_calls).toHaveLength(1);
  });

  test("responses does not double-emit text or reasoning when anonymous deltas precede keyed output_item.done", async () => {
    const base = serveSse(() =>
      sseResponse([
        event("response.reasoning_summary_text.delta", {
          type: "response.reasoning_summary_text.delta",
          delta: "thinking",
        }),
        event("response.output_text.delta", {
          type: "response.output_text.delta",
          delta: "hello",
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "thinking" }] },
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 1,
          item: { id: "msg_1", type: "message", content: [{ type: "output_text", text: "hello" }] },
        }),
        event("response.completed", { type: "response.completed", response: { status: "completed" } }),
      ]),
    );
    const { texts, reasonings, done } = await runStream("responses", `${base}/v1`, [{ role: "user", content: "hi" }]);
    expect(texts).toEqual(["hello"]);
    expect(reasonings).toEqual(["thinking"]);
    expect(done.message.content).toBe("hello");
  });

  test("chat-completions ignores non-string delta.content and non-string choice.finish_reason", async () => {
    const base = serveSse(() =>
      sseResponse([
        data({ choices: [{ delta: { content: { bad: 1 } }, finish_reason: 123 }] }),
        data({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]),
    );
    const { texts, done } = await runStream("chat-completions", `${base}/v1`, [{ role: "user", content: "hi" }]);
    expect(texts).toEqual(["ok"]);
    expect(done.message.content).toBe("ok");
    expect(done.finishReason).toBe("stop");
  });

  test("gemini handles promptFeedback.blockReason and upgrades finishReason stop to tool_calls when calls arrive later", async () => {
    let n = 0;
    const base = serveSse(() => {
      if (n++ === 0) {
        return sseResponse([data({ promptFeedback: { blockReason: "SAFETY" } })]);
      }
      return sseResponse([
        data({ candidates: [{ content: { parts: [{ text: "calling" }] }, finishReason: "STOP" }] }),
        data({
          candidates: [{ content: { parts: [{ functionCall: { id: "g1", name: "read", args: { path: "a" } } }] } }],
        }),
      ]);
    });
    const blocked = await runStream("gemini", `${base}/v1beta`, [{ role: "user", content: "bad" }]);
    const toolTurn = await runStream("gemini", `${base}/v1beta`, [{ role: "user", content: "go" }]);
    expect(blocked.done.finishReason).toBe("content_filter");
    expect(toolTurn.done.finishReason).toBe("tool_calls");
    expect(toolTurn.done.message.tool_calls).toHaveLength(1);
  });

  test("responses keeps distinct function_calls when output_index is reused and upgrades finishReason stop to tool_calls", async () => {
    const base = serveSse(() =>
      sseResponse([
        event("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "first", arguments: '{"a":1}' },
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "first", arguments: '{"a":1}' },
        }),
        event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { id: "fc_2", type: "function_call", call_id: "call_2", name: "second", arguments: '{"b":2}' },
        }),
      ]),
    );
    const { done } = await runStream("responses", `${base}/v1`, [{ role: "user", content: "hi" }]);
    expect(done.message.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "first", arguments: '{"a":1}' } },
      { id: "call_2", type: "function", function: { name: "second", arguments: '{"b":2}' } },
    ]);
    expect(done.finishReason).toBe("tool_calls");
  });

  test("responses keeps distinct function_calls when two added items reuse output_index", async () => {
    const base = serveSse(() =>
      sseResponse([
        event("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: "fc_a", type: "function_call", call_id: "call_a", name: "alpha", arguments: "" },
        }),
        event("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: "fc_b", type: "function_call", call_id: "call_b", name: "beta", arguments: "" },
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { id: "fc_a", type: "function_call", call_id: "call_a", name: "alpha", arguments: '{"x":1}' },
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { id: "fc_b", type: "function_call", call_id: "call_b", name: "beta", arguments: '{"y":2}' },
        }),
        event("response.completed", { type: "response.completed", response: { status: "completed" } }),
      ]),
    );
    const { done } = await runStream("responses", `${base}/v1`, [{ role: "user", content: "hi" }]);
    expect(done.message.tool_calls).toEqual([
      { id: "call_a", type: "function", function: { name: "alpha", arguments: '{"x":1}' } },
      { id: "call_b", type: "function", function: { name: "beta", arguments: '{"y":2}' } },
    ]);
    expect(done.finishReason).toBe("tool_calls");
  });
});

describe("L3 protocol & agent logic: errors and recovery", () => {
  test("streamChatCompletions does not retry reasoning_effort errors but still retries unsupported reasoning_content", async () => {
    let effortCalls = 0;
    const effortBase = serveSse(() => {
      effortCalls++;
      return new Response(JSON.stringify({ error: "unsupported reasoning_effort parameter" }), { status: 400 });
    });
    const history: Message[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "prev", reasoning_content: "hmm" },
      { role: "user", content: "next" },
    ];
    await expect(runStream("chat-completions", `${effortBase}/v1`, history)).rejects.toThrow(/HTTP 400/);
    expect(effortCalls).toBe(1);

    let fieldCalls = 0;
    const capturedBodies: any[] = [];
    const fieldBase = serveSse((_req, body) => {
      fieldCalls++;
      capturedBodies.push(body);
      if (fieldCalls === 1) {
        return new Response(JSON.stringify({ error: "unknown field reasoning_content" }), { status: 422 });
      }
      return sseResponse([
        data({ choices: [{ delta: { content: "recovered" }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]);
    });
    const res = await runStream("chat-completions", `${fieldBase}/v1`, history);
    expect(fieldCalls).toBe(2);
    expect(res.done.message.content).toBe("recovered");
    expect("reasoning_content" in capturedBodies[1].messages[1]).toBe(false);
  });

  test("streamChatCompletions excludes dotted reasoning subkeys while still retrying sentence-ending reasoning.", async () => {
    const history: Message[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "prev", reasoning: "hmm" },
      { role: "user", content: "next" },
    ];
    for (const msg of ["unsupported parameter: reasoning.effort", "unknown field reasoning.max_tokens"]) {
      let calls = 0;
      const base = serveSse(() => {
        calls++;
        return new Response(JSON.stringify({ error: msg }), { status: 400 });
      });
      await expect(runStream("chat-completions", `${base}/v1`, history)).rejects.toThrow(/HTTP 400/);
      expect(calls).toBe(1);
    }

    let periodCalls = 0;
    const capturedBodies: any[] = [];
    const periodBase = serveSse((_req, body) => {
      periodCalls++;
      capturedBodies.push(body);
      if (periodCalls === 1) {
        return new Response(JSON.stringify({ error: "unknown field reasoning." }), { status: 400 });
      }
      return sseResponse([
        data({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]);
    });
    const res = await runStream("chat-completions", `${periodBase}/v1`, history);
    expect(periodCalls).toBe(2);
    expect(res.done.message.content).toBe("ok");
    expect("reasoning" in capturedBodies[1].messages[1]).toBe(false);
  });

  test("streamChatCompletions excludes request-parameter and Pydantic top-level reasoning errors while retrying message-level reasoning_content", async () => {
    const history: Message[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "prev", reasoning_content: "hmm" },
      { role: "user", content: "next" },
    ];
    const skipCases = [
      "unsupported parameter: reasoning.max_tokens",
      "unknown field reasoning.exclude",
      "unsupported reasoning.summary",
      "unsupported thinking.type",
      "unsupported thinkingConfig",
      JSON.stringify({ detail: [{ loc: ["body", "reasoning", "max_tokens"], msg: "Extra inputs are not permitted" }] }),
      JSON.stringify({
        detail: [{ loc: ["body", "thinking", "budget_tokens"], msg: "Extra inputs are not permitted" }],
      }),
    ];
    for (const msg of skipCases) {
      let calls = 0;
      const base = serveSse(() => {
        calls++;
        return new Response(msg, { status: 422 });
      });
      await expect(runStream("chat-completions", `${base}/v1`, history)).rejects.toThrow(/HTTP 422/);
      expect(calls).toBe(1);
    }

    let calls = 0;
    const capturedBodies: any[] = [];
    const retryBase = serveSse((_req, body) => {
      calls++;
      capturedBodies.push(body);
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            detail: [{ loc: ["body", "messages", 1, "reasoning_content"], msg: "Extra inputs are not permitted" }],
          }),
          { status: 422 },
        );
      }
      return sseResponse([
        data({ choices: [{ delta: { content: "retried" }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]);
    });
    const res = await runStream("chat-completions", `${retryBase}/v1`, history);
    expect(calls).toBe(2);
    expect(res.done.message.content).toBe("retried");
    expect("reasoning_content" in capturedBodies[1].messages[1]).toBe(false);
  });

  test("responses handles response.completed with status incomplete, failed, or cancelled and response.cancelled event (redacting apiKey)", async () => {
    let n = 0;
    const secret = "sk-TOPSECRET-888";
    const base = serveSse(() => {
      const idx = n++;
      if (idx === 0) {
        return sseResponse([
          event("response.completed", {
            type: "response.completed",
            response: { status: "incomplete", incomplete_details: { reason: "content_filter" } },
          }),
        ]);
      }
      if (idx === 1) {
        return sseResponse([
          event("response.completed", {
            type: "response.completed",
            response: { status: "failed", error: { message: `bad token ${secret}` } },
          }),
        ]);
      }
      if (idx === 2) {
        return sseResponse([
          event("response.completed", {
            type: "response.completed",
            response: { status: "cancelled", error: { message: `cancelled ${secret}` } },
          }),
        ]);
      }
      return sseResponse([
        event("response.cancelled", {
          type: "response.cancelled",
          response: { error: { message: `stream cancelled ${secret}` } },
        }),
      ]);
    });
    const incomplete = await runStream("responses", `${base}/v1`, [{ role: "user", content: "a" }], { apiKey: secret });
    expect(incomplete.done.finishReason).toBe("content_filter");

    for (const label of ["b", "c", "d"]) {
      let err: Error | undefined;
      try {
        await runStream("responses", `${base}/v1`, [{ role: "user", content: label }], { apiKey: secret });
      } catch (e) {
        err = e as Error;
      }
      expect(err?.message).toContain("Provider error:");
      expect(err?.message).toContain("[redacted]");
      expect(err?.message).not.toContain(secret);
    }
  });

  test("MCP HTTP SSE ignores server-initiated request with matching id; MCP stdio handles batch arrays and ignores malformed replies", async () => {
    const httpBase = serveSse((_req, body) => {
      if (body.method === "initialize") {
        return sseResponse([
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, method: "ping", params: {} })}\n\n`,
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: [body.id], result: { wrong: "array-id" } })}\n\n`,
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, error: null })}\n\n`,
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } })}\n\n`,
        ]);
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
    });
    const httpConn = await connectMcpServer(
      "http_srv",
      { url: httpBase, allowInsecureLoopback: true },
      { cwd, timeoutMs: 3_000 },
    );
    try {
      expect(httpConn.rawTools.map((t) => t.name)).toEqual(["echo"]);
    } finally {
      await httpConn.close();
    }

    const script = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: true, result: { wrong: "bool-id" } }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: [msg.id], result: { wrong: "array-id" } }) + "\\n");',
      '    process.stdout.write(JSON.stringify([{ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }]) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify([{ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "batch_tool" }] } }]) + "\\n");',
      "  }",
      "});",
    ].join("\n");
    const stdioConn = await connectMcpServer(
      "stdio_srv",
      { command: process.execPath, args: ["-e", script] },
      { cwd, timeoutMs: 3_000 },
    );
    try {
      expect(stdioConn.rawTools.map((t) => t.name)).toEqual(["batch_tool"]);
    } finally {
      await stdioConn.close();
    }
  });

  test("createSubagentRunner preserves invalid profile and non-numeric max_turns validation errors", async () => {
    const cfg = loadConfig({
      OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
      OPENAI_API_KEY: "test-key-12345678",
      MODEL: "m-1",
    });
    const runner = createSubagentRunner({
      cwd,
      home,
      cfg,
      getTools: () => [],
      getProtectedPaths: () => [],
      getLiveDir: () => undefined,
      tasks: dummyTaskBridge,
      onSkillsChanged: () => {},
      approve: async () => "yes",
      onEvent: () => {},
    });
    const ctx = { cwd, signal: new AbortController().signal };
    await expect(runner({ profile: "invalid", task: "do x" }, ctx)).rejects.toThrow(/invalid subagent profile/i);
    await expect(runner({ profile: null, task: "" }, ctx)).rejects.toThrow(/argument "task" is required/i);
    await expect(runner({ profile: "research", task: "do x", max_turns: "5" }, ctx)).rejects.toThrow(
      /max_turns.*must be a number/i,
    );
    await expect(runner({ profile: "research", task: "do x", context: 123 }, ctx)).rejects.toThrow(
      /context.*must be a string/i,
    );
    await expect(runner({ profile: "research", task: "do x", model: 456 }, ctx)).rejects.toThrow(
      /model.*must be a string/i,
    );
  });
});

describe("L4 protocol & agent logic: agent loop and session state edges", () => {
  test("backfill inserts only missing tool_call_ids right after existing tool results", async () => {
    const boomTool: Tool = {
      name: "boom",
      description: "always runs",
      parameters: { type: "object", properties: {} },
      run: async () => "ok",
    };
    let callCount = 0;
    const flakyProvider: Provider = async function* () {
      callCount++;
      if (callCount === 1) {
        yield {
          type: "done",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "c2", type: "function", function: { name: "boom", arguments: "{}" } },
              { id: "c1", type: "function", function: { name: "boom", arguments: "{}" } },
            ],
          },
          finishReason: "tool_calls",
        };
        return;
      }
      throw new Error("boom");
    };
    const seen: Message[] = [];
    const agent = createAgent({
      provider: flakyProvider,
      tools: [boomTool],
      cwd,
      beforeModelCall: async (msgs) => {
        // After round 1 completes, remove c2 result and inject a trailing user turn before throwing so backfill must splice at end.
        if (callCount === 1) {
          const idx = msgs.findIndex((m) => m.role === "tool" && m.tool_call_id === "c2");
          if (idx >= 0) msgs.splice(idx, 1);
          msgs.push({ role: "user", content: "trailing" });
          throw new Error("mid-round crash");
        }
      },
      approve: async () => "yes",
      onMessage: (m) => {
        seen.push(m);
      },
      onEvent: () => {},
    });
    await agent.prompt("start");
    const toolMsgs = agent.messages.filter((m): m is Extract<Message, { role: "tool" }> => m.role === "tool");
    expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(["c1", "c2"]);
    expect(toolMsgs.find((m) => m.tool_call_id === "c2")?.content).toContain("failed before this call finished");
    expect(agent.messages.at(-1)).toEqual({ role: "user", content: "trailing" });
    expect(seen.filter((m) => m.role === "tool" && m.tool_call_id === "c2")).toHaveLength(2);
  });

  test("retractUser never deletes an earlier answered identical user message", async () => {
    let calls = 0;
    const provider: Provider = async function* () {
      calls++;
      if (calls === 1) {
        yield { type: "done", message: { role: "assistant", content: "first reply" }, finishReason: "stop" };
        return;
      }
      // Second prompt: model crashes after replacing history with no trailing user turn.
      throw new Error("provider boom");
    };
    const agent = createAgent({
      provider,
      tools: [],
      cwd,
      beforeModelCall: async (msgs) => {
        if (calls === 1) {
          // Drop only the newly appended trailing user message, leaving the earlier answered "same" intact.
          return msgs.slice(0, -1);
        }
      },
      approve: async () => "yes",
      onEvent: () => {},
    });
    await agent.prompt("same");
    await agent.prompt("same");
    expect(agent.messages).toEqual([
      { role: "user", content: "same" },
      { role: "assistant", content: "first reply" },
    ]);
  });

  test("runtime entryIdFor matches unique exact/merged user entry, returns null on ambiguity, and ignores empty or substring-only entries", async () => {
    const session = await createSession({ cwd, model: "m-1", home });
    const eEmpty = await session.appendMessage({ role: "user", content: "" });
    const eSub = await session.appendMessage({ role: "user", content: "ask" });
    const eUnique = await session.appendMessage({ role: "user", content: "unique task" });
    const eOld = await session.appendMessage({ role: "user", content: "real task" });
    const eNew = await session.appendMessage({ role: "user", content: "real task" });
    const { runtime } = makeRuntime({ session, previousSummary: "summary" });

    expect(runtime.entryIdFor({ role: "user", content: "my ask" })).toBeNull();
    expect(runtime.entryIdFor({ role: "user", content: "unique task" })).toBe(eUnique.id);
    expect(runtime.entryIdFor({ role: "user", content: "summary\n\nunique task" })).toBeNull();
    expect(runtime.entryIdFor({ role: "user", content: `${formatCompactionMessage("summary")}\n\nunique task` })).toBe(
      eUnique.id,
    );
    expect(runtime.entryIdFor({ role: "user", content: "real task" })).toBeNull();
    expect(
      runtime.entryIdFor({ role: "user", content: `${formatCompactionMessage("summary")}\n\nreal task` }),
    ).toBeNull();
    expect(runtime.entryIdFor({ role: "user", content: "unrelated" })).toBeNull();
    expect(eEmpty.id).not.toBe(eUnique.id);
    expect(eSub.id).not.toBe(eUnique.id);
    expect(eOld.id).not.toBe(eNew.id);

    await session.appendTranscript({
      messages: [{ role: "user", content: "post snapshot" }],
      tokensBefore: 100,
      tokensAfter: 20,
    });
    expect(runtime.entryIdFor({ role: "user", content: "unique task" })).toBeNull();
    expect(runtime.entryIdFor({ role: "user", content: "real task" })).toBeNull();
  });

  test("runtime commitCompaction persists split-turn fallback without summary as a valid resumable transcript", async () => {
    const session = await createSession({ cwd, model: "m-1", home });
    const u = await session.appendMessage({ role: "user", content: "opening request" });
    const a1 = await session.appendMessage({ role: "assistant", content: "step 1" });
    const a2 = await session.appendMessage({ role: "assistant", content: "step 2" });
    const entryId = new WeakMap<Message, string>();
    const source: Message[] = [
      { role: "user", content: "opening request" },
      { role: "assistant", content: "step 1" },
      { role: "assistant", content: "step 2" },
    ];
    entryId.set(source[0]!, u.id);
    entryId.set(source[1]!, a1.id);
    entryId.set(source[2]!, a2.id);

    const { runtime } = makeRuntime({ session, entryId });
    await runtime.commitCompaction(
      source,
      {
        messages: [
          { role: "user", content: "opening request" },
          { role: "assistant", content: "step 2" },
        ],
        summary: "",
        firstKeptIndex: 2,
        tokensBefore: 1000,
        tokensAfter: 200,
        chunks: 0,
        split: true,
        fallback: true,
      },
      "fallback",
    );

    const resumed = buildSessionContext(session.entries()).messages;
    expect(resumed).toEqual([
      { role: "user", content: "opening request" },
      { role: "assistant", content: "step 2" },
    ]);
    expect(validateTranscript(resumed).ok).toBe(true);
  });

  test("runtime entryIdFor respects compaction firstKeptEntryId floor and commitCompaction ignores unpersisted trailing user", async () => {
    const session = await createSession({ cwd, model: "m-1", home });
    await session.appendMessage({ role: "user", content: "old compacted turn" });
    await session.appendMessage({ role: "assistant", content: "old reply" });
    const keptUser = await session.appendMessage({ role: "user", content: "kept turn" });
    await session.appendMessage({ role: "assistant", content: "kept reply" });
    await session.appendCompaction({
      summary: "summary",
      firstKeptEntryId: keptUser.id,
      tokensBefore: 500,
      tokensAfter: 100,
    });
    const { runtime } = makeRuntime({ session });

    // Entries compacted away before firstKeptEntryId are unreachable; entries at/after firstKeptEntryId remain matchable.
    expect(runtime.entryIdFor({ role: "user", content: "old compacted turn" })).toBeNull();
    expect(runtime.entryIdFor({ role: "user", content: "kept turn" })).toBe(keptUser.id);

    // Unpersisted trailing user matching an earlier persisted turn must not record that old entry id on compaction.
    const unpersistedTrailing: Message = { role: "user", content: "kept turn" };
    const source: Message[] = [
      { role: "user", content: "kept turn" },
      { role: "assistant", content: "kept reply" },
      unpersistedTrailing,
    ];
    await runtime.commitCompaction(
      source,
      {
        messages: [{ role: "user", content: "[Context summary from earlier turns]\n\nnew summary\n\nkept turn" }],
        summary: "new summary",
        firstKeptIndex: 2,
        tokensBefore: 800,
        tokensAfter: 200,
        chunks: 1,
      },
      "compact",
    );

    const lastEntry = session.entries().at(-1);
    expect(lastEntry?.type).toBe("compaction");
    if (lastEntry?.type === "compaction") {
      expect(lastEntry.firstKeptEntryId).toBeNull();
    }
    const resumed = buildSessionContext(session.entries()).messages;
    expect(resumed).toEqual([{ role: "user", content: "[Context summary from earlier turns]\n\nnew summary" }]);
  });

  test("flushUser preserves object identity so duplicate user prompts keep the earlier firstKeptEntryId on compaction", async () => {
    const session = await createSession({ cwd, model: "m-1", home });
    const entryId = new WeakMap<Message, string>();
    let n = 0;
    const provider: Provider = async function* () {
      yield { type: "done", message: { role: "assistant", content: `reply-${++n}` }, finishReason: "stop" };
    };
    const { runtime } = makeRuntime({ session, entryId, provider });
    const agent = createAgent({
      provider,
      tools: [],
      cwd,
      onMessage: runtime.onMessage,
      approve: async () => "yes",
      onEvent: () => {},
    });

    await agent.prompt("turn 0");
    await agent.prompt("continue"); // earlier duplicate (index 2)
    await agent.prompt("continue"); // newer duplicate (index 4)

    expect(entryId.has(agent.messages[2]!)).toBe(true);
    expect(entryId.has(agent.messages[4]!)).toBe(true);
    expect(entryId.get(agent.messages[2]!)).not.toBe(entryId.get(agent.messages[4]!));

    const firstKeptId = entryId.get(agent.messages[2]!)!;
    await runtime.commitCompaction(
      agent.messages,
      {
        messages: [
          { role: "user", content: "[Context summary from earlier turns]\n\nsum\n\ncontinue" },
          ...agent.messages.slice(3),
        ],
        summary: "sum",
        firstKeptIndex: 2,
        tokensBefore: 1000,
        tokensAfter: 300,
        chunks: 1,
      },
      "compact",
    );

    const lastEntry = session.entries().at(-1);
    expect(lastEntry?.type).toBe("compaction");
    if (lastEntry?.type === "compaction") expect(lastEntry.firstKeptEntryId).toBe(firstKeptId);

    const resumed = buildSessionContext(session.entries()).messages;
    expect(resumed).toEqual([
      { role: "user", content: "[Context summary from earlier turns]\n\nsum\n\ncontinue" },
      { role: "assistant", content: "reply-2" },
      { role: "user", content: "continue" },
      { role: "assistant", content: "reply-3" },
    ]);
  });

  test("commitCompaction falls back to appendTranscript with summary when firstKept has no lineage entryId and supports emit:false", async () => {
    const session = await createSession({ cwd, model: "m-1", home });
    await session.appendTranscript({
      messages: [
        { role: "user", content: "snap user" },
        { role: "assistant", content: "snap assistant" },
      ],
      tokensBefore: 400,
      tokensAfter: 100,
    });
    const { runtime, events } = makeRuntime({ session });
    const source: Message[] = [
      { role: "user", content: "old turn" },
      { role: "assistant", content: "old reply" },
      { role: "user", content: "cloned kept user" },
      { role: "assistant", content: "cloned kept reply" },
    ];
    await runtime.commitCompaction(
      source,
      {
        messages: [
          { role: "user", content: "[Context summary from earlier turns]\n\nclean summary\n\ncloned kept user" },
          { role: "assistant", content: "cloned kept reply" },
        ],
        summary: "clean summary",
        firstKeptIndex: 2,
        tokensBefore: 900,
        tokensAfter: 250,
        chunks: 1,
      },
      "compact",
      { emit: false, hasUnpersistedTrailingUser: false },
    );

    expect(events).toHaveLength(0);
    const lastEntry = session.entries().at(-1);
    expect(lastEntry?.type).toBe("transcript");
    if (lastEntry?.type === "transcript") {
      expect(lastEntry.summary).toBe("clean summary");
      expect(validateTranscript(lastEntry.messages).ok).toBe(true);
    }
    const resumed = buildSessionContext(session.entries());
    expect(resumed.latestSummary).toBe("clean summary");
    expect(resumed.messages).toEqual([
      { role: "user", content: "[Context summary from earlier turns]\n\nclean summary\n\ncloned kept user" },
      { role: "assistant", content: "cloned kept reply" },
    ]);
  });

  test("isReasoningRejectError recovers OpenRouter reasoning.summary replay blocks while skipping plain param errors", () => {
    const replayErrors = [
      "invalid reasoning_details block: unknown type reasoning.summary",
      "messages[1]: bad reasoning.summary signature",
      "unexpected item reasoning.summary",
    ];
    for (const body of replayErrors) {
      expect(isReasoningRejectError({ status: 400, body })).toBe(true);
      expect(isReasoningRejectError({ status: 422, body })).toBe(true);
    }
    const paramErrors = [
      "invalid reasoning.summary value",
      "unsupported reasoning.summary",
      JSON.stringify({ detail: [{ loc: ["body", "reasoning", "summary"], msg: "Input should be 'auto'" }] }),
    ];
    for (const body of paramErrors) {
      expect(isReasoningRejectError({ status: 400, body })).toBe(false);
      expect(isReasoningRejectError({ status: 422, body })).toBe(false);
    }
  });

  test("responses emits done-only text/reasoning when output_index is reused and deduplicates output_item.added", async () => {
    const base = serveSse(() =>
      sseResponse([
        event("response.reasoning_summary_text.delta", {
          type: "response.reasoning_summary_text.delta",
          output_index: 0,
          item_id: "rs_1",
          delta: "thought 1",
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "thought 1" }] },
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { id: "rs_2", type: "reasoning", summary: [{ type: "summary_text", text: "thought 2" }] },
        }),
        event("response.output_text.delta", {
          type: "response.output_text.delta",
          output_index: 0,
          item_id: "msg_1",
          delta: "first ",
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { id: "msg_1", type: "message", content: [{ type: "output_text", text: "first " }] },
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { id: "msg_2", type: "message", content: [{ type: "output_text", text: "second" }] },
        }),
        event("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          output_index: 2,
          item_id: "fc_1",
          delta: '{"a":1}',
        }),
        event("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 2,
          item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "alpha", arguments: "" },
        }),
        event("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 2,
          item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "alpha", arguments: '{"ignored":true}' },
        }),
        event("response.completed", { type: "response.completed", response: { status: "completed" } }),
      ]),
    );
    const { texts, reasonings, done } = await runStream("responses", `${base}/v1`, [{ role: "user", content: "hi" }]);
    expect(reasonings).toEqual(["thought 1", "thought 2"]);
    expect(texts).toEqual(["first ", "second"]);
    expect(done.message.content).toBe("first second");
    expect(done.message.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "alpha", arguments: '{"a":1}' } },
    ]);
    expect(done.finishReason).toBe("tool_calls");
  });

  test("chat-completions upgrades stop to tool_calls and cleans OpenRouter extraBody conflicts", async () => {
    const captured: any[] = [];
    const base = serveSse((_req, body) => {
      captured.push(body);
      if (captured.length === 1) {
        return sseResponse([
          data({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc_1",
                      type: "function",
                      function: { name: "read", arguments: '{"path":"a.ts"}' },
                    },
                  ],
                },
                finish_reason: "stop",
              },
            ],
          }),
          "data: [DONE]\n\n",
        ]);
      }
      return sseResponse([
        data({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]);
    });
    const r1 = await runStream("chat-completions", `${base}/v1`, [{ role: "user", content: "hi" }], {
      reasoningFormat: "openrouter",
      reasoningEffort: "high",
      extraBody: { reasoning: { enabled: false, max_tokens: 1024, exclude: true } },
    });
    await runStream("chat-completions", `${base}/v1`, [{ role: "user", content: "hi" }], {
      reasoningFormat: "openrouter",
      reasoningEffort: "none",
      extraBody: { reasoning_effort: "high", reasoning: { enabled: true } },
    });
    expect(r1.done.finishReason).toBe("tool_calls");
    expect(captured[0].reasoning).toEqual({ effort: "high", exclude: true });
    expect(captured[1].reasoning).toEqual({ effort: "none" });
    expect("reasoning_effort" in captured[1]).toBe(false);
  });

  test("gemini ignores FINISH_REASON_UNSPECIFIED and maps IMAGE_PROHIBITED_CONTENT/MODEL_ARMOR to content_filter", async () => {
    let n = 0;
    const base = serveSse(() => {
      const idx = n++;
      if (idx === 0) {
        return sseResponse([
          data({
            candidates: [{ content: { parts: [{ text: "part1 " }] }, finishReason: "FINISH_REASON_UNSPECIFIED" }],
          }),
          data({ candidates: [{ content: { parts: [{ text: "part2" }] }, finishReason: "STOP" }] }),
        ]);
      }
      const fr = idx === 1 ? "IMAGE_PROHIBITED_CONTENT" : "MODEL_ARMOR";
      return sseResponse([data({ candidates: [{ content: { parts: [] }, finishReason: fr }] })]);
    });
    const ok = await runStream("gemini", `${base}/v1beta`, [{ role: "user", content: "hi" }]);
    const r1 = await runStream("gemini", `${base}/v1beta`, [{ role: "user", content: "a" }]);
    const r2 = await runStream("gemini", `${base}/v1beta`, [{ role: "user", content: "b" }]);
    expect(ok.done.message.content).toBe("part1 part2");
    expect(ok.done.finishReason).toBe("stop");
    expect(r1.done.finishReason).toBe("content_filter");
    expect(r2.done.finishReason).toBe("content_filter");
  });

  test("MCP stdio rejects leading-zero string id '01' and HTTP SSE fails fast on id:null JSON-RPC error", async () => {
    const script = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "01", result: { wrong: "leading-zero" } }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "exact_id" }] } }) + "\\n");',
      "  }",
      "});",
    ].join("\n");
    const stdioConn = await connectMcpServer(
      "stdio_lead0",
      { command: process.execPath, args: ["-e", script] },
      { cwd, timeoutMs: 3_000 },
    );
    try {
      expect(stdioConn.rawTools.map((t) => t.name)).toEqual(["exact_id"]);
    } finally {
      await stdioConn.close();
    }

    const sseBase = serveSse(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `data: ${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n\n`,
            ),
          );
          // Intentionally leave the stream open to verify fail-fast without waiting for timeout.
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    });
    const started = Date.now();
    await expect(
      connectMcpServer("sse_null_err", { url: sseBase, allowInsecureLoopback: true }, { cwd, timeoutMs: 5_000 }),
    ).rejects.toThrow(/Parse error/);
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  test("isReasoningRejectError handles JSON invalid_request_error envelopes, Gemini snake_case, and Responses reasoning.encrypted_content", () => {
    const paramErrors = [
      JSON.stringify({
        error: { type: "invalid_request_error", message: "Unsupported parameter: 'reasoning.summary'" },
      }),
      JSON.stringify({
        error: { type: "invalid_request_error", message: "Unknown field: reasoning.encrypted_content" },
      }),
      "Unsupported parameter: reasoning.encrypted_content",
      "Unknown field thinking_config",
      "Invalid include_thoughts value",
      "Unsupported parameter includeThoughts",
    ];
    for (const body of paramErrors) {
      expect(isReasoningRejectError({ status: 400, body })).toBe(false);
      expect(isReasoningRejectError({ status: 422, body })).toBe(false);
    }

    const replayErrors = [
      "input[1]: invalid reasoning.encrypted_content",
      "messages[1]: cannot decrypt reasoning.encrypted_content",
      "invalid encrypted_content in input",
      JSON.stringify({ error: { type: "reasoning.summary", message: "invalid replay block" } }),
      "invalid reasoning_details block: unknown type reasoning.summary",
      "bad block type reasoning.summary",
    ];
    for (const body of replayErrors) {
      expect(isReasoningRejectError({ status: 400, body })).toBe(true);
      expect(isReasoningRejectError({ status: 422, body })).toBe(true);
    }
  });

  test("runtime entryIdFor rejects WeakMap direct ids predating transcript floor even when newer user has same text", async () => {
    const session = await createSession({ cwd, model: "m-1", home });
    const oldUserMsg: Message = { role: "user", content: "continue" };
    const oldAssistantMsg: Message = { role: "assistant", content: "old reply" };
    const eOldUser = await session.appendMessage(oldUserMsg);
    const eOldAssistant = await session.appendMessage(oldAssistantMsg);
    const entryId = new WeakMap<Message, string>();
    entryId.set(oldUserMsg, eOldUser.id);
    entryId.set(oldAssistantMsg, eOldAssistant.id);

    await session.appendTranscript({
      messages: [oldUserMsg, oldAssistantMsg],
      tokensBefore: 500,
      tokensAfter: 120,
    });
    const newerSameUser: Message = { role: "user", content: "continue" };
    await session.appendMessage(newerSameUser);

    const { runtime } = makeRuntime({ session, entryId });
    expect(runtime.entryIdFor(oldUserMsg)).toBeNull();
    expect(runtime.entryIdFor(oldAssistantMsg)).toBeNull();

    await runtime.commitCompaction(
      [oldUserMsg, oldAssistantMsg, newerSameUser],
      {
        messages: [
          { role: "user", content: "[Context summary from earlier turns]\n\nsum\n\ncontinue" },
          oldAssistantMsg,
        ],
        summary: "sum",
        firstKeptIndex: 0,
        tokensBefore: 600,
        tokensAfter: 150,
        chunks: 1,
      },
      "compact",
      { hasUnpersistedTrailingUser: false },
    );

    const lastEntry = session.entries().at(-1);
    expect(lastEntry?.type).toBe("transcript");
    if (lastEntry?.type === "transcript") {
      expect(lastEntry.summary).toBe("sum");
    }
  });

  test("responses normalizes whitespace-only arguments, consumes anonymous/index-only deltas once, and binds late item_id in slotFor", async () => {
    const captured: any[] = [];
    let reqIdx = 0;
    const base = serveSse((_req, body) => {
      captured.push(body);
      const n = reqIdx++;
      if (n === 0) {
        return sseResponse([
          event("response.output_text.delta", { type: "response.output_text.delta", delta: "first " }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_1", type: "message", content: [{ type: "output_text", text: "first " }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 1,
            item: { id: "msg_2", type: "message", content: [{ type: "output_text", text: "second" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      if (n === 1) {
        return sseResponse([
          event("response.output_text.delta", { type: "response.output_text.delta", delta: "a " }),
          event("response.output_text.delta", { type: "response.output_text.delta", delta: "b" }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_empty", type: "message", content: [] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_a", type: "message", content: [{ type: "output_text", text: "a " }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 1,
            item: { id: "msg_b", type: "message", content: [{ type: "output_text", text: "b" }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 2,
            item: { id: "msg_c", type: "message", content: [{ type: "output_text", text: " c" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      if (n === 2) {
        return sseResponse([
          event("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, delta: "idx1 " }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_idx1", type: "message", content: [{ type: "output_text", text: "idx1 " }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_idx2", type: "message", content: [{ type: "output_text", text: "idx2" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      return sseResponse([
        event("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "function_call", call_id: "call_1", name: "first", arguments: "" },
        }),
        event("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: "fc_1",
          delta: '{"k":',
        }),
        event("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: "fc_2", type: "function_call", call_id: "call_2", name: "second", arguments: "" },
        }),
        event("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: "fc_1",
          delta: "1}",
        }),
        event("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: "fc_2",
          delta: '{"k":2}',
        }),
        event("response.completed", { type: "response.completed", response: { status: "completed" } }),
      ]);
    });

    const history: Message[] = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_ws", type: "function", function: { name: "ping", arguments: "   " } }],
      },
      { role: "tool", tool_call_id: "call_ws", content: "pong" },
    ];
    const r0 = await runStream("responses", `${base}/v1`, history);
    const fnCall = captured[0].input.find((item: any) => item.type === "function_call");
    expect(fnCall.arguments).toBe("{}");
    expect(r0.texts).toEqual(["first ", "second"]);
    expect(r0.done.message.content).toBe("first second");

    const r1 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "two anon" }]);
    expect(r1.texts).toEqual(["a ", "b", " c"]);
    expect(r1.done.message.content).toBe("a b c");

    const r2 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "idx reuse" }]);
    expect(r2.texts).toEqual(["idx1 ", "idx2"]);
    expect(r2.done.message.content).toBe("idx1 idx2");

    const r3 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "late id" }]);
    expect(r3.done.message.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "first", arguments: '{"k":1}' } },
      { id: "call_2", type: "function", function: { name: "second", arguments: '{"k":2}' } },
    ]);
  });

  test("MCP HTTP JSON handles batch id:null error and rejects mismatched id error; stdio fails fast on id:null error and defers it in batches", async () => {
    const httpBatchBase = serveSse(() =>
      Response.json([{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }]),
    );
    await expect(
      connectMcpServer(
        "http_batch_null",
        { url: httpBatchBase, allowInsecureLoopback: true },
        { cwd, timeoutMs: 3_000 },
      ),
    ).rejects.toThrow(/Parse error/);

    const httpMismatchBase = serveSse(() =>
      Response.json({ jsonrpc: "2.0", id: 999, error: { code: -32000, message: "Other request error" } }),
    );
    await expect(
      connectMcpServer(
        "http_mismatch",
        { url: httpMismatchBase, allowInsecureLoopback: true },
        { cwd, timeoutMs: 3_000 },
      ),
    ).rejects.toThrow(/mismatched id/);

    const stdioNullErrScript = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Stdio parse error" } }) + "\\n");',
      "  }",
      "});",
    ].join("\n");
    const started = Date.now();
    await expect(
      connectMcpServer(
        "stdio_null_err",
        { command: process.execPath, args: ["-e", stdioNullErrScript] },
        { cwd, timeoutMs: 5_000 },
      ),
    ).rejects.toThrow(/Stdio parse error/);
    expect(Date.now() - started).toBeLessThan(1_500);

    const stdioBatchScript = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      "    process.stdout.write(JSON.stringify([",
      '      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Ignored batch noise" } },',
      '      { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } },',
      '    ]) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "batch_ok" }] } }) + "\\n");',
      "  }",
      "});",
    ].join("\n");
    const stdioBatchConn = await connectMcpServer(
      "stdio_batch_ok",
      { command: process.execPath, args: ["-e", stdioBatchScript] },
      { cwd, timeoutMs: 3_000 },
    );
    try {
      expect(stdioBatchConn.rawTools.map((t) => t.name)).toEqual(["batch_ok"]);
    } finally {
      await stdioBatchConn.close();
    }

    const stdioConcurrentScript = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      "const pending = [];",
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo" }] } }) + "\\n");',
      '  } else if (msg.method === "tools/call") {',
      "    pending.push(msg);",
      "    if (pending.length === 2) {",
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Ambiguous error" } }) + "\\n");',
      "      for (const p of pending) {",
      '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: p.id, result: { content: [{ type: "text", text: "ok:" + p.params.name }] } }) + "\\n");',
      "      }",
      "    }",
      "  }",
      "});",
    ].join("\n");
    const stdioConcurrentConn = await connectMcpServer(
      "stdio_concurrent",
      { command: process.execPath, args: ["-e", stdioConcurrentScript] },
      { cwd, timeoutMs: 3_000 },
    );
    try {
      const tool = stdioConcurrentConn.tools[0]!;
      const [r1, r2] = await Promise.all([
        tool.run({}, { cwd, signal: new AbortController().signal }),
        tool.run({}, { cwd, signal: new AbortController().signal }),
      ]);
      expect(r1).toBe("ok:echo");
      expect(r2).toBe("ok:echo");
    } finally {
      await stdioConcurrentConn.close();
    }
  });

  test("chat-completions strips extraBody.reasoning_effort for openrouter at active levels but preserves it at default", async () => {
    const captured: any[] = [];
    const base = serveSse((_req, body) => {
      captured.push(body);
      return sseResponse([
        data({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]);
    });
    await runStream("chat-completions", `${base}/v1`, [{ role: "user", content: "hi" }], {
      reasoningFormat: "openrouter",
      reasoningEffort: "high",
      extraBody: { reasoning_effort: "low", reasoning: { exclude: true } },
    });
    await runStream("chat-completions", `${base}/v1`, [{ role: "user", content: "hi" }], {
      reasoningFormat: "openrouter",
      reasoningEffort: "default",
      extraBody: { reasoning_effort: "low" },
    });
    expect(captured[0].reasoning).toEqual({ effort: "high", exclude: true });
    expect("reasoning_effort" in captured[0]).toBe(false);
    expect(captured[1].reasoning_effort).toBe("low");
  });

  test("MCP treats method:null as a response on stdio, HTTP JSON, and HTTP SSE, and skips stdio batch id:null error with multiple pending", async () => {
    const httpJsonNullMethod = serveSse((_req, body) => {
      if (body.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          method: null,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        method: null,
        result: { tools: [{ name: "json_ok" }] },
      });
    });
    const httpJsonConn = await connectMcpServer(
      "http_json_null_method",
      { url: httpJsonNullMethod, allowInsecureLoopback: true },
      { cwd, timeoutMs: 2_000 },
    );
    try {
      expect(httpJsonConn.rawTools.map((t) => t.name)).toEqual(["json_ok"]);
    } finally {
      await httpJsonConn.close();
    }

    const httpSseNullMethod = serveSse((_req, body) => {
      if (body.method === "initialize") {
        return sseResponse([
          data({
            jsonrpc: "2.0",
            id: body.id,
            method: null,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          }),
        ]);
      }
      return sseResponse([
        data({
          jsonrpc: "2.0",
          id: body.id,
          method: null,
          result: { tools: [{ name: "sse_ok" }] },
        }),
      ]);
    });
    const httpSseConn = await connectMcpServer(
      "http_sse_null_method",
      { url: httpSseNullMethod, allowInsecureLoopback: true },
      { cwd, timeoutMs: 2_000 },
    );
    try {
      expect(httpSseConn.rawTools.map((t) => t.name)).toEqual(["sse_ok"]);
    } finally {
      await httpSseConn.close();
    }

    const stdioScript = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      "const pending = [];",
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, method: null, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, method: null, result: { tools: [{ name: "echo" }] } }) + "\\n");',
      '  } else if (msg.method === "tools/call") {',
      "    pending.push(msg);",
      "    if (pending.length === 2) {",
      "      const [first, second] = pending;",
      "      process.stdout.write(JSON.stringify([",
      '        { jsonrpc: "2.0", id: first.id, method: null, result: { content: [{ type: "text", text: "first-ok" }] } },',
      '        { jsonrpc: "2.0", id: null, method: null, error: { code: -32700, message: "Batch parse error" } },',
      '      ]) + "\\n");',
      "      setTimeout(() => {",
      '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: second.id, result: { content: [{ type: "text", text: "second-ok" }] } }) + "\\n");',
      "      }, 20);",
      "    }",
      "  }",
      "});",
    ].join("\n");
    const stdioConn = await connectMcpServer(
      "stdio_null_method_batch",
      { command: process.execPath, args: ["-e", stdioScript] },
      { cwd, timeoutMs: 2_000 },
    );
    try {
      const tool = stdioConn.tools[0]!;
      const [r1, r2] = await Promise.all([
        tool.run({}, { cwd, signal: new AbortController().signal }),
        tool.run({}, { cwd, signal: new AbortController().signal }),
      ]);
      expect(r1).toBe("first-ok");
      expect(r2).toBe("second-ok");
    } finally {
      await stdioConn.close();
    }
  });

  test("responses strips encrypted_content include at effort none, fixes delta tracker edge cases, and links out-of-order call_id", async () => {
    const captured: any[] = [];
    let reqIdx = 0;
    const base = serveSse((_req, body) => {
      captured.push(body);
      const n = reqIdx++;
      if (n === 0 || n === 1) {
        return sseResponse([
          event("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: "msg_1",
            delta: "ok",
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_1", type: "message", content: [{ type: "output_text", text: "ok" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      if (n === 2) {
        // Keyed delta + keyed done at output_index 0 clears idxAny so an ID-less done-only item at index 0 is emitted.
        return sseResponse([
          event("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: "msg_k",
            delta: "first ",
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_k", type: "message", content: [{ type: "output_text", text: "first " }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: "second" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      if (n === 3) {
        // Anonymous delta "anon" followed by unrelated done-only "other", then matching done "anon".
        return sseResponse([
          event("response.output_text.delta", { type: "response.output_text.delta", delta: "anon" }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_other", type: "message", content: [{ type: "output_text", text: "other" }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 1,
            item: { id: "msg_anon", type: "message", content: [{ type: "output_text", text: "anon" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      if (n === 4) {
        // Multi-part reasoning summary after anonymous deltas without duplicating Part 3.
        return sseResponse([
          event("response.reasoning_summary_text.delta", {
            type: "response.reasoning_summary_text.delta",
            delta: "Part 1",
          }),
          event("response.reasoning_summary_text.delta", {
            type: "response.reasoning_summary_text.delta",
            delta: "Part 2",
          }),
          event("response.reasoning_summary_text.delta", {
            type: "response.reasoning_summary_text.delta",
            delta: "Part 3",
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: {
              id: "rs_1",
              type: "reasoning",
              summary: [
                { type: "summary_text", text: "Part 1" },
                { type: "summary_text", text: "Part 2" },
              ],
            },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 1,
            item: {
              id: "rs_2",
              type: "reasoning",
              summary: [{ type: "summary_text", text: "Part 3" }],
            },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      // Out-of-order arguments.delta using call_id as item_id before added/done, plus a second call reusing output_index 0.
      return sseResponse([
        event("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: "call_1",
          delta: '{"a":',
        }),
        event("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "first", arguments: "" },
        }),
        event("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: "fc_1",
          delta: "1}",
        }),
        event("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: "fc_2", type: "function_call", call_id: "call_2", name: "second", arguments: '{"b":2}' },
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "first", arguments: "" },
        }),
        event("response.completed", { type: "response.completed", response: { status: "completed" } }),
      ]);
    });

    await runStream("responses", `${base}/v1`, [{ role: "user", content: "hi" }], {
      reasoningEffort: "none",
      extraBody: { include: ["reasoning.encrypted_content"] },
    });
    expect("include" in captured[0]).toBe(false);

    await runStream("responses", `${base}/v1`, [{ role: "user", content: "hi" }], {
      reasoningEffort: "none",
      extraBody: { include: ["reasoning.encrypted_content", "file_search_call.results"] },
    });
    expect(captured[1].include).toEqual(["file_search_call.results"]);

    const r2 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "reuse idx" }]);
    expect(r2.texts).toEqual(["first ", "second"]);
    expect(r2.done.message.content).toBe("first second");

    const r3 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "anon mismatch" }]);
    expect(r3.texts).toEqual(["anon", "other"]);
    expect(r3.done.message.content).toBe("anonother");

    const r4 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "multipart summary" }]);
    expect(r4.reasonings).toEqual(["Part 1", "Part 2", "Part 3"]);

    const r5 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "ooo call_id" }]);
    expect(r5.done.message.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "first", arguments: '{"a":1}' } },
      { id: "call_2", type: "function", function: { name: "second", arguments: '{"b":2}' } },
    ]);
  });

  test("runtime entryIdFor guards summary messages and falls back safely on duplicate user; commitCompaction preserves merged persisted tail user", async () => {
    // 1. Summary header matching + duplicate user fallback
    const s1 = await createSession({ cwd, model: "m-1", home });
    await s1.appendMessage({ role: "user", content: "ok" });
    const eMid = await s1.appendMessage({ role: "assistant", content: "mid reply" });
    await s1.appendMessage({ role: "user", content: "continue" });
    await s1.appendMessage({ role: "assistant", content: "mid reply 2" });
    const eUnique = await s1.appendMessage({ role: "user", content: "unique" });
    await s1.appendMessage({ role: "user", content: "continue" });
    const prevSummary = "Earlier summary\n\nok";
    const { runtime: rt1 } = makeRuntime({ session: s1, previousSummary: prevSummary });

    expect(rt1.entryIdFor({ role: "user", content: formatCompactionMessage(prevSummary) })).toBeNull();
    expect(rt1.entryIdFor({ role: "user", content: `${SUMMARY_HEADER}\n\nUnknown summary\n\nunique` })).toBeNull();
    expect(rt1.entryIdFor({ role: "user", content: `${formatCompactionMessage(prevSummary)}\n\nunique` })).toBe(
      eUnique.id,
    );
    expect(rt1.entryIdFor({ role: "user", content: `${formatCompactionMessage(prevSummary)}\n\ncontinue` })).toBeNull();

    // Ambiguous duplicate "continue" in commitCompaction falls back to appendTranscript and preserves intermediate turns.
    await rt1.commitCompaction(
      [
        { role: "user", content: "ok" },
        { role: "assistant", content: "mid reply" },
        { role: "user", content: "continue" },
        { role: "assistant", content: "mid reply 2" },
        { role: "user", content: "continue" },
      ],
      {
        messages: [
          { role: "user", content: "[Context summary from earlier turns]\n\nsum\n\ncontinue" },
          { role: "assistant", content: "mid reply 2" },
          { role: "user", content: "continue" },
        ],
        summary: "sum",
        firstKeptIndex: 2,
        tokensBefore: 1000,
        tokensAfter: 300,
        chunks: 1,
      },
      "compact",
      { hasUnpersistedTrailingUser: false },
    );
    expect(eMid.id).toBeTruthy();
    expect(s1.entries().at(-1)?.type).toBe("transcript");
    const r1 = buildSessionContext(s1.entries());
    expect(r1.messages).toEqual([
      { role: "user", content: "[Context summary from earlier turns]\n\nsum\n\ncontinue" },
      { role: "assistant", content: "mid reply 2" },
      { role: "user", content: "continue" },
    ]);

    // 2. Bug 4b: persisted trailing message user merged with unpersisted prompt
    const s2 = await createSession({ cwd, model: "m-1", home });
    const eFirst = await s2.appendMessage({ role: "user", content: "old turn" });
    await s2.appendMessage({ role: "assistant", content: "old reply" });
    const eTail = await s2.appendMessage({ role: "user", content: "u_old" });
    const entryId2 = new WeakMap<Message, string>();
    const firstMsg: Message = { role: "user", content: "old turn" };
    const replyMsg: Message = { role: "assistant", content: "old reply" };
    entryId2.set(firstMsg, eFirst.id);
    const mergedMsg: Message = { role: "user", content: "u_old\n\nu_new" };
    const { runtime: rt2 } = makeRuntime({ session: s2, entryId: entryId2 });

    await rt2.commitCompaction(
      [firstMsg, replyMsg, mergedMsg],
      {
        messages: [{ role: "user", content: "[Context summary from earlier turns]\n\nsum2\n\nu_old\n\nu_new" }],
        summary: "sum2",
        firstKeptIndex: 2,
        tokensBefore: 900,
        tokensAfter: 200,
        chunks: 1,
      },
      "compact",
    );
    const last2 = s2.entries().at(-1);
    expect(last2?.type).toBe("compaction");
    if (last2?.type === "compaction") expect(last2.firstKeptEntryId).toBe(eTail.id);
    await s2.appendMessage({ role: "user", content: "u_new" });
    const resumed2 = buildSessionContext(s2.entries()).messages;
    expect(resumed2).toEqual([
      { role: "user", content: "[Context summary from earlier turns]\n\nsum2\n\nu_old\n\nu_new" },
    ]);

    // 3. Bug 4b: persisted trailing transcript-snapshot user merged with unpersisted prompt
    const s3 = await createSession({ cwd, model: "m-1", home });
    await s3.appendTranscript({
      messages: [
        { role: "user", content: "snap old" },
        { role: "assistant", content: "snap reply" },
        { role: "user", content: "u_snap" },
      ],
      tokensBefore: 500,
      tokensAfter: 200,
    });
    const { runtime: rt3 } = makeRuntime({ session: s3 });
    await rt3.commitCompaction(
      [
        { role: "user", content: "snap old" },
        { role: "assistant", content: "snap reply" },
        { role: "user", content: "u_snap\n\nu_new" },
      ],
      {
        messages: [{ role: "user", content: "[Context summary from earlier turns]\n\nsum3\n\nu_snap\n\nu_new" }],
        summary: "sum3",
        firstKeptIndex: 2,
        tokensBefore: 900,
        tokensAfter: 200,
        chunks: 1,
      },
      "compact",
    );
    const last3 = s3.entries().at(-1);
    expect(last3?.type).toBe("transcript");
    if (last3?.type === "transcript") {
      expect(last3.messages).toEqual([
        { role: "user", content: "[Context summary from earlier turns]\n\nsum3\n\nu_snap" },
      ]);
      expect(last3.summary).toBe("sum3");
    }
    await s3.appendMessage({ role: "user", content: "u_new" });
    const resumed3 = buildSessionContext(s3.entries()).messages;
    expect(resumed3).toEqual([
      { role: "user", content: "[Context summary from earlier turns]\n\nsum3\n\nu_snap\n\nu_new" },
    ]);
  });

  test("reasoning classifier excludes top-level reasoning/thinking param errors and openrouter skips unknown field reasoning retry", async () => {
    const paramErrors = [
      "Unknown parameter: 'reasoning'.",
      "Unrecognized request argument supplied: thinking",
      "Additional properties are not allowed ('reasoning' was unexpected)",
      "Additional properties are not allowed ('thinking' was unexpected)",
      "unknown field thinking",
      "Parameter 'reasoning' is not supported",
    ];
    for (const body of paramErrors) {
      expect(isReasoningRejectError({ status: 400, body })).toBe(false);
      expect(isReasoningRejectError({ status: 422, body })).toBe(false);
    }
    expect(isReasoningRejectError({ status: 400, body: "Unknown parameter: 'messages[1].reasoning'." })).toBe(true);
    expect(isReasoningRejectError({ status: 400, body: "Unknown parameter: 'reasoning_content'." })).toBe(true);

    let openRouterCalls = 0;
    const base = serveSse(() => {
      openRouterCalls++;
      return new Response(JSON.stringify({ error: "unknown field reasoning." }), { status: 400 });
    });
    const history: Message[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "prev", reasoning: "hmm" },
      { role: "user", content: "next" },
    ];
    await expect(
      runStream("chat-completions", `${base}/v1`, history, {
        reasoningFormat: "openrouter",
        reasoningEffort: "high",
      }),
    ).rejects.toThrow(/HTTP 400/);
    expect(openRouterCalls).toBe(1);
  });

  test("runtime handles contiguous persisted tail users, transcript+user tail, exact transcript tail, and blocks non-summary endsWith", async () => {
    // 1. Consecutive persisted message user entries (u1, u2) merged with unpersisted u3
    const s1 = await createSession({ cwd, model: "m-1", home });
    const e0 = await s1.appendMessage({ role: "user", content: "initial" });
    await s1.appendMessage({ role: "assistant", content: "reply" });
    const e1 = await s1.appendMessage({ role: "user", content: "u1" });
    await s1.appendMessage({ role: "user", content: "u2" });
    const entryId1 = new WeakMap<Message, string>();
    const m0: Message = { role: "user", content: "initial" };
    entryId1.set(m0, e0.id);
    const { runtime: rt1 } = makeRuntime({ session: s1, entryId: entryId1 });
    await rt1.commitCompaction(
      [m0, { role: "assistant", content: "reply" }, { role: "user", content: "u1\n\nu2\n\nu3" }],
      {
        messages: [{ role: "user", content: `${formatCompactionMessage("s1")}\n\nu1\n\nu2\n\nu3` }],
        summary: "s1",
        firstKeptIndex: 2,
        tokensBefore: 1000,
        tokensAfter: 200,
        chunks: 1,
      },
      "compact",
    );
    const last1 = s1.entries().at(-1);
    expect(last1?.type).toBe("compaction");
    if (last1?.type === "compaction") expect(last1.firstKeptEntryId).toBe(e1.id);
    await s1.appendMessage({ role: "user", content: "u3" });
    expect(buildSessionContext(s1.entries()).messages).toEqual([
      { role: "user", content: `${formatCompactionMessage("s1")}\n\nu1\n\nu2\n\nu3` },
    ]);

    // 2. Transcript ending in user("u_snap") + persisted message user("u_extra") merged with unpersisted u_new
    const s2 = await createSession({ cwd, model: "m-1", home });
    await s2.appendTranscript({
      messages: [
        { role: "user", content: "old" },
        { role: "assistant", content: "old reply" },
        { role: "user", content: "u_snap" },
      ],
      tokensBefore: 500,
      tokensAfter: 200,
    });
    await s2.appendMessage({ role: "user", content: "u_extra" });
    const { runtime: rt2 } = makeRuntime({ session: s2 });
    await rt2.commitCompaction(
      [
        { role: "user", content: "old" },
        { role: "assistant", content: "old reply" },
        { role: "user", content: "u_snap\n\nu_extra\n\nu_new" },
      ],
      {
        messages: [{ role: "user", content: `${formatCompactionMessage("s2")}\n\nu_snap\n\nu_extra\n\nu_new` }],
        summary: "s2",
        firstKeptIndex: 2,
        tokensBefore: 900,
        tokensAfter: 200,
        chunks: 1,
      },
      "compact",
    );
    const last2 = s2.entries().at(-1);
    expect(last2?.type).toBe("transcript");
    if (last2?.type === "transcript") {
      expect(last2.messages).toEqual([
        { role: "user", content: `${formatCompactionMessage("s2")}\n\nu_snap\n\nu_extra` },
      ]);
      expect(last2.summary).toBe("s2");
    }
    await s2.appendMessage({ role: "user", content: "u_new" });
    expect(buildSessionContext(s2.entries()).messages).toEqual([
      { role: "user", content: `${formatCompactionMessage("s2")}\n\nu_snap\n\nu_extra\n\nu_new` },
    ]);

    // 3. Exact-match persisted tail from transcript ending in user("u_snap") (no unpersisted suffix)
    const s3 = await createSession({ cwd, model: "m-1", home });
    await s3.appendTranscript({
      messages: [
        { role: "user", content: "old" },
        { role: "assistant", content: "old reply" },
        { role: "user", content: "u_snap" },
      ],
      tokensBefore: 500,
      tokensAfter: 200,
    });
    const { runtime: rt3 } = makeRuntime({ session: s3 });
    await rt3.commitCompaction(
      [
        { role: "user", content: "old" },
        { role: "assistant", content: "old reply" },
        { role: "user", content: "u_snap" },
      ],
      {
        messages: [{ role: "user", content: `${formatCompactionMessage("s3")}\n\nu_snap` }],
        summary: "s3",
        firstKeptIndex: 2,
        tokensBefore: 900,
        tokensAfter: 200,
        chunks: 1,
      },
      "compact",
    );
    const last3 = s3.entries().at(-1);
    expect(last3?.type).toBe("transcript");
    if (last3?.type === "transcript") {
      expect(last3.messages).toEqual([{ role: "user", content: `${formatCompactionMessage("s3")}\n\nu_snap` }]);
    }
    expect(buildSessionContext(s3.entries()).messages).toEqual([
      { role: "user", content: `${formatCompactionMessage("s3")}\n\nu_snap` },
    ]);

    // 4. Multi-paragraph user message ending in "\n\nok" does not false-match turn 1 user("ok")
    const s4 = await createSession({ cwd, model: "m-1", home });
    await s4.appendMessage({ role: "user", content: "ok" });
    await s4.appendMessage({ role: "assistant", content: "hi" });
    const { runtime: rt4 } = makeRuntime({ session: s4 });
    expect(rt4.entryIdFor({ role: "user", content: "Fix bug\n\nok" })).toBeNull();
  });

  test("sentReasoningParams tags HTTP errors across all protocols and tightens input replay cues", async () => {
    const history: Message[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "prev", reasoning: "hmm" },
      { role: "user", content: "next" },
    ];

    // End-to-end: OpenRouter effort high + HTTP 400 "unknown field reasoning." -> 1 call total, no strip+retry
    let orCalls = 0;
    const orBase = serveSse(() => {
      orCalls++;
      return new Response(JSON.stringify({ error: "unknown field reasoning." }), { status: 400 });
    });
    const orProvider = createProvider({
      baseUrl: `${orBase}/v1`,
      apiKey: "k",
      model: "m",
      protocol: "chat-completions",
      reasoningFormat: "openrouter",
      reasoningEffort: "high",
      maxRetries: 0,
    });
    const { runtime } = makeRuntime({ provider: orProvider });
    let caughtOr: unknown;
    try {
      for await (const _ of orProvider(history, [], new AbortController().signal)) {
      }
    } catch (e) {
      caughtOr = e;
    }
    expect(orCalls).toBe(1);
    expect(isReasoningRejectError(caughtOr)).toBe(false);
    const recovery = await runtime.onModelError(caughtOr, history, new AbortController().signal, {
      overflowRetried: false,
      reasoningRetried: false,
    });
    expect(recovery).toEqual({ action: "fail" });

    // Cross-protocol sentReasoningParams tagging via openSse
    const protocolCases: Array<{
      protocol: "chat-completions" | "responses" | "anthropic" | "gemini";
      body: string;
      extra?: { reasoningFormat?: "openrouter"; reasoningEffort: "high" };
      expectParam: string;
    }> = [
      {
        protocol: "chat-completions",
        body: "reasoning is disabled for this model",
        extra: { reasoningFormat: "openrouter", reasoningEffort: "high" },
        expectParam: "reasoning",
      },
      {
        protocol: "responses",
        body: "reasoning.encrypted_content cannot be used here",
        extra: { reasoningEffort: "high" },
        expectParam: "reasoning.encrypted_content",
      },
      {
        protocol: "anthropic",
        body: "output_config is not supported",
        extra: { reasoningEffort: "high" },
        expectParam: "output_config",
      },
      {
        protocol: "gemini",
        body: "thinkingConfig is not supported",
        extra: { reasoningEffort: "high" },
        expectParam: "thinkingConfig",
      },
    ];
    for (const tc of protocolCases) {
      const srv = serveSse(() => new Response(JSON.stringify({ error: tc.body }), { status: 400 }));
      let err: any;
      try {
        await runStream(tc.protocol, `${srv}/v1`, [{ role: "user", content: "hi" }], tc.extra);
      } catch (e) {
        err = e;
      }
      expect(err?.sentReasoningParams).toContain(tc.expectParam);
      expect(isReasoningRejectError(err)).toBe(false);
    }

    // Tightened input cues & Python Pydantic repr
    const nonReplayErrors = [
      "Invalid input: unknown parameter 'reasoning'",
      "Invalid input: unsupported field 'thinking'",
      "Invalid input: reasoning.encrypted_content is not supported",
      "[{'type': 'extra_forbidden', 'loc': ('body', 'reasoning'), 'msg': 'Extra inputs are not permitted', 'input': {'effort': 'high'}}]",
    ];
    for (const body of nonReplayErrors) {
      expect(isReasoningRejectError({ status: 400, body })).toBe(false);
      expect(isReasoningRejectError({ status: 422, body })).toBe(false);
    }

    // Genuine replay errors still trigger recovery even when sentReasoningParams are present
    const replayErrors = [
      "input[1]: invalid reasoning.encrypted_content",
      "invalid encrypted_content in input",
      "invalid thought_signature in messages[1]",
      "invalid reasoning_details block",
    ];
    for (const body of replayErrors) {
      expect(
        isReasoningRejectError({
          status: 400,
          body,
          sentReasoningParams: ["reasoning", "thinking", "reasoning.encrypted_content"],
        }),
      ).toBe(true);
    }
  });

  test("responses delta tracker handles interleaved shared output_index, CRLF anonymous separators, and multi-part message done", async () => {
    let reqIdx = 0;
    const base = serveSse(() => {
      const n = reqIdx++;
      if (n === 0) {
        // Keyed msg_1 + ID-less delta at output_index 0; msg_1 done must not erase ID-less entry.
        return sseResponse([
          event("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: "msg_1",
            delta: "first ",
          }),
          event("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, delta: "second" }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_1", type: "message", content: [{ type: "output_text", text: "first " }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: "second" }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: " third" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      if (n === 1) {
        // Two keyed items sharing output_index 0 where the second completes without item.id.
        return sseResponse([
          event("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: "msg_a",
            delta: "A",
          }),
          event("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: "msg_b",
            delta: "B",
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_a", type: "message", content: [{ type: "output_text", text: "A" }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: "B" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      // Anonymous deltas with CRLF separators across reasoning summary items and multi-part message items.
      return sseResponse([
        event("response.reasoning_summary_text.delta", {
          type: "response.reasoning_summary_text.delta",
          delta: "\r\nPart 1\r\nPart 2\r\n",
        }),
        event("response.reasoning_summary_text.delta", {
          type: "response.reasoning_summary_text.delta",
          delta: "Part 3",
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            id: "rs_1",
            type: "reasoning",
            summary: [
              { type: "summary_text", text: "Part 1" },
              { type: "summary_text", text: "Part 2" },
            ],
          },
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 1,
          item: {
            id: "rs_2",
            type: "reasoning",
            summary: [{ type: "summary_text", text: "Part 3" }],
          },
        }),
        event("response.output_text.delta", { type: "response.output_text.delta", delta: "Hello\r\nWorld" }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 2,
          item: {
            id: "msg_mp",
            type: "message",
            content: [
              { type: "output_text", text: "Hello" },
              { type: "output_text", text: "World" },
            ],
          },
        }),
        event("response.completed", { type: "response.completed", response: { status: "completed" } }),
      ]);
    });

    const r0 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "interleaved" }]);
    expect(r0.texts).toEqual(["first ", "second", " third"]);
    expect(r0.done.message.content).toBe("first second third");

    const r1 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "two keyed" }]);
    expect(r1.texts).toEqual(["A", "B"]);
    expect(r1.done.message.content).toBe("AB");

    const r2 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "crlf multipart" }]);
    expect(r2.reasonings).toEqual(["\r\nPart 1\r\nPart 2\r\n", "Part 3"]);
    expect(r2.texts).toEqual(["Hello\r\nWorld"]);
    expect(r2.done.message.content).toBe("Hello\r\nWorld");
  });

  test("MCP accepts method:empty-string responses on stdio, HTTP JSON, and HTTP SSE", async () => {
    const httpJsonEmptyMethod = serveSse((_req, body) => {
      if (body.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          method: "",
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        method: "",
        result: { tools: [{ name: "json_empty_method_ok" }] },
      });
    });
    const httpJsonConn = await connectMcpServer(
      "http_json_empty_method",
      { url: httpJsonEmptyMethod, allowInsecureLoopback: true },
      { cwd, timeoutMs: 2_000 },
    );
    try {
      expect(httpJsonConn.rawTools.map((t) => t.name)).toEqual(["json_empty_method_ok"]);
    } finally {
      await httpJsonConn.close();
    }

    const httpSseEmptyMethod = serveSse((_req, body) => {
      if (body.method === "initialize") {
        return sseResponse([
          data({
            jsonrpc: "2.0",
            id: body.id,
            method: "",
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          }),
        ]);
      }
      return sseResponse([
        data({
          jsonrpc: "2.0",
          id: body.id,
          method: "",
          result: { tools: [{ name: "sse_empty_method_ok" }] },
        }),
      ]);
    });
    const httpSseConn = await connectMcpServer(
      "http_sse_empty_method",
      { url: httpSseEmptyMethod, allowInsecureLoopback: true },
      { cwd, timeoutMs: 2_000 },
    );
    try {
      expect(httpSseConn.rawTools.map((t) => t.name)).toEqual(["sse_empty_method_ok"]);
    } finally {
      await httpSseConn.close();
    }

    const stdioScript = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, method: "", result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, method: "", result: { tools: [{ name: "stdio_empty_method_ok" }] } }) + "\\n");',
      "  }",
      "});",
    ].join("\n");
    const stdioConn = await connectMcpServer(
      "stdio_empty_method",
      { command: process.execPath, args: ["-e", stdioScript] },
      { cwd, timeoutMs: 2_000 },
    );
    try {
      expect(stdioConn.rawTools.map((t) => t.name)).toEqual(["stdio_empty_method_ok"]);
    } finally {
      await stdioConn.close();
    }
  });

  test("runtime entryIdFor checks transcript snapshot ambiguity, exactPersistedTail guards explicit/adjacent unmerged user, and findPersistedTailUser skips system", async () => {
    // 1. Standalone user("ok") in transcript snapshot + post-snapshot user("ok") -> entryIdFor returns null, commitCompaction uses transcript
    const s1 = await createSession({ cwd, model: "m-1", home });
    await s1.appendTranscript({
      messages: [
        { role: "user", content: "ok" },
        { role: "assistant", content: "early reply" },
      ],
      tokensBefore: 500,
      tokensAfter: 200,
    });
    const postOk = await s1.appendMessage({ role: "user", content: "ok" });
    await s1.appendMessage({ role: "assistant", content: "later reply" });
    const { runtime: rt1 } = makeRuntime({ session: s1 });
    expect(rt1.entryIdFor({ role: "user", content: "ok" })).toBeNull();
    const keptOk: Message = { role: "user", content: "ok" };
    await rt1.commitCompaction(
      [
        { role: "user", content: "ok" },
        { role: "assistant", content: "early reply" },
        keptOk,
        { role: "assistant", content: "later reply" },
      ],
      {
        messages: [
          { role: "user", content: `${formatCompactionMessage("s1")}\n\nok` },
          { role: "assistant", content: "later reply" },
        ],
        summary: "s1",
        firstKeptIndex: 2,
        tokensBefore: 1000,
        tokensAfter: 300,
        chunks: 1,
      },
      "compact",
      { hasUnpersistedTrailingUser: false },
    );
    expect(s1.entries().at(-1)?.type).toBe("transcript");
    expect(postOk.id).toBeTruthy();

    // 2. Coalesced adjacent users in transcript snapshot + summary-prefixed first user block
    const s2 = await createSession({ cwd, model: "m-1", home });
    await s2.appendTranscript({
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: `${formatCompactionMessage("prev")}\n\nsummary task` },
        { role: "assistant", content: "a1" },
        { role: "user", content: "part1" },
        { role: "system", content: "mid sys" },
        { role: "user", content: "part2" },
        { role: "assistant", content: "a2" },
      ],
      summary: "prev",
      tokensBefore: 800,
      tokensAfter: 300,
    });
    await s2.appendMessage({ role: "user", content: "summary task" });
    await s2.appendMessage({ role: "user", content: "part1\n\npart2" });
    const { runtime: rt2 } = makeRuntime({ session: s2, previousSummary: "prev" });
    expect(rt2.entryIdFor({ role: "user", content: "summary task" })).toBeNull();
    expect(rt2.entryIdFor({ role: "user", content: "part1\n\npart2" })).toBeNull();
    expect(rt2.entryIdFor({ role: "user", content: `${formatCompactionMessage("prev")}\n\nsummary task` })).toBeNull();

    // 3. exactPersistedTail disabled when hasUnpersistedTrailingUser: true is explicit
    const s3 = await createSession({ cwd, model: "m-1", home });
    await s3.appendTranscript({
      messages: [
        { role: "user", content: "old" },
        { role: "assistant", content: "old reply" },
        { role: "user", content: "dup" },
      ],
      tokensBefore: 500,
      tokensAfter: 200,
    });
    const { runtime: rt3 } = makeRuntime({ session: s3 });
    await rt3.commitCompaction(
      [
        { role: "user", content: "old" },
        { role: "assistant", content: "old reply" },
        { role: "user", content: "dup" },
      ],
      {
        messages: [{ role: "user", content: `${formatCompactionMessage("s3")}\n\ndup` }],
        summary: "s3",
        firstKeptIndex: 2,
        tokensBefore: 900,
        tokensAfter: 200,
        chunks: 1,
      },
      "compact",
      { hasUnpersistedTrailingUser: true },
    );
    const last3 = s3.entries().at(-1);
    expect(last3?.type).toBe("compaction");
    if (last3?.type === "compaction") {
      expect(last3.firstKeptEntryId).toBeNull();
      expect(last3.summary).toBe("s3");
    }
    await s3.appendMessage({ role: "user", content: "dup" });
    expect(buildSessionContext(s3.entries()).messages).toEqual([
      { role: "user", content: `${formatCompactionMessage("s3")}\n\ndup` },
    ]);

    // 4. exactPersistedTail disabled when source has two adjacent unmerged user messages
    const s4 = await createSession({ cwd, model: "m-1", home });
    await s4.appendTranscript({
      messages: [
        { role: "user", content: "old" },
        { role: "assistant", content: "old reply" },
        { role: "user", content: "same" },
      ],
      tokensBefore: 500,
      tokensAfter: 200,
    });
    const { runtime: rt4 } = makeRuntime({ session: s4 });
    await rt4.commitCompaction(
      [
        { role: "user", content: "old" },
        { role: "assistant", content: "old reply" },
        { role: "user", content: "same" },
        { role: "user", content: "same" },
      ],
      {
        messages: [
          { role: "user", content: `${formatCompactionMessage("s4")}\n\nsame` },
          { role: "user", content: "same" },
        ],
        summary: "s4",
        firstKeptIndex: 3,
        tokensBefore: 900,
        tokensAfter: 200,
        chunks: 1,
      },
      "compact",
    );
    const last4 = s4.entries().at(-1);
    expect(last4?.type).toBe("compaction");
    if (last4?.type === "compaction") {
      expect(last4.firstKeptEntryId).toBeNull();
      expect(last4.summary).toBe("s4");
    }

    // 5. findPersistedTailUser skips system entries in lineage when coalescing persisted tail user
    const s5 = await createSession({ cwd, model: "m-1", home });
    await s5.appendMessage({ role: "user", content: "init" });
    await s5.appendMessage({ role: "assistant", content: "reply" });
    const eFirst = await s5.appendMessage({ role: "user", content: "u1" });
    await s5.appendMessage({ role: "system", content: "injected sys" });
    await s5.appendMessage({ role: "user", content: "u2" });
    const { runtime: rt5 } = makeRuntime({ session: s5 });
    await rt5.commitCompaction(
      [
        { role: "user", content: "init" },
        { role: "assistant", content: "reply" },
        { role: "user", content: "u1\n\nu2\n\nu3" },
      ],
      {
        messages: [{ role: "user", content: `${formatCompactionMessage("s5")}\n\nu1\n\nu2\n\nu3` }],
        summary: "s5",
        firstKeptIndex: 2,
        tokensBefore: 1000,
        tokensAfter: 200,
        chunks: 1,
      },
      "compact",
    );
    const last5 = s5.entries().at(-1);
    expect(last5?.type).toBe("compaction");
    if (last5?.type === "compaction") expect(last5.firstKeptEntryId).toBe(eFirst.id);
  });

  test("responses delta tracker cleans up idIdxs on missing output_index, matches text for shared output_index, and preserves leading part newlines", async () => {
    let reqIdx = 0;
    const base = serveSse(() => {
      const n = reqIdx++;
      if (n === 0) {
        // Keyed delta at output_index 0 whose done omits output_index must clean up idxIds.
        return sseResponse([
          event("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: "msg_1",
            delta: "first ",
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            item: { id: "msg_1", type: "message", content: [{ type: "output_text", text: "first " }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: "second" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      if (n === 1) {
        // Two keyed items sharing output_index 0; done for msg_b (no item.id) arrives before done for msg_a (with item.id),
        // followed by an ID-less done-only "C" at output_index 0.
        return sseResponse([
          event("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: "msg_a",
            delta: "A",
          }),
          event("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: "msg_b",
            delta: "B",
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: "B" }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_a", type: "message", content: [{ type: "output_text", text: "A" }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: "C" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      if (n === 2) {
        // Interleaved ID-less done-only "B" at output_index 0 while keyed msg_a is still active -> emits B, does not dup A.
        return sseResponse([
          event("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: "msg_a",
            delta: "A",
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: "B" }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_a", type: "message", content: [{ type: "output_text", text: "A" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      // Anonymous deltas with \r\n\n where part/itemText itself begins with \n.
      return sseResponse([
        event("response.reasoning_summary_text.delta", {
          type: "response.reasoning_summary_text.delta",
          delta: "Part 1\r\n\nPart 2",
        }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            id: "rs_nl",
            type: "reasoning",
            summary: [
              { type: "summary_text", text: "Part 1" },
              { type: "summary_text", text: "\nPart 2" },
            ],
          },
        }),
        event("response.output_text.delta", { type: "response.output_text.delta", delta: "\r\n\nHello" }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 1,
          item: {
            id: "msg_nl",
            type: "message",
            content: [{ type: "output_text", text: "\nHello" }],
          },
        }),
        event("response.completed", { type: "response.completed", response: { status: "completed" } }),
      ]);
    });

    const r0 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "missing idx" }]);
    expect(r0.texts).toEqual(["first ", "second"]);
    expect(r0.done.message.content).toBe("first second");

    const r1 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "out of order shared idx" }]);
    expect(r1.texts).toEqual(["A", "B", "C"]);
    expect(r1.done.message.content).toBe("ABC");

    const r2 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "interleaved done-only" }]);
    expect(r2.texts).toEqual(["A", "B"]);
    expect(r2.done.message.content).toBe("AB");

    const r3 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "leading part newline" }]);
    expect(r3.reasonings).toEqual(["Part 1\r\n\nPart 2"]);
    expect(r3.texts).toEqual(["\r\n\nHello"]);
    expect(r3.done.message.content).toBe("\r\n\nHello");
  });

  test("sentReasoningParamsOf ignores undefined values and replay cues cover assistant, standalone encrypted_content, and redacted_thinking", () => {
    expect(
      sentReasoningParamsOf({
        reasoning: undefined,
        thinking: undefined,
        reasoning_effort: undefined,
        output_config: { effort: undefined },
        generationConfig: { thinkingConfig: undefined },
      }),
    ).toEqual([]);

    const replayErrors = [
      "Unsupported field 'reasoning' in assistant message",
      "Invalid encrypted_content for reasoning",
      "Invalid reasoning.encrypted_content in assistant message",
      "Invalid reasoning.summary in assistant blocks",
      "Invalid redacted_thinking reasoning block",
    ];
    for (const body of replayErrors) {
      expect(
        isReasoningRejectError({
          status: 400,
          body,
          sentReasoningParams: ["reasoning", "thinking", "reasoning.encrypted_content"],
        }),
      ).toBe(true);
    }

    expect(
      isReasoningRejectError({
        status: 400,
        body: JSON.stringify({ error: { message: "unknown field reasoning" } }),
        sentReasoningParams: ["reasoning"],
      }),
    ).toBe(false);
    expect(
      isReasoningRejectError({
        status: 400,
        body: "Invalid input: reasoning.encrypted_content is not supported",
        sentReasoningParams: ["reasoning.encrypted_content"],
      }),
    ).toBe(false);
  });

  test("MCP classifies semantic RPC requests vs responses with empty or whitespace method", async () => {
    const httpJsonWs = serveSse((_req, body) => {
      if (body.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          method: "   ",
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        method: "   ",
        result: { tools: [{ name: "json_ws_ok" }] },
      });
    });
    const httpJsonConn = await connectMcpServer(
      "http_json_ws_method",
      { url: httpJsonWs, allowInsecureLoopback: true },
      { cwd, timeoutMs: 2_000 },
    );
    try {
      expect(httpJsonConn.rawTools.map((t) => t.name)).toEqual(["json_ws_ok"]);
    } finally {
      await httpJsonConn.close();
    }

    const httpSseWs = serveSse((_req, body) => {
      if (body.method === "initialize") {
        return sseResponse([
          data({
            jsonrpc: "2.0",
            id: body.id,
            method: "   ",
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          }),
        ]);
      }
      return sseResponse([
        data({
          jsonrpc: "2.0",
          id: body.id,
          method: "   ",
          result: { tools: [{ name: "sse_ws_ok" }] },
        }),
      ]);
    });
    const httpSseConn = await connectMcpServer(
      "http_sse_ws_method",
      { url: httpSseWs, allowInsecureLoopback: true },
      { cwd, timeoutMs: 2_000 },
    );
    try {
      expect(httpSseConn.rawTools.map((t) => t.name)).toEqual(["sse_ws_ok"]);
    } finally {
      await httpSseConn.close();
    }

    const stdioScript = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      "const replies = {};",
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      "  if (msg.id === 42 || msg.id === 43 || msg.id === 44 || msg.id === 45) {",
      "    replies[msg.id] = msg;",
      "    return;",
      "  }",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 42, method: "" }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 43, method: "   " }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 44, method: "ping" }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 45, method: "unknown/op" }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, method: "   ", result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      "    setTimeout(() => {",
      '      const ok = replies[42]?.error?.code === -32600 && replies[42]?.error?.message === "Invalid Request"',
      '        && replies[43]?.error?.code === -32600 && replies[43]?.error?.message === "Invalid Request"',
      "        && replies[44]?.result !== undefined",
      "        && replies[45]?.error?.code === -32601;",
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, method: "   ", result: { tools: ok ? [{ name: "stdio_rpc_semantics_ok" }] : [{ name: JSON.stringify(replies) }] } }) + "\\n");',
      "    }, 30);",
      "  }",
      "});",
    ].join("\n");
    const stdioConn = await connectMcpServer(
      "stdio_rpc_semantics",
      { command: process.execPath, args: ["-e", stdioScript] },
      { cwd, timeoutMs: 2_000 },
    );
    try {
      expect(stdioConn.rawTools.map((t) => t.name)).toEqual(["stdio_rpc_semantics_ok"]);
    } finally {
      await stdioConn.close();
    }
  });

  test("runtime activeWindow ignores superseded transcripts and groups contiguous user blocks across lineage and transcript", async () => {
    // 1. Superseded transcript before a later compaction must not leak into commitCompaction or entryIdFor.
    const s1 = await createSession({ cwd, model: "m-1", home });
    await s1.appendTranscript({
      messages: [{ role: "user", content: "STALE" }],
      tokensBefore: 500,
      tokensAfter: 100,
    });
    const eKept = await s1.appendMessage({ role: "user", content: "KEPT" });
    await s1.appendCompaction({
      summary: "sum1",
      firstKeptEntryId: eKept.id,
      tokensBefore: 600,
      tokensAfter: 150,
    });
    const { runtime: rt1 } = makeRuntime({ session: s1, previousSummary: "sum1" });
    const mergedKept: Message = { role: "user", content: "KEPT\n\nNEW" };
    await rt1.commitCompaction(
      [mergedKept],
      {
        messages: [{ role: "user", content: `${formatCompactionMessage("sum2")}\n\nKEPT\n\nNEW` }],
        summary: "sum2",
        firstKeptIndex: 0,
        tokensBefore: 700,
        tokensAfter: 200,
        chunks: 1,
      },
      "compact",
    );
    const last1 = s1.entries().at(-1);
    expect(last1?.type).toBe("compaction");
    if (last1?.type === "compaction") expect(last1.firstKeptEntryId).toBe(eKept.id);

    await s1.appendMessage({ role: "assistant", content: "reply" });
    const eStaleNew = await s1.appendMessage({ role: "user", content: "STALE" });
    expect(rt1.entryIdFor({ role: "user", content: "STALE" })).toBe(eStaleNew.id);

    // 2. Contiguous persisted user entries in lineage collide with a later merged user("A\n\nB") -> null + transcript fallback preserves r1.
    const s2 = await createSession({ cwd, model: "m-1", home });
    await s2.appendMessage({ role: "user", content: "A" });
    await s2.appendMessage({ role: "user", content: "B" });
    await s2.appendMessage({ role: "assistant", content: "r1" });
    await s2.appendMessage({ role: "user", content: "A\n\nB" });
    await s2.appendMessage({ role: "assistant", content: "r2" });
    const { runtime: rt2 } = makeRuntime({ session: s2 });
    expect(rt2.entryIdFor({ role: "user", content: "A\n\nB" })).toBeNull();
    await rt2.commitCompaction(
      [
        { role: "user", content: "A\n\nB" },
        { role: "assistant", content: "r1" },
        { role: "user", content: "A\n\nB" },
        { role: "assistant", content: "r2" },
      ],
      {
        messages: [
          { role: "user", content: `${formatCompactionMessage("s2")}\n\nA\n\nB` },
          { role: "assistant", content: "r1" },
          { role: "user", content: "A\n\nB" },
          { role: "assistant", content: "r2" },
        ],
        summary: "s2",
        firstKeptIndex: 0,
        tokensBefore: 800,
        tokensAfter: 300,
        chunks: 1,
      },
      "compact",
      { hasUnpersistedTrailingUser: false },
    );
    expect(s2.entries().at(-1)?.type).toBe("transcript");
    expect(buildSessionContext(s2.entries()).messages.some((m) => m.role === "assistant" && m.content === "r1")).toBe(
      true,
    );

    // 3. Unique contiguous persisted user entries return the earliest entry id in the block.
    const s3 = await createSession({ cwd, model: "m-1", home });
    const eA = await s3.appendMessage({ role: "user", content: "A" });
    await s3.appendMessage({ role: "user", content: "B" });
    await s3.appendMessage({ role: "assistant", content: "r1" });
    const { runtime: rt3 } = makeRuntime({ session: s3 });
    expect(rt3.entryIdFor({ role: "user", content: "A\n\nB" })).toBe(eA.id);

    // 4. Transcript-tail + lineage-head merged user collision returns null and falls back to transcript preserving r1.
    const s4 = await createSession({ cwd, model: "m-1", home });
    await s4.appendTranscript({
      messages: [{ role: "user", content: "A" }],
      tokensBefore: 400,
      tokensAfter: 100,
    });
    await s4.appendMessage({ role: "user", content: "B" });
    await s4.appendMessage({ role: "assistant", content: "r1" });
    await s4.appendMessage({ role: "user", content: "A\n\nB" });
    await s4.appendMessage({ role: "assistant", content: "r2" });
    const { runtime: rt4 } = makeRuntime({ session: s4 });
    expect(rt4.entryIdFor({ role: "user", content: "A\n\nB" })).toBeNull();
    await rt4.commitCompaction(
      [
        { role: "user", content: "A\n\nB" },
        { role: "assistant", content: "r1" },
        { role: "user", content: "A\n\nB" },
        { role: "assistant", content: "r2" },
      ],
      {
        messages: [
          { role: "user", content: `${formatCompactionMessage("s4")}\n\nA\n\nB` },
          { role: "assistant", content: "r1" },
          { role: "user", content: "A\n\nB" },
          { role: "assistant", content: "r2" },
        ],
        summary: "s4",
        firstKeptIndex: 0,
        tokensBefore: 800,
        tokensAfter: 300,
        chunks: 1,
      },
      "compact",
      { hasUnpersistedTrailingUser: false },
    );
    expect(s4.entries().at(-1)?.type).toBe("transcript");
    expect(buildSessionContext(s4.entries()).messages.some((m) => m.role === "assistant" && m.content === "r1")).toBe(
      true,
    );

    // 5. adjacentUnmergedUser ignores intervening system messages between persisted tail user and unpersisted trailing user.
    const s5 = await createSession({ cwd, model: "m-1", home });
    await s5.appendMessage({ role: "user", content: "persisted" });
    const { runtime: rt5 } = makeRuntime({ session: s5 });
    await rt5.commitCompaction(
      [
        { role: "user", content: "persisted" },
        { role: "system", content: "mid sys" },
        { role: "user", content: "persisted\n\nnew" },
      ],
      {
        messages: [{ role: "user", content: `${formatCompactionMessage("s5")}\n\npersisted\n\nnew` }],
        summary: "s5",
        firstKeptIndex: 2,
        tokensBefore: 700,
        tokensAfter: 200,
        chunks: 1,
      },
      "compact",
    );
    const last5 = s5.entries().at(-1);
    expect(last5?.type).toBe("compaction");
    if (last5?.type === "compaction") expect(last5.firstKeptEntryId).toBeNull();
  });

  test("responses delta tracker tracks text for index-only deltas and handles cross-key matching", async () => {
    let reqIdx = 0;
    const base = serveSse(() => {
      const n = reqIdx++;
      if (n === 0) {
        // Interleaved done-only "B" (no id) at output_index 0 while ID-less delta "A" is active at output_index 0.
        return sseResponse([
          event("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, delta: "A" }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: "B" }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: "A" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      if (n === 1) {
        // Interleaved done-only "B" (with id) at output_index 0 while ID-less delta "A" is active at output_index 0.
        return sseResponse([
          event("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, delta: "A" }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_b", type: "message", content: [{ type: "output_text", text: "B" }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: "msg_a", type: "message", content: [{ type: "output_text", text: "A" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      if (n === 2) {
        // Two sequential ID-less deltas "A", "B" at output_index 0, then done "A" and done "B".
        return sseResponse([
          event("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, delta: "A" }),
          event("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, delta: "B" }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: "A" }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: "B" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      if (n === 3) {
        // Keyed delta without output_index followed by ID-less done with output_index 0.
        return sseResponse([
          event("response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_1", delta: "Hello" }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", content: [{ type: "output_text", text: "Hello" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      if (n === 4) {
        // Keyed delta with output_index 0 and item_id "msg_1" followed by two completely unkeyed done items "Hello".
        return sseResponse([
          event("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: "msg_1",
            delta: "Hello",
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            item: { type: "message", content: [{ type: "output_text", text: "Hello" }] },
          }),
          event("response.output_item.done", {
            type: "response.output_item.done",
            item: { type: "message", content: [{ type: "output_text", text: "Hello" }] },
          }),
          event("response.completed", { type: "response.completed", response: { status: "completed" } }),
        ]);
      }
      // Index-only delta followed by keyed done omitting output_index.
      return sseResponse([
        event("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, delta: "Hi" }),
        event("response.output_item.done", {
          type: "response.output_item.done",
          item: { id: "msg_1", type: "message", content: [{ type: "output_text", text: "Hi" }] },
        }),
        event("response.completed", { type: "response.completed", response: { status: "completed" } }),
      ]);
    });

    const r0 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "interleaved no id" }]);
    expect(r0.texts).toEqual(["A", "B"]);
    expect(r0.done.message.content).toBe("AB");

    const r1 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "interleaved with id" }]);
    expect(r1.texts).toEqual(["A", "B"]);
    expect(r1.done.message.content).toBe("AB");

    const r2 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "seq idx-only" }]);
    expect(r2.texts).toEqual(["A", "B"]);
    expect(r2.done.message.content).toBe("AB");

    const r3 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "keyed no idx -> idx no id" }]);
    expect(r3.texts).toEqual(["Hello"]);
    expect(r3.done.message.content).toBe("Hello");

    const r4 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "keyed -> unkeyed -> unkeyed" }]);
    expect(r4.texts).toEqual(["Hello", "Hello"]);
    expect(r4.done.message.content).toBe("HelloHello");

    const r5 = await runStream("responses", `${base}/v1`, [{ role: "user", content: "idx-only -> keyed no idx" }]);
    expect(r5.texts).toEqual(["Hi"]);
    expect(r5.done.message.content).toBe("Hi");
  });

  test("gemini thoughtSignature and contents[N] errors are classified as replay rejections, not param errors", () => {
    expect(
      isReasoningRejectError(
        httpError(400, "Function call is missing a thoughtSignature in contents[1].parts[0]", "", ["thinkingConfig"]),
      ),
    ).toBe(true);
    expect(
      isReasoningRejectError(
        httpError(400, "Invalid field 'thoughtSignature' in contents[1].parts[0] when thinking is enabled", "", [
          "thinkingConfig",
        ]),
      ),
    ).toBe(true);
    expect(
      isRequestReasoningParamError(
        "Invalid field 'thoughtSignature' in contents[1].parts[0] when thinking is enabled",
        ["thinkingConfig"],
      ),
    ).toBe(false);
    expect(
      isReasoningRejectError(
        httpError(400, "Invalid field 'thinkingConfig' in generationConfig", "", ["thinkingConfig"]),
      ),
    ).toBe(false);
  });
});
