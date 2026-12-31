// The context engine: token accounting, cache-friendly tool pruning, structured (and chunked) distillation.
// See docs/plan-memory-context.md §5.4. Pure except the provider call in compactMessages.
import type { AssistantMessage, Message, Provider, ToolCall, Usage } from "./provider.ts";
import { isRequestReasoningParamError } from "./reasoning.ts";
import { formatCompactionMessage } from "./session.ts";
import { cutAt } from "./tools/guard.ts";

export const PRUNE_THRESHOLD = 0.6;
export const PRUNE_TARGET = 0.5;
export const COMPACT_THRESHOLD = 0.8;
export const KEEP_RECENT_RATIO = 0.2;
export const KEEP_RECENT_MAX = 20_000;
export const CHUNK_BUDGET_RATIO = 0.45;
export const MIN_TOOL_PRUNE_CHARS = 400;
// The budget xlr assumes when neither the config nor the router names one.
export const DEFAULT_CONTEXT_WINDOW = 128_000;
// Compaction safety margin (plan-context-resilience §3.1): the answer and the next tool round must still fit.
export const RESERVE_TOKENS = 16_384;
// Anti-context-rot ceiling: a huge window compacts at 200k instead of rotting the middle of a very long prompt.
export const DEFAULT_SOFT_CAP = 200_000;
export const SOFT_CAP_MIN_WINDOW = 250_000; // the default softCap only applies to a window above this

