// Regression tests for the second adversarial edge-case audit of PR #46 (feat/context-resilience, 5ac3f20). Two blocking
// bugs survived Fix 2 and Fix 3:
// (1) a retry after a post-compaction failure absorbed the `[Context summary…]` message into `pendingUser`, so a second
//     failure deleted the whole history (`[]`) and a retry success persisted the summary block as user text;
// (2) an empty or whitespace-only HTTP 400 body fell back to `err.message`, whose xlr-made `reasoningHint` made every such
//     rejection look like a reasoning rejection.
import { afterEach, describe, expect, test } from "bun:test";
import { createAgent } from "../src/agent.ts";
import {
  compactMessages,
  isContextOverflowError,
  isReasoningRejectError,
  stripReasoningFields,
} from "../src/context.ts";
import { type AssistantMessage, createProvider, type Message, type Provider } from "../src/provider.ts";
import { buildSessionContext, type SessionEntry } from "../src/session.ts";

const user = (content: string): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content });
const SUMMARY = "[Context summary from earlier turns]\n\n## Goal & Invariants\n- distilled";
const userTexts = (messages: readonly Message[]) => messages.flatMap((m) => (m.role === "user" ? [m.content] : []));
const waitFor = async (cond: () => boolean, ms = 2_000) => {
  for (const t0 = Date.now(); !cond(); await Bun.sleep(5))
    if (Date.now() - t0 > ms) throw new Error("waitFor timed out");
};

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
// A tiny keepRecent makes the compaction cut at the prompt itself, so `assemble` fuses it into the summary message:
// the exact shape the first failure leaves behind (`[Context summary…]\n\n<summary>\n\n<text>` -> `<summary block>`).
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

describe("L3 regression: the summary block survives repeated post-compaction failures", () => {
  test("two consecutive failures keep the [Context summary…] message instead of emptying the history", async () => {
    const providers: Message[][] = [];
    const provider: Provider = async function* (messages) {
      providers.push(structuredClone(messages));
      throw new Error("HTTP 503: overloaded");
    };
    const agent = createAgent({
      provider,
      tools: [],
      cwd: "/tmp",
      approve: async () => "yes",
      onEvent: () => {},
      beforeModelCall: compact(),
    });
    agent.replaceMessages(seed());

    await agent.prompt("the failing question");
    expect(agent.messages).toEqual([user(SUMMARY)]); // the compaction ran, the unanswered prompt was retracted

    // The second run merges its prompt onto the summary message; a failure must strip only that prompt.
    await agent.prompt("the failing question");
    expect(agent.messages).toEqual([user(SUMMARY)]); // NOT `[]`: the compacted summary is still the whole context
    expect(providers.at(-1)).toEqual([user(`${SUMMARY}\n\nthe failing question`)]); // the model did receive the retry

    // A third run still starts from the summary: the text was retracted once, not accumulated twice.
    const calls: Message[][] = [];
    const ok: Provider = async function* (messages) {
      calls.push(structuredClone(messages));
      yield { type: "done", message: { role: "assistant", content: "ok" }, finishReason: "stop" };
    };
    const agent2 = createAgent({ provider: ok, tools: [], cwd: "/tmp", approve: async () => "yes", onEvent: () => {} });
    agent2.replaceMessages(agent.messages);
    await agent2.prompt("the failing question");
    expect(calls[0]).toEqual([user(`${SUMMARY}\n\nthe failing question`)]); // sent once, not stacked
    expect(agent2.messages).toEqual([user(`${SUMMARY}\n\nthe failing question`), assistant("ok")]);
  });

  test("a steer merged after the failure is retracted with its prompt, and the summary block stays", async () => {
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const provider: Provider = async function* () {
      calls++;
      if (calls === 1) throw new Error("HTTP 503: overloaded");
      if (calls === 2) {
        yield { type: "text", delta: "" };
        await gate.promise; // the steer lands while this (empty) reply is still streaming
        yield { type: "done", message: { role: "assistant", content: "" }, finishReason: "stop" };
        return;
      }
      throw new Error("HTTP 500: boom");
    };
    const agent = createAgent({
      provider,
      tools: [],
      cwd: "/tmp",
      approve: async () => "yes",
      onEvent: () => {},
      beforeModelCall: compact(),
    });
    agent.replaceMessages(seed());
    await agent.prompt("first try");
    expect(agent.messages).toEqual([user(SUMMARY)]);

    const run = agent.prompt("second try");
    await waitFor(() => calls === 2);
    agent.steer("and also Y");
    gate.resolve();
    await run;
    expect(calls).toBe(3); // the steer started a real model call, which then failed
    // Both submitted texts leave together; the summary block that absorbed them does not.
    expect(agent.messages).toEqual([user(SUMMARY)]);
  });
});

