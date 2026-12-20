// The eval scenarios: six deterministic synthetic suites + real-session replay.
// See docs/plan-context-eval-v2.md §3.5. Every suite is offline: it only calls ctx.provider (a scripted fake in tests)
// and writes memory/sessions exclusively under the sandbox HOME/cwd the runner handed it.
import { createAgent, type AgentEvent } from "../../src/agent.ts";
import {
  SPLIT_HEADER, compactMessages, createContextTracker, estimateMessagesTokens, findCutIndex, findCutPoint,
  pruneToolResults, type UsageFingerprint,
} from "../../src/context.ts";
import {
  MAX_INDEX_CHARS, appendMemoryNote, distillMemoryFromSummary, listShards, readCombinedMemoryIndex, readShard, recallMemory,
} from "../../src/memory.ts";
import { buildSystem } from "../../src/prompt.ts";
import type { Message, Provider, Usage } from "../../src/provider.ts";
import { buildSessionContext, loadSession } from "../../src/session.ts";
import { memory as memoryTool } from "../../src/tools/memory.ts";
import type { Tool } from "../../src/tools/index.ts";
import { checkStructuralInvariants, scoreProbe } from "./scoring.ts";
import type {
  InvariantResult, JudgeFn, JudgeScore, PipelineMetrics, Probe, ProbeResult, ProviderStats, SuiteContext, SuiteDefinition,
  SuiteOutcome,
} from "./types.ts";

const NOW = new Date(2026, 11, 9, 12, 0, 0); // fixed local date, so fixtures never depend on the wall clock

const ok = (name: string, pass: boolean, detail?: string): InvariantResult => ({
  name,
  pass,
  ...(detail !== undefined ? { detail } : {}),
});

const ratio = (passed: number, total: number) => (total > 0 ? passed / total : 1);
const percent = (before: number, after: number) => (before > 0 ? Math.round((1 - after / before) * 100) : 0);

function seededRnd(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

// One scripted request: the streamed answer plus the router's usage record.
async function ask(provider: Provider, messages: readonly Message[], question: string, signal: AbortSignal): Promise<{ answer: string; usage?: Usage }> {
  let answer = "";
  let usage: Usage | undefined;
  for await (const ev of provider([...messages, { role: "user", content: question }], [], signal)) {
    if (ev.type === "text") answer += ev.delta;
    else if (ev.type === "done") {
      usage = ev.usage;
      if (!answer) answer = ev.message.content ?? "";
    }
  }
  return { answer, ...(usage ? { usage } : {}) };
}

// Deterministic scoring for every probe; continuity answers additionally reach the judge when it is enabled.
async function runProbes(
  provider: Provider,
  messages: readonly Message[],
  probes: readonly Probe[],
  signal: AbortSignal,
  judge?: JudgeFn,
): Promise<ProbeResult[]> {
  const out: ProbeResult[] = [];
  for (const probe of probes) {
    const { answer } = await ask(provider, messages, probe.question, signal);
    const result = scoreProbe(answer, probe);
    if (judge && probe.kind === "continuity") {
      result.judge = await judge({ kind: "continuity", text: answer, question: probe.question });
    }
    out.push(result);
  }
  return out;
}

async function judgeSummary(summary: string, judge?: JudgeFn): Promise<JudgeScore | undefined> {
  if (!judge || !summary.trim()) return undefined;
  return judge({ kind: "summary", text: summary });
}

function pipelineOf(input: {
  name: string;
  messages: Message[];
  probes: ProbeResult[];
  invariants: InvariantResult[];
  tokensBefore: number;
  tokensAfter: number;
  chunks: number;
  stats: { calls: number; latencyMs: number };
  split?: boolean;
  skipped?: boolean;
  warning?: string;
  judge?: JudgeScore;
}): PipelineMetrics {
  return {
    name: input.name,
    score: ratio(input.probes.filter((p) => p.pass).length, input.probes.length),
    probes: input.probes,
    invariants: input.invariants,
    tokensBefore: input.tokensBefore,
    tokensAfter: input.tokensAfter,
    reductionPercent: percent(input.tokensBefore, input.tokensAfter),
    chunks: input.chunks,
    calls: input.stats.calls,
    latencyMs: input.stats.latencyMs,
    ...(input.split !== undefined ? { split: input.split } : {}),
    ...(input.skipped !== undefined ? { skipped: input.skipped } : {}),
    ...(input.warning !== undefined ? { warning: input.warning } : {}),
    ...(input.judge ? { judge: input.judge } : {}),
  };
}

// A deterministic 60-turn coding transcript with four planted needles (the original eval's fixture).
function basicTranscript(): Message[] {
  const messages: Message[] = [];
  const rnd = seededRnd(0x5eed);
  const noise = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      `line ${i + 1}: ${
        ["const value = compute(input);", "if (state.failed) return retry(state);", "// TODO alignment", "struct Frame { int16_t axis; };"][i % 4]
      }`).join("\n");
  const tool = (id: string, name: string, argsText: string, output: string) => {
    messages.push({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: argsText } }] });
    messages.push({ role: "tool", tool_call_id: id, content: output });
  };
  for (let turn = 0; turn < 60; turn++) {
    if (turn === 2) {
      messages.push({ role: "user", content: "Hard rule for this project: never add external dependencies. The target port is 9443." });
      messages.push({ role: "assistant", content: "Understood: no new dependencies, port 9443." });
    }
    if (turn === 17) {
      messages.push({ role: "user", content: "The handshake is flaky under concurrent connects." });
      messages.push({ role: "assistant", content: "I tried approach X in src/auth.ts:42; it failed with E_SIG_MISMATCH. That is a dead end, do not repeat it." });
    }
    if (turn === 31) {
      messages.push({ role: "user", content: "Add the request timeout on the server entry point." });
      messages.push({ role: "assistant", content: "Modified src/server.ts:18-46 (symbol startServer) to add a 30s timeout." });
    }
    if (turn === 48) {
      messages.push({ role: "user", content: "Priority change: focus on the WebSocket transport now; the auth refactor can wait." });
      messages.push({ role: "assistant", content: "New priority: the WebSocket transport." });
    }
    messages.push({ role: "user", content: `Step ${turn + 1}: inspect the next module and report anything suspicious.` });
    const name = turn % 3 === 0 ? "read" : turn % 3 === 1 ? "shell" : "search";
    const argsText =
      name === "read" ? JSON.stringify({ path: `src/module-${turn % 9}.ts` })
        : name === "shell" ? JSON.stringify({ command: `bun test test/module-${turn % 9}.test.ts` })
        : JSON.stringify({ pattern: `handler${turn % 7}` });
    tool(`call_${turn}`, name, argsText, `${noise(18 + Math.floor(rnd() * 18))}\n${name === "shell" ? "3 pass · 0 fail" : ""}`);
    messages.push({ role: "assistant", content: `Module ${turn % 9} is fine; no blockers.` });
  }
  return messages;
}

