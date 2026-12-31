// Headless single-turn print mode (`mte -p` / `--print`). See docs/plan-print-mode.md.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { type Agent, type AgentEvent, type Approval, createAgent, errText } from "./agent.ts";
import { type Config, realOrResolve } from "./config.ts";
import { createContextTracker } from "./context.ts";
import { createMcpManager, filterMcpConfigEnv, type McpManager } from "./mcp.ts";
import { loadPluginTools, type PluginLoadResult, pluginFiles } from "./plugins.ts";
import { createPolicyAuditLogger } from "./policy.ts";
import {
  computeDestinationFingerprint,
  createPrivacyController,
  type DestinationFingerprint,
  formatSafeErrorForModel,
  isPrivacySafeError,
  loadPrivacyPolicy,
  type PrivacyController,
  PrivacySafeError,
} from "./privacy.ts";
import { buildSystem } from "./prompt.ts";
import {
  collectSecretPatterns,
  createProvider,
  headerSecretsOf,
  type Message,
  type RedactPiece,
  redactSecret,
  type SanitizedSegment,
  sanitizedSegmentsOf,
  scanRedactPieces,
  TOKEN_CHAR,
  type ToolCall,
  type Usage,
} from "./provider.ts";
import {
  buildProtectedPaths,
  computeToolsHash,
  createLiveArtifacts,
  createSessionRuntime,
  createSubagentRunner,
  mergeActiveTools,
  type PendingCheckpoint,
  scrubProcessSecrets,
  sessionAuditPath,
  sha256Hex,
} from "./runtime.ts";
import {
  buildSessionContext,
  captureGitSnapshot,
  createSession,
  type GitSnapshot,
  loadSession,
  resolveSessionTarget,
  type SessionStore,
  sessionDir,
} from "./session.ts";
import { discoverSkills, hasProjectSkills, type SkillEntry, type SkillWarning } from "./skills.ts";
import { type TaskBridge, type TaskItem, writeTasksMirror } from "./tasks.ts";
import { isInside, type Tool } from "./tools/guard.ts";
import { tools } from "./tools/index.ts";
import { createTranscriptSync, createTranscriptWriter, type TranscriptSync } from "./transcript.ts";
import { isProjectTrusted, projectNonSkillTrustHash, trustProject } from "./trust.ts";
import { clean } from "./ui.ts";

export const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const MCP_CLOSE_TIMEOUT_MS = 1_000;
const DENY_HINT = "denied (non-interactive mode; pass --yes to auto-approve dangerous tools)";

// package.json is the single version source. Read from the install root next to src/, never from cwd, so `mte --version`
// works from any project and never touches config, onboarding, or the network.
function readPackageVersion(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : undefined;
  } catch {
    return undefined; // only an incomplete source copy: --version/--help report the version when package.json is present
  }
}

export function packageVersion(): string {
  const v = readPackageVersion();
  if (!v) throw new Error("package.json has no version");
  return v;
}

export function formatUsage(version: string = packageVersion()): string {
  return [
    `mte ${version}`,
    "usage: mte [--config <file>] [--setup] [-c | -r <id>]",
    "       mte -p | --print [options] [prompt...]",
    "       mte providers [list | presets | show [name] | use <name> | add … | edit … | remove …]",
    "",
    "options:",
    "  --config <file>     Override config .env path",
    "  --setup             Run interactive setup wizard",
    "  -c, --continue      Resume the most recent session for this project",
    "  -r, --resume <id>   Resume a saved session by id or unique prefix",
    "  -p, --print         Run one non-interactive turn and exit",
    "  --model <name>      Override model for this invocation (requires --print)",
    "  --mcp <name>        Start an MCP server before the turn (repeatable; requires --print)",
    "  --plan              Read-only plan mode; overrides --yes (requires --print)",
    "  -y, --yes           Auto-approve dangerous tools (requires --print)",
    "  --json              Emit NDJSON events on stdout (requires --print)",
    "  --max-turns <n>     Positive integer turn limit (requires --print)",
    "  --no-session        Do not write session or .live files (requires --print)",
    "  --privacy           Enable privacy mode for this invocation",
    "  --allow-local-processing  Grant restricted-data processing (requires --print)",
    "  --allow-disclosure <dest> Grant disclosure to the exact destination id or hash (requires --print)",
    "  --allow-persistence Grant safe metadata persistence (requires --print)",
    "  --allow-http-mcp <endpoint> Allow an HTTP MCP endpoint (repeatable; requires --print)",
    "  --attach <path>     Attach a restricted local path under an alias (repeatable; requires --print)",
    "  -v, --version       Print the mte version and exit",
    "  -h, --help          Show this help text and exit",
  ].join("\n");
}

export const USAGE = formatUsage(readPackageVersion() ?? "unknown");

export type CliFlags = {
  config?: string;
  setup?: boolean;
  continue?: boolean;
  resume?: string;
  print?: boolean;
  model?: string;
  mcp?: string[];
  plan?: boolean;
  yes?: boolean;
  json?: boolean;
  maxTurns?: number;
  noSession?: boolean;
  privacy?: boolean;
  allowLocalProcessing?: boolean;
  allowDisclosure?: string;
  allowPersistence?: boolean;
  allowHttpMcp?: string[];
  attach?: string[];
  version?: boolean;
  help?: boolean;
  positionals: string[];
};

export type PrintNdjsonEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_end"; call: ToolCall; result: string; error: boolean; structured?: unknown }
  | { type: "usage"; usage: Usage }
  | { type: "error"; message: string }
  | {
      type: "policy_decision";
      phase: "launch" | "call";
      tool: string;
      capability: string;
      operation: string;
      target: string;
      decision: "allow" | "prompt" | "deny";
      code: string;
      reason: string;
    }
  | { type: "result"; ok: boolean; text: string; exitCode: 0 | 1 };

export type ResolveConfigFn = (
  flags: { config?: string; setup?: boolean },
  ask: (q: string, eof?: string) => Promise<string>,
  opts?: { nonInteractive?: boolean; print?: boolean; onWarning?: (msg: string) => void },
) => Promise<{ cfg: Config; envFile: string }>;

