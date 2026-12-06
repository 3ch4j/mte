// The context engine: token accounting, cache-friendly tool pruning, structured (and chunked) distillation.
// See docs/plan-memory-context.md §5.4. Pure except the provider call in compactMessages.
import type { AssistantMessage, Message, Provider, ToolCall, Usage } from "./provider.ts";
import { cutAt } from "./tools/guard.ts";
import { formatCompactionMessage } from "./session.ts";

export const PRUNE_THRESHOLD = 0.6;
export const PRUNE_TARGET = 0.5;
export const COMPACT_THRESHOLD = 0.8;
export const KEEP_RECENT_RATIO = 0.2;
export const KEEP_RECENT_MAX = 20_000;
export const CHUNK_BUDGET_RATIO = 0.45;
export const MIN_TOOL_PRUNE_CHARS = 400;
// The budget mte assumes when neither the config nor the router names one.
export const DEFAULT_CONTEXT_WINDOW = 128_000;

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

export type ContextStatus = {
  used: number;
  limit: number;
  percent: number; // 0..100+ integer
  source: "usage" | "estimate";
  cachedTokens?: number;
};

// ASCII prose ~4 chars/token, code/JSON punctuation ~3.2, and non-ASCII (Vietnamese/CJK) ~1.8. Good enough to decide
// WHEN to prune/compact; real `usage` replaces it as soon as the router sends one.
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let other = 0;
  let symbols = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 128) {
      other++;
      continue;
    }
    ascii++;
    if (cp > 32 && !(cp >= 48 && cp <= 57) && !(cp >= 65 && cp <= 90) && !(cp >= 97 && cp <= 122)) symbols++;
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
  return n;
}

export function estimateMessagesTokens(messages: readonly Message[], system?: string): number {
  let total = system ? estimateTextTokens(system) + 4 : 0;
  for (const m of messages) total += estimateMessageTokens(m);
  return total;
}

export type ContextTracker = {
  status(messages: readonly Message[]): ContextStatus;
  recordUsage(usage: Usage, messageCountAtCall: number): void;
  setLimit(contextWindow: number): void;
  reset(): void;
};