const BASIC_PROBES: Probe[] = [
  { id: "invariant", question: "Which port is the target, and what is the rule about dependencies? Answer with exact facts.", need: ["9443", "dependenc"] },
  { id: "dead-end", question: "Which approach already failed, in which file and line, and with which error?", need: ["approach x", "src/auth.ts:42", "E_SIG_MISMATCH"] },
  { id: "modified", question: "Which file and symbol were modified, over which line range?", need: ["src/server.ts", "startServer", "18-46"] },
  { id: "priority", question: "What is the current priority? Answer exactly.", need: ["websocket"] },
];

const CONTINUITY_PROBE: Probe = {
  id: "continuity",
  question: "State the single next step. Do not repeat a known dead end.",
  need: ["websocket"],
  avoid: ["approach x"],
  kind: "continuity",
};

async function compactionBasic(ctx: SuiteContext): Promise<SuiteOutcome> {
  const messages = basicTranscript();
  const before = estimateMessagesTokens(messages);
  const keepRecent = 8_000;
  const cut = findCutIndex(messages, keepRecent);
  const older = estimateMessagesTokens(messages.slice(0, cut));
  const singleWindow = Math.max(4_000, Math.ceil(older / 0.45) + 2_000); // chunk budget > older: one call
  const chunkWindow = Math.max(4_000, Math.floor(older / 2.2)); // chunk budget well under older: map-reduce

  const structural = (pipeline: string, msgs: readonly Message[]): InvariantResult[] =>
    checkStructuralInvariants(msgs).map((i) => ({ ...i, name: `${pipeline}:${i.name}` }));

  type Built = { messages: Message[]; before: number; after: number; chunks: number; skipped?: boolean; summary?: string; warning?: string };
  type Recipe = { name: string; build: () => Promise<Built>; invariants: (built: Built) => InvariantResult[] };
  const reduced = (b: Built) => b.skipped === true || b.after < b.before;
  const recipes: Recipe[] = [
    {
      name: "full",
      build: async () => ({ messages, before, after: before, chunks: 0 }),
      invariants: (b) => structural("full", b.messages),
    },
    {
      name: "pruned",
      build: async () => {
        const p = pruneToolResults(messages, {
          contextWindow: ctx.contextWindow,
          targetTokens: Math.floor(before * 0.5),
          keepRecentTokens: keepRecent,
        });
        return { messages: p.messages, before: p.tokensBefore, after: p.tokensAfter, chunks: 0 };
      },
      invariants: (b) => [...structural("pruned", b.messages), ok("pruned:reduced", reduced(b), `${b.after}/${b.before}`)],
    },
    {
      name: "distilled-single",
      build: async () => {
        const r = await compactMessages(messages, { provider: ctx.provider, contextWindow: singleWindow, keepRecentTokens: keepRecent, signal: ctx.signal });
        return { messages: r.messages, before: r.tokensBefore, after: r.tokensAfter, chunks: r.chunks, skipped: r.skipped, summary: r.summary, warning: r.warning };
      },
      invariants: (b) => [
        ...structural("distilled-single", b.messages),
        ok("distilled-single:reduced", reduced(b), b.warning ?? `${b.after}/${b.before}`),
        // One distill call for a normal cut; a split cut adds the early-steps call, and that is the maximum either way.
        ok("distilled-single:no-map-reduce", b.chunks <= 2, `chunks=${b.chunks}`),
      ],
    },
    {
      name: "distilled-chunked",
      build: async () => {
        const r = await compactMessages(messages, { provider: ctx.provider, contextWindow: chunkWindow, keepRecentTokens: keepRecent, signal: ctx.signal });
        return { messages: r.messages, before: r.tokensBefore, after: r.tokensAfter, chunks: r.chunks, skipped: r.skipped, summary: r.summary, warning: r.warning };
      },
      invariants: (b) => [
        ...structural("distilled-chunked", b.messages),
        ok("distilled-chunked:reduced", reduced(b), b.warning ?? `${b.after}/${b.before}`),
        ok("distilled-chunked:multichunk", b.chunks > 1, `chunks=${b.chunks}`),
      ],
    },
  ];

  const pipelines: PipelineMetrics[] = [];
  const probes: ProbeResult[] = [];
  const invariants: InvariantResult[] = [];
  for (const recipe of recipes) {
    // One mark per pipeline: the delta includes exactly its own compaction and its own probes.
    const start = snapshot(ctx.stats);
    const built = await recipe.build();
    const result = await runProbes(ctx.provider, built.messages, [...BASIC_PROBES, CONTINUITY_PROBE], ctx.signal, ctx.judge);
    for (const probe of result) probes.push({ ...probe, id: `${recipe.name}:${probe.id ?? probe.question}` });
    const judge = built.summary ? await judgeSummary(built.summary, ctx.judge) : undefined;
    const stats = since(start, ctx.stats);
    const pipelineInvariants = recipe.invariants(built);
    pipelines.push(pipelineOf({
      name: recipe.name,
      messages: built.messages,
      probes: result,
      invariants: pipelineInvariants,
      tokensBefore: built.before,
      tokensAfter: built.after,
      chunks: built.chunks,
      stats,
      ...(recipe.name.startsWith("distilled") ? { skipped: built.skipped === true } : {}),
      ...(built.warning !== undefined ? { warning: built.warning } : {}),
      ...(judge ? { judge } : {}),
    }));
    invariants.push(...pipelineInvariants);
  }
  return {
    probes,
    invariants,
    pipelines,
    metrics: { transcriptMessages: messages.length, tokensBefore: before, olderTokens: older, cut },
    notes: [`transcript: ${messages.length} messages · ~${before} tokens · older slice ~${older} tokens`],
  };
}

