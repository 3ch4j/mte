// Regression tests for the adversarial edge-case audit of PR #46 (feat/context-resilience, cdc8ae5). Three blocking bugs:
// (1) `isReasoningRejectError` missed snake_case vendor field names, (2) xlr's own 400 hint made every unrelated 400 look
// like a reasoning rejection, and (3) a run whose history was compacted kept the unanswered prompt in the history.
import { afterEach, describe, expect, test } from "bun:test";
import { type AgentEvent, createAgent } from "../src/agent.ts";
import {
  compactMessages,
  estimateMessagesTokens,
  isContextOverflowError,
  isReasoningRejectError,
  stripReasoningFields,
} from "../src/context.ts";
import { type AssistantMessage, createProvider, type Message, type Provider } from "../src/provider.ts";

const user = (content: string): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content });
const occurrences = (messages: readonly Message[], text: string) =>
  messages.reduce((n, m) => n + (m.role === "user" ? m.content.split(text).length - 1 : 0), 0);

describe("L1 regression: snake_case vendor field names are reasoning rejections", () => {
  // `\b` treats `_` as a word character, so the old `\breasoning\b` never matched any of these.
  const FIELDS = [
    "thought_signature",
    "reasoning_details",
    "reasoning_content",
    "thinking_blocks",
    "encrypted_content",
  ];

  test("all five snake_case field names are recognized (HTTP 400 and the invalid_request_error code)", () => {
    for (const field of FIELDS) {
      expect(isReasoningRejectError({ status: 400, message: `Invalid ${field} in message 2` })).toBe(true);
      expect(isReasoningRejectError(new Error(`HTTP 400: invalid request: ${field} rejected`))).toBe(true);
      expect(isReasoningRejectError({ code: "invalid_request_error", message: `${field} is not allowed` })).toBe(true);
      // The status/code gate still applies: a 500 or a server_error code is not a rejection.
      expect(isReasoningRejectError({ status: 500, message: `Invalid ${field}` })).toBe(false);
      expect(isReasoningRejectError({ code: "server_error", message: `Invalid ${field}` })).toBe(false);
    }
  });

  test("reasoning_effort stays excluded even though it contains `reasoning`", () => {
    expect(isReasoningRejectError(new Error("HTTP 400: reasoning_effort must be one of low|medium|high"))).toBe(false);
    expect(isReasoningRejectError(new Error("HTTP 400: reasoning_effort is not supported for this model"))).toBe(false);
    expect(isReasoningRejectError(new Error("HTTP 400: unsupported reasoning effort value"))).toBe(false);
  });

  test("boundaries still hold: a longer word that merely contains a token is not a rejection", () => {
    expect(isReasoningRejectError(new Error("HTTP 400: invalid unreasoningblah"))).toBe(false);
    expect(isReasoningRejectError(new Error("HTTP 400: invalid antithinking"))).toBe(false);
    expect(isReasoningRejectError(new Error("HTTP 400: invalid signatureless"))).toBe(false);
    expect(isReasoningRejectError(new Error("HTTP 400: invalid encryptedstuff"))).toBe(false);
    expect(isReasoningRejectError(new Error("HTTP 400: invalid tool schema"))).toBe(false);
    // Separators other than `_` work too: spaces, quotes, punctuation, and the string edges.
    expect(isReasoningRejectError(new Error('HTTP 400: "thought_signature" rejected'))).toBe(true);
    expect(isReasoningRejectError(new Error("HTTP 400: reasoning.signature mismatch"))).toBe(true);
    expect(isReasoningRejectError(new Error("HTTP 400: encrypted"))).toBe(true);
  });
});