export function createContextTracker(opts: { contextWindow: number; system?: string }): ContextTracker {
  let last: { usage: Usage; count: number } | undefined;
  // The active ceiling. It changes with the model (or with /context) without touching the recorded usage: the router's
  // count still describes the conversation, only the percentage it is measured against moves.
  let limit = opts.contextWindow;
  return {
    status(messages: readonly Message[]): ContextStatus {
      let used = estimateMessagesTokens(messages, opts.system);
      let source: "usage" | "estimate" = "estimate";
      let cachedTokens: number | undefined;
      // A usage record describes the prefix that was actually sent. If the history was replaced/truncated under it
      // (replaceMessages without a reset), it no longer describes this conversation: fall back to the estimate.
      if (last && last.count <= messages.length) {
        used = last.usage.prompt_tokens + last.usage.completion_tokens + estimateMessagesTokens(messages.slice(last.count));
        source = "usage";
        cachedTokens = last.usage.cached_tokens;
      }
      return {
        used,
        limit,
        percent: limit > 0 ? Math.round((used / limit) * 100) : 0,
        source,
        ...(cachedTokens !== undefined && { cachedTokens }),
      };
    },
    recordUsage(usage: Usage, messageCountAtCall: number): void {
      last = { usage, count: messageCountAtCall };
    },
    setLimit(contextWindow: number): void {
      if (Number.isSafeInteger(contextWindow) && contextWindow >= 1) limit = contextWindow;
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

export type PruneResult = {
  messages: Message[];
  prunedCount: number;
  tokensBefore: number;
  tokensAfter: number;
};

const KEY_ARG: Record<string, string> = {
  read: "path", write: "path", edit: "path", search: "pattern", glob: "pattern", shell: "command", web: "url", memory: "topic",
};

function callArg(call: ToolCall): string {
  let args: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : {};
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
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
        if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, sort(x)]));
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
  const keepRecent = opts.keepRecentTokens ?? Math.min(KEEP_RECENT_MAX, Math.floor(opts.contextWindow * KEEP_RECENT_RATIO));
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
      if (parsed !== null && typeof parsed === "object" && "path" in parsed && typeof parsed.path === "string") lastWrite.set(parsed.path, i);
    } catch {}
  }
  for (let i = 0; i < messages.length && estimateNow > target; i++) {
    const m = messages[i]!;
    if (m.role !== "tool" || !prunable.has(i)) continue;
    const call = calls.get(m.tool_call_id);
    if (call?.function.name !== "read") continue;
    try {
      const parsed: unknown = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : null;
      if (parsed !== null && typeof parsed === "object" && "path" in parsed && typeof parsed.path === "string" && (lastWrite.get(parsed.path) ?? -1) > i) pruneAt(i);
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
  fallback?: boolean;
  warning?: string;
};

const SECTIONS = [
  "## Goal & Invariants",
  "## Decisions & Rationale",
  "## Files & Symbols",
  "## Verified Facts & Dead Ends",
  "## Active Work & Next Step",
].join("\n");

function distillSystem(previousSummary: string | undefined, focus: string | undefined, merge: boolean): string {
  const parts = [
    "Compress a coding session for another model that must continue the work.",
    `Output EXACTLY these five markdown sections and nothing else:\n${SECTIONS}`,
    "Be concise and factual: no fluff, no preamble. Preserve exact file paths, symbols, commands, error messages, line ranges and user constraints.",
  ];
  if (merge) parts.push("Merge the summaries. Keep every still-valid invariant, decision and fact; drop only obsolete duplicates.");
  if (focus) parts.push(`Focus: prioritize information about "${focus}" while keeping the five sections above.`);
  if (previousSummary) parts.push(`Previous summary (incremental merge: keep still-valid invariants/decisions, drop obsolete items):\n\n${previousSummary}`);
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

async function distill(
  provider: Provider,
  system: string,
  input: string,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  let text = "";
  let done: AssistantMessage | undefined;
  for await (const ev of provider([{ role: "system", content: system }, { role: "user", content: input }], [], signal)) {
    if (ev.type === "text") text += ev.delta;
    else done = ev.message;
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
    m.role === "tool" ? { role: "tool", tool_call_id: m.tool_call_id, content: stubFor(calls.get(m.tool_call_id), m.content) } : m,
  );
}

// Partition along user-message boundaries into chunks <= budget; a single oversized turn gets its tool results pruned first.
function chunkOlder(messages: readonly Message[], budget: number): Message[][] {
  const starts: number[] = [];
  for (let i = 0; i < messages.length; i++) if (messages[i]!.role === "user") starts.push(i);
  if (starts[0] !== 0) starts.unshift(0);
  const blocks: Message[][] = [];
  for (let b = 0; b < starts.length; b++) blocks.push(messages.slice(starts[b]!, starts[b + 1] ?? messages.length));
  const chunks: Message[][] = [];
  let current: Message[] = [];
  for (const block of blocks) {
    let part = block;
    if (estimateMessagesTokens(part) > budget) part = pruneEverything(part);
    if (current.length && estimateMessagesTokens([...current, ...part]) > budget) {
      chunks.push(current);
      current = [...part];
    } else current.push(...part);
  }
  if (current.length) chunks.push(current);
  return chunks;
}

function assemble(summary: string, kept: readonly Message[], cut: number, tokensBefore: number, system: string | undefined, chunks: number): CompactResult {
  const first = kept[0]!;
  const messages: Message[] = first.role === "user"
    ? [{ role: "user", content: `${formatCompactionMessage(summary)}\n\n${first.content}` }, ...kept.slice(1)]
    : [{ role: "user", content: formatCompactionMessage(summary) }, ...kept];
  return { messages, summary, firstKeptIndex: cut, tokensBefore, tokensAfter: estimateMessagesTokens(messages, system), chunks };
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
  const keepRecent = opts.keepRecentTokens ?? Math.min(KEEP_RECENT_MAX, Math.floor(opts.contextWindow * KEEP_RECENT_RATIO));
  const chunkBudget = Math.max(4_000, Math.floor(opts.contextWindow * CHUNK_BUDGET_RATIO));
  const tokensBefore = estimateMessagesTokens(messages, opts.system);
  const cut = findCutIndex(messages, keepRecent);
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
  const older = messages.slice(0, cut);
  const kept = messages.slice(cut);
  opts.signal.throwIfAborted();

  try {
    let summary: string;
    let chunks: number;
    if (estimateMessagesTokens(older) <= chunkBudget) {
      chunks = 1;
      summary = await distill(opts.provider, distillSystem(opts.previousSummary, opts.focus, Boolean(opts.previousSummary)), transcript(older), opts.signal);
    } else {
      const parts = chunkOlder(older, chunkBudget);
      chunks = parts.length;
      if (parts.length <= 1) {
        const only = parts[0] ?? older;
        summary = await distill(opts.provider, distillSystem(opts.previousSummary, opts.focus, Boolean(opts.previousSummary)), transcript(only), opts.signal);
      } else {
        const maps: string[] = [];
        for (const part of parts) {
          opts.signal.throwIfAborted();
          const map = await distill(opts.provider, distillSystem(undefined, opts.focus, false), transcript(part), opts.signal);
          maps.push(`CHUNK SUMMARY ${maps.length + 1}:\n${map}`);
        }
        const input = maps.join("\n\n");
        summary = await distill(opts.provider, distillSystem(opts.previousSummary, opts.focus, true), input, opts.signal);
      }
    }
    const result = assemble(summary, kept, cut, tokensBefore, opts.system, chunks);
    return result;
  } catch (e) {
    opts.signal.throwIfAborted();
    if (!opts.allowFallback) throw e;
    // Emergency truncation: older turns are dropped, not summarised. The kept tail and the previous summary survive.
    const summary = opts.previousSummary ?? "";
    const next = summary ? assemble(summary, kept, cut, tokensBefore, opts.system, 0).messages : [...kept];
    return {
      messages: next,
      summary,
      firstKeptIndex: cut,
      tokensBefore,
      tokensAfter: estimateMessagesTokens(next, opts.system),
      chunks: 0,
      fallback: true,
      warning: `compaction failed (${e instanceof Error ? e.message : String(e)}); fell back to truncation`,
    };
  }
}
