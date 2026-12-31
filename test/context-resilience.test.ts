// Context resilience (plan-context-resilience.md §7): split-turn compaction, the effective limit, the fingerprint-validated
// tracker, the sanity guard, the reactive recovery hooks and tool spillover. No network, no real router, no real HOME.
import { describe, expect, test } from "bun:test";
import { type AgentEvent, createAgent } from "../src/agent.ts";
import {
  COMPACT_THRESHOLD,
  compactMessages,
  createContextTracker,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_SOFT_CAP,
  effectiveCompactLimit,
  estimateMessagesTokens,
  estimateMessageTokens,
  findCutIndex,
  findCutPoint,
  isContextOverflowError,
  isReasoningRejectError,
  RESERVE_TOKENS,
  SOFT_CAP_MIN_WINDOW,
  SPLIT_FORMAT,
  SPLIT_HEADER,
  stripReasoningFields,
} from "../src/context.ts";
import type { AssistantMessage, Message, Provider, ToolCall, Usage } from "../src/provider.ts";
import type { Tool } from "../src/tools/index.ts";
import { clip, MAX_RESULT } from "../src/tools/index.ts";

const user = (content: string): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content });
const call = (id: string, name = "read", args: object = { path: `src/${id}.ts` }): Message => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});
const result = (id: string, content: string): Message => ({ role: "tool", tool_call_id: id, content });
const noAdjacentUsers = (messages: readonly Message[]) =>
  messages.every((m, i) => !(m.role === "user" && messages[i - 1]?.role === "user"));
const toolCalls = (messages: readonly Message[]) =>
  messages.flatMap((m) => (m.role === "assistant" ? (m.tool_calls ?? []).map((c) => c.id) : []));
const toolResults = (messages: readonly Message[]) =>
  messages.flatMap((m) => (m.role === "tool" ? [m.tool_call_id] : []));

// Every kept tool result has its call and every kept call has its result: the sequence a router will accept.
const noOrphans = (messages: readonly Message[]) => {
  const calls = new Set(toolCalls(messages));
  const results = new Set(toolResults(messages));
  return [...results].every((id) => calls.has(id)) && [...calls].every((id) => results.has(id));
};

// One long user turn: an opening request and `rounds` tool round trips, then the model's last sentence.
function longTurn(rounds: number, chars = 400): Message[] {
  const out: Message[] = [user("build the whole thing")];
  for (let i = 0; i < rounds; i++) {
    out.push(call(`c${i}`), result(`c${i}`, `output ${i} `.repeat(Math.ceil(chars / 10))), assistant(`step ${i} done`));
  }
  return out;
}

type Call = { messages: Message[]; tools: unknown[] };
const fake = (reply: (n: number, system: string) => string | Error, calls: Call[] = []): Provider =>
  async function* (messages, tools) {
    const system = messages[0]?.role === "system" ? messages[0].content : "";
    calls.push({ messages, tools });
    const text = reply(calls.length, system);
    if (text instanceof Error) throw text;
    yield { type: "text", delta: text };
    yield { type: "done", message: { role: "assistant", content: text }, finishReason: "stop" };
  };

const SUMMARIES = (n: number, system: string) =>
  system.includes("## Original Request") ? `SPLIT-${n}` : `## Goal & Invariants\n- history ${n}`;

