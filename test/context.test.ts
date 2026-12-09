// Black-box tests for the context engine (plan-memory-context.md §5.4).
import { describe, expect, test } from "bun:test";
import {
  COMPACT_THRESHOLD, MIN_TOOL_PRUNE_CHARS, PRUNE_THRESHOLD, compactMessages, createContextTracker, estimateMessageTokens,
  estimateMessagesTokens, estimateTextTokens, findCutIndex, pruneToolResults,
} from "../src/context.ts";
import type { Message, Provider, ToolSchema } from "../src/provider.ts";

type Call = { messages: Message[]; tools: ToolSchema[] };
const fake = (reply: (n: number) => string | Error, calls: Call[] = []): Provider =>
  async function* (messages, tools) {
    calls.push({ messages, tools });
    const text = reply(calls.length);
    if (text instanceof Error) throw text;
    yield { type: "text", delta: text };
    yield { type: "done", message: { role: "assistant", content: text }, finishReason: "stop" };
  };

const user = (content: string): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content });
const call = (id: string, name: string, args: object): Message => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});
const result = (id: string, content: string): Message => ({ role: "tool", tool_call_id: id, content });

function turn(i: number, chars = 400): Message[] {
  return [
    user(`turn ${i}: inspect the module and report`),
    call(`c${i}`, "read", { path: `src/m${i}.ts` }),
    result(`c${i}`, `content ${i} `.repeat(Math.ceil(chars / 11))),
    assistant(`module ${i} looks fine`),
  ];
}

const noAdjacentUsers = (messages: readonly Message[]) => messages.every((m, i) => !(m.role === "user" && messages[i - 1]?.role === "user"));

describe("L1 contract basics", () => {
  test("token estimation orders prose < code < Vietnamese per character", () => {
    expect(estimateTextTokens("")).toBe(0);
    const prose = "the quick brown fox jumps over the lazy dog every single morning";
    const code = "const {a,b}=f(x);if(a&&b){return a[0]+b[1];}".padEnd(prose.length, "x");
    const vn = "con cáo nâu nhảy qua con chó lười biếng mỗi buổi sáng".padEnd(prose.length, "a");
    const perChar = (s: string) => estimateTextTokens(s) / s.length;
    expect(perChar(code)).toBeGreaterThan(perChar(prose));
    expect(perChar(vn)).toBeGreaterThan(perChar(prose));
  });

  test("the tracker switches from estimate to usage and accounts for messages appended after the call", () => {
    const tracker = createContextTracker({ contextWindow: 10_000, system: "sys" });
    const messages: Message[] = [user("hello")];
    const first = tracker.status(messages);
    expect(first.source).toBe("estimate");
    expect(first.used).toBeGreaterThan(0);
    tracker.recordUsage({ prompt_tokens: 100, completion_tokens: 20, cached_tokens: 64 }, messages.length);
    const used = tracker.status(messages);
    expect(used).toMatchObject({ source: "usage", used: 120, cachedTokens: 64 });
    expect(used.percent).toBe(1);
    messages.push(result("x", "a large tool output ".repeat(100)));
    expect(tracker.status(messages).used).toBeGreaterThan(120);
    tracker.reset();
    expect(tracker.status(messages).source).toBe("estimate");
  });

  test("prune replaces only the old tool result, with the documented stub", () => {
    const big = "x".repeat(MIN_TOOL_PRUNE_CHARS * 2);
    const messages: Message[] = [
      user("start"),
      call("c1", "read", { path: "src/x.ts" }),
      result("c1", big),
      assistant("done"),
      user("next"),
      assistant("ok"),
    ];
    const res = pruneToolResults(messages, { contextWindow: 1_000, targetTokens: 1, keepRecentTokens: 1 });
    expect(res.prunedCount).toBe(1);
    expect(res.tokensAfter).toBeLessThan(res.tokensBefore);
    const stub = res.messages[2] as Extract<Message, { role: "tool" }>;
    expect(stub.content).toBe(`[pruned: read src/x.ts (${big.length} chars, 1 lines) — re-run if needed]`);
    expect(messages[2]).toEqual(result("c1", big)); // input untouched
    expect(res.messages[1]).toBe(messages[1] as Message); // assistant untouched
  });

  test("compact produces a five-section summary merged into the kept user turn", async () => {
    // A real history is far larger than the summary it is replaced with (the sanity guard rejects a summary that does not
    // shrink the prompt), and the recent window covers the LAST turn, so the cut lands on its user message.
    const messages: Message[] = [user("old question"), assistant(`old answer ${"d".repeat(4_000)}`), user("recent question"), assistant("recent answer")];
    const calls: Call[] = [];
    const provider = fake(() => "## Goal & Invariants\n- G\n## Decisions & Rationale\n- D\n## Files & Symbols\n- F\n## Verified Facts & Dead Ends\n- V\n## Active Work & Next Step\n- A", calls);
    const res = await compactMessages(messages, {
      provider,
      contextWindow: 10_000,
      keepRecentTokens: estimateMessagesTokens(messages.slice(2)),
      signal: new AbortController().signal,
    });
    expect(res.chunks).toBe(1);
    expect(res.firstKeptIndex).toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tools).toEqual([]);
    expect(res.messages[0]!.role).toBe("user");
    const text = res.messages[0]!.content as string;
    expect(text.indexOf("[Context summary from earlier turns]")).toBe(0);
    expect(text).toContain("recent question");
    expect(text).toContain("## Active Work & Next Step");
    expect(noAdjacentUsers(res.messages)).toBe(true);
  });
});