// `/context <value>` accepts a plain integer (`128000`) or a k/m shorthand (`128k`, `1m`, `1.5m`). Anything else — `0`,
// a negative number, `1e6`, `128gb`, `1.2.3m`, blanks — is null, so the caller keeps the limit it already had.
export function parseContextWindow(input: string): number | null {
  const t = input.trim().toLowerCase();
  const plain = t.match(/^\d+$/);
  const short = t.match(/^(\d+(?:\.\d+)?)(k|m)$/);
  if (!plain && !short) return null;
  const n = plain ? Number(plain[0]) : Math.round(Number(short![1]) * (short![2] === "k" ? 1_000 : 1_000_000));
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

// One token count, short: 512, 12.4k, 128k, 1M, 1.05M. The status row, the picker badge and `/context` all use it.
export function fmtTokens(n: number): string {
  if (n < 1_000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
}

// One elapsed duration, short: 0s, 4.2s, 59.9s, 1m00s, 1m05s. Used in the ephemeral in-context meter.
export function fmtElapsed(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const tenths = Math.round(safeMs / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1).replace(/\.0$/, "")}s`;
  const roundedSecs = Math.round(safeMs / 1_000);
  const mins = Math.floor(roundedSecs / 60);
  const secs = roundedSecs % 60;
  return `${mins}m${String(secs).padStart(2, "0")}s`;
}

export type ContextStatus = {
  used: number;
  limit: number; // the model's context window (the ACTIVE limit: config, /context, or the router's metadata)
  compactLimit: number; // effectiveCompactLimit(limit, softCap): the line beforeModelCall compacts at
  percent: number; // 0..100+ integer relative to `limit`
  source: "usage" | "estimate";
  cachedTokens?: number;
  cacheHitRate?: number; // 0..1 when prompt_tokens > 0 and cached_tokens is present
};

// The request metadata a usage record is only valid under: a /model switch, a different system prompt or a different tool
// set makes the router's count describe another request, so the tracker falls back to its own estimate.
export type UsageFingerprint = { model?: string; systemHash?: string; toolsHash?: string };

// The base compaction line: what is left of the window after the answer reserve, well under the hard ceiling.
// The optional `softCap` is the session ceiling: `undefined` applies the default rule (200k above 250k, none below), `null`
// turns the cap off explicitly, and a positive safe integer is an explicit cap (`/context cap <value>`).
export function effectiveCompactLimit(contextWindow: number, softCap?: number | null): number {
  const window = Number.isSafeInteger(contextWindow) && contextWindow >= 1 ? contextWindow : DEFAULT_CONTEXT_WINDOW;
  const base =
    window <= RESERVE_TOKENS
      ? Math.max(1, Math.floor(window * COMPACT_THRESHOLD))
      : Math.max(1, Math.min(window - RESERVE_TOKENS, Math.floor(window * COMPACT_THRESHOLD)));
  const cap =
    softCap === null
      ? Number.POSITIVE_INFINITY
      : typeof softCap === "number" && Number.isSafeInteger(softCap) && softCap >= 1
        ? softCap
        : window > SOFT_CAP_MIN_WINDOW
          ? DEFAULT_SOFT_CAP
          : Number.POSITIVE_INFINITY;
  return Math.min(base, cap);
}

// ASCII prose ~4 chars/token, code/JSON punctuation ~3.2, and non-ASCII (Vietnamese/CJK) ~1.8. Good enough to decide
// WHEN to prune/compact; real `usage` replaces it as soon as the router sends one.
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let other = 0;
  let symbols = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 128) {
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
      other++;
      continue;
    }
    ascii++;
    if (c > 32 && !(c >= 48 && c <= 57) && !(c >= 65 && c <= 90) && !(c >= 97 && c <= 122)) symbols++;
  }
  return Math.ceil(ascii / (ascii > 0 && symbols / ascii > 0.12 ? 3.2 : 4)) + Math.ceil(other / 1.8);
}

export function estimateMessageTokens(msg: Message): number {
  const overhead = 4;
  if (msg.role !== "assistant") return overhead + estimateTextTokens(msg.content);
  let n = overhead;
  if (msg.content) n += estimateTextTokens(msg.content);
  for (const c of msg.tool_calls ?? []) {
    n += overhead + estimateTextTokens(c.function.name) + estimateTextTokens(c.function.arguments);
    if (c.extra_content) n += estimateTextTokens(JSON.stringify(c.extra_content));
  }
  // Routers count echoed reasoning on later requests.
  if (msg.reasoning) n += estimateTextTokens(msg.reasoning);
  if (msg.reasoning_content) n += estimateTextTokens(msg.reasoning_content);
  if (msg.reasoning_details) n += estimateTextTokens(JSON.stringify(msg.reasoning_details));
  if (msg.native_reasoning) n += estimateTextTokens(JSON.stringify(msg.native_reasoning));
  return n;
}

export function estimateMessagesTokens(messages: readonly Message[], system?: string): number {
  let total = system ? estimateTextTokens(system) + 4 : 0;
  for (const m of messages) total += estimateMessageTokens(m);
  return total;
}

export type ContextTracker = {
  status(messages: readonly Message[], fp?: UsageFingerprint): ContextStatus;
  recordUsage(usage: Usage, messagesAtCall: readonly Message[], fp?: UsageFingerprint): void;
  recordUsage(usage: Usage, messageCountAtCall: number): void;
  setLimit(contextWindow: number): void;
  setSoftCap(softCap: number | null | undefined): void;
  setSystem(system: string): void;
  reset(): void;
};

const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const metaHashOf = (fp?: UsageFingerprint) =>
  sha256(JSON.stringify([fp?.model ?? "", fp?.systemHash ?? "", fp?.toolsHash ?? ""]));
const isPositiveInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1;

export function createContextTracker(opts: { contextWindow: number; system?: string }): ContextTracker {
  // The usage of one request, the prefix it counted and the metadata it was sent with. The prefix digest lets a replaced
  // or edited history invalidate the count instead of being measured with a number that described another conversation.
  let last: { usage: Usage; count: number; prefixHash?: string; metaHash?: string } | undefined;
  // The active ceiling. It changes with the model (or with /context) without touching the recorded usage: the router's
  // count still describes the conversation, only the percentage it is measured against moves.
  let limit = opts.contextWindow;
  let softCap: number | null | undefined;
  let systemText = opts.system;
  let systemTokens = systemText ? estimateTextTokens(systemText) + 4 : 0;
  return {
    status(messages: readonly Message[], fp?: UsageFingerprint): ContextStatus {
      // A usage record describes the prefix that was actually sent. If the history was replaced/truncated under it
      // (replaceMessages without a reset), if a message in that prefix changed, or if the request metadata differs, it no
      // longer describes this conversation: fall back to the estimate. A call without `fp` keeps the old behavior, and so
      // does a record made with the message-count overload (there is no prefix to compare).
      const metaOk = fp === undefined || !last || last.metaHash === undefined || last.metaHash === metaHashOf(fp);
      const countOk = Boolean(last && last.count <= messages.length);
      const prefixOk =
        !last ||
        last.prefixHash === undefined ||
        (countOk && last.prefixHash === sha256(JSON.stringify(messages.slice(0, last.count))));
      if (last && countOk && prefixOk && metaOk) {
        const used =
          last.usage.prompt_tokens + last.usage.completion_tokens + estimateMessagesTokens(messages.slice(last.count));
        const cachedTokens = last.usage.cached_tokens;
        const cacheHitRate =
          last.usage.prompt_tokens > 0 && last.usage.cached_tokens !== undefined
            ? Math.min(1, last.usage.cached_tokens / last.usage.prompt_tokens)
            : undefined;
        return {
          used,
          limit,
          compactLimit: effectiveCompactLimit(limit, softCap),
          percent: limit > 0 ? Math.round((used / limit) * 100) : 0,
          source: "usage",
          ...(cachedTokens !== undefined && { cachedTokens }),
          ...(cacheHitRate !== undefined && { cacheHitRate }),
        };
      }
      let used = systemTokens;
      for (const m of messages) used += estimateMessageTokens(m);
      return {
        used,
        limit,
        compactLimit: effectiveCompactLimit(limit, softCap),
        percent: limit > 0 ? Math.round((used / limit) * 100) : 0,
        source: "estimate",
      };
    },
    recordUsage(usage: Usage, messagesAtCall: readonly Message[] | number, fp?: UsageFingerprint): void {
      if (typeof messagesAtCall === "number") {
        last = { usage, count: messagesAtCall }; // the legacy overload: no prefix to validate later
        return;
      }
      last = {
        usage,
        count: messagesAtCall.length,
        prefixHash: sha256(JSON.stringify(messagesAtCall)),
        metaHash: metaHashOf(fp),
      };
    },
    setLimit(contextWindow: number): void {
      if (isPositiveInt(contextWindow)) limit = contextWindow;
    },
    // `undefined` restores the default rule, `null` turns the cap off, a positive integer caps it. Anything else is ignored
    // the same way `undefined` is: an invalid cap must not silently become a tiny one.
    setSoftCap(next: number | null | undefined): void {
      softCap = next === null ? null : isPositiveInt(next) ? next : undefined;
    },
    setSystem(next: string): void {
      if (next === systemText) return;
      systemText = next;
      systemTokens = systemText ? estimateTextTokens(systemText) + 4 : 0;
      last = undefined; // a rebuilt system prompt invalidates the previous usage estimate
    },
    reset(): void {
      last = undefined;
    },
  };
}

const cost = (messages: readonly Message[]) => messages.map(estimateMessageTokens);
const sum = (a: readonly number[], from: number, to: number) => {
  let n = 0;
  for (let i = from; i < to; i++) n += a[i] ?? 0;
  return n;
};

// Starts of the atomic blocks: a user message opens a block, and everything until the next user (assistant tool_calls
// + their tool results included) is indivisible. Index 0 opens one too even when the history does not start with user.
export function findCutIndex(messages: readonly Message[], keepRecentTokens: number): number {
  if (!messages.length) return 0;
  const starts: number[] = [];
  for (let i = 0; i < messages.length; i++) if (messages[i]!.role === "user" && starts.at(-1) !== i) starts.push(i);
  if (starts[0] !== 0) starts.unshift(0);
  const costs = cost(messages);
  let tokens = 0;
  let cut = 0;
  for (let b = starts.length - 1; b >= 0; b--) {
    cut = starts[b]!;
    tokens += sum(costs, cut, starts[b + 1] ?? messages.length);
    if (tokens >= keepRecentTokens) break;
  }
  if (cut !== 0 && messages[cut]!.role !== "user") cut = 0; // defensive: blocks open at user messages
  return cut;
}

export type CutPoint = {
  cut: number; // 0 if nothing to cut; otherwise the index where the kept tail begins
  turnStart: number; // index of the user message that opens the turn containing `cut`
  split: boolean; // true iff cut > turnStart (the cut lands inside one long user turn)
};

const NO_CUT: CutPoint = { cut: 0, turnStart: 0, split: false };

// The cut boundary of a long single user turn (plan-context-resilience §3.1). `findCutIndex` can only cut at a user message,
// so a turn that runs for 30 tool rounds has nothing to compact and the prompt keeps growing. This walk accepts an assistant
// message too, as long as no tool_call is waiting for its result there: a cut can never land inside an
// `assistant(tool_calls)` + `tool` group, and the kept tail always starts where every result it needs is present.
export function findCutPoint(messages: readonly Message[], keepRecentTokens: number): CutPoint {
  if (!messages.length) return NO_CUT;
  const pending = new Set<string>();
  const valid: boolean[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    valid.push(pending.size === 0 && (m.role === "user" || m.role === "assistant"));
    if (m.role === "assistant") for (const c of m.tool_calls ?? []) pending.add(c.id);
    else if (m.role === "tool") pending.delete(m.tool_call_id);
  }
  if (pending.size > 0) return NO_CUT; // a dangling tool call: the history is not sendable, so nothing is cut
  const costs = cost(messages);
  let tokens = 0;
  let target = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    tokens += costs[i]!;
    target = i;
    if (tokens >= keepRecentTokens) break;
  }
  let cut = 0;
  for (let i = Math.min(target, messages.length - 1); i >= 1; i--)
    if (valid[i]) {
      cut = i;
      break;
    }
  if (cut === 0) return NO_CUT;
  let turnStart = 0;
  for (let j = cut; j >= 0; j--)
    if (messages[j]!.role === "user") {
      turnStart = j;
      break;
    }
  // A split is only meaningful when a user message opens the turn: with a user-less history (or a leading tool message)
  // the turn start is not a request, and the fallback/rebuild path would orphan the first assistant's tool_call.
  const split = messages[cut]!.role !== "user" && turnStart < cut && messages[turnStart]?.role === "user";
  return { cut, turnStart, split };
}

export type PruneResult = {
  messages: Message[];
  prunedCount: number;
  tokensBefore: number;
  tokensAfter: number;
};

const KEY_ARG: Record<string, string> = {
  read: "path",
  write: "path",
  edit: "path",
  search: "pattern",
  glob: "pattern",
  shell: "command",
  web: "url",
  memory: "topic",
  task: "action",
  skill: "name",
  subagent: "profile",
};

function callArg(call: ToolCall): string {
  let args: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : {};
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
      args = parsed as Record<string, unknown>;
  } catch {
    args = undefined; // broken JSON: the stub still names the tool
  }
  const key = KEY_ARG[call.function.name];
  const value = key ? args?.[key] : undefined;
  if (typeof value !== "string") return "";
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.slice(0, cutAt(flat, 60));
}

function lineCount(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function stubFor(call: ToolCall | undefined, content: string): string {
  const chars = content.length;
  const lines = lineCount(content);
  if (!call) return `[pruned: tool output (${chars} chars, ${lines} lines)]`;
  const arg = callArg(call);
  const name = arg ? `${call.function.name} ${arg}` : call.function.name;
  return `[pruned: ${name} (${chars} chars, ${lines} lines) — re-run if needed]`;
}

const isStub = (content: string) => content.startsWith("[pruned: ");

// Tools and their main argument, from the assistant message: tool_call_id -> call.
function callsById(messages: readonly Message[]): Map<string, ToolCall> {
  const map = new Map<string, ToolCall>();
  for (const m of messages) if (m.role === "assistant") for (const c of m.tool_calls ?? []) map.set(c.id, c);
  return map;
}

const normalizedArgs = (call: ToolCall) => {
  try {
    const parsed: unknown = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : null;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const sort = (v: unknown): unknown => {
        if (Array.isArray(v)) return v.map(sort);
        if (v !== null && typeof v === "object")
          return Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, x]) => [k, sort(x)]),
          );
        return v;
      };
      return JSON.stringify(sort(parsed));
    }
  } catch {}
  return call.function.arguments.trim();
};

export function pruneToolResults(
  messages: readonly Message[],
  opts: { contextWindow: number; system?: string; targetTokens?: number; keepRecentTokens?: number },
): PruneResult {
  const target = opts.targetTokens ?? Math.floor(opts.contextWindow * PRUNE_TARGET);
  const keepRecent =
    opts.keepRecentTokens ?? Math.min(KEEP_RECENT_MAX, Math.floor(opts.contextWindow * KEEP_RECENT_RATIO));
  const tokensBefore = estimateMessagesTokens(messages, opts.system);
  const out = [...messages];
  if (tokensBefore <= target) return { messages: out, prunedCount: 0, tokensBefore, tokensAfter: tokensBefore };

  const cut = findCutIndex(messages, keepRecent); // indices >= cut are the protected recent tail
  const calls = callsById(messages);
  const prunable = new Set<number>();
  for (let i = 0; i < cut; i++) {
    const m = messages[i]!;
    if (m.role === "tool" && !isStub(m.content)) prunable.add(i);
  }

  let estimateNow = tokensBefore;
  let prunedCount = 0;
  const pruneAt = (i: number) => {
    const m = messages[i] as Extract<Message, { role: "tool" }>;
    const stub = stubFor(calls.get(m.tool_call_id), m.content);
    out[i] = { role: "tool", tool_call_id: m.tool_call_id, content: stub };
    estimateNow -= estimateTextTokens(m.content) - estimateTextTokens(stub);
    prunable.delete(i);
    prunedCount++;
  };

  // Pass 1: duplicate/superseded results first (same tool + normalized arguments; a read invalidated by a later write/edit).
  const seen = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "tool") continue;
    const call = calls.get(m.tool_call_id);
    if (!call) continue;
    const key = `${call.function.name}\0${normalizedArgs(call)}`;
    const previous = seen.get(key);
    if (previous !== undefined && prunable.has(previous) && estimateNow > target) pruneAt(previous);
    seen.set(key, i);
  }
  const lastWrite = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "tool") continue;
    const call = calls.get(m.tool_call_id);
    if (!call || (call.function.name !== "write" && call.function.name !== "edit")) continue;
    try {
      const parsed: unknown = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : null;
      if (parsed !== null && typeof parsed === "object" && "path" in parsed && typeof parsed.path === "string")
        lastWrite.set(parsed.path, i);
    } catch {}
  }
  for (let i = 0; i < messages.length && estimateNow > target; i++) {
    const m = messages[i]!;
    if (m.role !== "tool" || !prunable.has(i)) continue;
    const call = calls.get(m.tool_call_id);
    if (call?.function.name !== "read") continue;
    try {
      const parsed: unknown = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : null;
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        "path" in parsed &&
        typeof parsed.path === "string" &&
        (lastWrite.get(parsed.path) ?? -1) > i
      )
        pruneAt(i);
    } catch {}
  }

  // Pass 2: oldest first, only large outputs, until the hysteresis target is reached.
  if (estimateNow > target) {
    for (let i = 0; i < cut && estimateNow > target; i++) {
      const m = messages[i]!;
      if (m.role !== "tool" || !prunable.has(i) || m.content.length < MIN_TOOL_PRUNE_CHARS) continue;
      pruneAt(i);
    }
  }
  const tokensAfter = prunedCount ? estimateMessagesTokens(out, opts.system) : tokensBefore;
  return { messages: out, prunedCount, tokensBefore, tokensAfter };
}

export type CompactResult = {
  messages: Message[];
  summary: string;
  firstKeptIndex: number;
  tokensBefore: number;
  tokensAfter: number;
  chunks: number;
  split?: boolean; // true when the cut landed inside one long user turn
  skipped?: boolean; // true when the sanity guard rejected a summary that did not shrink the prompt
  fallback?: boolean;
  warning?: string;
};

const SECTIONS = [
  "## Goal & Invariants",
  "## Decisions & Rationale",
  "## Files & Symbols",
  "## Verified Facts & Dead Ends",
  "## Active Work & Next Step",
  "## Durable Memory Updates",
].join("\n");

function distillSystem(previousSummary: string | undefined, focus: string | undefined, merge: boolean): string {
  const parts = [
    "Compress a coding session for another model that must continue the work.",
    `Output EXACTLY these six markdown sections and nothing else:\n${SECTIONS}`,
    "Be concise and factual: no fluff, no preamble. Preserve exact file paths, symbols, commands, error messages, line ranges and user constraints.",
    "For ## Durable Memory Updates emit only high-signal durable facts (decisions, gotchas, architecture, preferences) as `- ADD [topic] <note>`, `- ADD [global:topic] <note>`, `- SUPERSEDE [topic] <old> => <new>`, `- SUPERSEDE [global:topic] <old> => <new>`, or `- none` when nothing durable changed.",
  ];
  if (merge)
    parts.push(
      "Merge the summaries. Keep every still-valid invariant, decision and fact; drop only obsolete duplicates.",
    );
  if (focus) parts.push(`Focus: prioritize information about "${focus}" while keeping the six sections above.`);
  if (previousSummary)
    parts.push(
      `Previous summary (incremental merge: keep still-valid invariants/decisions, drop obsolete items):\n\n${previousSummary}`,
    );
  return parts.join("\n\n");
}

// The earlier steps of ONE still-running user turn (plan-context-resilience §3.1). The five-section format is for a whole
// session; this slice ends mid-turn, so the model must not invent what came after it.
export const SPLIT_FORMAT = ["## Original Request", "## Early Progress", "## Context Needed to Continue"].join("\n");

// The block a split-turn summary adds for this turn's earlier steps. Its own marker keeps the five prior-turns sections
// and these steps apart; a repeat split must replace it, never append another one.
export const SPLIT_HEADER = "## Current Turn (Earlier Steps)";

// A split-turn summary is `<prior-turns summary>\n\n## Current Turn (Earlier Steps)\n<earlier steps>`. When the same turn
// is compacted again, that whole text is both `previousSummary` and the summary message at `prefix[0]`: carrying it as-is
// would append a fresh block on every split (and duplicate the prior summary). Split off the prior-turns text; when the
// summary message is where this summary put it, drop that text from the message and carry the prior part alone.
function liftPriorSummary(
  prefix: readonly Message[],
  previousSummary: string,
): { messages: readonly Message[]; prior: string } | undefined {
  const mid = `\n\n${SPLIT_HEADER}\n`;
  const at = previousSummary.indexOf(mid);
  const prior =
    at >= 0 ? previousSummary.slice(0, at) : previousSummary.startsWith(`${SPLIT_HEADER}\n`) ? "" : previousSummary;
  const first = prefix[0];
  if (first?.role !== "user") return undefined;
  const head = formatCompactionMessage(prior);
  // Not the message this summary produced (an edited or reloaded history): the caller keeps the whole previous summary.
  if (!first.content.startsWith(head)) return undefined;
  const rest = first.content.slice(head.length).replace(/^\s+/, "");
  return { messages: rest ? [{ role: "user", content: rest }, ...prefix.slice(1)] : prefix.slice(1), prior };
}

function splitSystem(focus: string | undefined, merge: boolean): string {
  const parts = [
    "Compress the EARLIER STEPS of one user turn, for another model that must continue that same turn.",
    `Output EXACTLY these three markdown sections and nothing else:\n${SPLIT_FORMAT}`,
    "Be concise and factual: no fluff, no preamble. Preserve exact file paths, symbols, commands, error messages, line ranges, decisions and user constraints, and state the pending work. Never infer or mention anything that happened after these steps.",
  ];
  if (merge)
    parts.push(
      "Merge the summaries. Keep every still-valid decision, constraint and fact; drop only obsolete duplicates.",
    );
  if (focus) parts.push(`Focus: prioritize information about "${focus}" while keeping the three sections above.`);
  return parts.join("\n\n");
}

function transcript(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === "tool") parts.push(`TOOL RESULT (${m.tool_call_id}):\n${m.content}`);
    else if (m.role === "assistant") {
      const calls = (m.tool_calls ?? []).map((c) => `${c.function.name}(${c.function.arguments})`).join("; ");
      parts.push(`ASSISTANT:${m.content ? `\n${m.content}` : ""}${calls ? `\nTOOL CALLS: ${calls}` : ""}`);
    } else parts.push(`${m.role.toUpperCase()}:\n${m.content}`);
  }
  return parts.join("\n\n");
}