export function parseCliFlags(args: string[] = process.argv.slice(2)): CliFlags {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      config: { type: "string" },
      setup: { type: "boolean" },
      continue: { type: "boolean", short: "c" },
      resume: { type: "string", short: "r" },
      print: { type: "boolean", short: "p" },
      model: { type: "string" },
      mcp: { type: "string", multiple: true },
      plan: { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      json: { type: "boolean" },
      "max-turns": { type: "string" },
      "no-session": { type: "boolean" },
      privacy: { type: "boolean" },
      "allow-local-processing": { type: "boolean" },
      "allow-disclosure": { type: "string" },
      "allow-persistence": { type: "boolean" },
      "allow-http-mcp": { type: "string", multiple: true },
      attach: { type: "string", multiple: true },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help || values.version) {
    return {
      ...(values.help && { help: true }),
      ...(values.version && { version: true }),
      config: values.config,
      setup: values.setup,
      continue: values.continue,
      resume: values.resume,
      print: values.print,
      model: values.model,
      mcp: values.mcp,
      plan: values.plan,
      yes: values.yes,
      json: values.json,
      noSession: values["no-session"],
      privacy: values.privacy,
      allowLocalProcessing: values["allow-local-processing"],
      allowDisclosure: values["allow-disclosure"],
      allowPersistence: values["allow-persistence"],
      allowHttpMcp: values["allow-http-mcp"],
      attach: values.attach,
      positionals,
    };
  }

  if (values.config === "") throw new Error("Option '--config' needs a file path");
  if (values.resume !== undefined && !values.resume.trim()) throw new Error("Option '--resume' needs a session id");
  if (values.model !== undefined && !values.model.trim()) throw new Error("Option '--model' needs a model name");
  const mcp = values.mcp?.map((name) => name.trim());
  if (mcp?.includes("")) throw new Error("Option '--mcp' needs a server name");
  if (values.continue && values.resume !== undefined) throw new Error("--continue cannot be combined with --resume");
  if ((values.continue || values.resume !== undefined) && values.setup)
    throw new Error("--continue/--resume cannot be combined with --setup");
  if ((values.continue || values.resume !== undefined) && values["no-session"])
    throw new Error("--continue/--resume cannot be combined with --no-session");

  let maxTurns: number | undefined;
  if (values["max-turns"] !== undefined) {
    const raw = values["max-turns"].trim();
    if (!/^[1-9]\d*$/.test(raw)) throw new Error("Option '--max-turns' must be a positive integer");
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed)) throw new Error("Option '--max-turns' must be a positive integer");
    maxTurns = parsed;
  }

  if (values.print && values.setup) throw new Error("--print cannot be combined with --setup");

  const allowHttpMcp = values["allow-http-mcp"]?.map((ep) => ep.trim());
  if (allowHttpMcp?.includes("")) throw new Error("Option '--allow-http-mcp' needs an endpoint");
  const attach = values.attach?.map((p) => p.trim());
  if (attach?.includes("")) throw new Error("Option '--attach' needs a path");
  if (values["allow-disclosure"] !== undefined && !values["allow-disclosure"].trim())
    throw new Error("Option '--allow-disclosure' needs a destination id or hash");

  if (!values.print) {
    if (values.json) throw new Error("Option '--json' requires --print");
    if (values.yes) throw new Error("Option '--yes' requires --print");
    if (values["no-session"]) throw new Error("Option '--no-session' requires --print");
    if (values.plan) throw new Error("Option '--plan' requires --print");
    if (values.model !== undefined) throw new Error("Option '--model' requires --print");
    if (mcp) throw new Error("Option '--mcp' requires --print");
    if (values["max-turns"] !== undefined) throw new Error("Option '--max-turns' requires --print");
    if (values["allow-local-processing"]) throw new Error("Option '--allow-local-processing' requires --print");
    if (values["allow-disclosure"] !== undefined) throw new Error("Option '--allow-disclosure' requires --print");
    if (values["allow-persistence"]) throw new Error("Option '--allow-persistence' requires --print");
    if (allowHttpMcp) throw new Error("Option '--allow-http-mcp' requires --print");
    if (attach) throw new Error("Option '--attach' requires --print");
    if (positionals.length > 0) throw new Error(`Unexpected argument '${positionals[0]}'`);
  }

  return {
    ...(values.config !== undefined && { config: values.config }),
    ...(values.setup && { setup: true }),
    ...(values.continue && { continue: true }),
    ...(values.resume !== undefined && { resume: values.resume.trim() }),
    ...(values.print && { print: true }),
    ...(values.model !== undefined && { model: values.model.trim() }),
    ...(mcp && { mcp: [...new Set(mcp)] }),
    ...(values.plan && { plan: true }),
    ...(values.yes && { yes: true }),
    ...(values.json && { json: true }),
    ...(maxTurns !== undefined && { maxTurns }),
    ...(values["no-session"] && { noSession: true }),
    ...(values.privacy && { privacy: true }),
    ...(values["allow-local-processing"] && { allowLocalProcessing: true }),
    ...(values["allow-disclosure"] !== undefined && { allowDisclosure: values["allow-disclosure"].trim() }),
    ...(values["allow-persistence"] && { allowPersistence: true }),
    ...(allowHttpMcp && { allowHttpMcp: [...new Set(allowHttpMcp)] }),
    ...(attach && { attach: [...new Set(attach)] }),
    positionals,
  };
}

export async function readBoundedStdin(
  stream: AsyncIterable<Uint8Array | string> = process.stdin,
  maxBytes = MAX_STDIN_BYTES,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk.slice();
    total += buf.byteLength;
    if (total > maxBytes) throw new Error(`stdin exceeds maximum size (${maxBytes} bytes)`);
    chunks.push(buf);
  }
  if (!chunks.length) return "";
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}

export async function resolvePrintPrompt(
  positionals: string[],
  stdinStream: AsyncIterable<Uint8Array | string> = process.stdin,
  isStdinTTY = Boolean(process.stdin.isTTY),
  maxBytes = MAX_STDIN_BYTES,
): Promise<string> {
  const positional = positionals.join(" ");
  const stdin = isStdinTTY ? "" : await readBoundedStdin(stdinStream, maxBytes);
  const hasPos = positional.trim().length > 0;
  const hasStdin = stdin.trim().length > 0;
  if (hasPos && hasStdin) return `${positional}\n\n${stdin}`;
  if (hasPos) return positional;
  if (hasStdin) return stdin;
  throw new Error("--print requires a prompt argument or piped stdin");
}

export function createPrintApprove(
  yes: boolean,
): (call: ToolCall, tool: Tool, signal: AbortSignal) => Promise<Approval> {
  return async () => (yes ? "yes" : "no");
}

const REDACTED_MARKER = "[REDACTED]";

export function redactSecrets(text: string, secrets: readonly string[]): string {
  if (!text || secrets.length === 0) return text;
  return redactSecret(text, secrets, REDACTED_MARKER);
}

// Match print credentials against the original literal runs of an already-sanitized message, never across a span the
// provider generated itself. Generated markers are carried through untouched, and their raw token boundaries carry into
// the adjacent literal runs so a short print-only token next to a provider match keeps the raw neighbor classification.
function redactSegmentsForPrint(segments: readonly SanitizedSegment[], secrets: readonly string[]): string {
  let out = "";
  let run = "";
  let leftIsTokenChar = false;
  const patterns = collectSecretPatterns(secrets);
  const flush = (rightIsTokenChar?: boolean) => {
    if (!run) return;
    const res = scanRedactPieces(run, patterns, REDACTED_MARKER, {
      leftIsTokenChar,
      ...(rightIsTokenChar !== undefined ? { rightIsTokenChar } : {}),
      final: true,
    });
    out += res.pieces.map((p) => p.text).join("");
    run = "";
  };
  for (const seg of segments) {
    if (seg.generated) {
      flush(seg.firstIsTokenChar);
      out += seg.text;
      leftIsTokenChar = seg.lastIsTokenChar ?? false;
    } else {
      run += seg.text;
    }
  }
  flush();
  return out;
}

