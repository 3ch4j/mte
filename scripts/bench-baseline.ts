#!/usr/bin/env -S bun --no-env-file
// Offline, deterministic baseline measurement harness for comparing frozen 47cac43,
// post-cleanup and post-rebrand snapshots of the CLI.
//
// Every measurement uses a local loopback fake HTTP/SSE server, a temporary
// HOME/USERPROFILE, an explicit temporary config file, and `--no-env-file`.
// It never reads ~/.xlr, a project .env, or any real provider endpoint.
//
// Usage:
//   bun --no-env-file scripts/bench-baseline.ts [--runs N] (--entry <path> | --bin <path> [--bin-arg <value>]...) [--json] [--out <path>]
//
// Exit codes: 0 pass, 1 benchmark/runtime failure, 2 invalid arguments.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BENCH_SCHEMA_VERSION = 1;
export const DEFAULT_RUNS = 30;
export const DEFAULT_TIMEOUT_MS = 20_000;
export const CANCELLATION_TIMEOUT_MS = 5_000;
export const FIXTURE_VERSION = 1;

export const FIXTURE_MODEL = "bench-fixture-model";
export const FIXTURE_PROMPT = "benchmark deterministic offline fixture";
export const FIXTURE_NOTE_FILE = "fixture-note.txt";
export const FIXTURE_NOTE_TEXT = "benchmark tool result fixture line\n";

// A long single-line prose fixture (well over 4 KiB) with no line break.
export const LONG_NO_NEWLINE_PROSE = Array.from(
  { length: 256 },
  (_, index) => `segment-${String(index).padStart(3, "0")}-no-linebreak`,
).join(" ");

export const UTF8_EMOJI_TEXT = "UTF-8 boundary check: Xin chào tiếng Việt 日本語 🚀🤖🧪 café — done";
export const FENCED_CODE_BLOCK = [
  "```ts",
  "export const fixtureValue = 42;",
  "export function twice(n: number): number {",
  "  return n * 2;",
  "}",
  "```",
].join("\n");
export const REASONING_DELTAS = ["deterministic reasoning step one. ", "deterministic reasoning step two."] as const;
export const FIXTURE_TOOL_CALL = {
  id: "call_bench_fixture_1",
  name: "read",
  args: { path: FIXTURE_NOTE_FILE },
} as const;
export const FIXTURE_FINAL_TEXT = "fixture complete at EOF.";
export const CANCELLATION_PARTIAL_TEXT = "partial before cancel";
export const SSE_CHUNK_DELAY_MS = 2;
export const LONG_PROSE_CHUNK_PARTS = 4;
export const FENCED_CODE_CHUNK_PARTS = 2;
export const TOOL_ARGUMENT_FRAGMENTS = 2;
export const UTF8_EMOJI_SPLIT_MARKER = "🚀";
export const UTF8_EMOJI_SPLIT_OFFSET = 2;
export const DONE_MARKER_TEXT = "data: [DONE]\n\n";
export const TURN1_FINISH_REASON = "tool_calls";
export const TURN2_FINISH_REASON = "stop";
export const SSE_FRAMING = {
  prefix: "data: ",
  terminator: "\n\n",
  doneMarker: DONE_MARKER_TEXT,
  chunkId: "chatcmpl-bench-fixture",
  object: "chat.completion.chunk",
  contentType: "text/event-stream; charset=utf-8",
  cacheControl: "no-cache",
} as const;

export const FIXTURE_VISIBLE_CHUNKS = [
  LONG_NO_NEWLINE_PROSE,
  `\n\n${FENCED_CODE_BLOCK}\n\n`,
  UTF8_EMOJI_TEXT,
  `\n${FIXTURE_FINAL_TEXT}`,
] as const;
export const EXPECTED_VISIBLE_TEXT = FIXTURE_VISIBLE_CHUNKS.join("");

const DEFAULT_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "index.ts");

export const BENCH_USAGE = [
  "usage: bun --no-env-file scripts/bench-baseline.ts [--runs N] (--entry <path> | --bin <path> [--bin-arg <value>]...) [--json] [--out <path>]",
  "  --runs N       measured runs (positive integer, default 30)",
  "  --entry <path> target CLI entrypoint run through Bun (default: this checkout's src/index.ts)",
  "  --bin <path>   executable binary target launched directly (mutually exclusive with --entry)",
  "  --bin-arg <value> repeatable argument passed to --bin before xlr flags",
  "  --json         print the structured JSON report to stdout",
  "  --out <path>   write the structured JSON report to a file",
  "  --help         show this help text",
].join("\n");

export type BenchCliOptions = {
  runs: number;
  entry?: string;
  bin?: string;
  binArgs?: string[];
  json: boolean;
  out?: string;
  help?: boolean;
};

export type ParseBenchArgsResult = { ok: true; options: BenchCliOptions } | { ok: false; error: string };

function isExistingFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

export function parseBenchArgs(argv: readonly string[]): ParseBenchArgsResult {
  const options: BenchCliOptions = { runs: DEFAULT_RUNS, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--runs") {
      const raw = argv[++i];
      if (raw === undefined || raw.startsWith("-")) {
        return { ok: false, error: "--runs requires a positive integer" };
      }
      if (!/^\d+$/.test(raw.trim())) {
        return { ok: false, error: `--runs must be a positive integer (got "${raw}")` };
      }
      const n = Number(raw.trim());
      if (!Number.isSafeInteger(n) || n < 1) {
        return { ok: false, error: `--runs must be a positive integer (got "${raw}")` };
      }
      options.runs = n;
    } else if (arg === "--entry") {
      const next = argv[++i];
      if (options.bin !== undefined) {
        return { ok: false, error: "--entry and --bin are mutually exclusive" };
      }
      if (next === undefined || next.trim() === "" || next.startsWith("-")) {
        return { ok: false, error: "--entry requires a file path" };
      }
      if (!isExistingFile(resolve(next))) {
        return { ok: false, error: `--entry file not found: ${next}` };
      }
      options.entry = next;
    } else if (arg === "--bin") {
      const next = argv[++i];
      if (options.entry !== undefined) {
        return { ok: false, error: "--entry and --bin are mutually exclusive" };
      }
      if (next === undefined || next.trim() === "" || next.startsWith("-")) {
        return { ok: false, error: "--bin requires an executable path" };
      }
      if (!isExistingFile(resolve(next))) {
        return { ok: false, error: `--bin file not found: ${next}` };
      }
      options.bin = next;
    } else if (arg === "--bin-arg") {
      const next = argv[++i];
      if (next === undefined || next === "") {
        return { ok: false, error: "--bin-arg requires a value" };
      }
      if (options.binArgs === undefined) options.binArgs = [];
      options.binArgs.push(next);
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--out") {
      const next = argv[++i];
      if (next === undefined || next.trim() === "" || next.startsWith("-")) {
        return { ok: false, error: "--out requires a file path" };
      }
      options.out = next;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      return { ok: false, error: `unknown argument: ${arg}` };
    }
  }
  if (options.binArgs !== undefined && options.bin === undefined) {
    return { ok: false, error: "--bin-arg requires --bin" };
  }
  if (options.entry !== undefined && options.bin !== undefined) {
    return { ok: false, error: "--entry and --bin are mutually exclusive" };
  }
  return { ok: true, options };
}