async function distill(provider: Provider, system: string, input: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  let text = "";
  let done: AssistantMessage | undefined;
  for await (const ev of provider(
    [
      { role: "system", content: system },
      { role: "user", content: input },
    ],
    [],
    signal,
  )) {
    if (ev.type === "text") text += ev.delta;
    else if (ev.type === "done") done = ev.message;
  }
  signal.throwIfAborted();
  const summary = (text || done?.content || "").trim();
  if (!summary) throw new Error("compaction produced an empty summary");
  return summary;
}

// All tool results in a slice replaced by stubs (the over-budget-chunk path: no thresholds, no recent tail).
function pruneEverything(messages: readonly Message[]): Message[] {
  const calls = callsById(messages);
  return messages.map((m) =>
    m.role === "tool"
      ? { role: "tool", tool_call_id: m.tool_call_id, content: stubFor(calls.get(m.tool_call_id), m.content) }
      : m,
  );
}

// Subdivide one block at assistant messages where no tool_call is pending (the findCutPoint rule). Pruning cannot shrink
// large tool_call arguments, so a split-turn `prefix` made of many expensive calls has no user boundary left; these are
// the only safe chunk starts. A piece that is still over budget on its own stays one chunk: no valid boundary can cut it.
function splitOversized(block: readonly Message[]): Message[][] {
  const pending = new Set<string>();
  const parts: Message[][] = [];
  let start = 0;
  for (let i = 0; i < block.length; i++) {
    const m = block[i]!;
    if (i > start && pending.size === 0 && m.role === "assistant") {
      parts.push(block.slice(start, i));
      start = i;
    }
    if (m.role === "assistant") for (const c of m.tool_calls ?? []) pending.add(c.id);
    else if (m.role === "tool") pending.delete(m.tool_call_id);
  }
  parts.push(block.slice(start));
  return parts;
}