function createPieceStream(getSecrets: () => readonly string[], onPiece: (piece: RedactPiece) => void) {
  let buf = "";
  let leftIsTokenChar = false;
  const emit = (final: boolean, rightIsTokenChar?: boolean) => {
    if (!buf) return;
    const patterns = collectSecretPatterns(getSecrets());
    const res = scanRedactPieces(buf, patterns, REDACTED_MARKER, {
      leftIsTokenChar,
      final,
      ...(rightIsTokenChar !== undefined ? { rightIsTokenChar } : {}),
    });
    buf = final ? "" : res.remainder;
    leftIsTokenChar = res.leftIsTokenChar;
    for (const piece of res.pieces) onPiece(piece);
  };
  return {
    push(delta: string) {
      if (!delta) return;
      buf += delta;
      emit(false);
    },
    flush() {
      emit(true);
    },
    pending() {
      return buf;
    },
    // Use bounded pending input from an upstream stage as non-consuming lookahead: settle only the leading source
    // bytes owned by this stream that the lookahead already rules out, never emitting lookahead bytes themselves.
    settle(lookahead: string) {
      if (!buf || !lookahead) return;
      const owned = buf;
      const patterns = collectSecretPatterns(getSecrets());
      const res = scanRedactPieces(owned + lookahead, patterns, REDACTED_MARKER, { leftIsTokenChar, final: false });
      const out: RedactPiece[] = [];
      let src = 0;
      for (const piece of res.pieces) {
        const srcLen = piece.replacement ? (piece.sourceText?.length ?? piece.text.length) : piece.text.length;
        if (src + srcLen > owned.length) break;
        out.push(piece);
        src += srcLen;
      }
      if (!out.length) return;
      buf = owned.slice(src);
      leftIsTokenChar = src > 0 ? TOKEN_CHAR.test(owned[src - 1]!) : leftIsTokenChar;
      for (const piece of out) onPiece(piece);
    },
    // Insert an already-safe replacement marker without feeding it back through the matcher. Pending input before the
    // marker is settled first using the raw match's first-character boundary so a short token next to the match keeps
    // the same classification as a single-pass scan; the marker is then a continuation of the raw match's last char.
    inject(text: string, boundary?: { firstIsTokenChar?: boolean; lastIsTokenChar?: boolean }) {
      if (buf) emit(true, boundary?.firstIsTokenChar);
      if (!text) return;
      leftIsTokenChar = boundary?.lastIsTokenChar ?? TOKEN_CHAR.test(text[text.length - 1]!);
      onPiece({
        text,
        replacement: true,
        ...(boundary?.firstIsTokenChar !== undefined ? { firstIsTokenChar: boundary.firstIsTokenChar } : {}),
        ...(boundary?.lastIsTokenChar !== undefined ? { lastIsTokenChar: boundary.lastIsTokenChar } : {}),
      });
    },
  };
}

function createSecretStream(getSecrets: () => readonly string[], onChunk: (chunk: string) => void) {
  const stream = createPieceStream(getSecrets, (piece) => onChunk(piece.text));
  return {
    push(delta: string) {
      stream.push(delta);
    },
    flush() {
      stream.flush();
    },
    inject(text: string, boundary?: { firstIsTokenChar?: boolean; lastIsTokenChar?: boolean }) {
      stream.inject(text, boundary);
    },
    settle(lookahead: string) {
      stream.settle(lookahead);
    },
  };
}

// A bounded, incremental ANSI decoder. Each character is handled once with constant state (no payload buffer):
// CSI sequences end on a final byte with DEL padding ignored, OSC strings on BEL or ST (ESC \ or C1 ST), other
// control strings (DCS/SOS/PM/APC) only on ST, 8-bit C1 introducers are handled alongside their ESC forms, CAN/SUB
// cancel an in-progress sequence, a C1 ST ends ESC/CSI without becoming visible, and a fresh ESC sequence interrupts a
// control string. Malformed sequences recover by reprocessing the offending character as visible text. Incomplete
// sequences at EOF are dropped.
export function createAnsiDecoder(onVisible: (text: string) => void) {
  type State = "ground" | "esc" | "escIntermediate" | "csi" | "string" | "stringEsc";
  type MaskedSpan = { visible: boolean; firstChar?: string; lastChar?: string };
  let state: State = "ground";
  let stringIsOsc = false;
  const isC1String = (code: number) =>
    code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f;
  const isCancel = (code: number) => code === 0x18 || code === 0x1a;
  const startString = (ch: string, code: number) => {
    state = "string";
    stringIsOsc = ch === "]" || code === 0x9d;
  };
  const process = (chunk: string, emit: boolean, span?: MaskedSpan): string => {
    let out = "";
    const put = (ch: string) => {
      if (emit) out += ch;
      if (span) {
        span.visible = true;
        if (span.firstChar === undefined) span.firstChar = ch;
        span.lastChar = ch;
      }
    };
    for (let k = 0; k < chunk.length; k++) {
      const ch = chunk[k]!;
      const code = ch.charCodeAt(0);
      switch (state) {
        case "ground":
          if (ch === "\x1b") state = "esc";
          else if (code === 0x9b) state = "csi";
          else if (isC1String(code)) startString(ch, code);
          else put(ch);
          break;
        case "esc":
          if (isCancel(code) || code === 0x9c) state = "ground";
          else if (ch === "[") state = "csi";
          else if (ch === "]" || ch === "P" || ch === "X" || ch === "^" || ch === "_") startString(ch, code);
          else if (ch === "\\") state = "ground";
          else if (code >= 0x20 && code <= 0x2f) state = "escIntermediate";
          else if (code >= 0x30 && code <= 0x7e) state = "ground";
          else if (ch === "\x1b") state = "esc";
          else if (code === 0x9b) state = "csi";
          else if (isC1String(code)) startString(ch, code);
          else {
            state = "ground";
            put(ch);
          }
          break;
        case "escIntermediate":
          if (isCancel(code) || code === 0x9c) state = "ground";
          else if (code >= 0x20 && code <= 0x2f) {
            // more intermediates
          } else if (code >= 0x30 && code <= 0x7e) state = "ground";
          else if (ch === "\x1b") state = "esc";
          else if (code === 0x9b) state = "csi";
          else if (isC1String(code)) startString(ch, code);
          else {
            state = "ground";
            put(ch);
          }
          break;
        case "csi":
          if (isCancel(code) || code === 0x9c) state = "ground";
          else if ((code >= 0x20 && code <= 0x3f) || code === 0x7f) {
            // parameter/intermediate bytes and DEL padding
          } else if (code >= 0x40 && code <= 0x7e) state = "ground";
          else if (ch === "\x1b") state = "esc";
          else if (code === 0x9b) state = "csi";
          else if (isC1String(code)) startString(ch, code);
          else {
            state = "ground";
            put(ch);
          }
          break;
        case "string":
          if (isCancel(code) || code === 0x9c || (stringIsOsc && code === 0x07)) state = "ground";
          else if (ch === "\x1b") state = "stringEsc";
          break;
        case "stringEsc":
          // ESC may terminate the string (ST: ESC \), interrupt it with a fresh sequence (ESC \[ -> CSI), or start
          // another control string. BEL ends only OSC; C1 ST/CAN/SUB end any string without printing the control byte.
          if (ch === "\\" || code === 0x9c || isCancel(code)) state = "ground";
          else if (stringIsOsc && code === 0x07) state = "ground";
          else if (code === 0x07) state = "string";
          else if (ch === "[") state = "csi";
          else if (ch === "]" || ch === "P" || ch === "X" || ch === "^" || ch === "_") startString(ch, code);
          else if (ch === "\x1b") state = "stringEsc";
          else if (code >= 0x20 && code <= 0x2f) state = "escIntermediate";
          else if (code >= 0x30 && code <= 0x7e) state = "ground";
          else if (code === 0x9b) state = "csi";
          else if (isC1String(code)) startString(ch, code);
          else {
            state = "ground";
            put(ch);
          }
          break;
      }
    }
    return out;
  };
  return {
    feed(chunk: string) {
      const out = process(chunk, true);
      if (out) onVisible(out);
    },
    // Decode pending input as visible lookahead without consuming it or disturbing live decoder state.
    preview(chunk: string): string {
      const savedState = state;
      const savedOsc = stringIsOsc;
      const out = process(chunk, true);
      state = savedState;
      stringIsOsc = savedOsc;
      return out;
    },
    // Consume a matched raw span without emitting its characters. Reports whether the span contains any visible
    // character and the token classes of its first/last visible original characters, so replacement markers only
    // appear for spans that really covered visible text and visible token boundaries ignore ANSI syntax bytes.
    feedMasked(chunk: string): MaskedSpan {
      const span: MaskedSpan = { visible: false };
      process(chunk, false, span);
      return span;
    },
    end() {
      state = "ground";
    },
  };
}