// ---------- deterministic fixtures + hashing ----------

const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

function fixtureSplitting(): Record<string, unknown> {
  return {
    longProseChunkParts: LONG_PROSE_CHUNK_PARTS,
    fencedCodeChunkParts: FENCED_CODE_CHUNK_PARTS,
    toolArgumentFragments: TOOL_ARGUMENT_FRAGMENTS,
    utf8EmojiMarker: UTF8_EMOJI_SPLIT_MARKER,
    utf8ByteCutOffset: UTF8_EMOJI_SPLIT_OFFSET,
  };
}

function fixtureFinishMarkers(): Record<string, unknown> {
  return {
    turn1: { finishReason: TURN1_FINISH_REASON, doneMarker: true, doneMarkerText: DONE_MARKER_TEXT },
    turn2: { finishReason: TURN2_FINISH_REASON, doneMarker: false, eof: true },
  };
}

function fixtureSseFraming(): Record<string, unknown> {
  return { ...SSE_FRAMING };
}

// Fixed key order: the hash identifies the whole fixture corpus and replay methodology independent of runtime paths or timestamps.
export function fixtureCorpus(): Record<string, unknown> {
  return {
    version: FIXTURE_VERSION,
    prompt: FIXTURE_PROMPT,
    noteFile: FIXTURE_NOTE_FILE,
    noteText: FIXTURE_NOTE_TEXT,
    finalText: FIXTURE_FINAL_TEXT,
    longNoNewlineProse: LONG_NO_NEWLINE_PROSE,
    utf8EmojiText: UTF8_EMOJI_TEXT,
    fencedCodeBlock: FENCED_CODE_BLOCK,
    reasoningDeltas: [...REASONING_DELTAS],
    toolCall: FIXTURE_TOOL_CALL,
    pacing: { sseChunkDelayMs: SSE_CHUNK_DELAY_MS },
    splitting: fixtureSplitting(),
    finishMarkers: fixtureFinishMarkers(),
    sseFraming: fixtureSseFraming(),
    eof: { finishReason: TURN2_FINISH_REASON, doneMarker: false, close: "eof" },
    cancellation: {
      trigger: "first-visible-text-delta",
      signal: "SIGTERM",
      partialText: CANCELLATION_PARTIAL_TEXT,
      streamClose: false,
    },
  };
}

export function computeFixtureSha256(corpus: unknown = fixtureCorpus()): string {
  return sha256Hex(JSON.stringify(corpus));
}

export const FIXTURE_SHA256 = computeFixtureSha256();
export const computeFixtureHash = computeFixtureSha256;

export type FixtureDescriptor = {
  id: string;
  description: string;
  sha256: string;
  bytes: number;
};

export const FIXTURE_IDS = [
  "long-no-newline-prose",
  "utf8-emoji-split",
  "fenced-code-block",
  "reasoning-deltas",
  "tool-call",
  "eof",
  "cancellation",
] as const;

function descriptor(id: string, description: string, payload: string): FixtureDescriptor {
  return {
    id,
    description,
    sha256: sha256Hex(payload),
    bytes: Buffer.byteLength(payload, "utf8"),
  };
}

export function fixtureDescriptors(): FixtureDescriptor[] {
  const common = () => ({
    pacing: { sseChunkDelayMs: SSE_CHUNK_DELAY_MS },
    sseFraming: fixtureSseFraming(),
  });
  return [
    descriptor(
      "long-no-newline-prose",
      "long prose streamed without a newline",
      JSON.stringify({
        text: LONG_NO_NEWLINE_PROSE,
        splitting: { longProseChunkParts: LONG_PROSE_CHUNK_PARTS },
        ...common(),
      }),
    ),
    descriptor(
      "utf8-emoji-split",
      "UTF-8 and emoji SSE bytes split across byte boundaries",
      JSON.stringify({
        text: UTF8_EMOJI_TEXT,
        splitting: {
          utf8EmojiMarker: UTF8_EMOJI_SPLIT_MARKER,
          utf8ByteCutOffset: UTF8_EMOJI_SPLIT_OFFSET,
        },
        ...common(),
      }),
    ),
    descriptor(
      "fenced-code-block",
      "markdown fenced code block streamed across deltas",
      JSON.stringify({
        text: FENCED_CODE_BLOCK,
        splitting: { fencedCodeChunkParts: FENCED_CODE_CHUNK_PARTS },
        ...common(),
      }),
    ),
    descriptor(
      "reasoning-deltas",
      "reasoning deltas before visible text",
      JSON.stringify({ deltas: [...REASONING_DELTAS], ...common() }),
    ),
    descriptor(
      "tool-call",
      "tool call delta and tool result round trip",
      JSON.stringify({
        call: FIXTURE_TOOL_CALL,
        splitting: { toolArgumentFragments: TOOL_ARGUMENT_FRAGMENTS },
        finishMarkers: fixtureFinishMarkers(),
        ...common(),
      }),
    ),
    descriptor(
      "eof",
      "final stream closes at EOF after finish_reason without [DONE]",
      JSON.stringify({
        finalText: FIXTURE_FINAL_TEXT,
        finishMarkers: fixtureFinishMarkers(),
        eof: { finishReason: TURN2_FINISH_REASON, doneMarker: false, close: "eof" },
        ...common(),
      }),
    ),
    descriptor(
      "cancellation",
      "cancellation aborts a hung stream after the first visible text delta",
      JSON.stringify({
        trigger: "first-visible-text-delta",
        signal: "SIGTERM",
        partialText: CANCELLATION_PARTIAL_TEXT,
        streamClose: false,
        ...common(),
      }),
    ),
  ];
}

// ---------- protocol-boundary serialized byte breakdown ----------

export type ByteBreakdown = {
  unit: "bytes";
  basis: "http-request-json-wire";
  requestBodyBytes: number;
  messagesBytes: number;
  systemMessageBytes: number;
  staticSystemInstructionsBytes: number;
  dynamicContextBytes: number;
  dynamicContextIndexesBytes: number;
  dynamicIndexesBytes: number;
  toolSchemasBytes: number;
  toolResultsBytes: number;
  otherRequestFieldsBytes: number;
  messageCount: number;
  toolResultCount: number;
  toolSchemaCount: number;
};

const DYNAMIC_SYSTEM_HEADINGS = [
  "\n\n# Environment\n",
  "\n\n# AGENTS.md (global)\n",
  "\n\n# AGENTS.md (project)\n",
  "\n\n# Project Memory Index\n",
  "\n\n# Available Skills\n",
  "\n\n# Available MCP Servers\n",
];

export function splitSystemPrompt(system: string): { staticPart: string; dynamicPart: string } {
  let index = -1;
  for (const marker of DYNAMIC_SYSTEM_HEADINGS) {
    const at = system.indexOf(marker);
    if (at >= 0 && (index < 0 || at < index)) index = at;
  }
  if (index < 0) return { staticPart: system, dynamicPart: "" };
  return { staticPart: system.slice(0, index), dynamicPart: system.slice(index) };
}

// Bytes of a string as it appears inside a JSON wire string (escaped content without surrounding quotes).
export function jsonStringContentBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
}

const INDEX_SECTION_HEADINGS = new Set(["Project Memory Index", "Available Skills", "Available MCP Servers"]);