// Partition along user-message boundaries into chunks <= budget; a single oversized turn gets its tool results pruned first,
// then (if pruning is not enough) is cut at safe assistant boundaries.
function chunkOlder(messages: readonly Message[], budget: number): Message[][] {
  const starts: number[] = [];
  for (let i = 0; i < messages.length; i++) if (messages[i]!.role === "user") starts.push(i);
  if (starts[0] !== 0) starts.unshift(0);
  const blocks: Message[][] = [];
  for (let b = 0; b < starts.length; b++) blocks.push(messages.slice(starts[b]!, starts[b + 1] ?? messages.length));
  const chunks: Message[][] = [];
  let current: Message[] = [];
  let currentTokens = 0;
  const append = (part: readonly Message[], partTokens: number) => {
    if (current.length && currentTokens + partTokens > budget) {
      chunks.push(current);
      current = [...part];
      currentTokens = partTokens;
    } else {
      current.push(...part);
      currentTokens += partTokens;
    }
  };
  for (const block of blocks) {
    const blockTokens = estimateMessagesTokens(block);
    if (blockTokens <= budget) {
      append(block, blockTokens);
      continue;
    }
    const pruned = pruneEverything(block);
    const prunedTokens = estimateMessagesTokens(pruned);
    const parts = prunedTokens > budget ? splitOversized(pruned) : [pruned];
    for (const part of parts) append(part, parts.length === 1 ? prunedTokens : estimateMessagesTokens(part));
  }
  if (current.length) chunks.push(current);
  return chunks;
}