describe("L2 format and framing", () => {
  test("findCutIndex always returns 0 or a user boundary and never splits a tool group", () => {
    const withTools: Message[] = [user("a"), assistant("x"), user("b"), call("c1", "read", { path: "p" }), result("c1", "r"), assistant("y"), user("c"), assistant("z")];
    expect(findCutIndex(withTools, 1_000_000)).toBe(0);
    const cuts = new Set<number>();
    for (let keep = 0; keep <= 200; keep++) {
      const cut = findCutIndex(withTools, keep);
      cuts.add(cut);
      expect(cut === 0 || withTools[cut]!.role === "user").toBe(true);
      expect(withTools.length - cut).toBeGreaterThan(0);
      if (cut === 2) {
        // The kept tail starts at the user turn and still carries the whole assistant(tool_calls)+tool group.
        expect(withTools[2]!.role).toBe("user");
        expect(withTools[3]!.role).toBe("assistant");
        expect((withTools[3] as Extract<Message, { role: "assistant" }>).tool_calls).toHaveLength(1);
        expect(withTools[4]!.role).toBe("tool");
        expect(withTools[5]!.role).toBe("assistant");
      }
    }
    expect([...cuts].every((c) => [0, 2, 6].includes(c))).toBe(true);
    expect(cuts.has(6)).toBe(true); // keep 0 keeps at least the latest user turn
  });

  test("duplicate reads are pruned from the older side, and a later write supersedes the read", () => {
    const big = "y".repeat(2_000);
    const messages: Message[] = [
      user("start"),
      call("s1", "shell", { command: "cat big.log" }),
      result("s1", "z".repeat(2_000)),
      assistant("shell done"),
      call("r1", "read", { path: "a.ts" }),
      result("r1", big),
      call("w1", "write", { path: "a.ts", content: "new" }),
      result("w1", "wrote 3 bytes to a.ts"),
      user("next"),
      assistant("ok"),
    ];
    const before = estimateMessagesTokens(messages);
    const res = pruneToolResults(messages, { contextWindow: 100_000, targetTokens: before - 100, keepRecentTokens: 1 });
    expect(res.prunedCount).toBe(1);
    expect((res.messages[5] as Extract<Message, { role: "tool" }>).content).toContain("[pruned: read a.ts");
    expect((res.messages[2] as Extract<Message, { role: "tool" }>).content).toBe("z".repeat(2_000)); // the older shell stays: dedup ran first
  });

  test("a kept first user turn is merged with the summary (no consecutive user turns)", async () => {
    const messages: Message[] = [user("old"), assistant("a".repeat(400)), user("new"), assistant("b")];
    const provider = fake(() => "SUMMARY");
    const res = await compactMessages(messages, {
      provider,
      contextWindow: 10_000,
      keepRecentTokens: estimateMessagesTokens(messages.slice(2)), // the last turn is recent: the cut keeps its user message
      signal: new AbortController().signal,
    });
    expect(res.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(res.messages[0]!.content).toBe("[Context summary from earlier turns]\n\nSUMMARY\n\nnew");
    expect(noAdjacentUsers(res.messages)).toBe(true);
  });
});

describe("L3 errors and recovery", () => {
  test("a large older slice is distilled as a map-reduce (chunks > 1, tools: [])", async () => {
    const messages = Array.from({ length: 20 }, (_, i) => turn(i, 1_200)).flat();
    messages.push(user("recent"), assistant("last"));
    const calls: Call[] = [];
    const provider = fake((n) => `## Goal & Invariants\n- summary ${n}`, calls);
    const res = await compactMessages(messages, {
      provider,
      contextWindow: 6_000,
      keepRecentTokens: estimateMessagesTokens(messages.slice(-2)), // keep the last turn whole: the cut opens at its user message
      signal: new AbortController().signal,
    });
    expect(res.chunks).toBeGreaterThan(1);
    expect(calls).toHaveLength(res.chunks + 1); // K map calls + 1 reduce
    for (const c of calls) expect(c.tools).toEqual([]);
    expect(res.summary).toBe(`## Goal & Invariants\n- summary ${calls.length}`);
    expect(res.tokensAfter).toBeLessThan(res.tokensBefore);
  });

  test("incremental compaction passes the previous summary into the prompt", async () => {
    const calls: Call[] = [];
    const provider = fake(() => "MERGED", calls);
    const messages = [user("old"), assistant("a".repeat(4_000)), user("new"), assistant("b")];
    const res = await compactMessages(messages, {
      provider,
      contextWindow: 10_000,
      previousSummary: "PREVIOUS-INVARIANT-9443",
      keepRecentTokens: estimateMessagesTokens(messages.slice(2)),
      signal: new AbortController().signal,
    });
    const system = calls[0]!.messages[0]!;
    expect(system.role).toBe("system");
    expect(system.content).toContain("PREVIOUS-INVARIANT-9443");
    expect(system.content).toContain("incremental merge");
    expect(res.summary).toBe("MERGED");
  });

  test("emergency fallback truncates with a warning only when allowed", async () => {
    const messages = [user("old"), assistant("a"), user("new"), assistant("b")];
    const provider = fake(() => new Error("HTTP 400: context too long"));
    const res = await compactMessages(messages, {
      provider,
      contextWindow: 10_000,
      keepRecentTokens: 1,
      allowFallback: true,
      signal: new AbortController().signal,
    });
    expect(res.fallback).toBe(true);
    expect(res.chunks).toBe(0);
    expect(res.warning).toBe("compaction failed (HTTP 400: context too long); fell back to truncation");
    expect(res.messages).toEqual([user("new"), assistant("b")]);
    const withPrev = await compactMessages(messages, {
      provider,
      contextWindow: 10_000,
      previousSummary: "OLD SUMMARY",
      keepRecentTokens: 1,
      allowFallback: true,
      signal: new AbortController().signal,
    });
    expect((withPrev.messages[0]!.content as string).indexOf("OLD SUMMARY")).toBeGreaterThan(0);
    expect(noAdjacentUsers(withPrev.messages)).toBe(true);
    await expect(
      compactMessages(messages, { provider, contextWindow: 10_000, keepRecentTokens: 1, signal: new AbortController().signal }),
    ).rejects.toThrow("HTTP 400");
  });

  test("an empty summary and an aborted signal are handled", async () => {
    const messages = [user("old"), assistant("a"), user("new"), assistant("b")];
    const empty = fake(() => "");
    await expect(
      compactMessages(messages, { provider: empty, contextWindow: 10_000, keepRecentTokens: 1, signal: new AbortController().signal }),
    ).rejects.toThrow(/empty summary/);

    const calls: Call[] = [];
    const provider = fake(() => "never", calls);
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      compactMessages(messages, { provider, contextWindow: 10_000, keepRecentTokens: 1, signal: aborted.signal }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
    expect(messages).toHaveLength(4);
  });
});

describe("L4 real-world edges", () => {
  test("reasoning fields and extra_content survive pruning byte-identical", () => {
    const rich: Message = {
      role: "assistant",
      content: null,
      tool_calls: [{
        id: "c1",
        type: "function",
        function: { name: "read", arguments: '{"path":"src/x.ts"}' },
        extra_content: { thought_signature: "sig-123" },
      }],
      reasoning: "the raw reasoning",
      reasoning_content: "deepseek reasoning",
      reasoning_details: [{ type: "reasoning.text", text: "detail", signature: "s" }],
    };
    const messages: Message[] = [user("start"), rich, result("c1", "x".repeat(2_000)), assistant("done"), user("next"), assistant("ok")];
    const res = pruneToolResults(messages, { contextWindow: 5_000, targetTokens: 1, keepRecentTokens: 1 });
    expect(res.prunedCount).toBe(1);
    expect(res.messages[1]).toEqual(rich);
    const kept = res.messages[1] as Extract<Message, { role: "assistant" }>;
    expect(kept.reasoning).toBe("the raw reasoning");
    expect(kept.reasoning_content).toBe("deepseek reasoning");
    expect(kept.reasoning_details).toEqual([{ type: "reasoning.text", text: "detail", signature: "s" }]);
    expect(kept.tool_calls![0]!.extra_content).toEqual({ thought_signature: "sig-123" });
  });

  test("hysteresis: a second prune below the target does nothing", () => {
    const messages = [user("start"), call("c1", "read", { path: "x" }), result("c1", "q".repeat(1_000)), assistant("a"), user("next"), assistant("b")];
    const first = pruneToolResults(messages, { contextWindow: 5_000, targetTokens: 1, keepRecentTokens: 1 });
    expect(first.prunedCount).toBe(1);
    const second = pruneToolResults(first.messages, { contextWindow: 5_000, targetTokens: first.tokensAfter, keepRecentTokens: 1 });
    expect(second.prunedCount).toBe(0);
    expect(second.messages).toEqual(first.messages);
  });

  test("a single huge turn over the chunk budget still compacts", async () => {
    const huge = "w".repeat(60_000);
    const messages: Message[] = [
      user("start"),
      assistant("ok"),
      user("huge turn"),
      call("h1", "read", { path: "huge.ts" }),
      result("h1", huge),
      assistant("read it"),
      user("recent"),
      assistant("last"),
    ];
    const calls: Call[] = [];
    const provider = fake((n) => `SUMMARY-${n}`, calls);
    const res = await compactMessages(messages, { provider, contextWindow: 4_000, keepRecentTokens: 1, signal: new AbortController().signal });
    expect(res.chunks).toBeGreaterThanOrEqual(1);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(res.tokensAfter).toBeLessThan(res.tokensBefore);
    expect(res.messages.at(-1)).toEqual(assistant("last"));
    expect(res.messages.some((m) => m.role === "tool" && m.content.length > 1_000)).toBe(false);
  });

  test("pass 2 leaves a small non-duplicate tool result alone, and prunes one exactly at the 400-char line", () => {
    const small = "s".repeat(MIN_TOOL_PRUNE_CHARS - 1); // a unique read: pass 1 has nothing to prune
    const messages: Message[] = [
      user("start"),
      call("c1", "read", { path: "src/small.ts" }),
      result("c1", small),
      assistant("ok"),
      user("next"),
      assistant("done"),
    ];
    // targetTokens 1 keeps the prompt over the target for the whole prune, so pass 2 runs and would take this result
    // if the size guard were missing.
    const kept = pruneToolResults(messages, { contextWindow: 10_000, targetTokens: 1, keepRecentTokens: 1 });
    expect(kept.tokensBefore).toBeGreaterThan(1);
    expect(kept.prunedCount).toBe(0);
    expect(kept.messages[2]).toEqual(result("c1", small));
    expect(kept.tokensAfter).toBe(kept.tokensBefore);
    // The contract is `content.length >= MIN_TOOL_PRUNE_CHARS`: at the line it is prunable, one char under it is not.
    const atLine = "t".repeat(MIN_TOOL_PRUNE_CHARS);
    const boundary: Message[] = [
      user("start"),
      call("c2", "read", { path: "src/edge.ts" }),
      result("c2", atLine),
      assistant("ok"),
      user("next"),
      assistant("done"),
    ];
    const pruned = pruneToolResults(boundary, { contextWindow: 10_000, targetTokens: 1, keepRecentTokens: 1 });
    expect(pruned.prunedCount).toBe(1);
    expect((pruned.messages[2] as Extract<Message, { role: "tool" }>).content).toContain("[pruned: read src/edge.ts");
  });

  test("constants and message estimates keep their documented shape", () => {
    expect(PRUNE_THRESHOLD).toBe(0.6);
    expect(COMPACT_THRESHOLD).toBe(0.8);
    const withTools = estimateMessageTokens(call("c", "read", { path: "a".repeat(100) }));
    expect(withTools).toBeGreaterThan(estimateMessageTokens(assistant("")));
  });
});