function splitDynamicContext(dynamicPart: string): { contextBytes: number; indexesBytes: number } {
  const headingStarts: number[] = [];
  const headings: string[] = [];
  const lineRe = /(^|\n)(# [^\n]+)(?=\n|$)/g;
  let match: RegExpExecArray | null;
  while ((match = lineRe.exec(dynamicPart)) !== null) {
    const prefix = match[1]!;
    const heading = match[2]!;
    headingStarts.push(match.index + prefix.length);
    headings.push(heading.slice(2).trim());
  }
  if (headingStarts.length === 0) return { contextBytes: jsonStringContentBytes(dynamicPart), indexesBytes: 0 };
  let contextBytes = 0;
  let indexesBytes = 0;
  if (headingStarts[0]! > 0) contextBytes += jsonStringContentBytes(dynamicPart.slice(0, headingStarts[0]!));
  for (let i = 0; i < headingStarts.length; i++) {
    const start = headingStarts[i]!;
    const end = i + 1 < headingStarts.length ? headingStarts[i + 1]! : dynamicPart.length;
    const sectionBytes = jsonStringContentBytes(dynamicPart.slice(start, end));
    if (INDEX_SECTION_HEADINGS.has(headings[i]!)) indexesBytes += sectionBytes;
    else contextBytes += sectionBytes;
  }
  return { contextBytes, indexesBytes };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function computeByteBreakdown(input: unknown, rawByteLength?: number): ByteBreakdown {
  let body: Record<string, unknown>;
  let rawBytes: number;
  if (typeof input === "string") {
    rawBytes = Buffer.byteLength(input, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      throw new Error("cannot compute byte breakdown: request body is not valid JSON");
    }
    if (!isRecord(parsed)) throw new Error("cannot compute byte breakdown: request body must be a JSON object");
    body = parsed;
  } else if (isRecord(input)) {
    body = input;
    rawBytes = rawByteLength ?? Buffer.byteLength(JSON.stringify(body), "utf8");
  } else {
    throw new Error("cannot compute byte breakdown: request body must be a JSON object");
  }
  if (rawByteLength !== undefined && Number.isFinite(rawByteLength) && rawByteLength >= 0) rawBytes = rawByteLength;

  const messages = Array.isArray(body.messages) ? body.messages : [];
  const systemMessages = messages.filter((message) => isRecord(message) && message.role === "system");
  const systemText = systemMessages
    .map((message) => (isRecord(message) && typeof message.content === "string" ? message.content : ""))
    .join("\n\n");
  const { staticPart, dynamicPart } = splitSystemPrompt(systemText);
  const dynamic = splitDynamicContext(dynamicPart);

  const messagesBytes = Buffer.byteLength(JSON.stringify(messages), "utf8");
  const systemMessageBytes =
    systemMessages.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(systemMessages), "utf8");
  const toolSchemas = Array.isArray(body.tools) ? body.tools : [];
  const toolSchemasBytes = toolSchemas.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(toolSchemas), "utf8");
  const toolMessages = messages.filter((message) => isRecord(message) && message.role === "tool");
  const toolResultsBytes = toolMessages.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(toolMessages), "utf8");
  const accounted = messagesBytes + toolSchemasBytes;

  return {
    unit: "bytes",
    basis: "http-request-json-wire",
    requestBodyBytes: rawBytes,
    messagesBytes,
    systemMessageBytes,
    staticSystemInstructionsBytes: jsonStringContentBytes(staticPart),
    dynamicContextBytes: dynamic.contextBytes,
    dynamicContextIndexesBytes: dynamic.indexesBytes,
    dynamicIndexesBytes: dynamic.indexesBytes,
    toolSchemasBytes,
    toolResultsBytes,
    otherRequestFieldsBytes: Math.max(0, rawBytes - accounted),
    messageCount: messages.length,
    toolResultCount: toolMessages.length,
    toolSchemaCount: toolSchemas.length,
  };
}

// ---------- statistics ----------

export type MetricStats = {
  unit: "ms";
  count: number;
  p50: number | null;
  p95: number | null;
  min: number | null;
  max: number | null;
  mean: number | null;
};

const roundMs = (value: number): number => Math.round(value * 1000) / 1000;

export function percentile(samples: readonly number[], p: number): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return roundMs(sorted[index]!);
}