describe("L3 regression: xlr's 400 hint never poisons the classifier", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  afterEach(() => {
    server?.stop(true);
    server = undefined;
  });

  const serve400 = (body: string): { url: string; requests: () => number } => {
    let requests = 0;
    server = Bun.serve({
      port: 0,
      fetch() {
        requests++;
        return new Response(body, { status: 400, headers: { "content-type": "application/json" } });
      },
    });
    return { url: `http://localhost:${server.port}/v1`, requests: () => requests };
  };

  const seed = (): Message[] => [
    user("earlier"),
    {
      role: "assistant",
      content: "looking",
      reasoning: "thought about it",
      reasoning_content: "thinking text",
      reasoning_details: [{ type: "reasoning.text", text: "detail" }],
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "read", arguments: '{"path":"a.ts"}' },
          extra_content: { google: { thought_signature: "sig-1" } },
        },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "file body" },
  ];

  test("an unrelated 400 makes ONE request and strips nothing, even at reasoningEffort high", async () => {
    const body = JSON.stringify({
      error: { message: "Invalid tool schema: bad parameter", type: "invalid_request_error" },
    });
    const srv = serve400(body);
    const provider = createProvider({ baseUrl: srv.url, apiKey: "k", model: "m", reasoningEffort: "high" });
    const errors: unknown[] = [];
    let retries = 0;
    const agent = createAgent({
      provider,
      tools: [],
      cwd: process.cwd(),
      approve: async () => "yes",
      onEvent: (e) => {
        if (e.type === "error") errors.push(e.error);
      },
      // The same decision src/index.ts makes: retry only when the classifier names a reasoning rejection.
      onModelError: async (err, messages) => {
        if (!isReasoningRejectError(err)) return { action: "fail" };
        const stripped = stripReasoningFields(messages);
        if (stripped.strippedCount === 0) return { action: "fail" };
        retries++;
        return { action: "retry", messages: stripped.messages, kind: "reasoning" };
      },
    });
    agent.replaceMessages(seed());
    await agent.prompt("read it");

    expect(srv.requests()).toBe(1); // no spurious retry
    expect(retries).toBe(0);
    expect(isReasoningRejectError(errors[0])).toBe(false); // the hint's `reasoning`/`thinking` words are ignored
    expect(String((errors[0] as Error).message)).toContain("Invalid tool schema"); // the user still sees the router body
    const kept = agent.messages.find((m) => m.role === "assistant") as AssistantMessage;
    expect(kept.reasoning).toBe("thought about it");
    expect(kept.reasoning_content).toBe("thinking text");
    expect(kept.reasoning_details).toEqual([{ type: "reasoning.text", text: "detail" }]);
    expect(kept.tool_calls?.[0]?.extra_content).toEqual({ google: { thought_signature: "sig-1" } });
  });

  test("a real reasoning rejection still retries once and strips the vendor fields", async () => {
    // The positive control: the raw body (not the hint) names a snake_case reasoning field.
    const srv = serve400(
      JSON.stringify({
        error: { message: "Invalid thought_signature in function call", type: "invalid_request_error" },
      }),
    );
    const provider = createProvider({ baseUrl: srv.url, apiKey: "k", model: "m", reasoningEffort: "high" });
    const errors: unknown[] = [];
    let retries = 0;
    const agent = createAgent({
      provider,
      tools: [],
      cwd: process.cwd(),
      approve: async () => "yes",
      onEvent: (e) => {
        if (e.type === "error") errors.push(e.error);
      },
      onModelError: async (err, messages, _signal, attempt) => {
        if (attempt.reasoningRetried || !isReasoningRejectError(err)) return { action: "fail" };
        const stripped = stripReasoningFields(messages);
        if (stripped.strippedCount === 0) return { action: "fail" };
        retries++;
        return { action: "retry", messages: stripped.messages, kind: "reasoning" };
      },
    });
    agent.replaceMessages(seed());
    await agent.prompt("read it");

    expect(retries).toBe(1);
    expect(srv.requests()).toBe(2); // the original request plus exactly one retry
    const kept = agent.messages.find((m) => m.role === "assistant") as AssistantMessage;
    expect(kept.reasoning).toBeUndefined();
    expect(kept.reasoning_content).toBeUndefined();
    expect(kept.reasoning_details).toBeUndefined();
    expect(kept.tool_calls?.[0]?.extra_content).toBeUndefined();
    expect(kept.tool_calls?.[0]?.id).toBe("c1"); // shape preserved
  });

  test("the raw body still classifies an overflow, and the status/body are on the error", async () => {
    const srv = serve400(
      JSON.stringify({
        error: { message: "This model's maximum context length is 8192 tokens", type: "invalid_request_error" },
      }),
    );
    const provider = createProvider({ baseUrl: srv.url, apiKey: "k", model: "m", reasoningEffort: "high" });
    let err: unknown;
    try {
      for await (const _ of provider([user("hi")], [], new AbortController().signal)) void _;
    } catch (e) {
      err = e;
    }
    expect(isContextOverflowError(err)).toBe(true);
    expect(isReasoningRejectError(err)).toBe(false);
    expect((err as { status?: number }).status).toBe(400);
    expect(String((err as { body?: string }).body)).toContain("maximum context length");
  });
});