function assemble(
  summary: string,
  kept: readonly Message[],
  cut: number,
  tokensBefore: number,
  system: string | undefined,
  chunks: number,
): CompactResult {
  const first = kept[0]!; // findCutPoint cuts at 1..messages.length-1, so the kept tail is never empty
  const head = { role: "user" as const, content: formatCompactionMessage(summary) };
  const messages: Message[] =
    first.role === "user"
      ? [{ role: "user", content: `${formatCompactionMessage(summary)}\n\n${first.content}` }, ...kept.slice(1)]
      : [head, ...kept];
  return {
    messages,
    summary,
    firstKeptIndex: cut,
    tokensBefore,
    tokensAfter: estimateMessagesTokens(messages, system),
    chunks,
  };
}

// One slice of history, distilled single-shot or as a map-reduce when it exceeds the chunk budget. `systemOf` picks the
// prompt for the single-shot / reduce call, so the five-section and the split-turn formats share the chunking rules.
async function distillSlice(
  provider: Provider,
  messages: readonly Message[],
  opts: { chunkBudget: number; signal: AbortSignal; systemOf: (merge: boolean) => string; mergeSingle: boolean },
): Promise<{ summary: string; chunks: number }> {
  if (estimateMessagesTokens(messages) <= opts.chunkBudget) {
    const summary = await distill(provider, opts.systemOf(opts.mergeSingle), transcript(messages), opts.signal);
    return { summary, chunks: 1 };
  }
  const parts = chunkOlder(messages, opts.chunkBudget);
  if (parts.length <= 1) {
    const summary = await distill(
      provider,
      opts.systemOf(opts.mergeSingle),
      transcript(parts[0] ?? messages),
      opts.signal,
    );
    return { summary, chunks: 1 };
  }
  const maps: string[] = [];
  for (const part of parts) {
    opts.signal.throwIfAborted();
    const map = await distill(provider, opts.systemOf(false), transcript(part), opts.signal);
    maps.push(`CHUNK SUMMARY ${maps.length + 1}:\n${map}`);
  }
  const summary = await distill(provider, opts.systemOf(true), maps.join("\n\n"), opts.signal);
  return { summary, chunks: parts.length };
}