export function metricStats(samples: readonly number[]): MetricStats {
  if (samples.length === 0) {
    return { unit: "ms", count: 0, p50: null, p95: null, min: null, max: null, mean: null };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = samples.reduce((total, value) => total + value, 0);
  return {
    unit: "ms",
    count: samples.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    min: roundMs(sorted[0]!),
    max: roundMs(sorted[sorted.length - 1]!),
    mean: roundMs(sum / samples.length),
  };
}

// ---------- report types ----------

export type ProviderUsageReport = {
  known: boolean;
  source: "sse-usage" | "none";
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
};

export type RequestBreakdown = ByteBreakdown & { request: number; requestIndex: number };

export type BenchSample = {
  run: number;
  cold: boolean;
  startupMs: number;
  requestSentMs: number;
  providerFirstTextChunkSentAt: number;
  firstVisibleTextDeltaAt: number;
  providerFirstTextChunkSentMs: number;
  providerWaitMs: number;
  visibleTextLagMs: number;
  firstStdoutByteMs: number;
  firstPrintableOutputBytesMs: number;
  firstVisibleTextDeltaMs: number;
  lastFlushMs: number;
  requestCount: number;
  exitCode: number;
  ok: boolean;
  events: {
    reasoningDeltas: number;
    textDeltas: number;
    toolStarts: number;
    toolEnds: number;
    errors: number;
  };
};

export type BenchReport = {
  schemaVersion: 1;
  kind: "bench-baseline";
  gitSha: string;
  harnessGitSha: string;
  startupMethod: "version-first-stdout-byte";
  targetKind: "bun" | "binary";
  binarySizeBytes: number | null;
  peakRssKb: { p50: number | null; p95: number | null };
  bunVersion: string;
  os: string;
  arch: string;
  fixtureSha256: string;
  fixtureHash: string;
  fixtureVersion: number;
  runs: number;
  metrics: {
    coldStartupMs: MetricStats;
    warmStartupMs: MetricStats;
    requestSentMs: MetricStats;
    providerWaitMs: MetricStats;
    visibleTextLagMs: MetricStats;
    firstStdoutByteMs: MetricStats;
    firstPrintableOutputBytesMs: MetricStats;
    firstVisibleTextDeltaMs: MetricStats;
    lastFlushMs: MetricStats;
  };
  samples: BenchSample[];
  requests: RequestBreakdown[];
  byteBreakdown: ByteBreakdown & {
    requestIndex: number;
    requestCount: number;
    requests: RequestBreakdown[];
  };
  usage: ProviderUsageReport;
  fixtures: FixtureDescriptor[];
  scenarios: {
    eof: {
      ok: boolean;
      finishReason: "stop";
      doneMarker: false;
      exitCode: number;
    };
    cancellation: {
      ok: boolean;
      cancelled: boolean;
      exitCode: number | null;
      resultEventSeen: boolean;
      resultOk: boolean | null;
      firstTextSeen: boolean;
      forcedKill: boolean;
      elapsedMs: number;
    };
  };
};

export type RunBenchmarkOptions = {
  runs: number;
  entry?: string;
  bin?: string;
  binArgs?: readonly string[];
  timeoutMs?: number;
  cancellationTimeoutMs?: number;
};

export type BenchTarget = {
  kind: "bun" | "binary";
  path: string;
  prefixArgs: string[];
};

export function resolveBenchTarget(options: Pick<RunBenchmarkOptions, "entry" | "bin" | "binArgs">): BenchTarget {
  if (options.entry !== undefined && options.bin !== undefined) {
    throw new Error("--entry and --bin are mutually exclusive");
  }
  if (options.bin !== undefined) {
    const bin = resolve(options.bin);
    if (!isExistingFile(bin)) throw new Error(`bin file not found: ${bin}`);
    return { kind: "binary", path: bin, prefixArgs: [...(options.binArgs ?? [])] };
  }
  const entry = resolve(options.entry ?? DEFAULT_ENTRY);
  if (!isExistingFile(entry)) throw new Error(`entry file not found: ${entry}`);
  return { kind: "bun", path: entry, prefixArgs: [] };
}

export function buildTargetCommand(target: BenchTarget, args: readonly string[]): string[] {
  if (target.kind === "binary") return [target.path, ...target.prefixArgs, ...args];
  return [process.execPath, "--no-env-file", target.path, ...args];
}

export function normalizePeakRssKb(maxRSS: unknown): number | null {
  if (typeof maxRSS !== "number" || !Number.isFinite(maxRSS) || !Number.isInteger(maxRSS) || maxRSS <= 0) {
    return null;
  }
  // Bun's Subprocess.resourceUsage().maxRSS is documented in bytes on every platform:
  // raw getrusage ru_maxrss is bytes on macOS and KiB on Linux/Windows, and Bun
  // normalizes those platform units to bytes before exposing maxRSS. Convert to KiB.
  const kib = Math.round(maxRSS / 1024);
  return Number.isFinite(kib) && kib > 0 ? kib : null;
}

function targetBinarySizeBytes(target: BenchTarget): number | null {
  if (target.kind !== "binary") return null;
  try {
    const stats = statSync(target.path);
    return stats.isFile() ? stats.size : null;
  } catch {
    return null;
  }
}

// ---------- SSE fixture stream ----------

const encoder = new TextEncoder();

type StreamUnitKind = "reasoning" | "text" | "tool" | "finish" | "done";
type StreamUnit = { kind: StreamUnitKind; parts: Uint8Array[] };

const sseJson = (payload: unknown): Uint8Array =>
  encoder.encode(`${SSE_FRAMING.prefix}${JSON.stringify(payload)}${SSE_FRAMING.terminator}`);
const deltaChunk = (delta: Record<string, unknown>): Uint8Array =>
  sseJson({ id: SSE_FRAMING.chunkId, object: SSE_FRAMING.object, choices: [{ index: 0, delta }] });
const finishChunk = (finishReason: string): Uint8Array =>
  sseJson({
    id: SSE_FRAMING.chunkId,
    object: SSE_FRAMING.object,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  });
const DONE_MARKER = encoder.encode(DONE_MARKER_TEXT);

function splitUtf8EventAtEmoji(event: Uint8Array, emoji: string): [Uint8Array, Uint8Array] {
  const source = Buffer.from(event);
  const marker = Buffer.from(encoder.encode(emoji));
  const at = source.indexOf(marker);
  if (at < 0) return [event.slice(0, Math.floor(event.length / 2)), event.slice(Math.floor(event.length / 2))];
  const cut = at + Math.min(UTF8_EMOJI_SPLIT_OFFSET, Math.max(1, marker.length - 1));
  return [event.slice(0, cut), event.slice(cut)];
}

function splitText(text: string, parts: number): string[] {
  const size = Math.ceil(text.length / parts);
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function buildTurn1Units(): StreamUnit[] {
  const units: StreamUnit[] = [];
  // Reasoning deltas first: the NDJSON client emits these before any visible text.
  for (const delta of REASONING_DELTAS)
    units.push({ kind: "reasoning", parts: [deltaChunk({ reasoning_content: delta })] });

  for (const part of splitText(FIXTURE_VISIBLE_CHUNKS[0], LONG_PROSE_CHUNK_PARTS)) {
    units.push({ kind: "text", parts: [deltaChunk({ content: part })] });
  }

  for (const part of splitText(FIXTURE_VISIBLE_CHUNKS[1], FENCED_CODE_CHUNK_PARTS)) {
    units.push({ kind: "text", parts: [deltaChunk({ content: part })] });
  }

  const utf8Event = deltaChunk({ content: FIXTURE_VISIBLE_CHUNKS[2] });
  units.push({ kind: "text", parts: splitUtf8EventAtEmoji(utf8Event, UTF8_EMOJI_SPLIT_MARKER) });

  const argsJson = JSON.stringify(FIXTURE_TOOL_CALL.args);
  units.push({
    kind: "tool",
    parts: [
      deltaChunk({
        tool_calls: [
          {
            index: 0,
            id: FIXTURE_TOOL_CALL.id,
            type: "function",
            function: { name: FIXTURE_TOOL_CALL.name, arguments: "" },
          },
        ],
      }),
    ],
  });
  units.push({
    kind: "tool",
    parts: [
      deltaChunk({
        tool_calls: [{ index: 0, function: { arguments: argsJson } }],
      }),
    ],
  });
  units.push({ kind: "finish", parts: [finishChunk(TURN1_FINISH_REASON)] });
  units.push({ kind: "done", parts: [DONE_MARKER] });
  return units;
}

function buildTurn2Units(): StreamUnit[] {
  // EOF fixture: finish_reason ends the stream; the response closes at EOF without a [DONE] marker.
  return [
    { kind: "text", parts: [deltaChunk({ content: FIXTURE_VISIBLE_CHUNKS[3] })] },
    { kind: "finish", parts: [finishChunk(TURN2_FINISH_REASON)] },
  ];
}

function buildCancellationUnits(): StreamUnit[] {
  return [{ kind: "text", parts: [deltaChunk({ content: CANCELLATION_PARTIAL_TEXT })] }];
}

// ---------- local fake server ----------

type RequestSnapshot = {
  index: number;
  receivedAt: number;
  breakdown: ByteBreakdown;
  path: string;
};

type BenchmarkRunCapture = {
  requests: RequestSnapshot[];
  turn2ClosedWithoutDone: boolean;
  providerFirstTextChunkSentAt?: number;
};

type CancellationCapture = {
  requests: RequestSnapshot[];
  firstRequestAt?: number;
  firstTextAt?: number;
};

type ServerState = {
  mode: "idle" | "benchmark" | "cancellation";
  benchmarkRun?: BenchmarkRunCapture;
  cancellation?: CancellationCapture;
};

function streamSseResponse(
  units: StreamUnit[],
  opts: { close: boolean; delayMs?: number; onTextSent?: () => void; onCancel?: () => void },
): Response {
  const delayMs = opts.delayMs ?? SSE_CHUNK_DELAY_MS;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let textSentReported = false;
      try {
        for (const unit of units) {
          for (const part of unit.parts) {
            if (unit.kind === "text" && !textSentReported) {
              textSentReported = true;
              opts.onTextSent?.();
            }
            controller.enqueue(part);
            if (delayMs > 0) await Bun.sleep(delayMs);
          }
          if (delayMs > 0) await Bun.sleep(delayMs);
        }
        if (opts.close) controller.close();
        // When opts.close is false the stream stays open until the client aborts or the server stops.
      } catch {
        // Client disconnected/cancelled: closing the controller here would throw; ignore.
      }
    },
    cancel() {
      opts.onCancel?.();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": SSE_FRAMING.contentType,
      "cache-control": SSE_FRAMING.cacheControl,
    },
  });
}