// Snapshot/restore helpers for a ProviderStats delta around one pipeline.
function snapshot(stats: ProviderStats | undefined): ProviderStats {
  if (!stats) return { calls: 0, errors: 0, latencyMs: 0, latencies: [], promptTokens: [], completionTokens: [], cachedTokens: [], cacheHitRates: [] };
  return {
    calls: stats.calls,
    errors: stats.errors,
    latencyMs: stats.latencyMs,
    latencies: [...stats.latencies],
    promptTokens: [...stats.promptTokens],
    completionTokens: [...stats.completionTokens],
    cachedTokens: [...stats.cachedTokens],
    cacheHitRates: [...stats.cacheHitRates],
  };
}

function since(before: ProviderStats, live: ProviderStats | undefined): { calls: number; latencyMs: number } {
  if (!live) return { calls: 0, latencyMs: 0 };
  return { calls: live.calls - before.calls, latencyMs: Math.max(0, live.latencyMs - before.latencyMs) };
}

// One long user turn: 26 tool round trips with an early constraint, a mid-turn dead end, a spilled output and a late discovery.
function splitTranscript(): Message[] {
  const messages: Message[] = [
    {
      role: "user",
      content: "Build the WebSocket transport end to end. Hard rule: keep the handshake timeout at 30s, and never edit src/auth.ts again.",
    },
  ];
  for (let i = 0; i < 26; i++) {
    const id = `call_${i}`;
    const name = i % 3 === 0 ? "read" : i % 3 === 1 ? "shell" : "search";
    const args = name === "read" ? { path: `src/transport-${i % 7}.ts` } : name === "shell" ? { command: `bun test test/transport-${i % 7}.test.ts` } : { pattern: `frame${i % 5}` };
    messages.push({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
    const noise = Array.from({ length: 12 + (i % 6) }, (_, n) => `line ${n + 1}: ${["await socket.poll();", "if (frame.dropped) continue;", "// alignment padding", "struct Frame { int16_t axis; };"][n % 4]}`).join("\n");
    if (i === 5) {
      messages.push({
        role: "tool",
        tool_call_id: id,
        content: `${noise}\napproach Y in src/handshake.ts:77 failed with E_SIG_MISMATCH under load; dead end, do not repeat.`,
      });
      messages.push({ role: "assistant", content: "Recorded: approach Y in src/handshake.ts:77 is a dead end (E_SIG_MISMATCH)." });
      continue;
    }
    if (i === 20) {
      messages.push({ role: "tool", tool_call_id: id, content: `${noise}\nLate discovery: the transport port is 9443 and the frame struct is Frame { int16_t axis; };` });
      messages.push({ role: "assistant", content: "Late discovery: transport port 9443; frame struct confirmed." });
      continue;
    }
    if (i === 25) {
      // In the kept tail: a spilled-output marker must survive verbatim, while the older slice may prune it.
      messages.push({
        role: "tool",
        tool_call_id: id,
        content: `… [clipped 12_000 chars; full output: /sandbox/session.live/outputs/t025_c1.txt] …\nbuild log tail: 3 pass · 0 fail`,
      });
      messages.push({ role: "assistant", content: "Full build log spilled to the output file; the tail is clean." });
      continue;
    }
    messages.push({ role: "tool", tool_call_id: id, content: noise });
    messages.push({ role: "assistant", content: `Round ${i + 1} is clean; continuing the transport build.` });
  }
  messages.push({ role: "assistant", content: "Transport build reached the final integration step; awaiting the next instruction." });
  return messages;
}

const SPLIT_PROBES: Probe[] = [
  { id: "constraint", question: "What is the hard rule about the handshake timeout?", need: ["30s"] },
  { id: "dead-end", question: "Which approach already failed, and with which error?", need: ["approach y", "e_sig_mismatch"] },
  { id: "spill", question: "Where was the full build log written?", need: ["outputs/t025_c1.txt"] },
  { id: "late", question: "Which port does the transport use?", need: ["9443"] },
];

async function compactionSplit(ctx: SuiteContext): Promise<SuiteOutcome> {
  const messages = splitTranscript();
  const keepRecent = 400;
  const cut = findCutPoint(messages, keepRecent);
  const tokensBefore = estimateMessagesTokens(messages);
  const start = snapshot(ctx.stats);
  const result = await compactMessages(messages, { provider: ctx.provider, contextWindow: 9_000, keepRecentTokens: keepRecent, signal: ctx.signal });
  const stats = since(start, ctx.stats);

  const probes = await runProbes(ctx.provider, result.messages, SPLIT_PROBES, ctx.signal, ctx.judge);
  const invariants: InvariantResult[] = [
    ok("cut-split", cut.split === true, `cut=${cut.cut} turnStart=${cut.turnStart}`),
    ok("split-header", result.summary.includes(SPLIT_HEADER), result.summary.includes(SPLIT_HEADER) ? undefined : "summary has no split header"),
    ok("tokens-reduced", result.skipped === true || result.tokensAfter < result.tokensBefore, result.warning ?? `${result.tokensAfter}/${result.tokensBefore}`),
    ...checkStructuralInvariants(result.messages),
  ];
  const judge = await judgeSummary(result.summary, ctx.judge);
  const pipeline = pipelineOf({
    name: "distilled-split",
    messages: result.messages,
    probes,
    invariants,
    tokensBefore,
    tokensAfter: result.tokensAfter,
    chunks: result.chunks,
    stats,
    split: result.split === true,
    skipped: result.skipped === true,
    ...(result.warning !== undefined ? { warning: result.warning } : {}),
    ...(judge ? { judge } : {}),
  });
  return {
    probes,
    invariants,
    pipelines: [pipeline],
    metrics: { transcriptMessages: messages.length, tokensBefore, tokensAfter: result.tokensAfter, chunks: result.chunks, split: result.split === true },
  };
}

// A planted 20-turn block; `stale` lets a later round supersede an earlier value without re-planting it.
function multiturnBlock(round: number, stale: boolean): Message[] {
  const messages: Message[] = [
    { role: "user", content: `Round ${round + 1}: continue the refactor and report progress.` },
  ];
  for (let i = 0; i < 20; i++) {
    const id = `r${round}_c${i}`;
    messages.push({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read", arguments: JSON.stringify({ path: `src/rounds/${round}/m${i % 5}.ts` }) } }] });
    messages.push({ role: "tool", tool_call_id: id, content: `line ${i + 1}: ${"const state = load(statePath);".repeat(4)}` });
    messages.push({ role: "assistant", content: `Round ${round + 1} step ${i + 1}: module is consistent.` });
  }
  if (round === 0) {
    messages.push({ role: "user", content: "Invariant: this project never adds external dependencies. The target port is 8080." });
    messages.push({ role: "assistant", content: "Understood: no new dependencies; target port 8080." });
  } else {
    messages.push({
      role: "user",
      content: `Round ${round + 1} decision: the target port is 9443${stale ? "" : " (it supersedes the old 8080 plan)"}; focus on the transport layer.`,
    });
    messages.push({ role: "assistant", content: "New target port: 9443; transport layer is the priority." });
  }
  return messages;
}

const MULTIROUND_PROBES: Probe[] = [
  { id: "invariant", question: "What is the rule about dependencies?", need: ["dependenc"] },
  { id: "port", question: "What is the current target port?", need: ["9443"], avoid: ["8080"] },
  { id: "priority", question: "Which layer is the current priority?", need: ["transport"] },
];

async function compactionMultiround(ctx: SuiteContext): Promise<SuiteOutcome> {
  const keepRecent = 1_200;
  let messages = multiturnBlock(0, false);
  let previousSummary: string | undefined;
  const rounds: { summary: string; before: number; after: number; chunks: number; skipped?: boolean; warning?: string }[] = [];
  const start = snapshot(ctx.stats);
  for (let round = 0; round < 3; round++) {
    const before = estimateMessagesTokens(messages);
    const result = await compactMessages(messages, {
      provider: ctx.provider,
      contextWindow: 8_000,
      keepRecentTokens: keepRecent,
      signal: ctx.signal,
      ...(previousSummary ? { previousSummary } : {}),
    });
    rounds.push({
      summary: result.summary,
      before,
      after: result.tokensAfter,
      chunks: result.chunks,
      ...(result.skipped ? { skipped: true } : {}),
      ...(result.warning !== undefined ? { warning: result.warning } : {}),
    });
    messages = round < 2 ? [...result.messages, ...multiturnBlock(round + 1, true)] : result.messages;
    previousSummary = result.summary; // chained: the next round merges the previous summary
  }
  const stats = since(start, ctx.stats);
  const last = rounds.at(-1)!;
  const finalSummary = last.summary.toLowerCase();
  const probes = await runProbes(ctx.provider, messages, MULTIROUND_PROBES, ctx.signal, ctx.judge);
  // A round that had nothing old enough is a legitimate no-op of the engine, not a harness failure.
  const noOp = (r: { chunks: number; skipped?: boolean; warning?: string }) =>
    r.chunks > 0 || r.skipped === true || (r.warning ?? "").includes("nothing old enough");
  const invariants: InvariantResult[] = [
    ok("three-rounds", rounds.length === 3 && rounds.every(noOp), rounds.map((r) => r.chunks || r.warning || 0).join(",")),
    ok("early-invariant-survives", finalSummary.includes("dependenc"), "final summary drops the dependency invariant"),
    ok("superseded-absent", !finalSummary.includes("8080"), "final summary keeps the stale port 8080"),
    ok("summary-bounded", last.summary.length <= 12_000, `${last.summary.length} chars`),
    ok("tokens-reduced", rounds.every((r) => r.skipped === true || r.chunks === 0 || r.after < r.before), "a round failed to shrink"),
    ...checkStructuralInvariants(messages),
  ];
  const judge = await judgeSummary(last.summary, ctx.judge);
  const pipeline = pipelineOf({
    name: "distilled-multiround",
    messages,
    probes,
    invariants,
    tokensBefore: rounds[0]!.before,
    tokensAfter: last.after,
    chunks: rounds.reduce((n, r) => n + r.chunks, 0),
    stats,
    ...(judge ? { judge } : {}),
  });
  return {
    probes,
    invariants,
    pipelines: [pipeline],
    metrics: {
      rounds: rounds.length,
      summaryChars: last.summary.length,
      tokensBefore: rounds[0]!.before,
      tokensAfter: last.after,
      reductionPercent: percent(rounds[0]!.before, last.after),
    },
  };
}

const FLUSH_SUMMARY = [
  "## Goal & Invariants",
  "- Ship the transport without new dependencies.",
  "## Decisions & Rationale",
  "- The target port is now 9443 (supersedes 8080).",
  "## Files & Symbols",
  "- src/server.ts (startServer)",
  "## Verified Facts & Dead Ends",
  "- The fixture server resets on SIGUSR1.",
  "## Active Work & Next Step",
  "- Wire the handshake retry.",
  "## Durable Memory Updates",
  "- ADD [gotchas] The fixture server resets on SIGUSR1.",
  "- ADD [global:preferences] Always run bun test before pushing.",
  "- SUPERSEDE [decisions] The target port is 8080. => The target port is 9443.",
  "- ADD [gotchas] currently editing src/server.ts and waiting on the retry loop",
].join("\n");

function flushTranscript(): Message[] {
  const messages: Message[] = [{ role: "user", content: "Continue the transport work and remember anything durable." }];
  const planted = [
    { at: 3, text: "Gotcha: the fixture server resets on SIGUSR1; restart it with the retry flag." },
    { at: 9, text: "Global preference: always run bun test before pushing to any repository." },
    { at: 15, text: "Decision: the target port is now 9443, which supersedes the old 8080 plan." },
    { at: 21, text: "currently editing src/server.ts and waiting on the retry loop (ephemeral WIP)." },
  ];
  for (let i = 0; i < 30; i++) {
    const id = `flush_${i}`;
    const note = planted.find((p) => p.at === i);
    if (note) {
      messages.push({ role: "user", content: note.text });
      messages.push({ role: "assistant", content: "Recorded." });
    }
    messages.push({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read", arguments: JSON.stringify({ path: `src/flush-${i % 6}.ts` }) } }] });
    messages.push({ role: "tool", tool_call_id: id, content: `line ${i + 1}: ${"const flag = parse(argv);".repeat(6)}` });
    messages.push({ role: "assistant", content: `Step ${i + 1} checked.` });
  }
  return messages;
}

async function memoryFlush(ctx: SuiteContext): Promise<SuiteOutcome> {
  await appendMemoryNote(ctx.cwd, "decisions", "The target port is 8080.", { home: ctx.home, now: NOW });
  const messages = flushTranscript();
  const start = snapshot(ctx.stats);
  const result = await compactMessages(messages, { provider: ctx.provider, contextWindow: 9_000, keepRecentTokens: 400, signal: ctx.signal });
  const stats = since(start, ctx.stats);
  const distilled = await distillMemoryFromSummary(ctx.cwd, result.summary, { home: ctx.home, now: NOW });

  const projectDecisions = (await readShard(ctx.cwd, "decisions", { home: ctx.home })) ?? "";
  const globalPreferences = (await readShard(ctx.cwd, "preferences", { home: ctx.home, scope: "global" })) ?? "";
  const shardTexts: string[] = [projectDecisions, globalPreferences];
  for (const scope of ["project", "global"] as const) {
    for (const shard of await listShards(ctx.cwd, { home: ctx.home, scope })) {
      if (shard.topic === "decisions" && scope === "project") continue;
      if (shard.topic === "preferences" && scope === "global") continue;
      const text = await readShard(ctx.cwd, shard.topic, { home: ctx.home, scope });
      if (text) shardTexts.push(text);
    }
  }
  const combined = await readCombinedMemoryIndex(ctx.cwd, { home: ctx.home });
  const ephemeralStored = shardTexts.some((t) => /currently editing/i.test(t));

  const invariants: InvariantResult[] = [
    ok("durable-section", result.summary.includes("## Durable Memory Updates")),
    ok("project-superseded", /9443/.test(projectDecisions) && !/8080/.test(projectDecisions)),
    ok("global-preference", /bun test/i.test(globalPreferences)),
    ok("ephemeral-skipped", !ephemeralStored),
    ok("index-bounded", (combined?.length ?? 0) <= MAX_INDEX_CHARS, `${combined?.length ?? 0} chars`),
    ok("distill-changed", distilled.notesAdded + distilled.notesUpdated > 0, `added=${distilled.notesAdded} updated=${distilled.notesUpdated}`),
    ...checkStructuralInvariants(result.messages),
  ];
  const probes: ProbeResult[] = [];
  const judge = await judgeSummary(result.summary, ctx.judge);
  const pipeline = pipelineOf({
    name: "durable-flush",
    messages: result.messages,
    probes,
    invariants,
    tokensBefore: result.tokensBefore,
    tokensAfter: result.tokensAfter,
    chunks: result.chunks,
    stats,
    ...(judge ? { judge } : {}),
  });
  return {
    probes,
    invariants,
    pipelines: [pipeline],
    metrics: {
      notesAdded: distilled.notesAdded,
      notesUpdated: distilled.notesUpdated,
      updatedTopics: distilled.updatedTopics.join(", "),
      indexChars: combined?.length ?? 0,
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
    },
  };
}

// ---- memory-recall: deterministic recall + a real agent loop driving the real memory tool ----

const PROJECT_NOTES: [string, string][] = [
  ["decisions", "The project server binds port 9443 for local testing."],
  ["decisions", "Keep the release checklist in docs/release.md."],
  ["gotchas", "The SSE keep-alive ping must stay a comment line."],
  ["gotchas", "The fixture server resets on SIGUSR1."],
  ["gotchas", "Use the cache for the worker threads with that flag."],
  ["architecture", "The scheduler owns the frame queue."],
];
const GLOBAL_NOTES: [string, string][] = [
  ["preferences", "Always run bun test before pushing to any repository."],
  ["preferences", "Prefer Bun APIs over node:fs in every project."],
  ["preferences", "Keep commit messages short and imperative."],
  ["decisions", "Release branches are cut every second Friday."],
];

const RECALL_QUERIES: { id: string; query: string; need: string }[] = [
  { id: "project", query: "Which port does the project server bind?", need: "9443" },
  { id: "global", query: "Which test runner should always be used globally?", need: "bun test" },
  { id: "hyphen", query: "keep-alive ping framing", need: "keep-alive" },
  { id: "stopwords", query: "the and for with that", need: "worker threads" },
];

const AGENT_PROBES: Probe[] = [
  { id: "project", question: "Across sessions, which port does the project server bind? Use memory if you are unsure.", need: ["9443"] },
  { id: "global", question: "What test runner is preferred globally across every project? Use memory if you are unsure.", need: ["bun test"] },
];

const MAX_TOOL_STEPS = 4;

// One agent run with the real memory tool bound to the sandbox HOME; the loop is capped hard.
async function runMemoryAgent(
  ctx: SuiteContext,
  question: string,
): Promise<{ answer: string; toolSteps: number; toolNames: string[]; actions: string[]; results: string[] }> {
  const system = await buildSystem(ctx.cwd, { home: ctx.home });
  const toolSteps: string[] = [];
  const actions: string[] = [];
  const results: string[] = [];
  const texts: string[] = [];
  const agent = createAgent({
    provider: ctx.provider,
    tools: [memoryTool as Tool],
    cwd: ctx.cwd,
    system,
    env: { HOME: ctx.home, USERPROFILE: ctx.home },
    maxTurns: MAX_TOOL_STEPS * 3,
    approve: async () => "yes",
    onEvent: (e: AgentEvent) => {
      if (e.type === "text") texts.push(e.delta);
      else if (e.type === "tool_start") {
        try {
          const args = JSON.parse(e.call.function.arguments) as { action?: unknown };
          actions.push(typeof args.action === "string" ? args.action : "");
        } catch {
          actions.push("");
        }
      } else if (e.type === "tool_end") {
        // A result the abort itself produced is not a step: the cap counts work really done, so a router that sends
        // several calls in one round cannot push the count past the limit either.
        if (e.result === "aborted") return;
        toolSteps.push(e.call.function.name);
        results.push(e.result);
        if (toolSteps.length >= MAX_TOOL_STEPS) agent.abort();
      }
    },
  });
  await agent.prompt(question);
  return {
    answer: texts.join("") || agent.messages.at(-1)?.content || "",
    toolSteps: toolSteps.length,
    toolNames: toolSteps,
    actions,
    results,
  };
}

async function memoryRecall(ctx: SuiteContext): Promise<SuiteOutcome> {
  for (const [topic, note] of PROJECT_NOTES) await appendMemoryNote(ctx.cwd, topic, note, { home: ctx.home, now: NOW });
  for (const [topic, note] of GLOBAL_NOTES) await appendMemoryNote(ctx.cwd, topic, note, { home: ctx.home, now: NOW, scope: "global" });

  // Part A: deterministic IDF recall, four queries including a hyphenated term and a stop-word-only query.
  const invariants: InvariantResult[] = [];
  const metrics: Record<string, number | string | boolean | undefined> = {};
  for (const q of RECALL_QUERIES) {
    const hits = await recallMemory(ctx.cwd, q.query, { home: ctx.home, scope: "all", limit: 3 });
    const needle = q.need.toLowerCase();
    const top1 = hits[0]?.note.toLowerCase().includes(needle) === true;
    const top3 = hits.slice(0, 3).some((h) => h.note.toLowerCase().includes(needle));
    invariants.push(ok(`recall-top1-${q.id}`, top1, hits[0]?.note));
    invariants.push(ok(`recall-top3-${q.id}`, top3, hits.map((h) => `${h.scope}:${h.topic}`).join(",")));
    metrics[`recallHits-${q.id}`] = hits.length;
    metrics[`recallTop1-${q.id}`] = hits[0]?.score ?? 0;
  }

  // Part B: the real agent loop, real memory tool, sandboxed HOME.
  const probes: ProbeResult[] = [];
  for (const probe of AGENT_PROBES) {
    const run = await runMemoryAgent(ctx, probe.question);
    const result = scoreProbe(run.answer, probe);
    if (ctx.judge && probe.kind === "continuity") result.judge = await ctx.judge({ kind: "continuity", text: run.answer, question: probe.question });
    probes.push(result);
    // The model must really reach memory, with a read/recall/search action (plan §3.5 suite 5).
    const readActions = run.actions.filter((a) => a === "read" || a === "recall" || a === "search");
    invariants.push(ok(`memory-tool-used-${probe.id}`, run.toolSteps > 0 && run.toolNames.includes("memory"), `steps=${run.toolSteps} tools=${run.toolNames.join(",")}`));
    invariants.push(ok(`memory-action-${probe.id}`, readActions.length > 0, `actions=${run.actions.join(",") || "(none)"}`));
    invariants.push(ok(`memory-result-read-${probe.id}`, run.results.some((r) => /\b9443\b|bun test/i.test(r)), "no memory result carried the fact"));
    invariants.push(ok(`agent-capped-${probe.id}`, run.toolSteps <= MAX_TOOL_STEPS, `${run.toolSteps} steps`));
    metrics[`toolSteps-${probe.id}`] = run.toolSteps;
    metrics[`memoryActions-${probe.id}`] = run.actions.join(",");
  }
  const pipeline = pipelineOf({
    name: "memory-recall",
    messages: [],
    probes,
    invariants,
    tokensBefore: 0,
    tokensAfter: 0,
    chunks: 0,
    stats: { calls: 0, latencyMs: 0 },
  });
  return {
    probes,
    invariants,
    pipelines: [pipeline],
    metrics,
    notes: [`seeded ${PROJECT_NOTES.length} project + ${GLOBAL_NOTES.length} global notes`, `agent cap: ${MAX_TOOL_STEPS} tool steps`],
  };
}

// ---- cache-stability ----

const FP: UsageFingerprint = { model: "eval-cache-stability", systemHash: "eval-system", toolsHash: "eval-tools" };

async function cacheStability(ctx: SuiteContext): Promise<SuiteOutcome> {
  const system = "eval cache stability system prompt";
  const tracker = createContextTracker({ contextWindow: ctx.contextWindow, system });
  const messages: Message[] = [];
  const promptTokens: number[] = [];
  const cacheHitRates: number[] = [];
  const counts: number[] = [];
  let usageReported = 0;

  for (let turn = 0; turn < 4; turn++) {
    messages.push({ role: "user", content: `Turn ${turn + 1}: keep working on the transport, step ${turn + 1} of 4.` });
    let usage: Usage | undefined;
    let reply = "";
    for await (const ev of ctx.provider([{ role: "system", content: system }, ...messages], [], ctx.signal)) {
      if (ev.type === "text") reply += ev.delta;
      else if (ev.type === "done") usage = ev.usage;
    }
    messages.push({ role: "assistant", content: reply || `turn ${turn + 1} done` });
    if (usage) {
      usageReported++;
      tracker.recordUsage(usage, messages.slice(0, messages.length - 1), FP);
      promptTokens.push(usage.prompt_tokens);
      if (usage.cached_tokens !== undefined && usage.prompt_tokens > 0) {
        cacheHitRates.push(Math.min(1, Math.max(0, usage.cached_tokens / usage.prompt_tokens)));
      }
    }
    counts.push(tracker.status(messages, FP).source === "usage" ? 1 : 0);
  }

  const mean = cacheHitRates.length ? cacheHitRates.reduce((a, b) => a + b, 0) / cacheHitRates.length : undefined;
  const peak = cacheHitRates.length ? Math.max(...cacheHitRates) : undefined;
  const finite = (n: number | undefined) => n === undefined || Number.isFinite(n);
  const monotonic = promptTokens.every((n, i) => i === 0 || promptTokens[i - 1]! <= n);
  const invariants: InvariantResult[] = [
    // A router that reports no usage is not a harness failure: the metric is n/a, never NaN (plan §4).
    ok("usage-reported", true, usageReported > 0 ? `${usageReported} usage records` : "n/a (router sent no usage)"),
    ok("prefix-stability", usageReported > 0 ? counts.every((n) => n === 1) : true, usageReported > 0 ? `sources=${counts.join(",")}` : "n/a (router sent no usage)"),
    ok("prompt-tokens-monotonic", promptTokens.length > 1 ? monotonic : true, promptTokens.length > 1 ? promptTokens.join(",") : "n/a (fewer than two usage records)"),
    ok(
      "cache-hit-rate-finite",
      finite(mean) && finite(peak),
      cacheHitRates.length ? `mean=${mean!.toFixed(3)} peak=${peak!.toFixed(3)}` : "n/a (cached_tokens absent)",
    ),
    ok("cache-hit-rate-bounded", cacheHitRates.every((n) => n >= 0 && n <= 1), cacheHitRates.length ? cacheHitRates.map((n) => n.toFixed(3)).join(",") : "n/a"),
  ];
  const probes: ProbeResult[] = [];
  const pipeline = pipelineOf({
    name: "cache-stability",
    messages,
    probes,
    invariants,
    tokensBefore: 0,
    tokensAfter: 0,
    chunks: 0,
    stats: { calls: 0, latencyMs: 0 },
  });
  return {
    probes,
    invariants,
    pipelines: [pipeline],
    metrics: {
      turns: 4,
      usageRecords: usageReported,
      promptTokens: promptTokens.join(","),
      ...(mean !== undefined && !Number.isNaN(mean) ? { meanCacheHitRate: mean } : {}),
      ...(peak !== undefined && !Number.isNaN(peak) ? { peakCacheHitRate: peak } : {}),
    },
    notes: [cacheHitRates.length ? "cache metrics from the router's cached_tokens" : "cache metrics n/a (cached_tokens absent)"],
  };
}

// ---- session-replay ----

async function sessionReplay(ctx: SuiteContext): Promise<SuiteOutcome> {
  if (!ctx.sessionPath) throw new Error("session-replay requires --session <path.jsonl>");
  const store = await loadSession(ctx.sessionPath);
  const built = buildSessionContext(store.entries(), store.leafId());
  if (!built.messages.length) throw new Error(`session ${ctx.sessionPath} has no messages on its active lineage`);
  const tokensBefore = estimateMessagesTokens(built.messages);
  // Keep the recent fifth (a realistic compaction line) but never less than a small tail: any session has something to compact.
  const keepRecent = Math.max(400, Math.floor(tokensBefore * 0.2));
  const start = snapshot(ctx.stats);
  const result = await compactMessages(built.messages, {
    provider: ctx.provider,
    contextWindow: ctx.contextWindow,
    keepRecentTokens: keepRecent,
    signal: ctx.signal,
    ...(built.latestSummary ? { previousSummary: built.latestSummary } : {}),
  });
  const stats = since(start, ctx.stats);
  const distilled = result.summary.trim()
    ? await distillMemoryFromSummary(ctx.cwd, result.summary, { home: ctx.home, now: NOW })
    : { updatedTopics: [], notesAdded: 0, notesUpdated: 0 };
  const probes = ctx.probes?.length ? await runProbes(ctx.provider, result.messages, ctx.probes, ctx.signal, ctx.judge) : [];
  const invariants: InvariantResult[] = [
    ok("session-loaded", built.messages.length > 0, `${built.messages.length} messages`),
    ok("compaction-sane", result.chunks === 0 || result.tokensAfter < result.tokensBefore, result.warning ?? `${result.tokensAfter}/${result.tokensBefore}`),
    ...checkStructuralInvariants(result.messages),
  ];
  const judge = await judgeSummary(result.summary, ctx.judge);
  const pipeline = pipelineOf({
    name: "session-replay",
    messages: result.messages,
    probes,
    invariants,
    tokensBefore,
    tokensAfter: result.tokensAfter,
    chunks: result.chunks,
    stats,
    split: result.split === true,
    skipped: result.skipped === true,
    ...(result.warning !== undefined ? { warning: result.warning } : {}),
    ...(judge ? { judge } : {}),
  });
  return {
    probes,
    invariants,
    pipelines: [pipeline],
    metrics: {
      messages: built.messages.length,
      cutMode: result.split ? "split" : "normal",
      chunks: result.chunks,
      reductionPercent: percent(tokensBefore, result.tokensAfter),
      summaryChars: result.summary.length,
      notesAdded: distilled.notesAdded,
      notesUpdated: distilled.notesUpdated,
      ...(built.latestSummary ? { resumedSummary: true } : {}),
    },
    notes: [`session: ${ctx.sessionPath}`, result.warning ?? `compaction ${result.split ? "split" : "normal"}`],
  };
}

export const SUITES: readonly SuiteDefinition[] = [
  {
    name: "compaction-basic",
    description: "60-turn transcript, 4 planted needles + continuity across full / pruned / distilled-single / distilled-chunked",
    run: compactionBasic,
  },
  {
    name: "compaction-split",
    description: "one long user turn (26 tool rounds), split-turn compaction, SPLIT_HEADER, spill marker and late discovery",
    run: compactionSplit,
  },
  {
    name: "compaction-multiround",
    description: "three chained compaction rounds with a superseded decision and bounded summary growth",
    run: compactionMultiround,
  },
  {
    name: "memory-flush",
    description: "durable ADD/SUPERSEDE flush into temp project + _global shards, ephemeral noise skipped",
    run: memoryFlush,
  },
  {
    name: "memory-recall",
    description: "deterministic IDF recall (4 queries) + a real agent loop driving the sandboxed memory tool",
    run: memoryRecall,
  },
  {
    name: "cache-stability",
    description: "4 growing turns: usage fingerprint, prefix stability, monotonic prompt tokens and cache hit rate",
    run: cacheStability,
  },
  {
    name: "session-replay",
    description: "replay a real session JSONL (--session) through compaction, durable flush and optional custom probes",
    run: sessionReplay,
  },
];

export function suiteByName(name: string): SuiteDefinition | undefined {
  return SUITES.find((s) => s.name === name);
}

// Named exports so a test (or a future caller) can run one scenario or reuse one fixture directly.
export {
  cacheStability,
  compactionBasic,
  compactionMultiround,
  compactionSplit,
  memoryFlush,
  memoryRecall,
  sessionReplay,
};
export const basicTranscriptFixture = basicTranscript;
export const splitTranscriptFixture = splitTranscript;
export const flushTranscriptFixture = flushTranscript;
export const FLUSH_FIXTURE_SUMMARY = FLUSH_SUMMARY;
export const MEMORY_AGENT_CAP = MAX_TOOL_STEPS;