export async function compactMessages(
  messages: readonly Message[],
  opts: {
    provider: Provider;
    contextWindow: number;
    system?: string;
    previousSummary?: string;
    focus?: string;
    keepRecentTokens?: number;
    allowFallback?: boolean;
    signal: AbortSignal;
  },
): Promise<CompactResult> {
  const keepRecent =
    opts.keepRecentTokens ?? Math.min(KEEP_RECENT_MAX, Math.floor(opts.contextWindow * KEEP_RECENT_RATIO));
  const chunkBudget = Math.max(4_000, Math.floor(opts.contextWindow * CHUNK_BUDGET_RATIO));
  const tokensBefore = estimateMessagesTokens(messages, opts.system);
  const point = findCutPoint(messages, keepRecent);
  const cut = point.cut;
  if (cut === 0) {
    return {
      messages: [...messages],
      summary: opts.previousSummary ?? "",
      firstKeptIndex: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
      chunks: 0,
      warning: "nothing old enough to compact",
    };
  }
  // A split cut informs `history` (whole turns before the current one) and `prefix` (this turn's earlier steps); a normal cut
  // is all history, and the kept tail opens at a user message.
  const history = messages.slice(0, point.split ? point.turnStart : cut);
  const prefix = point.split ? messages.slice(point.turnStart, cut) : [];
  const kept = messages.slice(cut);
  opts.signal.throwIfAborted();

  try {
    let summary: string;
    let chunks: number;
    if (point.split) {
      // No history before the turn: nothing to distil. An empty slice would send a blank user message (a 400 on many
      // routers) and waste a call; the prior summary is carried forward instead. A leading split summary already holds
      // this turn's earlier steps: carry its prior-turns part alone and keep the early-steps block in `prefix`, where the
      // slice below re-distils it with the new steps instead of stacking another `SPLIT_HEADER` block.
      const lifted =
        history.length === 0 && opts.previousSummary ? liftPriorSummary(prefix, opts.previousSummary) : undefined;
      const older = history.length
        ? await distillSlice(opts.provider, history, {
            chunkBudget,
            signal: opts.signal,
            systemOf: (merge) => distillSystem(opts.previousSummary, opts.focus, merge),
            mergeSingle: Boolean(opts.previousSummary),
          })
        : { summary: lifted ? lifted.prior : (opts.previousSummary ?? ""), chunks: 0 };
      const earlySlice = lifted ? lifted.messages : prefix;
      const early = earlySlice.length
        ? await distillSlice(opts.provider, earlySlice, {
            chunkBudget,
            signal: opts.signal,
            systemOf: (merge) => splitSystem(opts.focus, merge),
            mergeSingle: false,
          })
        : { summary: "", chunks: 0 }; // the lifted message was the whole prefix: no blank request to the router
      summary = [older.summary, early.summary ? `${SPLIT_HEADER}\n${early.summary}` : ""].filter(Boolean).join("\n\n");
      chunks = older.chunks + early.chunks;
    } else {
      const all = await distillSlice(opts.provider, history, {
        chunkBudget,
        signal: opts.signal,
        systemOf: (merge) => distillSystem(opts.previousSummary, opts.focus, merge),
        mergeSingle: Boolean(opts.previousSummary),
      });
      summary = all.summary;
      chunks = all.chunks;
    }
    const result = assemble(summary, kept, cut, tokensBefore, opts.system, chunks);
    if (point.split) result.split = true;
    // Sanity guard: a summary that does not shrink the prompt would replace a readable history with a lossy copy and cost
    // a model call every turn. Keep the original history and say so.
    if (result.tokensAfter >= result.tokensBefore) {
      return {
        messages: [...messages],
        summary: opts.previousSummary ?? "",
        firstKeptIndex: 0,
        tokensBefore,
        tokensAfter: tokensBefore,
        chunks,
        ...(point.split && { split: true }),
        skipped: true,
        warning: "compaction summary did not reduce context size; kept original history",
      };
    }
    return result;
  } catch (e) {
    opts.signal.throwIfAborted();
    if (!opts.allowFallback) throw e;
    // Emergency truncation: older turns are dropped, not summarised. The kept tail and the previous summary survive.
    const summary = opts.previousSummary ?? "";
    const turnStartMessage = messages[point.turnStart];
    const next = summary
      ? assemble(summary, kept, cut, tokensBefore, opts.system, 0).messages
      : point.split && turnStartMessage?.role === "user"
        ? [turnStartMessage, ...kept] // the turn's original request opens the history again
        : [...kept];
    return {
      messages: next,
      summary,
      firstKeptIndex: cut,
      tokensBefore,
      tokensAfter: estimateMessagesTokens(next, opts.system),
      chunks: 0,
      ...(point.split && { split: true }),
      fallback: true,
      warning: `compaction failed (${e instanceof Error ? e.message : String(e)}); fell back to truncation`,
    };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Reactive recovery (plan-context-resilience §3.1). A router can reject a request for two reasons xlr can actually fix:
// the prompt is over its window (compact and retry), or it does not accept the reasoning data xlr echoed back from another
// model (strip it and retry). Everything else is a real error. Both classifiers are pure and shaped for a single retry.

// The provider's own errors are one line (`HTTP <status>: <body>`); a caller may also throw an object with a status/code.
type ErrInfo = { text: string; status?: number; code?: string; sentReasoningParams?: string[] };

function errInfo(err: unknown): ErrInfo {
  const parts: string[] = [];
  const sentParams = new Set<string>();
  let status: number | undefined;
  let code: string | undefined;
  const visit = (v: unknown, depth: number): void => {
    if (v == null || depth > 3) return;
    if (typeof v === "string") {
      parts.push(v);
      return;
    }
    if (typeof v === "number") {
      if (status === undefined && Number.isInteger(v) && v >= 100 && v <= 599) status = v;
      else parts.push(String(v));
      return;
    }
    if (typeof v !== "object") {
      parts.push(String(v));
      return;
    }
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.sentReasoningParams)) {
      for (const p of o.sentReasoningParams) {
        if (typeof p === "string" && p) sentParams.add(p);
      }
    }
    const msg = typeof o.message === "string" ? o.message : undefined;
    // The message may carry the provider's own `HTTP <status>:` line, which is dropped when the raw body replaces it.
    if (msg !== undefined && status === undefined) {
      const http = /HTTP\s+(\d{3})\b/i.exec(msg);
      if (http) status = Number(http[1]);
    }
    // A raw router body wins over the message: provider.ts appends xlr's own 400 hint to the message, and that hint names
    // `reasoning`/`thinking` on purpose, so it must never take part in classification. An empty or whitespace-only body
    // is still the router's whole answer: the presence of `body` alone decides, so the hint-bearing message is dropped
    // rather than classified.
    if (typeof o.body === "string") parts.push(o.body);
    else if (msg !== undefined) parts.push(msg);
    if (typeof o.error === "string") parts.push(o.error);
    else visit(o.error, depth + 1);
    if (code === undefined && typeof o.code === "string") code = o.code;
    for (const k of ["status", "statusCode", "httpStatus"]) {
      const n = o[k];
      if (status === undefined && typeof n === "number" && Number.isInteger(n) && n >= 100 && n <= 599) status = n;
    }
    visit(o.cause, depth + 1);
  };
  visit(err, 0);
  const text = parts.join(" ").replace(/\s+/g, " ").trim();
  const http = /HTTP\s+(\d{3})\b/i.exec(text); // the provider's own `HTTP <status>: ...` line
  if (status === undefined && http) status = Number(http[1]);
  return {
    text,
    ...(status !== undefined && { status }),
    ...(code !== undefined && { code }),
    ...(sentParams.size > 0 && { sentReasoningParams: [...sentParams] }),
  };
}