function parseRequestBreakdown(
  rawBytes: ArrayBuffer,
  capturedAt: number,
  index: number,
  path: string,
): RequestSnapshot {
  const rawLength = rawBytes.byteLength;
  const text = new TextDecoder().decode(rawBytes);
  const parsed: unknown = JSON.parse(text);
  return {
    index,
    receivedAt: capturedAt,
    breakdown: computeByteBreakdown(parsed, rawLength),
    path,
  };
}

// ---------- subprocess runner ----------

type ChildResultEvent = {
  ok: boolean;
  exitCode: number;
  text: string;
};

type ChildOutcome = {
  spawnStart: number;
  firstPrintableAt?: number;
  firstTextAt?: number;
  lastFlushAt: number;
  exitCode: number;
  timedOut: boolean;
  result?: ChildResultEvent;
  usage: ProviderUsageReport;
  errorEvents: number;
  reasoningDeltas: number;
  textDeltas: number;
  toolStarts: number;
  toolEnds: number;
  stdoutBytes: number;
  stderrBytes: number;
  peakRssKb: number | null;
};

type ChildRunOptions = {
  target: BenchTarget;
  configPath: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  onFirstText?: () => void;
};

function safeKill(proc: ReturnType<typeof Bun.spawn>, signal: "SIGTERM" | "SIGKILL" | number = "SIGTERM"): void {
  try {
    proc.kill(signal);
  } catch {
    try {
      proc.kill();
    } catch {
      // already exited
    }
  }
}

function hasPrintableByte(chunk: Uint8Array): boolean {
  for (const byte of chunk) {
    if ((byte >= 0x20 && byte <= 0x7e) || byte >= 0x80) return true;
  }
  return false;
}

async function measureVersionStartup(opts: {
  target: BenchTarget;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}): Promise<number> {
  const startedAt = performance.now();
  const proc = Bun.spawn(buildTargetCommand(opts.target, ["--version"]), {
    cwd: opts.cwd,
    env: opts.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    safeKill(proc, "SIGKILL");
  }, opts.timeoutMs);
  let firstByteAt: number | undefined;
  const stdoutTask = (async () => {
    const reader = proc.stdout.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && firstByteAt === undefined && hasPrintableByte(value)) firstByteAt = performance.now();
      }
    } catch {
      // ignore abrupt close after timeout
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  })();
  const stderrTask = (async () => {
    const reader = proc.stderr.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) void value.byteLength;
      }
    } catch {
      // ignore abrupt close after timeout
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  })();
  let exitCode = -1;
  try {
    exitCode = await proc.exited;
  } finally {
    clearTimeout(timer);
  }
  await Promise.all([stdoutTask, stderrTask]);
  const finishedAt = performance.now();
  if (timedOut) throw new Error("startup probe (--version) timed out");
  if (exitCode !== 0) throw new Error(`startup probe (--version) exited with code ${exitCode}`);
  return (firstByteAt ?? finishedAt) - startedAt;
}

function parseUsageEvent(event: unknown): ProviderUsageReport | undefined {
  if (!isRecord(event) || event.type !== "usage" || !isRecord(event.usage)) return undefined;
  const usage = event.usage;
  const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const promptTokens = finite(usage.prompt_tokens) ? usage.prompt_tokens : null;
  const completionTokens = finite(usage.completion_tokens) ? usage.completion_tokens : null;
  const totalTokens = finite(usage.total_tokens) ? usage.total_tokens : null;
  const known = promptTokens !== null || completionTokens !== null || totalTokens !== null;
  return {
    known,
    source: known ? "sse-usage" : "none",
    promptTokens,
    completionTokens,
    totalTokens,
  };
}

async function runChild(opts: ChildRunOptions): Promise<ChildOutcome> {
  const spawnStart = performance.now();
  const proc = Bun.spawn(
    buildTargetCommand(opts.target, ["--config", opts.configPath, "-p", "--json", "--no-session", FIXTURE_PROMPT]),
    {
      cwd: opts.cwd,
      env: opts.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    safeKill(proc, "SIGKILL");
  }, opts.timeoutMs);

  let firstPrintableAt: number | undefined;
  let firstTextAt: number | undefined;
  let exitCode = -1;
  let result: ChildResultEvent | undefined;
  let lastUsage: ProviderUsageReport = {
    known: false,
    source: "none",
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
  };
  let errorEvents = 0;
  let reasoningDeltas = 0;
  let textDeltas = 0;
  let toolStarts = 0;
  let toolEnds = 0;
  let stdoutBytes = 0;
  let stderrBytes = 0;

  const parseLine = (line: string) => {
    if (!line.trim()) return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return; // non-JSON output is never logged; validation below catches fixture failures
    }
    if (!isRecord(event) || typeof event.type !== "string") return;
    const now = performance.now();
    if (event.type === "reasoning") {
      if (typeof event.delta === "string" && event.delta.length > 0) reasoningDeltas++;
    } else if (event.type === "text") {
      if (typeof event.delta === "string" && event.delta.length > 0) {
        textDeltas++;
        if (event.delta.trim().length > 0 && firstTextAt === undefined) {
          firstTextAt = now;
          opts.onFirstText?.();
        }
      }
    } else if (event.type === "tool_start") {
      toolStarts++;
    } else if (event.type === "tool_end") {
      toolEnds++;
    } else if (event.type === "usage") {
      const parsedUsage = parseUsageEvent(event);
      if (parsedUsage) lastUsage = parsedUsage;
    } else if (event.type === "error") {
      errorEvents++;
    } else if (event.type === "result") {
      result = {
        ok: event.ok === true,
        exitCode: typeof event.exitCode === "number" ? event.exitCode : -1,
        text: typeof event.text === "string" ? event.text : "",
      };
    }
  };

  const readStdout = (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const now = performance.now();
        stdoutBytes += value.byteLength;
        if (firstPrintableAt === undefined && hasPrintableByte(value)) firstPrintableAt = now;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          parseLine(line);
          newline = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.length > 0) parseLine(buffer);
    } catch {
      // A killed child can close the pipe abruptly; outcome validation handles incomplete output.
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  })();

  const readStderr = (async () => {
    const reader = proc.stderr.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) stderrBytes += value.byteLength;
      }
    } catch {
      // ignore abrupt close
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  })();

  try {
    exitCode = await proc.exited;
  } finally {
    clearTimeout(timer);
  }
  await Promise.all([readStdout, readStderr]);
  const lastFlushAt = performance.now();

  let peakRssKb: number | null = null;
  try {
    const usage = proc.resourceUsage();
    peakRssKb = normalizePeakRssKb(usage?.maxRSS);
  } catch {
    peakRssKb = null;
  }

  return {
    spawnStart,
    ...(firstPrintableAt !== undefined ? { firstPrintableAt } : {}),
    ...(firstTextAt !== undefined ? { firstTextAt } : {}),
    lastFlushAt,
    exitCode,
    timedOut,
    ...(result !== undefined ? { result } : {}),
    usage: lastUsage,
    errorEvents,
    reasoningDeltas,
    textDeltas,
    toolStarts,
    toolEnds,
    stdoutBytes,
    stderrBytes,
    peakRssKb,
  };
}