describe("L1 context-resilience: contract basics", () => {
  test("effectiveCompactLimit reserves the answer, honours the default soft cap and explicit caps", () => {
    expect(RESERVE_TOKENS).toBe(16_384);
    expect(DEFAULT_SOFT_CAP).toBe(200_000);
    expect(SOFT_CAP_MIN_WINDOW).toBe(250_000);
    expect(COMPACT_THRESHOLD).toBe(0.8);
    // A normal window: 80% is under window - reserve, so that is the line.
    expect(effectiveCompactLimit(DEFAULT_CONTEXT_WINDOW)).toBe(Math.floor(DEFAULT_CONTEXT_WINDOW * COMPACT_THRESHOLD));
    // The reserve wins below ~82k: min(window - reserve, 80%) is not the 80% line there.
    expect(effectiveCompactLimit(32_000)).toBe(32_000 - RESERVE_TOKENS);
    // A huge window: the default cap applies (anti-context-rot), so it stops at 200k instead of 800k.
    expect(effectiveCompactLimit(1_000_000)).toBe(DEFAULT_SOFT_CAP);
    expect(effectiveCompactLimit(10_000_000)).toBe(DEFAULT_SOFT_CAP);
    // At or below the 250k threshold there is no default cap.
    expect(effectiveCompactLimit(SOFT_CAP_MIN_WINDOW)).toBe(Math.floor(SOFT_CAP_MIN_WINDOW * COMPACT_THRESHOLD));
    expect(effectiveCompactLimit(SOFT_CAP_MIN_WINDOW + 1)).toBe(DEFAULT_SOFT_CAP);
    // An explicit cap wins when it is lower; `null` turns the cap off; an invalid cap falls back to the default rule.
    expect(effectiveCompactLimit(1_000_000, 150_000)).toBe(150_000);
    expect(effectiveCompactLimit(32_000, 10_000)).toBe(10_000);
    expect(effectiveCompactLimit(1_000_000, null)).toBe(Math.floor(1_000_000 * 0.8));
    expect(effectiveCompactLimit(1_000_000, 1.5 as unknown as number)).toBe(DEFAULT_SOFT_CAP);
    expect(effectiveCompactLimit(1_000_000, 0)).toBe(DEFAULT_SOFT_CAP);
    // A window at or below the reserve: only the 80% rule is left, never 0.
    expect(effectiveCompactLimit(RESERVE_TOKENS)).toBe(Math.floor(RESERVE_TOKENS * COMPACT_THRESHOLD));
    expect(effectiveCompactLimit(1_000)).toBe(800);
    expect(effectiveCompactLimit(0)).toBe(Math.floor(DEFAULT_CONTEXT_WINDOW * COMPACT_THRESHOLD));
  });

  test("findCutPoint cuts at a user boundary when the recent window covers the last turn", () => {
    const messages: Message[] = [
      user("first"),
      assistant("a"),
      user("second"),
      call("c1"),
      result("c1", "r"),
      assistant("b"),
    ];
    const keep = estimateMessagesTokens(messages.slice(2));
    expect(findCutPoint(messages, keep)).toEqual({ cut: 2, turnStart: 2, split: false });
    // The user-boundary wrapper keeps its old contract (0 or a user index).
    expect(findCutIndex(messages, keep)).toBe(2);
  });

  test("findCutPoint splits inside one long user turn at an assistant that has no pending tool call", () => {
    const messages = longTurn(6);
    const point = findCutPoint(messages, 1);
    expect(point.split).toBe(true);
    expect(point.cut).toBeGreaterThan(point.turnStart);
    expect(point.turnStart).toBe(0);
    expect(messages[point.cut]!.role).toBe("assistant");
    expect(findCutIndex(messages, 1)).toBe(0); // there is no older user turn to cut at
  });

  test("stripReasoningFields drops the vendor fields, keeps the calls, and never mutates its input", () => {
    const rich: Message = {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "read", arguments: "{}" },
          extra_content: { thought_signature: "s" },
        },
      ],
      reasoning: "raw",
      reasoning_content: "deepseek",
      reasoning_details: [{ type: "reasoning.text", text: "t", signature: "sig" }],
    };
    const messages: Message[] = [user("go"), rich, result("c1", "ok"), assistant("plain")];
    const out = stripReasoningFields(messages);
    expect(out.strippedCount).toBe(1);
    expect(out.messages[1]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
    });
    expect(out.messages[3]).toBe(messages[3] as Message); // untouched messages are not copied
    expect(messages[1]).toEqual(rich); // the input is byte-identical
    expect(stripReasoningFields([user("x")])).toEqual({ messages: [user("x")], strippedCount: 0 });
  });

  test("clip(s, max, spillPath) names the file in the marker and stays within max", () => {
    const path = "/home/u/.xlr/sessions/proj-abc123/sess1.live/outputs/t001_c0.txt";
    const long = "H".repeat(20_000) + "m".repeat(20_000) + "T".repeat(10_000);
    const c = clip(long, MAX_RESULT, path);
    expect(c.length).toBeLessThanOrEqual(MAX_RESULT);
    expect(c).toContain(`full output: ${path}`);
    expect(c.startsWith("H".repeat(15_000))).toBe(true);
    expect(c.endsWith("T".repeat(5_000))).toBe(true);
    // Without a spill path the plain marker is byte-identical to the old one.
    expect(clip(long, MAX_RESULT)).toContain("[clipped ");
    expect(clip(long, MAX_RESULT)).not.toContain("full output:");
  });

  test("a compact that splits a long turn produces user → assistant and a valid tool history", async () => {
    expect(SPLIT_FORMAT).toBe("## Original Request\n## Early Progress\n## Context Needed to Continue");
    const messages = longTurn(8);
    const calls: Call[] = [];
    const provider = fake(SUMMARIES, calls);
    const res = await compactMessages(messages, {
      provider,
      contextWindow: 6_000,
      keepRecentTokens: 1,
      signal: new AbortController().signal,
    });
    expect(res.split).toBe(true);
    expect(res.skipped).toBeUndefined();
    expect(res.messages[0]!.role).toBe("user");
    expect(res.messages[1]!.role).toBe("assistant");
    const text = res.messages[0]!.content as string;
    expect(text.startsWith("[Context summary from earlier turns]")).toBe(true);
    expect(text).toContain("## Current Turn (Earlier Steps)");
    expect(text).not.toContain("## Goal & Invariants"); // the history slice was empty: only the turn's own steps ran
    expect(noAdjacentUsers(res.messages)).toBe(true);
    expect(noOrphans(res.messages)).toBe(true);
    expect(res.tokensAfter).toBeLessThan(res.tokensBefore);
    // One distilled slice: the turn starts the history, so only its earlier steps are summarized (`tools: []`).
    expect(calls.length).toBe(1);
    for (const c of calls) expect(c.tools).toEqual([]);
    expect(calls[0]!.messages[0]!.content).toContain("## Original Request");
    expect(calls[0]!.messages[0]!.content).toContain("Never infer");
  });
});