describe("L3 regression: a retry success persists the prompt text, never the summary prefix", () => {
  test("onMessage receives only the submitted text, and a resume rebuilds the same history", async () => {
    let calls = 0;
    const provider: Provider = async function* () {
      calls++;
      if (calls === 1) throw new Error("HTTP 503: overloaded");
      yield { type: "text", delta: "ok" };
      yield { type: "done", message: { role: "assistant", content: "ok" }, finishReason: "stop" };
    };
    const persisted: Message[] = [];
    const agent = createAgent({
      provider,
      tools: [],
      cwd: "/tmp",
      approve: async () => "yes",
      onEvent: () => {},
      onMessage: (m) => {
        persisted.push(structuredClone(m));
      },
      beforeModelCall: compact(),
    });
    agent.replaceMessages(seed());

    await agent.prompt("the failing question");
    expect(agent.messages).toEqual([user(SUMMARY)]); // the failure retracted the text
    expect(persisted).toEqual([]); // ... and persisted nothing

    await agent.prompt("the failing question"); // the retry succeeds
    expect(calls).toBe(2);
    // The live history fuses the summary with the prompt (one user turn for the provider), as before.
    expect(agent.messages).toEqual([user(`${SUMMARY}\n\nthe failing question`), assistant("ok")]);
    // The session gets the submitted text alone: no summary header, no duplicated block.
    expect(userTexts(persisted)).toEqual(["the failing question"]);
    expect(userTexts(persisted)[0]!.includes("[Context summary")).toBe(false);

    // A resume rebuilds exactly the live history from the compaction entry plus the persisted messages.
    const ts = new Date(2026, 11, 9, 12, 0, 0).toISOString();
    const summaryText = "## Goal & Invariants\n- distilled";
    const entries: SessionEntry[] = [
      { id: "h", parentId: null, ts, type: "session", version: 1, cwd: "/tmp", model: "m" },
      {
        id: "c1",
        parentId: "h",
        ts,
        type: "compaction",
        summary: summaryText,
        firstKeptEntryId: null,
        tokensBefore: 100,
        tokensAfter: 20,
      },
      { id: "u1", parentId: "c1", ts, type: "message", message: persisted[0]! },
      { id: "a1", parentId: "u1", ts, type: "message", message: persisted[1]! },
    ];
    expect(buildSessionContext(entries).messages).toEqual(agent.messages);
  });

  test("an answered steer is still persisted once, as the text the provider received (control)", async () => {
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const provider: Provider = async function* () {
      calls++;
      if (calls === 1) {
        yield { type: "text", delta: "" };
        await gate.promise;
        yield { type: "done", message: { role: "assistant", content: "" }, finishReason: "stop" };
        return;
      }
      yield { type: "done", message: { role: "assistant", content: "answer" }, finishReason: "stop" };
    };
    const persisted: Message[] = [];
    const agent = createAgent({
      provider,
      tools: [],
      cwd: "/tmp",
      approve: async () => "yes",
      onEvent: () => {},
      onMessage: (m) => {
        persisted.push(structuredClone(m));
      },
    });
    const run = agent.prompt("A");
    await waitFor(() => calls === 1);
    agent.steer("B");
    gate.resolve();
    await run;
    expect(userTexts(persisted)).toEqual(["A\n\nB"]);
  });
});

describe("L3 regression: an empty submitted text is retracted like any other", () => {
  test('prompt("") failing on an empty history leaves no user message behind', async () => {
    const provider: Provider = async function* () {
      throw new Error("HTTP 503: overloaded");
    };
    const agent = createAgent({ provider, tools: [], cwd: "/tmp", approve: async () => "yes", onEvent: () => {} });
    await agent.prompt("");
    expect(agent.messages).toEqual([]); // not `[{ role: "user", content: "" }]`
  });

  test('prompt("") failing after compaction strips the blank merge and keeps the summary block', async () => {
    const providers: Message[][] = [];
    const provider: Provider = async function* (messages) {
      providers.push(structuredClone(messages));
      throw new Error("HTTP 503: overloaded");
    };
    const agent = createAgent({
      provider,
      tools: [],
      cwd: "/tmp",
      approve: async () => "yes",
      onEvent: () => {},
      beforeModelCall: compact(),
    });
    agent.replaceMessages(seed());

    await agent.prompt("");
    // The compaction fused the empty prompt onto the summary message; the model really received the trailing blank turn.
    expect(providers.at(-1)).toEqual([user(`${SUMMARY}\n\n`)]);
    // The retraction strips only the trailing `\n\n`, never the summary block itself.
    expect(agent.messages).toEqual([user(SUMMARY)]);
  });

  test('steer("") failing mid-tool-round removes the empty user turn and cancels the skipped results', async () => {
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const provider: Provider = async function* () {
      calls++;
      if (calls === 1) {
        yield { type: "text", delta: "" };
        await gate.promise; // the empty steer lands while this reply is still streaming
        yield {
          type: "done",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              { id: "c1", type: "function", function: { name: "read", arguments: "{}" } },
              { id: "c2", type: "function", function: { name: "read", arguments: "{}" } },
            ],
          },
          finishReason: "tool_calls",
        };
        return;
      }
      throw new Error("HTTP 500: boom");
    };
    const agent = createAgent({ provider, tools: [], cwd: "/tmp", approve: async () => "yes", onEvent: () => {} });
    const run = agent.prompt("do the work");
    await waitFor(() => calls === 1);
    agent.steer("");
    gate.resolve();
    await run;

    expect(calls).toBe(2); // the steer started a model call, which then failed
    // The empty steer is not a user turn, and the results it caused no longer cite it.
    expect(userTexts(agent.messages)).toEqual(["do the work"]);
    expect(agent.messages.flatMap((m) => (m.role === "tool" ? [m.content] : []))).toEqual([
      "skipped: the run was cancelled",
      "skipped: the run was cancelled",
    ]);
  });
});