// ---------- isolation sandbox ----------

const STRIPPED_ENV_EXACT = new Set([
  "API_KEY",
  "BASE_URL",
  "MODEL",
  "SUBAGENT_MODEL",
  "API_PROTOCOL",
  "EXTRA_HEADERS",
  "EXTRA_BODY",
  "REASONING_FORMAT",
  "REASONING_EFFORT",
  "SHOW_REASONING",
  "CONTEXT_WINDOW",
  "IDLE_TIMEOUT_MS",
  "CONNECT_TIMEOUT_MS",
  "MAX_RETRIES",
  "RETRY_BASE_MS",
  "RETRY_MAX_MS",
  "NO_COLOR",
]);

export function buildIsolatedEnv(
  tempHome: string,
  parent: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith("OPENAI_") || upper.startsWith("TAVILY_") || STRIPPED_ENV_EXACT.has(upper)) continue;
    env[key] = value;
  }
  env.HOME = tempHome;
  env.USERPROFILE = tempHome;
  env.XDG_CONFIG_HOME = join(tempHome, ".config");
  env.XDG_CACHE_HOME = join(tempHome, ".cache");
  env.XDG_DATA_HOME = join(tempHome, ".local", "share");
  env.APPDATA = join(tempHome, "AppData", "Roaming");
  env.LOCALAPPDATA = join(tempHome, "AppData", "Local");
  env.NO_COLOR = "1";
  return env;
}

type Sandbox = {
  root: string;
  home: string;
  cwd: string;
  configPath: string;
  cleanup: () => void;
};

function createSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "xlr-bench-baseline-"));
  const home = join(root, "home");
  const cwd = join(root, "work");
  const configPath = join(root, "bench.env");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, FIXTURE_NOTE_FILE), FIXTURE_NOTE_TEXT, "utf8");
  return {
    root,
    home,
    cwd,
    configPath,
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
      } catch {
        // temp cleanup is best-effort
      }
    },
  };
}

function writeTempConfig(path: string, baseUrl: string): void {
  writeFileSync(
    path,
    [
      `OPENAI_BASE_URL=${baseUrl}`,
      `OPENAI_API_KEY=bench-offline-dummy-key`,
      `MODEL=${FIXTURE_MODEL}`,
      "SHOW_REASONING=1",
      "MAX_RETRIES=0",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
}

function safeMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/\s+/g, " ").trim() || "benchmark failed";
}