describe("L2 context-resilience: format and framing", () => {
  test("a mutated prefix, another model or another system prompt invalidates the usage baseline", () => {
    const fp = (model: string, systemHash: string) => ({ model, systemHash, toolsHash: "tools" });
    const tracker = createContextTracker({ contextWindow: 100_000, system: "sys" });
    const messages: Message[] = [user("one"), assistant("two")];
    tracker.recordUsage({ prompt_tokens: 100, completion_tokens: 20 }, messages, fp("a", "s1"));
    expect(tracker.status(messages, fp("a", "s1"))).toMatchObject({ used: 120, source: "usage" });
    // Appending messages keeps the record valid (its count still describes the measured prefix).
    expect(tracker.status([...messages, user("three")], fp("a", "s1"))).toMatchObject({ source: "usage" });
    expect(tracker.status([...messages, user("three")], fp("a", "s1")).used).toBeGreaterThan(120);
    // A different model, a different system prompt, or a changed message in the prefix is not the same request.
    expect(tracker.status(messages, fp("b", "s1")).source).toBe("estimate");
    expect(tracker.status(messages, fp("a", "s2")).source).toBe("estimate");
    const mutated = [{ role: "user" as const, content: "one!" }, messages[1]!];
    expect(tracker.status(mutated, fp("a", "s1")).source).toBe("estimate");
    // A call without any fingerprint keeps the old behavior (meta is only compared when it is provided).
    expect(tracker.status(messages).source).toBe("usage");
  });

  test("the legacy recordUsage(usage, count) overload still works and skips the prefix check", () => {
    const tracker = createContextTracker({ contextWindow: 1_000 });
    const messages: Message[] = [user("hello")];
    tracker.recordUsage({ prompt_tokens: 50, completion_tokens: 5 }, messages.length);
    expect(tracker.status(messages)).toMatchObject({ used: 55, source: "usage" });
    // The prefix is replaced, but a count-only record has nothing to compare: backwards compatible.
    expect(tracker.status([user("different")])).toMatchObject({ source: "usage" });
  });

  test("cacheHitRate is reported only when the router sent both counts, and is clamped to 1", () => {
    const tracker = createContextTracker({ contextWindow: 10_000 });
    const messages: Message[] = [user("x")];
    tracker.recordUsage({ prompt_tokens: 100, completion_tokens: 10, cached_tokens: 78 }, messages);
    expect(tracker.status(messages)).toMatchObject({ cachedTokens: 78, cacheHitRate: 0.78 });
    tracker.recordUsage({ prompt_tokens: 100, completion_tokens: 10, cached_tokens: 400 }, messages);
    expect(tracker.status(messages).cacheHitRate).toBe(1);
    tracker.recordUsage({ prompt_tokens: 100, completion_tokens: 10 }, messages);
    expect(tracker.status(messages).cacheHitRate).toBeUndefined();
    expect(tracker.status(messages).cachedTokens).toBeUndefined();
    tracker.recordUsage({ prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 }, messages);
    expect(tracker.status(messages).cacheHitRate).toBeUndefined();
  });

  test("setSoftCap moves compactLimit with the limit, while the legacy setLimit still moves only the ceiling", () => {
    const tracker = createContextTracker({ contextWindow: 1_000_000 });
    expect(tracker.status([]).compactLimit).toBe(DEFAULT_SOFT_CAP);
    tracker.setSoftCap(300_000);
    expect(tracker.status([]).compactLimit).toBe(300_000);
    tracker.setSoftCap(null);
    expect(tracker.status([]).compactLimit).toBe(Math.floor(1_000_000 * COMPACT_THRESHOLD));
    tracker.setSoftCap(undefined);
    expect(tracker.status([]).compactLimit).toBe(DEFAULT_SOFT_CAP);
    tracker.setSoftCap(150_000);
    tracker.setLimit(32_000); // a small model: its own line (window - reserve) is lower than the cap
    expect(tracker.status([]).compactLimit).toBe(32_000 - RESERVE_TOKENS);
    expect(tracker.status([]).limit).toBe(32_000);
    tracker.setSoftCap(Number.NaN);
    expect(tracker.status([]).compactLimit).toBe(32_000 - RESERVE_TOKENS); // invalid caps are ignored, never a tiny line
  });

  test("clip with a spill path never splits a surrogate pair, on either cut", () => {
    const path = "/tmp/x.live/outputs/t000_c0.txt";
    for (const pad of [0, 1, 2, 3])
      for (const end of ["", "y"]) {
        const c = clip("x".repeat(pad) + "🙂".repeat(25_000) + end, MAX_RESULT, path);
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(c)).toBe(false);
        expect(c.length).toBeLessThanOrEqual(MAX_RESULT);
        expect(c).toContain(path);
        expect(c.endsWith("🙂" + end)).toBe(true);
      }
  });

  test("clip with a spill path cuts on line boundaries, so no fragment passes for a real line", () => {
    const path = "/tmp/s.live/outputs/t000_c0.txt";
    const lines = Array.from({ length: 3_000 }, (_, i) => `src/file${i}.ts:${i}:const match = ${i};`);
    const c = clip(lines.join("\n"), MAX_RESULT, path);
    expect(c.length).toBeLessThanOrEqual(MAX_RESULT);
    const out = c.split("\n");
    const marker = out.findIndex((l) => /full output:/.test(l));
    expect(marker).toBeGreaterThan(0);
    const known = new Set(lines);
    for (const [i, l] of out.entries()) if (i !== marker) expect(known.has(l)).toBe(true);
    expect(out[0]).toBe(lines[0]!);
    expect(out.at(-1)).toBe(lines.at(-1)!);
  });

  test("clip falls back to the plain marker when max cannot hold the path", () => {
    const path = "/".padEnd(300, "p");
    const s = "abc\n".repeat(1_000);
    for (const max of [1, 10, 40, 41, 64, 120]) {
      const c = clip(s, max, path);
      expect(c.length).toBeLessThanOrEqual(max);
      expect(c).not.toContain("full output:");
    }
    const long = "z".repeat(50_000);
    expect(clip(long, 30_000, path).length).toBeLessThanOrEqual(30_000);
  });

  test("findCutPoint never cuts inside an assistant(tool_calls) + tool group", () => {
    const messages: Message[] = [user("go"), call("c1"), result("c1", "r".repeat(400)), assistant("ok")];
    // The recent window ends on the tool result, which is not a cut point: the walk falls back to its assistant.
    const keep = estimateMessageTokens(messages[3]!) + 1;
    const point = findCutPoint(messages, keep);
    expect(point.cut).toBe(1);
    expect(messages[point.cut]!.role).toBe("assistant");
    expect(noOrphans(messages.slice(point.cut))).toBe(true);
  });
});