// Rate-limit and throttling answers are a different problem: compacting cannot fix them, and the user must be able to retry
// the same prompt. Checked FIRST, so an error that names both never reaches the compaction path.
const RATE_LIMIT = /rate limit|too many requests|throttl/i;

const CONTEXT_OVERFLOW =
  /context[_ ](?:length|window).*(?:exceed|limit)|exceeds.*context (?:window|length)|maximum context|prompt (?:is )?too long|input token count.*exceeds|maximum prompt length|exceeded model token limit|context window exceeds|reduce the length of the messages|exceeds the available context size|exceeded the model'?s context size/i;

// Did the router refuse the request because the prompt is too long? HTTP 413, the OpenAI/Anthropic code, or one of the
// overflow wordings the common routers send.
export function isContextOverflowError(err: unknown): boolean {
  const { text, status, code } = errInfo(err);
  if (status === 429 || RATE_LIMIT.test(text)) return false;
  if (status === 413) return true;
  if (code === "context_length_exceeded") return true;
  return CONTEXT_OVERFLOW.test(text);
}

// The vendor data xlr echoes is spelled with underscores (`thought_signature`, `reasoning_details`, `thinking_blocks`, …),
// and `\b` counts `_` as a word character, so `\breasoning\b` never matches `reasoning_details`. The boundaries therefore
// accept any non-alphanumeric character as a separator: spaces, punctuation and `_` all end a token.
const REASONING_REJECT =
  /(?:^|[^a-z0-9])(?:reasoning|encrypted|thinking|signature|thought|thoughtSignature)(?=$|[^a-z0-9])/i;