function gitSha(repoRoot: string): string {
  try {
    const proc = Bun.spawnSync(["git", "-C", repoRoot, "rev-parse", "HEAD"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode === 0) {
      const sha = new TextDecoder().decode(proc.stdout).trim();
      if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
    }
  } catch {
    // fall through to unknown
  }
  return "unknown";
}

// ---------- benchmark driver ----------

type MeasuredRun = {
  sample: BenchSample;
  breakdowns: RequestSnapshot[];
  usage: ProviderUsageReport;
  eofClosed: boolean;
  result: ChildResultEvent | undefined;
  peakRssKb: number | null;
};

async function runMeasuredRun(opts: {
  run: number;
  cold: boolean;
  target: BenchTarget;
  sandbox: Sandbox;
  env: Record<string, string>;
  timeoutMs: number;
  state: ServerState;
}): Promise<MeasuredRun> {
  const startupMs = await measureVersionStartup({
    target: opts.target,
    cwd: opts.sandbox.cwd,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
  });
  const capture: BenchmarkRunCapture = { requests: [], turn2ClosedWithoutDone: false };
  opts.state.mode = "benchmark";
  opts.state.benchmarkRun = capture;
  try {
    const outcome = await runChild({
      target: opts.target,
      configPath: opts.sandbox.configPath,
      cwd: opts.sandbox.cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
    });

    const firstRequest = capture.requests[0];
    if (
      !firstRequest ||
      outcome.firstPrintableAt === undefined ||
      outcome.firstTextAt === undefined ||
      capture.providerFirstTextChunkSentAt === undefined
    ) {
      throw new Error("benchmark fixture did not reach all measurement boundaries");
    }
    if (outcome.timedOut) throw new Error("benchmark fixture timed out");
    if (outcome.exitCode !== 0) throw new Error(`benchmark fixture exited with code ${outcome.exitCode}`);
    if (!outcome.result?.ok || outcome.result.exitCode !== 0) {
      throw new Error("benchmark fixture did not emit a successful result event");
    }
    if (outcome.result.text !== EXPECTED_VISIBLE_TEXT) {
      throw new Error("benchmark fixture produced unexpected visible output");
    }
    if (outcome.reasoningDeltas === 0) throw new Error("benchmark fixture emitted no reasoning deltas");
    if (outcome.toolStarts === 0 || outcome.toolEnds === 0)
      throw new Error("benchmark fixture emitted no tool round trip");
    if (capture.requests.length !== 2) {
      throw new Error(`benchmark fixture expected 2 protocol requests, observed ${capture.requests.length}`);
    }
    if (!capture.turn2ClosedWithoutDone) throw new Error("benchmark fixture did not exercise the EOF case");
    const firstBreakdown = capture.requests[0]!.breakdown;
    if (firstBreakdown.toolResultsBytes !== 0 || firstBreakdown.toolResultCount !== 0) {
      throw new Error("benchmark fixture first request unexpectedly carried tool results");
    }
    const finalBreakdown = capture.requests[1]!.breakdown;
    if (finalBreakdown.toolResultsBytes <= 0 || finalBreakdown.toolResultCount <= 0) {
      throw new Error("benchmark fixture protocol request carried no tool result bytes");
    }

    const spawnStart = outcome.spawnStart;
    const providerFirstTextChunkSentAt = capture.providerFirstTextChunkSentAt;
    const requestSentMs = firstRequest.receivedAt - spawnStart;
    const providerFirstTextChunkSentMs = providerFirstTextChunkSentAt - spawnStart;
    const providerWaitMs = providerFirstTextChunkSentAt - firstRequest.receivedAt;
    const visibleTextLagMs = outcome.firstTextAt - providerFirstTextChunkSentAt;
    const firstStdoutByteMs = outcome.firstPrintableAt - spawnStart;
    const firstVisibleTextDeltaMs = outcome.firstTextAt - spawnStart;
    const lastFlushMs = outcome.lastFlushAt - spawnStart;

    const sample: BenchSample = {
      run: opts.run,
      cold: opts.cold,
      startupMs: roundMs(startupMs),
      requestSentMs: roundMs(requestSentMs),
      providerFirstTextChunkSentAt: roundMs(providerFirstTextChunkSentAt),
      firstVisibleTextDeltaAt: roundMs(outcome.firstTextAt),
      providerFirstTextChunkSentMs: roundMs(providerFirstTextChunkSentMs),
      providerWaitMs: roundMs(providerWaitMs),
      visibleTextLagMs: roundMs(visibleTextLagMs),
      firstStdoutByteMs: roundMs(firstStdoutByteMs),
      firstPrintableOutputBytesMs: roundMs(firstStdoutByteMs),
      firstVisibleTextDeltaMs: roundMs(firstVisibleTextDeltaMs),
      lastFlushMs: roundMs(lastFlushMs),
      requestCount: capture.requests.length,
      exitCode: outcome.exitCode,
      ok: true,
      events: {
        reasoningDeltas: outcome.reasoningDeltas,
        textDeltas: outcome.textDeltas,
        toolStarts: outcome.toolStarts,
        toolEnds: outcome.toolEnds,
        errors: outcome.errorEvents,
      },
    };
    return {
      sample,
      breakdowns: capture.requests,
      usage: outcome.usage,
      eofClosed: capture.turn2ClosedWithoutDone,
      result: outcome.result,
      peakRssKb: outcome.peakRssKb,
    };
  } finally {
    opts.state.mode = "idle";
    opts.state.benchmarkRun = undefined;
  }
}

type CancellationOutcome = BenchReport["scenarios"]["cancellation"];

export async function runBenchmark(options: RunBenchmarkOptions): Promise<BenchReport> {
  const runs = options.runs;
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error("runs must be a positive integer");
  const target = resolveBenchTarget(options);
  const binarySizeBytes = targetBinarySizeBytes(target);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cancellationTimeoutMs = options.cancellationTimeoutMs ?? CANCELLATION_TIMEOUT_MS;
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const sandbox = createSandbox();
  const state: ServerState = { mode: "idle" };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/models")) {
        return Response.json({ data: [{ id: FIXTURE_MODEL }] });
      }
      if (!url.pathname.endsWith("/chat/completions")) {
        return new Response("not found", { status: 404 });
      }
      const receivedAt = performance.now();
      let raw: ArrayBuffer;
      try {
        raw = await req.arrayBuffer();
      } catch {
        return new Response("bad request", { status: 400 });
      }

      if (state.mode === "benchmark" && state.benchmarkRun) {
        const runState = state.benchmarkRun;
        let snapshot: RequestSnapshot;
        try {
          snapshot = parseRequestBreakdown(raw, receivedAt, runState.requests.length, url.pathname);
        } catch {
          return new Response("bad request", { status: 400 });
        }
        runState.requests.push(snapshot);
        if (snapshot.index === 0) {
          return streamSseResponse(buildTurn1Units(), {
            close: true,
            onTextSent: () => {
              if (runState.providerFirstTextChunkSentAt === undefined) {
                runState.providerFirstTextChunkSentAt = performance.now();
              }
            },
          });
        }
        if (snapshot.index === 1) {
          runState.turn2ClosedWithoutDone = true;
          return streamSseResponse(buildTurn2Units(), { close: true });
        }
        return new Response("unexpected turn", { status: 500 });
      }

      if (state.mode === "cancellation" && state.cancellation) {
        const runState = state.cancellation;
        try {
          const snapshot = parseRequestBreakdown(raw, receivedAt, runState.requests.length, url.pathname);
          runState.requests.push(snapshot);
          if (runState.firstRequestAt === undefined) runState.firstRequestAt = receivedAt;
        } catch {
          return new Response("bad request", { status: 400 });
        }
        return streamSseResponse(buildCancellationUnits(), { close: false });
      }

      return new Response("no active benchmark scenario", { status: 503 });
    },
  });

  try {
    writeTempConfig(sandbox.configPath, `http://127.0.0.1:${server.port}/v1`);
    const env = buildIsolatedEnv(sandbox.home);
    const samples: BenchSample[] = [];
    const peakRssSamples: number[] = [];
    let lastBreakdowns: RequestSnapshot[] = [];
    let lastUsage: ProviderUsageReport = {
      known: false,
      source: "none",
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    };
    let lastEofClosed = false;

    for (let i = 0; i < runs; i++) {
      const measured = await runMeasuredRun({
        run: i + 1,
        cold: i === 0,
        target,
        sandbox,
        env,
        timeoutMs,
        state,
      });
      samples.push(measured.sample);
      if (measured.peakRssKb !== null) peakRssSamples.push(measured.peakRssKb);
      lastBreakdowns = measured.breakdowns;
      lastUsage = measured.usage;
      lastEofClosed = measured.eofClosed;
    }

    // Cancellation fixture: run once against a stream that sends a partial delta and then stays open.
    const cancellation = await runCancellationWithKill({
      target,
      sandbox,
      env,
      timeoutMs: cancellationTimeoutMs,
      state,
    });
    if (!cancellation.ok) throw new Error("cancellation fixture did not abort cleanly");

    const coldSamples = samples.filter((sample) => sample.cold).map((sample) => sample.startupMs);
    const warmSamples = samples.filter((sample) => !sample.cold).map((sample) => sample.startupMs);
    const requestSentSamples = samples.map((sample) => sample.requestSentMs);
    const providerWaitSamples = samples.map((sample) => sample.providerWaitMs);
    const visibleTextLagSamples = samples.map((sample) => sample.visibleTextLagMs);
    const firstStdoutSamples = samples.map((sample) => sample.firstStdoutByteMs);
    const firstTextSamples = samples.map((sample) => sample.firstVisibleTextDeltaMs);
    const lastFlushSamples = samples.map((sample) => sample.lastFlushMs);

    const finalRequest = lastBreakdowns[lastBreakdowns.length - 1]!;
    const requestBreakdowns: RequestBreakdown[] = lastBreakdowns.map((request) => ({
      ...request.breakdown,
      request: request.index + 1,
      requestIndex: request.index + 1,
    }));
    const fixtureSha = computeFixtureSha256();

    return {
      schemaVersion: BENCH_SCHEMA_VERSION,
      kind: "bench-baseline",
      gitSha: gitSha(dirname(target.path)),
      harnessGitSha: gitSha(repoRoot),
      startupMethod: "version-first-stdout-byte",
      targetKind: target.kind,
      binarySizeBytes,
      peakRssKb: {
        p50: percentile(peakRssSamples, 50),
        p95: percentile(peakRssSamples, 95),
      },
      bunVersion: Bun.version,
      os: platform(),
      arch: arch(),
      fixtureSha256: fixtureSha,
      fixtureHash: fixtureSha,
      fixtureVersion: FIXTURE_VERSION,
      runs,
      metrics: {
        coldStartupMs: metricStats(coldSamples),
        warmStartupMs: metricStats(warmSamples),
        requestSentMs: metricStats(requestSentSamples),
        providerWaitMs: metricStats(providerWaitSamples),
        visibleTextLagMs: metricStats(visibleTextLagSamples),
        firstStdoutByteMs: metricStats(firstStdoutSamples),
        firstPrintableOutputBytesMs: metricStats(firstStdoutSamples),
        firstVisibleTextDeltaMs: metricStats(firstTextSamples),
        lastFlushMs: metricStats(lastFlushSamples),
      },
      samples,
      requests: requestBreakdowns,
      byteBreakdown: {
        ...finalRequest.breakdown,
        requestIndex: finalRequest.index + 1,
        requestCount: lastBreakdowns.length,
        requests: requestBreakdowns,
      },
      usage: lastUsage,
      fixtures: fixtureDescriptors(),
      scenarios: {
        eof: {
          ok: lastEofClosed,
          finishReason: "stop",
          doneMarker: false,
          exitCode: samples.every((sample) => sample.exitCode === 0) ? 0 : 1,
        },
        cancellation,
      },
    };
  } finally {
    state.mode = "idle";
    state.benchmarkRun = undefined;
    state.cancellation = undefined;
    try {
      server.stop(true);
    } catch {
      // ignore server cleanup errors
    }
    sandbox.cleanup();
  }
}