describe("L3 regression: an empty 400 body must never classify xlr's own hint", () => {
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
  const TOOLS = [
    {
      type: "function" as const,
      function: { name: "read", description: "read a file", parameters: { type: "object", properties: {} } },
    },
  ];
  // A deepseek-format request with tools and a non-default level inserts the placeholder AND sends the level, so the hint
  // names `reasoning` on every 400 — the exact trigger of the false positive.
  const deepseekHigh = (url: string) =>
    createProvider({ baseUrl: url, apiKey: "k", model: "m", reasoningFormat: "deepseek", reasoningEffort: "high" });
  const seedWithVendorData = (): Message[] => [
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

  // "", "   " and a body made only of control whitespace: all are the router's whole answer, and none names a cause.
  const BODIES = ["", "   ", "\n\t  \n"];

  test("the raw error keeps status/body and classifies neither a reasoning reject nor an overflow", async () => {
    for (const body of BODIES) {
      const srv = serve400(body);
      let err: unknown;
      try {
        for await (const _ of deepseekHigh(srv.url)(seedWithVendorData(), TOOLS, new AbortController().signal)) void _;
      } catch (e) {
        err = e;
      }
      expect((err as { status?: number }).status).toBe(400);
      expect((err as { body?: string }).body).toBe(body); // the router's empty answer is preserved as-is
      expect(isReasoningRejectError(err)).toBe(false); // the hint's `reasoning`/`thinking` words are ignored
      expect(isContextOverflowError(err)).toBe(false);
      // The hint is still what the CLI shows: only the classifier must ignore it.
      expect(String((err as Error).message)).toContain("reasoning");
    }
  });

  test("the agent makes ONE request and strips nothing, for every empty body", async () => {
    for (const body of BODIES) {
      const srv = serve400(body);
      const provider = deepseekHigh(srv.url);
      let retries = 0;
      const agent = createAgent({
        provider,
        tools: [],
        cwd: process.cwd(),
        approve: async () => "yes",
        onEvent: () => {},
        // The same decision src/index.ts makes: retry only when the classifier names a reasoning rejection.
        onModelError: async (err, messages) => {
          if (!isReasoningRejectError(err)) return { action: "fail" };
          const stripped = stripReasoningFields(messages);
          if (stripped.strippedCount === 0) return { action: "fail" };
          retries++;
          return { action: "retry", messages: stripped.messages, kind: "reasoning" };
        },
      });
      agent.replaceMessages(seedWithVendorData());
      await agent.prompt("read it");

      expect(retries).toBe(0); // no spurious retry
      expect(srv.requests()).toBe(1);
      // Nothing was stripped: the vendor reasoning data is still there for the next (real) request.
      const kept = agent.messages.find((m) => m.role === "assistant") as AssistantMessage;
      expect(kept.reasoning).toBe("thought about it");
      expect(kept.reasoning_content).toBe("thinking text");
      expect(kept.reasoning_details).toEqual([{ type: "reasoning.text", text: "detail" }]);
      expect(kept.tool_calls?.[0]?.extra_content).toEqual({ google: { thought_signature: "sig-1" } });
      server?.stop(true);
      server = undefined;
    }
  });

  test("a non-empty body that names a reasoning field still retries once (positive control)", async () => {
    const srv = serve400(
      JSON.stringify({
        error: { message: "Invalid thought_signature in function call", type: "invalid_request_error" },
      }),
    );
    let retries = 0;
    const agent = createAgent({
      provider: deepseekHigh(srv.url),
      tools: [],
      cwd: process.cwd(),
      approve: async () => "yes",
      onEvent: () => {},
      onModelError: async (err, messages, _signal, attempt) => {
        if (attempt.reasoningRetried || !isReasoningRejectError(err)) return { action: "fail" };
        const stripped = stripReasoningFields(messages);
        if (stripped.strippedCount === 0) return { action: "fail" };
        retries++;
        return { action: "retry", messages: stripped.messages, kind: "reasoning" };
      },
    });
    agent.replaceMessages(seedWithVendorData());
    await agent.prompt("read it");
    expect(retries).toBe(1);
    expect(srv.requests()).toBe(2); // the original request plus exactly one retry
  });
});