const PROTOCOL_CONSTANT_PATHS = new Set(["type", "call.type"]);
const MAX_STRUCTURED_BYTES = 256 * 1024;

function sanitizeValue<T>(value: T, secrets: readonly string[], path = ""): T {
  if (typeof value === "string") {
    if (PROTOCOL_CONSTANT_PATHS.has(path)) return clean(value) as T;
    return clean(redactSecrets(value, secrets)) as T;
  }
  if (Array.isArray(value)) return value.map((item, i) => sanitizeValue(item, secrets, `${path}[${i}]`)) as T;
  if (value !== null && typeof value === "object") {
    // Structured payloads can contain arbitrary keys (including __proto__) as well as string values.
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      const key = path.startsWith("structured") ? clean(redactSecrets(k, secrets)) : k;
      if (Object.hasOwn(out, key)) throw new Error("duplicate sanitized key");
      out[key] = sanitizeValue(v, secrets, path ? `${path}.${k}` : k);
    }
    return out as T;
  }
  return value;
}

function boundedStructured(value: unknown, secrets: readonly string[]): unknown {
  try {
    const safe = sanitizeValue(value, secrets, "structured");
    // Redaction and control escaping can expand the server's already-bounded JSON.
    if (Buffer.byteLength(JSON.stringify(safe)) <= MAX_STRUCTURED_BYTES) return safe;
  } catch {
    // A cycle, BigInt or other non-JSON tool result must not lose the terminal event.
  }
  return "[structured output truncated]";
}

export function formatNdjsonEvent(event: PrintNdjsonEvent, secrets: readonly string[] = []): string {
  if (event.type === "tool_end" && event.structured !== undefined) {
    const { structured, ...base } = event;
    return `${JSON.stringify({ ...sanitizeValue(base, secrets), structured: boundedStructured(structured, secrets) })}\n`;
  }
  return `${JSON.stringify(sanitizeValue(event, secrets))}\n`;
}