// The cancellation run needs a handle to the child before the first text delta, so run it explicitly
// rather than through the measured helper.
async function runCancellationWithKill(opts: {
  target: BenchTarget;
  sandbox: Sandbox;
  env: Record<string, string>;
  timeoutMs: number;
  state: ServerState;
}): Promise<CancellationOutcome> {
  const capture: CancellationCapture = { requests: [] };
  opts.state.mode = "cancellation";
  opts.state.cancellation = capture;
  const startedAt = performance.now();

  const proc = Bun.spawn(
    buildTargetCommand(opts.target, [
      "--config",
      opts.sandbox.configPath,
      "-p",
      "--json",
      "--no-session",
      FIXTURE_PROMPT,
    ]),
    {
      cwd: opts.sandbox.cwd,
      env: opts.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  let firstTextSeen = false;
  let killed = false;
  let forcedKill = false;
  let resultEvent: ChildResultEvent | undefined;
  let exitCode: number | null = null;

  const killTimer = setTimeout(() => {
    if (!killed) {
      forcedKill = true;
      killed = true;
      safeKill(proc, "SIGKILL");
    }
  }, opts.timeoutMs);

  const stdoutTask = (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (!line.trim()) continue;
          let event: unknown;
          try {
            event = JSON.parse(line);
          } catch {
            continue;
          }
          if (!isRecord(event) || typeof event.type !== "string") continue;
          if (event.type === "text" && typeof event.delta === "string" && event.delta.trim().length > 0) {
            firstTextSeen = true;
            if (!killed) {
              killed = true;
              safeKill(proc, "SIGTERM");
            }
          } else if (event.type === "result") {
            resultEvent = {
              ok: event.ok === true,
              exitCode: typeof event.exitCode === "number" ? event.exitCode : -1,
              text: typeof event.text === "string" ? event.text : "",
            };
          }
        }
      }
      buffer += decoder.decode();
    } catch {
      // expected on process termination
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  })();

  const stderrTask = (async () => {
    const reader = proc.stderr.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) void value.byteLength;
      }
    } catch {
      // ignore abrupt close
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  })();

  const exitPromise = proc.exited.then((code) => {
    exitCode = code;
    return code;
  });
  await Promise.all([exitPromise, stdoutTask, stderrTask]);
  clearTimeout(killTimer);
  const elapsedMs = performance.now() - startedAt;

  opts.state.mode = "idle";
  opts.state.cancellation = undefined;

  const sawRequest = capture.requests.length > 0;
  const resultOk = resultEvent ? resultEvent.ok : null;
  const graceful =
    process.platform === "win32"
      ? exitCode !== null && exitCode !== 0
      : resultEvent !== undefined && resultEvent.ok === false && resultEvent.exitCode === 1;
  const cancelled = sawRequest && firstTextSeen && exitCode !== null && exitCode !== 0 && !forcedKill;
  const ok = cancelled && graceful;

  return {
    ok,
    cancelled,
    exitCode,
    resultEventSeen: resultEvent !== undefined,
    resultOk,
    firstTextSeen,
    forcedKill,
    elapsedMs: roundMs(elapsedMs),
  };
}

// ---------- human output ----------

const fmtStats = (stats: MetricStats): string => {
  if (stats.count === 0) return `n=0 p50=unknown p95=unknown`;
  return `n=${stats.count} p50=${stats.p50 ?? "unknown"}ms p95=${stats.p95 ?? "unknown"}ms`;
};

export function formatHumanReport(report: BenchReport, outPath?: string): string {
  const lines = [
    `bench-baseline: git=${report.gitSha} harness=${report.harnessGitSha} bun=${report.bunVersion} ${report.os}/${report.arch} runs=${report.runs} fixture=${report.fixtureSha256}`,
    `bench-baseline: target kind=${report.targetKind} binarySizeBytes=${report.binarySizeBytes ?? "unknown"} peakRssKb p50=${report.peakRssKb.p50 ?? "unknown"} p95=${report.peakRssKb.p95 ?? "unknown"}`,
    `bench-baseline: coldStartupMs ${fmtStats(report.metrics.coldStartupMs)}`,
    `bench-baseline: warmStartupMs ${fmtStats(report.metrics.warmStartupMs)}`,
    `bench-baseline: requestSentMs ${fmtStats(report.metrics.requestSentMs)}`,
    `bench-baseline: providerWaitMs ${fmtStats(report.metrics.providerWaitMs)}`,
    `bench-baseline: visibleTextLagMs ${fmtStats(report.metrics.visibleTextLagMs)}`,
    `bench-baseline: firstStdoutByteMs ${fmtStats(report.metrics.firstStdoutByteMs)}`,
    `bench-baseline: firstVisibleTextDeltaMs ${fmtStats(report.metrics.firstVisibleTextDeltaMs)}`,
    `bench-baseline: lastFlushMs ${fmtStats(report.metrics.lastFlushMs)}`,
    `bench-baseline: bytes requestBody=${report.byteBreakdown.requestBodyBytes} staticSystemInstructions=${report.byteBreakdown.staticSystemInstructionsBytes} dynamicContext=${report.byteBreakdown.dynamicContextBytes} dynamicIndexes=${report.byteBreakdown.dynamicIndexesBytes} toolSchemas=${report.byteBreakdown.toolSchemasBytes} toolResults=${report.byteBreakdown.toolResultsBytes}`,
    `bench-baseline: usage ${report.usage.known ? `prompt=${report.usage.promptTokens} completion=${report.usage.completionTokens} total=${report.usage.totalTokens}` : "unknown (null)"}`,
    `bench-baseline: cancellation ok=${report.scenarios.cancellation.ok} exit=${report.scenarios.cancellation.exitCode ?? "unknown"} elapsedMs=${report.scenarios.cancellation.elapsedMs}`,
  ];
  if (outPath) lines.push(`bench-baseline: wrote ${outPath}`);
  return `${lines.join("\n")}\n`;
}

// ---------- CLI ----------

if (import.meta.main) {
  const parsed = parseBenchArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`bench-baseline: invalid arguments: ${parsed.error}\n${BENCH_USAGE}`);
    process.exit(2);
  }
  const options = parsed.options;
  if (options.help) {
    console.log(BENCH_USAGE);
    process.exit(0);
  }
  try {
    const report = await runBenchmark({
      runs: options.runs,
      ...(options.entry !== undefined ? { entry: options.entry } : {}),
      ...(options.bin !== undefined ? { bin: options.bin } : {}),
      ...(options.binArgs !== undefined ? { binArgs: options.binArgs } : {}),
    });
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (options.out) {
      const outPath = resolve(options.out);
      if (dirname(outPath) !== outPath) mkdirSync(dirname(outPath), { recursive: true });
      await Bun.write(outPath, json);
    }
    if (options.json) process.stdout.write(json);
    else process.stdout.write(formatHumanReport(report, options.out));
  } catch (error) {
    console.error(`bench-baseline: ${safeMessage(error)}`);
    process.exit(1);
  }
}