describe("L3 context-resilience: errors and recovery", () => {
  test("the sanity guard keeps the original history when the summary does not shrink it", async () => {
    const messages: Message[] = [user("a"), assistant("b"), user("c"), assistant("d")];
    const provider = fake(() => "## Goal & Invariants\n" + "- a long summary ".repeat(8)); // longer than the history
    const keep = estimateMessagesTokens(messages.slice(2));
    const res = await compactMessages(messages, {
      provider,
      contextWindow: 10_000,
      keepRecentTokens: keep,
      signal: new AbortController().signal,
    });
    expect(res.skipped).toBe(true);
    expect(res.warning).toBe("compaction summary did not reduce context size; kept original history");
    expect(res.tokensAfter).toBe(res.tokensBefore);
    expect(res.messages).toEqual(messages); // the original objects, unchanged
    expect(res.messages[0]).toBe(messages[0] as Message);
    expect(res.firstKeptIndex).toBe(0);
  });

  test("a split compaction that cannot shrink is skipped too, and the history is untouched", async () => {
    const messages: Message[] = [user("one"), assistant("x"), user("two"), assistant("y".repeat(3_000))];
    // keepRecent picks the huge last answer: nothing can be summarized away.
    const res = await compactMessages(messages, {
      provider: fake(() => "SUMMARY"),
      contextWindow: 10_000,
      keepRecentTokens: 1,
      signal: new AbortController().signal,
    });
    expect(res.split).toBe(true);
    expect(res.skipped).toBe(true);
    expect(res.messages).toEqual(messages);
  });

  test("an abort during the split slices leaves the history and the provider calls alone", async () => {
    const messages = longTurn(6);
    const ctl = new AbortController();
    let calls = 0;
    const provider: Provider = async function* () {
      calls++;
      ctl.abort(); // aborted while the first distillation streams
      yield { type: "text", delta: "X" };
      yield { type: "done", message: { role: "assistant", content: "X" }, finishReason: "stop" };
    };
    await expect(
      compactMessages(messages, { provider, contextWindow: 6_000, keepRecentTokens: 1, signal: ctl.signal }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
    expect(messages.length).toBe(1 + 6 * 3);
  });

  test("a user-less history is never a split turn, so the emergency fallback keeps every tool_call paired", async () => {
    const messages: Message[] = [call("c1"), result("c1", "r1"), call("c2"), result("c2", "r2")];
    // No user message opens the turn: `cut` lands on an assistant, but there is no request to rebuild the history around.
    expect(findCutPoint(messages, 1)).toEqual({ cut: 2, turnStart: 0, split: false });
    const res = await compactMessages(messages, {
      provider: fake(() => new Error("HTTP 500: router down")),
      contextWindow: 10_000,
      keepRecentTokens: 1,
      allowFallback: true,
      signal: new AbortController().signal,
    });
    expect(res.fallback).toBe(true);
    expect(res.split).toBeUndefined();
    // The old fallback prepended messages[0] (assistant c1) while dropping its result: an orphaned tool_call.
    expect(noOrphans(res.messages)).toBe(true);
    expect(res.messages).toEqual([call("c2"), result("c2", "r2")]);
  });

  test("rate-limit answers never look like an overflow; effort errors never look like a reasoning rejection", () => {
    expect(isContextOverflowError(new Error("HTTP 413: too large"))).toBe(true);
    expect(isContextOverflowError({ status: 413 })).toBe(true);
    expect(isContextOverflowError({ code: "context_length_exceeded", message: "nope" })).toBe(true);
    expect(isContextOverflowError(new Error("HTTP 400: This model's maximum context length is 8192 tokens"))).toBe(
      true,
    );
    expect(isContextOverflowError(new Error("please reduce the length of the messages"))).toBe(true);
    expect(isContextOverflowError(new Error("the prompt is too long"))).toBe(true);
    expect(isContextOverflowError(new Error("input token count (9000) exceeds the maximum"))).toBe(true);
    expect(isContextOverflowError(new Error("exceeds the available context size"))).toBe(true);
    expect(isContextOverflowError(new Error("prompt is too long: 210000 tokens > 200000 maximum"))).toBe(true);
    // Never an overflow: the rate-limit family, even when the body also names a context problem.
    expect(isContextOverflowError(new Error("HTTP 429: rate limit exceeded"))).toBe(false);
    expect(isContextOverflowError(new Error("Rate limit reached; reduce the length of the messages"))).toBe(false);
    expect(isContextOverflowError(new Error("too many requests"))).toBe(false);
    expect(isContextOverflowError(new Error("throttled, try again"))).toBe(false);
    expect(isContextOverflowError({ status: 429, code: "context_length_exceeded" })).toBe(false);
    expect(isContextOverflowError(new Error("HTTP 500: boom"))).toBe(false);
    expect(isContextOverflowError("")).toBe(false);

    expect(isReasoningRejectError({ status: 400, message: "thinking block signature is invalid" })).toBe(true);
    expect(isReasoningRejectError(new Error("HTTP 400: encrypted reasoning content could not be decrypted"))).toBe(
      true,
    );
    expect(isReasoningRejectError(new Error("invalid request: thought signature mismatch"))).toBe(true);
    // An effort-validation 400 cannot be fixed by stripping history.
    expect(isReasoningRejectError(new Error("HTTP 400: reasoning_effort must be one of low|medium|high"))).toBe(false);
    expect(isReasoningRejectError(new Error("HTTP 400: unsupported reasoning effort value"))).toBe(false);
    // A 500, or a 400 that says nothing about reasoning, is not a reasoning rejection.
    expect(isReasoningRejectError(new Error("HTTP 500: signature store unavailable"))).toBe(false);
    expect(isReasoningRejectError(new Error("HTTP 400: invalid tool schema"))).toBe(false);
    expect(isReasoningRejectError(new Error("400: reasoning looks wrong"))).toBe(false);
  });

  test("a reasoning rejection is recognized from the invalid_request_error code alone or an underscored body", () => {
    // No HTTP status: the OpenAI error code is the only invalid-request marker.
    expect(isReasoningRejectError({ code: "invalid_request_error", message: "invalid thinking signature" })).toBe(true);
    expect(isReasoningRejectError({ code: "invalid_request_error", message: "thinking block is invalid" })).toBe(true);
    // Vendors also spell the code with an underscore inside the message body.
    expect(isReasoningRejectError(new Error("invalid_request_error: thinking signature mismatch"))).toBe(true);
    // The invalid-request marker alone is not enough: the error must name reasoning data, and an effort error still loses.
    expect(isReasoningRejectError({ code: "invalid_request_error", message: "invalid tool schema" })).toBe(false);
    expect(
      isReasoningRejectError({ code: "invalid_request_error", message: "reasoning_effort must be low|high" }),
    ).toBe(false);
    expect(isReasoningRejectError({ code: "server_error", message: "invalid thinking signature" })).toBe(false);
  });

  test("the agent retries once after onModelError and never loops", async () => {
    const attempts: { overflowRetried: boolean; reasoningRetried: boolean }[] = [];
    const make = (
      hook: (attempt: {
        overflowRetried: boolean;
        reasoningRetried: boolean;
      }) => { kind: "overflow" | "reasoning" } | "fail",
      replies: (Error | string)[] = [new Error("HTTP 413: too large"), "recovered"],
    ) => {
      const events: AgentEvent[] = [];
      let n = 0;
      const provider: Provider = async function* () {
        const r = replies[n++];
        if (r instanceof Error) throw r;
        yield { type: "done", message: { role: "assistant", content: r ?? "" }, finishReason: "stop" };
      };
      const agent = createAgent({
        provider,
        tools: [],
        cwd: "/tmp",
        approve: async () => "yes",
        onEvent: (e) => events.push(e),
        onModelError: async (_err, messages, _signal, attempt) => {
          attempts.push(attempt);
          const verdict = hook(attempt);
          return verdict === "fail"
            ? { action: "fail" }
            : { action: "retry", messages: messages.slice(0, 1), kind: verdict.kind };
        },
      });
      return { agent, events, calls: () => n };
    };
    const ok = make(() => ({ kind: "overflow" }));
    await ok.agent.prompt("hi");
    expect(ok.calls()).toBe(2); // one retry
    expect(ok.events.some((e) => e.type === "error")).toBe(false);
    expect(ok.agent.messages.at(-1)).toMatchObject({ role: "assistant", content: "recovered" });
    expect(attempts[0]).toEqual({ overflowRetried: false, reasoningRetried: false });

    // A hook that keeps asking for the same retry must not produce a second one: the turn fails after exactly two calls.
    attempts.length = 0;
    const loop = make(
      () => ({ kind: "overflow" }),
      [new Error("HTTP 413: too large"), new Error("HTTP 413: still too large")],
    );
    await loop.agent.prompt("hi");
    expect(loop.calls()).toBe(2);
    expect(loop.events.some((e) => e.type === "error")).toBe(true);
    expect(attempts.at(-1)).toEqual({ overflowRetried: true, reasoningRetried: false });
  });

  test("an aborted run is never retried, even when the hook asks for one", async () => {
    let calls = 0;
    const events: AgentEvent[] = [];
    const provider: Provider = async function* () {
      calls++;
      throw new Error("HTTP 413: too large");
    };
    const agent: ReturnType<typeof createAgent> = createAgent({
      provider,
      tools: [],
      cwd: "/tmp",
      approve: async () => "yes",
      onEvent: (e) => events.push(e),
      // The hook cancels the run and then still asks for a retry: the agent must not send a second request.
      onModelError: async () => {
        agent.abort();
        return { action: "retry", messages: [{ role: "user", content: "replaced" }], kind: "overflow" };
      },
    });
    await agent.prompt("hi");
    expect(calls).toBe(1);
    expect(agent.messages).toEqual([]); // the unanswered prompt was retracted, as any aborted run does
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  test("spillOutput is called only for an oversized result, and a failing spill never breaks the call", async () => {
    const big = "z".repeat(MAX_RESULT + 500);
    const calls: { name: string; index: number; turn: number; length: number }[] = [];
    const events: AgentEvent[] = [];
    const bigCall = (): ToolCall[] => [{ id: "c1", type: "function", function: { name: "big", arguments: "{}" } }];
    const tool: Tool = {
      name: "big",
      description: "returns a lot",
      parameters: { type: "object", properties: {} },
      async run() {
        return big;
      },
    };
    let n = 0;
    const provider: Provider = async function* () {
      n++;
      const message: AssistantMessage =
        n === 1 ? { role: "assistant", content: null, tool_calls: bigCall() } : { role: "assistant", content: "done" };
      yield { type: "done", message, finishReason: n === 1 ? "tool_calls" : "stop" };
    };
    const agent = createAgent({
      provider,
      tools: [tool],
      cwd: "/tmp",
      approve: async () => "yes",
      onEvent: (e) => events.push(e),
      spillOutput: async (name, index, turn, full) => {
        calls.push({ name, index, turn, length: full.length });
        return "/tmp/session.live/outputs/t000_c0.txt";
      },
    });
    await agent.prompt("go");
    expect(calls).toEqual([{ name: "big", index: 0, turn: 0, length: big.length }]);
    const content = (agent.messages.find((m) => m.role === "tool") as Extract<Message, { role: "tool" }>).content;
    expect(content.length).toBeLessThanOrEqual(MAX_RESULT);
    expect(content).toContain("full output: /tmp/session.live/outputs/t000_c0.txt");

    // The write fails: the run continues with the plain clipped result.
    const failing: AgentEvent[] = [];
    let m = 0;
    const agent2 = createAgent({
      provider: async function* () {
        m++;
        const message: AssistantMessage =
          m === 1
            ? { role: "assistant", content: null, tool_calls: bigCall() }
            : { role: "assistant", content: "done" };
        yield { type: "done", message, finishReason: m === 1 ? "tool_calls" : "stop" };
      },
      tools: [tool],
      cwd: "/tmp",
      approve: async () => "yes",
      onEvent: (e) => failing.push(e),
      spillOutput: async () => {
        throw new Error("EACCES: permission denied");
      },
    });
    await agent2.prompt("go");
    const content2 = (agent2.messages.find((x) => x.role === "tool") as Extract<Message, { role: "tool" }>).content;
    expect(content2).not.toContain("full output:");
    expect(content2).toContain("clipped");
    expect(agent2.messages.at(-1)).toMatchObject({ role: "assistant", content: "done" });
    expect(failing.some((e) => e.type === "error")).toBe(false);
  });
});

describe("L4 context-resilience: real-world edges", () => {
  test("a single 30-tool-call user turn compacts without orphaning a tool_call_id", async () => {
    const messages = longTurn(30, 900);
    const provider = fake(SUMMARIES);
    const res = await compactMessages(messages, {
      provider,
      contextWindow: 6_000,
      keepRecentTokens: 1,
      signal: new AbortController().signal,
    });
    expect(res.split).toBe(true);
    expect(res.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(noOrphans(res.messages)).toBe(true);
    expect(noAdjacentUsers(res.messages)).toBe(true);
    // The kept tail never starts on a tool message and never loses a result its assistant still names.
    expect(res.messages[1]!.role).toBe("assistant");
    expect(res.tokensAfter).toBeLessThan(res.tokensBefore);
  });

  test("a dangling tool call (no result yet) returns cut: 0", () => {
    expect(findCutPoint([user("go"), call("c1"), result("c1", "ok"), call("c2")], 1)).toEqual({
      cut: 0,
      turnStart: 0,
      split: false,
    });
    expect(findCutPoint([], 10)).toEqual({ cut: 0, turnStart: 0, split: false });
    expect(findCutPoint([user("only")], 1_000_000)).toEqual({ cut: 0, turnStart: 0, split: false });
  });

  test("split-turn compaction combines with a chunked map-reduce for the older turns", async () => {
    const older = Array.from({ length: 16 }, (_, i) => [
      user(`turn ${i}`),
      assistant(`answer ${i} ${"q".repeat(3_000)}`),
    ]).flat();
    const messages = [...older, ...longTurn(4, 500)];
    const calls: Call[] = [];
    const provider = fake(SUMMARIES, calls);
    const res = await compactMessages(messages, {
      provider,
      contextWindow: 6_000,
      keepRecentTokens: 1,
      signal: new AbortController().signal,
    });
    expect(res.split).toBe(true);
    expect(res.chunks).toBeGreaterThan(2); // K map calls for the history + 1 reduce + the early-steps slice
    expect(calls.length).toBe(res.chunks + 1);
    for (const c of calls) expect(c.tools).toEqual([]);
    expect(res.messages[0]!.content as string).toContain("## Current Turn (Earlier Steps)");
    expect(noOrphans(res.messages)).toBe(true);
    expect(res.messages.at(-1)).toEqual(messages.at(-1)!);
  });

  test("the compacted messages are exactly the ones a resumed session would rebuild", async () => {
    // The summary is a user message followed by an assistant message: the sequence every chat template accepts, no merge needed.
    const messages: Message[] = [user("older"), assistant("done"), ...longTurn(4)];
    const res = await compactMessages(messages, {
      provider: fake((n) => (n === 1 ? "HISTORY" : "SPLIT")),
      contextWindow: 6_000,
      keepRecentTokens: 1,
      signal: new AbortController().signal,
    });
    expect(res.messages[0]!.role).toBe("user");
    expect(
      (res.messages[0]!.content as string).startsWith(
        "[Context summary from earlier turns]\n\nHISTORY\n\n## Current Turn (Earlier Steps)\nSPLIT",
      ),
    ).toBe(true);
    expect(res.messages[1]!.role).toBe("assistant");
    expect(noAdjacentUsers(res.messages)).toBe(true);
  });

  test("a second split-turn compaction with no older history carries the prior summary without a blank request", async () => {
    // The shape a resumed split-compacted turn has: messages[0] is the compaction summary, the kept tail opens at an assistant.
    const prior = "## Goal & Invariants\n- keep the API stable";
    const messages: Message[] = [user(`[Context summary from earlier turns]\n\n${prior}`), ...longTurn(5).slice(1)];
    const calls: Call[] = [];
    const provider = fake(SUMMARIES, calls);
    const res = await compactMessages(messages, {
      provider,
      contextWindow: 6_000,
      keepRecentTokens: 1,
      previousSummary: prior,
      signal: new AbortController().signal,
    });
    expect(res.split).toBe(true);
    expect(res.messages[0]!.role).toBe("user");
    // Only the turn's earlier steps need a provider call; the empty history slice must not become `{ role: "user", content: "" }`.
    expect(calls.length).toBe(1);
    for (const c of calls) expect((c.messages[1]!.content as string).length).toBeGreaterThan(0);
    expect(res.summary.startsWith(prior)).toBe(true);
    expect(res.summary).toContain("## Current Turn (Earlier Steps)");
    expect((res.messages[0]!.content as string).startsWith("[Context summary from earlier turns]")).toBe(true);
    expect(noOrphans(res.messages)).toBe(true);
    expect(res.tokensAfter).toBeLessThan(res.tokensBefore);
  });

  test("a repeated split-turn compaction keeps one earlier-steps block and re-distils the first", async () => {
    // The same long turn is compacted twice: the first split summary becomes message 0 AND the second call's
    // `previousSummary`. Carried whole, its marker block would stack beside the new one on every split.
    const calls: Call[] = [];
    const provider = fake(SUMMARIES, calls);
    const first = await compactMessages([user("older"), assistant("done"), ...longTurn(8, 900)], {
      provider,
      contextWindow: 6_000,
      keepRecentTokens: 1,
      signal: new AbortController().signal,
    });
    expect(first.split).toBe(true);
    expect(first.summary.startsWith("## Goal & Invariants")).toBe(true);
    expect(first.summary.split(SPLIT_HEADER)).toHaveLength(2);
    const continued: Message[] = [...first.messages];
    for (let i = 100; i < 106; i++)
      continued.push(call(`c${i}`), result(`c${i}`, `output ${i} `.repeat(90)), assistant(`step ${i} done`));
    const second = await compactMessages(continued, {
      provider,
      contextWindow: 6_000,
      keepRecentTokens: 1,
      previousSummary: first.summary,
      signal: new AbortController().signal,
    });
    expect(second.split).toBe(true);
    // Exactly one marker block, one copy of the prior-turns five sections, and no verbatim copy of the first early summary.
    expect(second.summary.split(SPLIT_HEADER)).toHaveLength(2);
    expect(second.summary.split("## Goal & Invariants")).toHaveLength(2);
    expect(second.summary).not.toContain("SPLIT-2");
    expect(second.summary).toContain("SPLIT-3");
    // The first early block is an input of the new one (call 2 summarized the old block, call 3 replaces it).
    expect(calls[2]!.messages[1]!.content).toContain("SPLIT-2");
    expect(noOrphans(second.messages)).toBe(true);
    expect(noAdjacentUsers(second.messages)).toBe(true);
    expect(second.tokensAfter).toBeLessThan(second.tokensBefore);
  });

  test("an oversized single-turn prefix is map-reduced at safe assistant boundaries", async () => {
    // Pruning cannot shrink tool_call arguments: 16 write() calls with large payloads leave one huge turn with no user boundary.
    const messages: Message[] = [user("write all the files")];
    for (let i = 0; i < 16; i++) {
      messages.push(
        call(`b${i}`, "write", { path: `src/f${i}.ts`, content: `export const v${i} = "${"x".repeat(2_000)}";` }),
        result(`b${i}`, "ok"),
        assistant(`step ${i} done`),
      );
    }
    const calls: Call[] = [];
    const res = await compactMessages(messages, {
      provider: fake(SUMMARIES, calls),
      contextWindow: 10_000, // chunkBudget = 4_500 tokens, far under the prefix
      keepRecentTokens: 1,
      signal: new AbortController().signal,
    });
    expect(res.split).toBe(true);
    expect(res.chunks).toBeGreaterThan(1); // map-reduce, not one oversized single-shot request
    expect(calls.length).toBe(res.chunks + 1);
    const maps = calls.slice(0, res.chunks).map((c) => c.messages[1]!.content as string);
    for (const m of maps) expect(m.length).toBeGreaterThan(0);
    // Each chunk carries a slice of the calls; none may send the whole turn (the old behavior: one oversized chunk).
    expect(maps.every((m) => !(m.includes("(b0)") && m.includes("(b15)")))).toBe(true);
    expect(maps.join("\n")).toContain("(b0)");
    expect(maps.join("\n")).toContain("(b15)");
    expect(noOrphans(res.messages)).toBe(true);
  });
});