// Did the router refuse the request because of the reasoning fields xlr echoed back (typically after a /model switch, when a
// model gets another model's signatures)? Only an HTTP 400/422 / invalid-request answer counts, and never a request-param error.
export function isReasoningRejectError(err: unknown): boolean {
  const { text, status, code, sentReasoningParams } = errInfo(err);
  if (isRequestReasoningParamError(text, sentReasoningParams)) return false;
  // Some routers omit the HTTP status and only name the OpenAI error code, or spell it in the message body.
  const invalidRequest =
    status === 400 || status === 422 || code === "invalid_request_error" || /invalid[_ ]request/i.test(text);
  if (!invalidRequest) return false;
  return REASONING_REJECT.test(text);
}

// The one recovery that can fix a reasoning rejection: drop the opaque reasoning data from the history. Pure (new messages,
// the input is never mutated) and shape-preserving: only the vendor fields go, the tool calls and their ids stay.
export function stripReasoningFields(messages: readonly Message[]): { messages: Message[]; strippedCount: number } {
  let strippedCount = 0;
  const out = messages.map((m): Message => {
    if (m.role !== "assistant") return m;
    const calls = m.tool_calls ?? [];
    const hasReasoning =
      m.reasoning !== undefined ||
      m.reasoning_content !== undefined ||
      m.reasoning_details !== undefined ||
      m.native_reasoning !== undefined;
    const hasExtra = calls.some((c) => c.extra_content !== undefined);
    if (!hasReasoning && !hasExtra) return m;
    strippedCount++;
    const next: Message = { role: "assistant", content: m.content };
    if (m.tool_calls) next.tool_calls = m.tool_calls.map(({ extra_content, ...rest }) => rest);
    return next;
  });
  return { messages: out, strippedCount };
}