describe("L3 regression: a failed run retracts the unanswered prompt after a compaction", () => {
  // The QA router: any prompt it is asked to distil comes back as this small summary.
  const summaryProvider: Provider = async function* () {
    const text = "## Goal & Invariants\n- distilled";
    yield { type: "text", delta: text };
    yield { type: "done", message: { role: "assistant", content: text }, finishReason: "stop" };
  };
  const seed = (): Message[] => [
    user("old question"),
    assistant("old answer"),
    user("more old work"),
    assistant("more old answer"),
  ];
  // A tiny keepRecent makes the compaction cut at the prompt itself, so `assemble` fuses it into the summary message.
  const compact =
    (provider = summaryProvider) =>
    async (messages: Message[], signal: AbortSignal): Promise<Message[] | void> => {
      const res = await compactMessages(messages, {
        provider,
        contextWindow: 8_000,
        keepRecentTokens: 1,
        signal,
        allowFallback: true,
      });
      if (res.skipped || (res.chunks === 0 && !res.fallback)) return;
      return res.messages;
    };

  test("beforeModelCall compaction + 503 failure leaves no unanswered user text", async () => {
    const events: AgentEvent[] = [];
    let calls = 0;
    let secondRequest: Message[] | undefined;
    const provider: Provider = async function* (messages) {
      calls++;
      if (calls === 1) throw new Error("HTTP 503: overloaded");
      secondRequest = structuredClone(messages);
      yield { type: "done", message: { role: "assistant", content: "ok" }, finishReason: "stop" };
    };
    const agent = createAgent({
      provider,
      tools: [],
      cwd: "/tmp",
      approve: async () => "yes",
      onEvent: (e) => events.push(e),
      beforeModelCall: compact(),
    });
    agent.replaceMessages(seed());
    await agent.prompt("the failing question");
    expect(calls).toBe(1);
    expect(events.some((e) => e.type === "error")).toBe(true);
    // The summary block stays (the compaction really ran), the unanswered text does not.
    expect(agent.messages).toHaveLength(1);
    expect((agent.messages[0] as { role: string; content: string }).role).toBe("user");
    expect((agent.messages[0] as { content: string }).content).toBe(
      "[Context summary from earlier turns]\n\n## Goal & Invariants\n- distilled",
    );
    expect(occurrences(agent.messages, "the failing question")).toBe(0);

    await agent.prompt("the failing question");
    expect(occurrences(secondRequest!, "the failing question")).toBe(1); // retyped once, not twice
    expect(calls).toBe(2);
  });

  test("onModelError overflow compaction + 500 on the retry leaves no unanswered user text", async () => {
    let calls = 0;
    let thirdRequest: Message[] | undefined;
    const provider: Provider = async function* (messages) {
      calls++;
      if (calls === 1) throw new Error("HTTP 400: maximum context length exceeded");
      if (calls === 2) throw new Error("HTTP 500: boom");
      thirdRequest = structuredClone(messages);
      yield { type: "done", message: { role: "assistant", content: "ok" }, finishReason: "stop" };
    };
    const agent = createAgent({
      provider,
      tools: [],
      cwd: "/tmp",
      approve: async () => "yes",
      onEvent: () => {},
      // The same decision src/index.ts makes for an overflow: force one compaction, then retry once.
      onModelError: async (err, messages, signal, attempt) => {
        if (attempt.overflowRetried || !isContextOverflowError(err)) return { action: "fail" };
        const next = await compact()(messages, signal);
        if (!next) return { action: "fail" };
        return { action: "retry", messages: next, kind: "overflow" };
      },
    });
    agent.replaceMessages(seed());
    await agent.prompt("the failing question");
    expect(calls).toBe(2); // one retry, then the hook fails
    expect(agent.messages).toHaveLength(1);
    expect((agent.messages[0] as { content: string }).content).toBe(
      "[Context summary from earlier turns]\n\n## Goal & Invariants\n- distilled",
    );
    expect(occurrences(agent.messages, "the failing question")).toBe(0);

    await agent.prompt("the failing question");
    expect(occurrences(thirdRequest!, "the failing question")).toBe(1);
  });

  test("a compaction that keeps the prompt as its own message still retracts it", async () => {
    // A bigger older history so the (tiny) summary really shrinks the prompt: the cut lands on the user turn before the
    // prompt, so `assemble` fuses the summary with THAT message and the prompt stays a standalone last message.
    const big = (s: string) => `${s} ${"detail ".repeat(60)}`;
    const largeSeed = (): Message[] => [
      user(big("old question")),
      assistant(big("old answer")),
      user(big("more old work")),
      assistant("more old answer"),
    ];
    const provider: Provider = async function* () {
      throw new Error("HTTP 503: overloaded");
    };
    const agent = createAgent({
      provider,
      tools: [],
      cwd: "/tmp",
      approve: async () => "yes",
      onEvent: () => {},
      beforeModelCall: async (messages, signal) => {
        // Stop the backward token walk at the message before the prompt: the cut is a user boundary, not the prompt itself.
        const keepRecentTokens = estimateMessagesTokens(messages.slice(-2)) + 1;
        const res = await compactMessages(messages, {
          provider: summaryProvider,
          contextWindow: 8_000,
          keepRecentTokens,
          signal,
          allowFallback: true,
        });
        if (res.skipped || (res.chunks === 0 && !res.fallback)) return;
        return res.messages;
      },
    });
    agent.replaceMessages(largeSeed());
    await agent.prompt("the failing question");
    expect(occurrences(agent.messages, "the failing question")).toBe(0);
    expect(String((agent.messages[0] as { content: string }).content)).toContain(
      "[Context summary from earlier turns]",
    );
    expect(agent.messages.at(-1)).toEqual(assistant("more old answer")); // no run ends on the unanswered user turn
  });

  test("a prompt still retracts normally when no compaction ran (control)", async () => {
    const provider: Provider = async function* () {
      throw new Error("HTTP 502");
    };
    const agent = createAgent({ provider, tools: [], cwd: "/tmp", approve: async () => "yes", onEvent: () => {} });
    agent.replaceMessages(seed());
    await agent.prompt("the failing question");
    expect(agent.messages).toEqual(seed());
  });
});