export async function runPrintMode(o: {
  flags: CliFlags;
  prompt: string;
  cwd: string;
  home: string;
  resolveConfig: ResolveConfigFn;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}): Promise<0 | 1> {
  const { flags, prompt, cwd, home } = o;
  const writeStdout =
    o.stdout ??
    ((s: string) => {
      void process.stdout.write(s);
    });
  const writeStderr =
    o.stderr ??
    ((s: string) => {
      void process.stderr.write(s);
    });

  let secrets: string[] = [];
  let processSecrets: string[] = [];
  let hadError = false;
  let aborted = false;
  let emittedError = false;
  let finalized = false;
  let redactedText = "";
  let plainEmitted = false;
  let plainLastChar = "";
  let privacy: PrivacyController | undefined;
  const scrub = (s: string): string => (privacy?.isGuarded() ? privacy.scrubText(s) : s);
  const scrubValue = <T>(value: T): T => {
    if (!privacy?.isGuarded()) return value;
    if (typeof value === "string") return privacy.scrubText(value) as T;
    if (Array.isArray(value)) return value.map((item) => scrubValue(item)) as T;
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = scrubValue(v);
      return out as T;
    }
    return value;
  };
  const formatEvent = (event: PrintNdjsonEvent, evSecrets: readonly string[]): string => {
    let ev = event;
    if (event.type === "tool_end") ev = { ...event, structured: scrubValue(event.structured) } as PrintNdjsonEvent;
    if (privacy?.isGuarded()) {
      const cleaned = sanitizeValue(ev, evSecrets);
      return `${JSON.stringify(scrubValue(cleaned))}\n`;
    }
    if (ev === event) return formatNdjsonEvent(event, evSecrets);
    if (event.type === "tool_end" && ev.type === "tool_end" && ev.structured !== undefined) {
      const { structured, ...base } = ev;
      return `${JSON.stringify({ ...sanitizeValue(base, evSecrets), structured: boundedStructured(structured, evSecrets) })}\n`;
    }
    return formatNdjsonEvent(ev, evSecrets);
  };
  const sanitizeOut = (s: string): string => {
    if (!privacy?.isGuarded()) return s;
    return privacy.scrubText(s);
  };

  const emitPlain = (chunk: string) => {
    if (!chunk) return;
    plainEmitted = true;
    plainLastChar = chunk.at(-1) ?? plainLastChar;
    writeStdout(scrub(chunk));
  };

  const textStream = flags.json
    ? createSecretStream(
        () => secrets,
        (chunk) => {
          if (!chunk) return;
          redactedText += chunk;
          writeStdout(formatEvent({ type: "text", delta: chunk }, []));
        },
      )
    : (() => {
        const visible = createSecretStream(
          () => secrets,
          (chunk) => {
            if (!chunk) return;
            redactedText += chunk;
            emitPlain(chunk);
          },
        );
        const ansi = createAnsiDecoder((text) => visible.push(text));
        // The pre-ANSI pass matches every credential against the original source with the shared earliest-start,
        // longest-valid-at-that-start policy. Each matched span advances the decoder through its original source
        // exactly once and emits a marker only when that span contained visible text; a span wholly inside stripped
        // ANSI payloads advances state without touching the visible stream. The post-ANSI visible scan catches
        // credentials assembled across stripped sequences.
        const raw = createPieceStream(
          () => secrets,
          (piece) => {
            if (piece.replacement) {
              const span = ansi.feedMasked(piece.sourceText ?? piece.text);
              if (span.visible) {
                visible.inject(piece.text, {
                  firstIsTokenChar: TOKEN_CHAR.test(span.firstChar ?? ""),
                  lastIsTokenChar: TOKEN_CHAR.test(span.lastChar ?? ""),
                });
              }
            } else {
              ansi.feed(piece.text);
            }
          },
        );
        return {
          push(delta: string) {
            raw.push(delta);
            const pendingRaw = raw.pending();
            if (pendingRaw) {
              const lookahead = ansi.preview(pendingRaw);
              if (lookahead) visible.settle(lookahead);
            }
          },
          flush() {
            raw.flush();
            ansi.end();
            visible.flush();
          },
        };
      })();

  let showReasoning = false;
  const reasoningStream = createSecretStream(
    () => secrets,
    (chunk) => {
      if (!chunk || !flags.json || !showReasoning) return;
      writeStdout(formatEvent({ type: "reasoning", delta: chunk }, []));
    },
  );

  const flushStreams = () => {
    reasoningStream.flush();
    textStream.flush();
  };

  const warn = (msg: string) => {
    writeStderr(`⚠ ${scrub(clean(redactSecrets(msg, secrets)))}\n`);
  };

  const emitError = (input: unknown) => {
    if (finalized) return;
    hadError = true;
    flushStreams();
    emittedError = true;
    const segments = sanitizedSegmentsOf(input);
    const raw = isPrivacySafeError(input)
      ? formatSafeErrorForModel(input)
      : privacy?.isGuarded() && (input instanceof Error || typeof input === "string")
        ? privacy.scrubText(errText(input))
        : typeof input === "string"
          ? input
          : errText(input);
    const redacted = segments ? redactSegmentsForPrint(segments, secrets) : redactSecrets(raw, secrets);
    const normalized = clean(scrub(redacted.replace(/\s+/g, " ").trim()));
    if (flags.json) {
      writeStdout(formatEvent({ type: "error", message: normalized }, []));
    } else {
      writeStderr(`Error: ${normalized}\n`);
    }
  };

  const finalize = (code: 0 | 1) => {
    if (finalized) return;
    finalized = true;
    flushStreams();
    if (!flags.json && plainEmitted && plainLastChar !== "\n") {
      writeStdout("\n");
      plainLastChar = "\n";
    }
    if (flags.json) {
      writeStdout(
        formatEvent(
          {
            type: "result",
            ok: code === 0,
            text: clean(redactedText),
            exitCode: code,
          },
          [],
        ),
      );
    }
  };

  const configWarnings: string[] = [];
  let cfg: Config;
  let envFile: string;
  let resolvedMode: "profile" | "env" = flags.config ? "env" : "profile";
  let activeProfileName: string | undefined;
  try {
    const resolved = (await o.resolveConfig(
      { config: flags.config, setup: false },
      async () => {
        throw new Error("interactive prompt is disabled in --print mode");
      },
      { nonInteractive: true, print: true, onWarning: (msg) => configWarnings.push(msg) },
    )) as {
      cfg: Config;
      envFile: string;
      mode?: "profile" | "env";
      providers?: { store?: { active?: string; providers?: Array<{ name: string }> } };
    };
    cfg = resolved.cfg;
    envFile = resolved.envFile;
    resolvedMode = flags.config ? "env" : resolved.mode === "profile" ? "profile" : "env";
    if (resolvedMode === "profile") activeProfileName = resolved.providers?.store?.active?.trim() || undefined;
  } catch (e) {
    // No credential list exists before resolution; queued warnings could echo a rejected config value.
    emitError(e);
    finalize(1);
    return 1;
  }

  let privacyWarnings: string[] = [];
  try {
    const loadedPrivacy = await loadPrivacyPolicy(cwd, { home, forcePrivacyMode: flags.privacy });
    privacyWarnings = loadedPrivacy.warnings;
    privacy = createPrivacyController({ cwd, policy: loadedPrivacy.policy });
  } catch {
    privacy = createPrivacyController({
      cwd,
      policy: {
        version: 1,
        privacyMode: true,
        restrictedPaths: [],
        restrictedMcpServers: [],
        standardMcpServers: [],
        requireMcpClassification: true,
        summary: { deniedFields: [], maxRows: 0, maxBytes: 0, maxFieldLength: 0 },
      },
    });
  }
  if (flags.allowLocalProcessing) privacy.grantProcessing();
  if (flags.allowPersistence) privacy.grantPersistence();
  for (const ep of flags.allowHttpMcp ?? []) {
    if (!privacy.grantHttpMcpDestination(ep)) {
      emitError(new PrivacySafeError("PRIVACY_DISCLOSURE_DENIED", "invalid HTTP MCP endpoint"));
      finalize(1);
      return 1;
    }
  }
  if (flags.attach?.length) {
    for (const p of flags.attach) {
      const r = privacy.attachLocalPath(p, cwd);
      if (!r.ok) {
        emitError(new PrivacySafeError(r.code, r.message));
        finalize(1);
        return 1;
      }
      // Surface only the alias, never the raw restricted path.
      void r.alias;
    }
  }

  const uniqueSecrets = (values: readonly (string | undefined)[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const v of values) {
      if (typeof v !== "string" || v.length === 0 || seen.has(v)) continue;
      seen.add(v);
      out.push(v);
    }
    return out;
  };
  const extraHeaders = cfg.extraHeaders ?? {};
  const headerValues = Object.values(extraHeaders);
  // Output discovery includes provider-recognized header parts and URL secrets; the process/MCP env policy keeps its
  // original inputs (full API/Tavily keys and full extra-header values) unchanged.
  processSecrets = uniqueSecrets([cfg.apiKey, cfg.tavilyApiKey, ...headerValues]);
  secrets = uniqueSecrets([
    cfg.apiKey,
    cfg.tavilyApiKey,
    ...headerValues,
    ...headerSecretsOf(extraHeaders, undefined, cfg.baseUrl),
  ]);
  showReasoning = cfg.showReasoning;

  // Replay config/privacy warnings only after secret sources are known so they are redacted like other output.
  for (const w of configWarnings) warn(w);
  for (const w of privacyWarnings) warn(w);

  if (flags.model) cfg.model = flags.model;
  if (!cfg.model.trim()) {
    emitError("No model selected. Set MODEL in config or pass --model <name>.");
    finalize(1);
    return 1;
  }

  // Per-run destination fingerprint: --config is always "env" mode; profile mode uses the active profile name.
  const computePrintDestination = (model = cfg.model): DestinationFingerprint | undefined => {
    if (resolvedMode === "profile" && !flags.config) {
      return computeDestinationFingerprint(
        { baseUrl: cfg.baseUrl, protocol: cfg.protocol ?? "chat-completions", model },
        { mode: "profile", ...(activeProfileName ? { profileName: activeProfileName } : {}) },
      );
    }
    return computeDestinationFingerprint(
      { baseUrl: cfg.baseUrl, protocol: cfg.protocol ?? "chat-completions", model },
      { mode: "env" },
    );
  };
  const actualDest = computePrintDestination();
  const getDestination = (): DestinationFingerprint | undefined => computePrintDestination(cfg.model);
  if (flags.allowDisclosure !== undefined) {
    const requested = flags.allowDisclosure;
    if (!actualDest || (requested !== actualDest.id && requested !== actualDest.hash)) {
      emitError(
        new PrivacySafeError(
          "PRIVACY_DESTINATION_MISMATCH",
          "disclosure destination does not match the actual outbound destination; refusing restricted disclosure",
        ),
      );
      finalize(1);
      return 1;
    }
    privacy.grantDisclosure(actualDest);
  }

  scrubProcessSecrets(processSecrets);

  const envFileStat = await Bun.file(envFile)
    .stat()
    .catch((e: any) => {
      if (e?.code === "ENOENT") return undefined;
      throw e;
    });
  if (envFileStat && process.platform !== "win32" && envFileStat.mode & 0o077) {
    const kind = envFileStat.mode & 0o044 ? "readable" : envFileStat.mode & 0o022 ? "writable" : "accessible";
    warn(`config file is ${kind} by other users; chmod 600 ${envFile}`);
  }

  let mcpConfigEnv: Record<string, string | undefined> = {};
  try {
    mcpConfigEnv = filterMcpConfigEnv(parseEnv(await Bun.file(envFile).text()), processSecrets);
  } catch {
    mcpConfigEnv = {};
  }

  const startupWarnings: string[] = [];
  const projectMcpPath = join(cwd, ".mte", "mcp.json");
  let hasProjectMcp = false;
  try {
    const mteStat = lstatSync(join(cwd, ".mte"));
    if (mteStat.isDirectory() && !mteStat.isSymbolicLink()) {
      const st = lstatSync(projectMcpPath);
      if (st.isFile()) hasProjectMcp = true;
      else startupWarnings.push(`project ${projectMcpPath} skipped: not a regular file`);
    } else if (mteStat.isSymbolicLink()) {
      startupWarnings.push(`project ${join(cwd, ".mte")} skipped: symlink`);
    }
  } catch {
    // missing project config is normal
  }
  const projectPluginList = (await pluginFiles(cwd, home)).filter((f) => f.scope === "project");
  const hasProjectSkillFiles = await hasProjectSkills(cwd);
  const hasProjectArtifacts = hasProjectMcp || projectPluginList.length > 0 || hasProjectSkillFiles;
  let projectTrusted = await isProjectTrusted(cwd, { home }).catch(() => false);
  let trustedNonSkillHash: string | undefined = projectTrusted
    ? await projectNonSkillTrustHash(cwd).catch(() => undefined)
    : undefined;
  if (hasProjectArtifacts && !projectTrusted) {
    startupWarnings.push("untrusted project .mte config/plugins/skills skipped (run mte interactively to trust)");
  }

  let skillList: SkillEntry[] = [];
  let skillWarnings: SkillWarning[] = [];
  const checkProjectTrust = async (): Promise<boolean> => {
    projectTrusted = await isProjectTrusted(cwd, { home }).catch(() => false);
    trustedNonSkillHash = projectTrusted ? await projectNonSkillTrustHash(cwd).catch(() => undefined) : undefined;
    return projectTrusted;
  };
  const refreshLiveSkills = async (change?: { action: "save" | "delete"; scope: "project" | "global" }) => {
    if (change?.scope === "project" && projectTrusted && trustedNonSkillHash !== undefined) {
      const currentNonSkill = await projectNonSkillTrustHash(cwd).catch(() => undefined);
      if (currentNonSkill === trustedNonSkillHash) {
        await trustProject(cwd, { home }).catch(() => {});
      }
    }
    await checkProjectTrust();
    const r = await discoverSkills(cwd, { home, allowProject: projectTrusted }).catch(() => ({
      skills: [] as SkillEntry[],
      warnings: [] as SkillWarning[],
    }));
    skillList = r.skills;
    skillWarnings = r.warnings;
  };
  await refreshLiveSkills();

  const pluginState: PluginLoadResult = await loadPluginTools({
    cwd,
    home,
    env: { ...mcpConfigEnv, HOME: home, USERPROFILE: home },
    trusted: projectTrusted,
    bustCache: false,
  }).catch((e) => ({ tools: [], files: [], warnings: [`plugin load failed: ${errText(e)}`], skippedProject: false }));
  for (const w of pluginState.warnings) {
    if (!projectTrusted && /project plugin tools skipped/.test(w)) continue;
    startupWarnings.push(w);
  }

  let mcpManager: McpManager | undefined;
  let agent: Agent | undefined;
  let promptPromise: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const cleanupMcp = async () => {
    if (!mcpManager) return;
    await Promise.race([mcpManager.close().catch(() => {}), Bun.sleep(MCP_CLOSE_TIMEOUT_MS)]);
  };

  const onSignal = () => {
    if (closing || finalized) return;
    aborted = true;
    hadError = true;
    agent?.abort();
    closing = (async () => {
      if (promptPromise) await Promise.race([promptPromise.catch(() => {}), Bun.sleep(1_000)]);
      await cleanupMcp();
      if (!emittedError) emitError("aborted");
      finalize(1);
      process.exit(1);
    })();
  };

  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const sig of signals) process.on(sig, onSignal);

  let session: SessionStore | undefined;
  const policyAudit = createPolicyAuditLogger({
    filePath: () => (!flags.noSession && session ? sessionAuditPath(session.path) : undefined),
    getSecrets: () => secrets,
    onEntry: (entry) => {
      if (flags.json) {
        writeStdout(
          formatNdjsonEvent(
            {
              type: "policy_decision",
              phase: entry.phase,
              tool: entry.tool,
              capability: entry.capability,
              operation: entry.operation,
              target: entry.target,
              decision: entry.decision,
              code: entry.code,
              reason: entry.reason,
            },
            secrets,
          ),
        );
      }
    },
  });

  const protectedPaths = buildProtectedPaths(envFile, cwd, home);
  const effectiveBuiltIns: Tool[] = flags.noSession
    ? tools.map((t) => {
        if (t.name !== "memory") return t;
        return {
          ...t,
          async run(args, ctx) {
            const action = typeof args?.action === "string" ? args.action : "";
            if (["save", "update", "delete", "consolidate"].includes(action)) {
              throw new Error("memory writes are disabled with --no-session");
            }
            return t.run(args, ctx);
          },
        };
      })
    : tools;
  let system = "";
  let systemHash = "";
  let toolsHash = "";
  const activeTools = (): Tool[] => {
    const mcpMeta = mcpManager?.metaTool();
    return mergeActiveTools(
      mcpMeta ? [...effectiveBuiltIns, mcpMeta] : effectiveBuiltIns,
      pluginState.tools,
      mcpManager?.tools() ?? [],
    );
  };
  try {
    let mcpInitError: unknown;
    const warnedStartup = new Set<string>();
    const flushStartupWarnings = () => {
      for (const w of startupWarnings) {
        if (warnedStartup.has(w)) continue;
        warnedStartup.add(w);
        warn(w);
      }
    };
    mcpManager = await createMcpManager({
      cwd,
      home,
      configEnv: mcpConfigEnv,
      allowProject: projectTrusted,
      isProjectAllowed: () => isProjectTrusted(cwd, { home }),
      protectedPaths,
      audit: policyAudit,
      defaultStartup: "on-demand",
      onChange: () => {
        toolsHash = computeToolsHash(activeTools());
      },
      onWarning: (w) => startupWarnings.push(w),
      privacy,
      getDestination,
    }).catch((e) => {
      mcpInitError = e;
      startupWarnings.push(`MCP startup failed: ${errText(e)}`);
      return undefined;
    });
    for (const w of skillWarnings) startupWarnings.push(`skill ${w.path}: ${w.reason}`);
    flushStartupWarnings();

    for (const name of flags.mcp ?? []) {
      if (!mcpManager) {
        flushStartupWarnings();
        emitError(
          mcpInitError !== undefined
            ? `MCP startup failed: ${errText(mcpInitError)}`
            : "MCP manager is unavailable; cannot start requested MCP servers",
        );
        await cleanupMcp();
        finalize(1);
        return 1;
      }
      const res = await mcpManager.start(name);
      if (!res.ok) {
        flushStartupWarnings();
        emitError(`MCP server "${name}" failed to start: ${res.message}`);
        await cleanupMcp();
        finalize(1);
        return 1;
      }
    }
    flushStartupWarnings();
    const privacyPromptOpts = () =>
      privacy?.isGuarded()
        ? {
            privacy: {
              active: true,
              allowedMcpNames: new Set(
                (mcpManager?.catalog() ?? [])
                  .map((entry) => entry.name)
                  .filter((name) => privacy!.classifyMcpServer(name) === "standard"),
              ),
            },
          }
        : {};
    system = await buildSystem(cwd, {
      home,
      skills: skillList,
      mcpCatalog: mcpManager?.catalog(),
      ...privacyPromptOpts(),
    });
    systemHash = sha256Hex(system);
    toolsHash = computeToolsHash(activeTools());
    const fingerprint = () => ({ model: cfg.model, systemHash, toolsHash });
    const tracker = createContextTracker({ contextWindow: cfg.contextWindow, system });
    const provider = createProvider(cfg, {
      beforeSend: (purpose) => {
        const gate = privacy!.checkBeforeSend(getDestination(), { purpose });
        if (!gate.allowed) throw new PrivacySafeError(gate.code, gate.message);
      },
    });

    let sessionWarned = false;
    const entryId = new WeakMap<Message, string>();
    let previousSummary: string | undefined;
    let pendingCheckpoint: PendingCheckpoint | undefined;
    let lastRollbackReason: string | undefined;
    let currentTasks: TaskItem[] = [];

    const warnSession = (e: unknown) => {
      if (sessionWarned) return;
      sessionWarned = true;
      warn(`session unavailable: ${errText(e)}`);
    };

    const liveRoot = () => {
      if (!session) return undefined;
      const baseDir = sessionDir(cwd, home);
      const dir = join(baseDir, `${session.id}.live`);
      return isInside(baseDir, dir) ? dir : undefined;
    };
    const { archiveMessages, spillOutput: rawSpill } = createLiveArtifacts(liveRoot, {
      canPersist: (kind) => privacy!.canPersist(kind),
    });
    const spillOutput = flags.noSession ? undefined : rawSpill;
    const gitSnapshot = async (): Promise<GitSnapshot | undefined> =>
      captureGitSnapshot(cwd, {
        shouldSkip: () => privacy!.canCaptureGitSnapshot(cwd),
        onWarning: (msg) => warn(msg),
      }).catch(() => undefined);

    let resumedMessages: Message[] = [];
    if (flags.continue || flags.resume !== undefined) {
      const target = await resolveSessionTarget(cwd, { continue: flags.continue, resume: flags.resume }, { home });
      session = await loadSession(target.path, { canWrite: () => privacy!.canPersist("session") });
      const ctx = buildSessionContext(session.entries());
      if (ctx.privacy?.restricted) {
        privacy!.markResumedRestricted(ctx.privacy);
        warn(
          "resumed session carries restricted metadata: destination re-verification and fresh grants are required before sending",
        );
      }
      resumedMessages = ctx.messages;
      previousSummary = ctx.latestSummary;
      currentTasks = session.activeTasks();
      for (const e of session.entries()) if (e.type === "message") entryId.set(e.message, e.id);
      const snap = await gitSnapshot();
      pendingCheckpoint = { turn: 1, ...(snap && { git: snap }) };
    } else if (!flags.noSession) {
      try {
        const snap = await gitSnapshot();
        session = await createSession({
          cwd,
          model: cfg.model,
          home,
          ...(privacy!.safePersistenceMetadata() && { privacy: privacy!.safePersistenceMetadata() }),
          canWrite: () => privacy!.canPersist("session"),
          ...(snap && { git: { head: snap.head, ...(snap.branch && { branch: snap.branch }) } }),
        });
        for (const e of session.entries()) if (e.type === "message") entryId.set(e.message, e.id);
        pendingCheckpoint = { turn: 1, ...(snap && { git: snap }) };
      } catch (e) {
        warnSession(e);
      }
    }
    if (!flags.noSession && session) {
      const auditPath = realOrResolve(sessionAuditPath(session.path));
      if (!protectedPaths.includes(auditPath)) protectedPaths.push(auditPath);
    }

    const rootDir = liveRoot();
    const transcriptSync: TranscriptSync | undefined = rootDir
      ? createTranscriptSync(rootDir, { canWrite: () => privacy!.canPersist("transcript") })
      : undefined;
    const transcriptWriter = createTranscriptWriter(() => transcriptSync, {
      canWrite: () => privacy!.canPersist("transcript"),
    });

    const taskBridge: TaskBridge = {
      get: () => currentTasks,
      async set(next) {
        currentTasks = next;
        if (session && privacy!.canPersist("tasks")) await session.appendTasks(next).catch(warnSession);
        const root = liveRoot();
        if (root && privacy!.canPersist("tasks")) await writeTasksMirror(root, next);
      },
    };

    const runtime = createSessionRuntime({
      cwd,
      home,
      cfg,
      provider,
      getSystem: () => system,
      getSession: () => session,
      getTracker: () => tracker,
      getFingerprint: fingerprint,
      getTranscriptSync: () => transcriptSync,
      getTranscriptWriter: () => transcriptWriter,
      getEntryId: () => entryId,
      getPreviousSummary: () => previousSummary,
      setPreviousSummary: (s) => {
        previousSummary = s;
      },
      getPendingCheckpoint: () => pendingCheckpoint,
      clearPendingCheckpoint: () => {
        pendingCheckpoint = undefined;
      },
      getLastRollbackReason: () => lastRollbackReason,
      setLastRollbackReason: (r) => {
        lastRollbackReason = r;
      },
      getPlanMode: () => Boolean(flags.plan),
      allowMemoryDistill: () => !flags.noSession,
      getCurrentTasks: () => currentTasks,
      archiveMessages,
      archiveOnCompaction: !flags.noSession,
      warnSession,
      privacy,
      getDestination,
    });

    const baseApprove = createPrintApprove(Boolean(flags.yes));
    const deniedCalls = new WeakSet<ToolCall>();
    const approve = async (call: ToolCall, tool: Tool, signal: AbortSignal): Promise<Approval> => {
      const decision = await baseApprove(call, tool, signal);
      if (decision === "no" && !flags.yes && !signal.aborted) deniedCalls.add(call);
      return decision;
    };

    const onEvent = (e: AgentEvent) => {
      switch (e.type) {
        case "text":
          if (!e.delta) break;
          textStream.push(e.delta);
          break;
        case "reasoning":
          if (!flags.json || !showReasoning || !e.delta) break;
          reasoningStream.push(e.delta);
          break;
        case "tool_start":
          if (flags.json) writeStdout(formatEvent({ type: "tool_start", call: e.call }, secrets));
          break;
        case "tool_end": {
          const wasDenied = deniedCalls.has(e.call);
          if (wasDenied) deniedCalls.delete(e.call);
          const result = wasDenied ? `Error: ${DENY_HINT}` : e.result;
          const isError = wasDenied ? true : e.error;
          if (flags.json) {
            writeStdout(
              formatEvent(
                {
                  type: "tool_end",
                  call: e.call,
                  result,
                  error: isError,
                  ...(!wasDenied && e.structured !== undefined ? { structured: e.structured } : {}),
                },
                secrets,
              ),
            );
          } else if (wasDenied) {
            writeStderr(`Error: ${clean(scrub(redactSecrets(`${e.call.function.name}: ${DENY_HINT}`, secrets)))}\n`);
          }
          break;
        }
        case "usage":
          if (flags.json) writeStdout(formatEvent({ type: "usage", usage: e.usage }, secrets));
          break;
        case "error":
          emitError(e.error);
          break;
        case "end":
          break;
      }
    };

    const currentAgent = createAgent({
      provider,
      tools: activeTools,
      cwd,
      system: () => system,
      ...(flags.maxTurns !== undefined && { maxTurns: flags.maxTurns }),
      env: { TAVILY_API_KEY: cfg.tavilyApiKey, HOME: home, USERPROFILE: home },
      protectedPaths,
      allowedReadDirs: () => (transcriptSync ? [transcriptSync.liveDir] : undefined),
      allowedWritePaths: () => (transcriptSync ? [transcriptSync.transcriptPath] : undefined),
      autoApproveWritePaths: () => (transcriptSync ? [transcriptSync.transcriptPath] : undefined),
      formatContextMeter: runtime.formatContextMeter,
      beforeModelCall: runtime.beforeModelCall,
      onUsage: (usage, count) => {
        tracker.recordUsage(usage, currentAgent.messages.slice(0, count), fingerprint());
        return tracker.status(currentAgent.messages, fingerprint());
      },
      onModelError: runtime.onModelError,
      spillOutput,
      onMessage: flags.noSession ? undefined : runtime.onMessage,
      readOnlyMode: () => Boolean(flags.plan), // --plan always takes precedence over --yes
      nonInteractive: true,
      audit: policyAudit,
      tasks: taskBridge,
      onSkillsChanged: refreshLiveSkills,
      allowProjectSkills: checkProjectTrust,
      runSubagent: createSubagentRunner({
        cwd,
        home,
        cfg,
        getTools: activeTools,
        getProtectedPaths: () => protectedPaths,
        getLiveDir: liveRoot,
        tasks: taskBridge,
        onSkillsChanged: refreshLiveSkills,
        readOnlyMode: () => Boolean(flags.plan),
        allowProjectSkills: checkProjectTrust,
        nonInteractive: true,
        audit: policyAudit,
        approve,
        onEvent: (ev) => currentAgent.emit(ev),
        privacy,
        getDestinationForModel: (model) => computePrintDestination(model),
      }),
      approve,
      onEvent,
      privacy,
      getDestination,
    });
    agent = currentAgent;
    if (resumedMessages.length) currentAgent.replaceMessages(resumedMessages);
    if ((flags.continue || flags.resume !== undefined) && privacy!.canPersist("tasks")) {
      const root = liveRoot();
      if (root) await writeTasksMirror(root, currentTasks);
    }

    if (transcriptSync) await transcriptWriter.out(currentAgent.messages);
    promptPromise = currentAgent.prompt(prompt);
    await promptPromise;
    if (transcriptSync) {
      await transcriptWriter.out(currentAgent.messages);
      await transcriptWriter.settled();
    }
    if (closing) {
      await closing;
      return 1;
    }
    await cleanupMcp();
    const code: 0 | 1 = hadError || aborted ? 1 : 0;
    finalize(code);
    return code;
  } catch (e) {
    if (closing) {
      await closing;
      return 1;
    }
    await cleanupMcp();
    emitError(e);
    finalize(1);
    return 1;
  } finally {
    for (const sig of signals) process.removeListener(sig, onSignal);
    await policyAudit.flush().catch(() => {});
  }
}
