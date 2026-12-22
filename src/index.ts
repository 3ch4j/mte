#!/usr/bin/env -S bun --no-env-file
// Entry point: mte config, setup wizard, REPL. See docs/architecture.md §8 (and §7c for the text it prints).
// --no-env-file: Bun would otherwise load the project's .env (proxy, TLS and other variables) into our own process.
import { accessSync, chmodSync, lstatSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs, parseEnv } from "node:util";
import { createAgent, errText, type Agent, type AgentEvent, type Approval } from "./agent.ts";
import {
  DEFAULT_CONTEXT_WINDOW, DEFAULT_SOFT_CAP, SOFT_CAP_MIN_WINDOW, compactMessages, createContextTracker, estimateMessagesTokens,
  fmtElapsed, fmtTokens, isContextOverflowError, isReasoningRejectError, parseContextWindow, stripReasoningFields, type CompactResult,
  type ContextTracker, type UsageFingerprint,
} from "./context.ts";
import {
  appendMemoryNote, deleteMemoryNote, distillMemoryFromSummary, isValidTopic, listShards, readShard, recallMemory,
  searchMemory, type MemoryScope,
} from "./memory.ts";
import { connectMcpServers, type McpManager } from "./mcp.ts";
import { createMarkdownStream } from "./md.ts";
import { EXTRA_BODY_JSON_HINT, createProvider, listModels, parseExtraBody, parseExtraHeaders, type Message, type ModelInfo, type ToolCall, type Usage } from "./provider.ts";
import {
  DEFAULT_PROTOCOL, PROTOCOLS, PROVIDER_PRESETS, emptyStore, getActiveProvider, hostOf, isProtocol, isValidProviderName, loadProviders,
  maskApiKey, presetByName, protocolOf, providersPath, removeProvider, saveProviders, setActiveProvider, setProviderModel, upsertProvider,
  validateProfile, type Preset, type Protocol, type ProviderProfile, type ProvidersStore,
} from "./providers.ts";
import { DEFAULT_FORMAT, EFFORTS, FORMATS, isEffort, isFormat, type Format } from "./reasoning.ts";
import type { RetryInfo } from "./retry.ts";
import { loadPluginTools, pluginFiles, pluginsSummary, type PluginLoadResult } from "./plugins.ts";
import { USAGE, parseCliFlags, resolvePrintPrompt, runPrintMode } from "./print.ts";
import { buildSystem } from "./prompt.ts";
import { discoverSkills, expandSkillPrompt, readSkill, type SkillEntry, type SkillWarning } from "./skills.ts";
import { runSubagent } from "./subagent.ts";
import { formatTaskList, formatTasksForContext, writeTasksMirror, type TaskBridge, type TaskItem } from "./tasks.ts";
import { isProjectTrusted, trustProject, trustedPath } from "./trust.ts";
import {
  buildSessionContext, buildSessionTree, captureGitSnapshot, createSession, encodeProjectPath, listSessions, loadSession, resolveSessionTarget, restoreGitSnapshot,
  type GitSnapshot, type SessionEntry, type SessionStore, type SessionSummary, type TreeNode,
} from "./session.ts";
import * as theme from "./theme.ts";
import { createTranscriptSync, createTranscriptWriter, type SyncInResult, type TranscriptSync } from "./transcript.ts";
import { tools } from "./tools/index.ts";
import { childEnv, realTargetIn, replaceFile, spawnTool, type Tool, type ToolCtx } from "./tools/guard.ts";
import {
  clean, completeSlashCommand, createReasoningStream, formatApprovalDetails, formatAsk, formatAssistantHeader, formatHeader, formatHelp, formatPresetList, formatProviderDetail, formatProviderList, formatSessionMarkdown, formatStatus, formatThinking,
  formatToolActivity, formatToolGroup, formatTreeLine, formatUserCard, parseApproval, parseShowReasoning, routeBlock, routeInput, type ReasoningStream, type ToolRecord,
} from "./ui.ts";
import { createTerm, isTui, parseKeys, promptEdit, type PromptRequest, type PromptState, type Submission, type Term } from "./term.ts";

type Env = Record<string, string | undefined>;
// Where the active context limit came from: the config file (`env`), `/context <value>` (`manual`), the router's `/models`
// metadata (`router`), or the built-in fallback (`default`). Precedence: manual > env > router > default.
type ContextSource = "env" | "manual" | "router" | "default";

const isHttpUrl = (s: string) => /^https?:$/.test(URL.parse(s)?.protocol ?? "");

// In the TTY mode the bar owns the screen, so this is replaced by its one write path right after the config is read. In line
// mode the wrapper also tracks the column, so a block can put exactly one blank row around itself, not two or none.
let plainCol = 0;
let out: (s: string) => void = (s) => {
  const nl = s.lastIndexOf("\n");
  const rest = Bun.stripANSI(nl >= 0 ? s.slice(nl + 1) : s);
  plainCol = nl >= 0 ? Bun.stringWidth(rest) : plainCol + Bun.stringWidth(rest);
  void process.stdout.write(s);
};

// A startup failure: one line on stderr (the text may come from a file or a router, so it is cleaned), no stack, exit 1.
const die = (e: unknown, where = ""): never => {
  console.error(`Error: ${clean(errText(e))}${where}`);
  process.exit(1);
};

export function loadConfig(env: Env) {
  const need = (name: string) => {
    const v = env[name]?.trim();
    if (!v) throw new Error(`${name} is not set`);
    return v;
  };
  const baseUrl = need("OPENAI_BASE_URL");
  if (!isHttpUrl(baseUrl)) throw new Error("OPENAI_BASE_URL must be an http:// or https:// URL");
  // API_PROTOCOL picks the wire protocol. It is env-only in .env mode; a saved profile supplies its own fixed protocol.
  const rawProtocol = env.API_PROTOCOL?.trim() ?? "";
  const protocol = (rawProtocol.toLowerCase() || DEFAULT_PROTOCOL) as Protocol;
  if (!isProtocol(protocol)) throw new Error(`API_PROTOCOL must be one of ${PROTOCOLS.join(", ")} (got "${rawProtocol}")`);
  // REASONING_FORMAT picks the SHAPE of the body (env-only in .env mode: a session cannot switch it by accident).
  const reasoningFormat = env.REASONING_FORMAT?.trim().toLowerCase() || DEFAULT_FORMAT;
  if (!isFormat(reasoningFormat)) throw new Error(`REASONING_FORMAT must be one of ${FORMATS.join(", ")} (got "${reasoningFormat}")`);
  // Router-specific extras exist only in this mode: a profile-driven session takes them from the profile, never from .env.
  const extraHeaders = parseExtraHeaders(env.EXTRA_HEADERS);
  const extraBody = parseExtraBody(env.EXTRA_BODY, "EXTRA_BODY", undefined, protocol);
  return {
    baseUrl,
    apiKey: env.OPENAI_API_KEY?.trim() ?? "", // local routers need none
    model: env.MODEL?.trim() ?? "", // optional: /model, or the startup picker, chooses one
    protocol,
    reasoningFormat,
    ...(Object.keys(extraHeaders).length && { extraHeaders }),
    ...(Object.keys(extraBody).length && { extraBody }),
    ...settingsOf(env),
  };
}

// Everything that is NOT part of a provider profile. A provider profile supplies the router, the key and the reasoning format;
// these settings still come from mte's own .env, or their defaults when the file does not exist (a profile alone is enough).
function settingsOf(env: Env) {
  const int = (name: string, min: number) => {
    const v = env[name]?.trim();
    if (!v) return undefined;
    if (!/^\d+$/.test(v) || +v < min) throw new Error(`${name} must be an integer >= ${min} (got "${v}")`);
    return +v;
  };
  // REASONING_EFFORT is only the STARTING level; /thinking overrides it. Empty or `default` means "send no field".
  const reasoningEffort = env.REASONING_EFFORT?.trim().toLowerCase() || "default";
  if (!isEffort(reasoningEffort)) throw new Error(`REASONING_EFFORT must be one of ${EFFORTS.join(", ")} (got "${reasoningEffort}")`);
  // CONTEXT_WINDOW is an optional override: unset means the limit follows the model the router reports (flex context), while
  // a set value pins one ceiling for every model, exactly as before.
  const contextWindowOverride = int("CONTEXT_WINDOW", 1);
  return {
    contextWindowOverride,
    contextWindow: contextWindowOverride ?? DEFAULT_CONTEXT_WINDOW,
    idleTimeoutMs: int("IDLE_TIMEOUT_MS", 0), // 0 = no timer
    connectTimeoutMs: int("CONNECT_TIMEOUT_MS", 0),
    maxRetries: int("MAX_RETRIES", 0),
    retryBaseDelayMs: int("RETRY_BASE_MS", 0),
    retryMaxDelayMs: int("RETRY_MAX_MS", 0),
    reasoningEffort,
    showReasoning: parseShowReasoning(env.SHOW_REASONING),
    tavilyApiKey: env.TAVILY_API_KEY?.trim() ?? "", // optional: without it only url mode works
    subagentModel: env.SUBAGENT_MODEL?.trim() || undefined, // optional step 6d model override for subagents
  };
}

// The live config the provider reads on every request. `/providers` rewrites the auth fields and the format in place, exactly
// as `/model` and `/thinking` rewrite `model` and `reasoningEffort`, so a running agent needs no rebuilt provider.
export type Config = ReturnType<typeof loadConfig> & {
  authHeader?: string;
  authScheme?: string;
  extraHeaders?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  onRetry?: (info: RetryInfo) => void;
};

// One model id, resolved against the router's list. A cache key is usually the exact id, but a router may list
// `deepseek/deepseek-v4.1-flash` while the user typed (or a profile saved) `deepseek-v4.1-flash`: the id's own suffix after `/`
// names the same model. Three steps, in order: exact key, case-insensitive id, and a unique `/`-suffix match. The last one is
// only accepted when exactly one cached id ends with `/<lower>` — with two (or more) candidates the answer would be a guess, so
// it is treated as unknown and the caller falls back to the default window instead of picking a router's window at random.
// The query is trimmed first: a saved profile default, a pasted `/model` id or a test fixture may carry a stray blank, and the
// cache keys are always router ids (trimmed when listed). Without this, `" deepseek-v4.1-flash "` silently fell back to 128k.
export function findCachedModel(cache: ReadonlyMap<string, ModelInfo>, model: string): ModelInfo | undefined {
  const q = model.trim(); // a saved or pasted id may carry a stray blank; the cache keys never do
  if (!q) return undefined;
  const exact = cache.get(q);
  if (exact) return exact;
  const lower = q.toLowerCase();
  let ci: ModelInfo | undefined;
  let suffix: ModelInfo | undefined;
  let suffixMatches = 0;
  for (const m of cache.values()) {
    const id = m.id.toLowerCase();
    if (id === lower) ci ??= m;
    // The separator is required: `xflash` must not match `deepseek/x-flash`-style ids that merely share a tail.
    if (id.endsWith(`/${lower}`)) {
      suffixMatches++;
      suffix ??= m;
    }
  }
  if (ci) return ci;
  return suffixMatches === 1 ? suffix : undefined;
}

// A session driven by an active provider profile: the profile supplies everything router-specific, and .env (when it exists)
// only adds the optional settings above. The profile was validated when the store was loaded.
export function loadProfileConfig(env: Env, profile: ProviderProfile): Config {
  const err = validateProfile(profile);
  if (err) throw new Error(`provider "${profile.name}": ${err}`);
  return {
    baseUrl: profile.baseUrl,
    apiKey: profile.apiKey, // never trimmed: a key is opaque
    model: profile.model?.trim() ?? "",
    protocol: protocolOf(profile), // a profile's protocol is fixed; .env only adds the optional settings
    reasoningFormat: profile.reasoningFormat,
    ...(profile.authHeader && { authHeader: profile.authHeader }),
    ...(profile.authScheme !== undefined && { authScheme: profile.authScheme }),
    ...(profile.headers && Object.keys(profile.headers).length && { extraHeaders: { ...profile.headers } }),
    ...(profile.extraBody && Object.keys(profile.extraBody).length && { extraBody: { ...profile.extraBody } }),
    ...settingsOf(env),
  };
}

// A file that may not exist yet (a first run, or a session driven by a provider profile with no `.env`): realpath when it does,
// else the resolved path. Used for the protected-path list and the mode warning, so neither can throw ENOENT at startup.
function realOrResolve(p: string): string {
  try { return realpathSync.native(p); } catch { return resolve(p); }
}

// "not a repo" gets the `git init` hint; any other failure (safe.directory, git missing, inside .git/) shows what git itself said.
export async function checkGit(cwd: string) {
  let why: string;
  // Resolve symlinks and clear inherited GIT_* overrides so a symlinked repo, mount boundary, or parent git hook env
  // never causes a false "not a git repository" warning.
  const dir = (() => { try { return realpathSync.native(cwd); } catch { return cwd; } })();
  const gitEnv = {
    LC_ALL: "C",
    GIT_DISCOVERY_ACROSS_FILESYSTEM: "1",
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_COMMON_DIR: undefined,
    GIT_INDEX_FILE: undefined,
  };
  try {
    const p = spawnTool(["git", "rev-parse", "--is-inside-work-tree"], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: gitEnv });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code === 0 && stdout.trim() === "true") {
      // The branch names the checkout in the status row. A detached HEAD (or an old git without the
      // subcommand) has no current branch: fall back to symbolic-ref (unborn branch on old git), never an empty "()".
      let branch: string | undefined;
      try {
        const b = spawnTool(["git", "branch", "--show-current"], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: gitEnv });
        const [bo, , bc] = await Promise.all([new Response(b.stdout).text(), new Response(b.stderr).text(), b.exited]);
        if (bc === 0) branch = bo.trim() || undefined;
        if (!branch) {
          const s = spawnTool(["git", "symbolic-ref", "--short", "HEAD"], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: gitEnv });
          const [so, , sc] = await Promise.all([new Response(s.stdout).text(), new Response(s.stderr).text(), s.exited]);
          if (sc === 0) branch = so.trim() || undefined;
        }
      } catch {
        branch = undefined; // git present enough for rev-parse but not for this: no branch shown
      }
      return { ok: true, message: "", branch };
    }
    if (code === 0) why = "inside the .git directory, not a working tree";
    else if (/not a git repository/i.test(stderr)) return { ok: false, message: "⚠ This folder is not a git repo (git is used for undo). Run `git init` to enable it." };
    else why = stderr.trim().split("\n")[0] || `git exited with code ${code}`;
  } catch (e) {
    why = errText(e); // git is not installed
  }
  return { ok: false, message: `⚠ Could not check git: ${clean(why)}` };
}

// The wizard (first run, or --setup): ask for the three settings and write the mte env file. The model is not asked:
// the session picks it from the router's /models list, and an old MODEL= line is kept like every other line.
const WIZARD_KEYS = ["OPENAI_BASE_URL", "OPENAI_API_KEY", "TAVILY_API_KEY"];
const WIZARD_LINE = new RegExp(`^\\s*(export\\s+)?(${WIZARD_KEYS.join("|")})\\s*=`); // a line that sets one of the wizard's keys
// The wizard replaces only its own three keys: every other key of the old file (MODEL included) must read back unchanged.
const sameOthers = (before: Env, now: Env) => Object.keys(before).filter((k) => !WIZARD_KEYS.includes(k)).every((k) => before[k] === now[k]);
// The wizard must not ask for the key before it knows it can keep it: the parent must be a writable directory, and an existing
// file must not be read-only. (On Windows a directory's permission cannot be read this way; a read-only file is still caught.)
function ensureWritable(envFile: string) {
  const stat = (p: string) => { try { return statSync(p); } catch (e: any) { if (e?.code === "ENOENT") return undefined; throw e; } };
  const denied = (p: string) => { try { accessSync(p, 0o2); return false; } catch (e: any) { return e?.code !== "ENOENT"; } }; // W_OK
  // The nearest EXISTING ancestor must be a writable directory: the write creates the missing directories below it (so
  // --config into a new folder still works), and a file in the way is not writable into.
  let dir = dirname(envFile);
  let st = stat(dir);
  while (!st && dir !== dirname(dir)) st = stat((dir = dirname(dir)));
  if (!st?.isDirectory() || denied(dir) || denied(envFile)) throw new Error(`config file is not writable: ${envFile}`);
}

// `eof`: the answer when stdin ends at this prompt; without one, EOF is an error (a required answer is missing).
type Ask = (q: string, eof?: string) => Promise<string>;

async function setup(envFile: string, ask: Ask) {
  out(`Config will be written to ${envFile}\n`);
  // An existing file keeps its other lines verbatim (blank lines, CRLF, a multi-line quoted value); only the wizard's own lines go.
  const old = await Bun.file(envFile).text().catch((e) => { if (e?.code === "ENOENT") return ""; throw e; });
  const before = parseEnv(old);
  const oldTavily = before.TAVILY_API_KEY?.trim() ?? "";
  // --setup on a file that already has a search key: Enter keeps it (no auto-delete); first run may leave it blank.
  const tavilyPrompt = oldTavily
    ? "TAVILY_API_KEY (Tavily Search key — https://app.tavily.com/home; Enter keeps the old key): "
    : "TAVILY_API_KEY (Tavily Search key — create one at https://app.tavily.com/home, paste it here; Enter to skip, web search will be off): ";
  const kept = old.match(/[^\n]*\n|[^\n]+$/g)?.filter((l) => !WIZARD_LINE.test(l)).join("") ?? "";
  if (!sameOthers(before, parseEnv(kept))) throw new Error("the old file has a multi-line value containing a wizard variable name; fix it by hand or delete the file, then run --setup again");
  // Each value is written in the first quote style (plain, ", ', `) that reads back as the same value.
  const quotes = (s: string) => [s, `"${s}"`, `'${s}'`, `\`${s}\``];
  const fits = (v: string) => quotes(v).some((x) => parseEnv(`K=${x}\n`).K === v);
  const check = (ok: boolean, v: string) => (!ok ? "invalid value, try again" : fits(v) ? undefined : "this value cannot be saved correctly in a .env file, change it and try again");
  const field = async (q: string, validate: (v: string) => string | undefined, eof?: string) => {
    for (;;) {
      const v = await ask(q, eof);
      const err = validate(v);
      if (err === undefined) return v;
      out(`  ${err}\n`);
    }
  };
  // The WHOLE file must parse back to the answers and keep the other keys: one line can change how the next is read (an unclosed quote).
  // The model is not a wizard key any more: an old MODEL= line travels in `kept`, byte for byte.
  const render = (url: string, key: string, tavily: string) => {
    for (const a of quotes(url)) for (const b of quotes(key)) for (const d of quotes(tavily)) {
      const text = `OPENAI_BASE_URL=${a}\nOPENAI_API_KEY=${b}\nTAVILY_API_KEY=${d}\n${kept}`;
      const p = parseEnv(text);
      if (p.OPENAI_BASE_URL === url && p.OPENAI_API_KEY === key && p.TAVILY_API_KEY === tavily && sameOthers(before, p)) return text;
    }
  };
  for (;;) {
    const url = await field("OPENAI_BASE_URL (e.g. http://localhost:20128/v1): ", (v) => check(isHttpUrl(v), v));
    const key = await field("OPENAI_API_KEY (leave empty for a local router): ", (v) => check(true, v));
    // Optional, so a piped setup may end before it: EOF here is Enter (keep the old key, or leave it blank).
    const tavily = (await field(tavilyPrompt, (v) => check(true, v || oldTavily), "")) || oldTavily;
    const text = render(url, key, tavily);
    if (text) {
      // Atomic: the complete new file is written beside the old one and renamed over it, so a failed write never leaves an empty config.
      // (A rename replaces a symlinked config with a regular file: accepted, the config is mte's own.)
      const tmp = `${envFile}.tmp`;
      rmSync(tmp, { force: true }); // so the file below is created fresh: the mode applies only on create, and a stale .tmp (or a link) must not be reused
      try {
        await Bun.write(tmp, text, { mode: 0o600 });
        if (process.platform !== "win32") chmodSync(tmp, 0o600); // Bun.write does not reliably apply the mode on create: the key must not be readable by others
        renameSync(tmp, envFile);
      } catch (e) {
        rmSync(tmp, { force: true }); // a failed write or rename must not leave the API key behind in a temp file
        throw e;
      }
      return;
    }
    out("  these values cannot be written together to the .env file (their quotes interfere), start again\n");
  }
}

// The one way a chosen model is written back to the config. Every other line stays byte for byte (a comment, CRLF, a
// multi-line quoted value); only the MODEL= line is replaced, or one is appended. The file is verified with parseEnv
// before the atomic write, so a quoting accident is refused instead of saving a value that reads back differently.
// A write failure is returned as a one-line warning: a read-only config must not end the chat session.
// Ctrl+S and Enter can start two saves while the first is still running. Writes to one config file are chained by its
// resolved path, so they run in call order and the last call is the last write; different files do not block each other.
const saveQueues = new Map<string, Promise<unknown>>();

export async function saveModelToEnv(envFile: string, model: string): Promise<string | undefined> {
  const key = resolve(envFile);
  const prev = saveQueues.get(key);
  const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(() => saveModelToEnvNow(envFile, model));
  saveQueues.set(key, run);
  try {
    return await run;
  } finally {
    if (saveQueues.get(key) === run) saveQueues.delete(key);
  }
}

async function saveModelToEnvNow(envFile: string, model: string): Promise<string | undefined> {
  const fail = (why: string) => `could not save MODEL to ${envFile}: ${why}`;
  if (!model || /[\r\n]/.test(model)) return fail("the model name cannot be written to a .env file");
  const MODEL_LINE = /^\s*(export\s+)?MODEL\s*=/;
  let text: string;
  try {
    text = await Bun.file(envFile).text();
  } catch (e: any) {
    if (e?.code !== "ENOENT") return fail(clean(errText(e)));
    text = "";
  }
  // A read-only file is refused even though rename over it would succeed (the directory is what the kernel checks):
  // the user asked for a read-only config, and the new model must not appear saved when it cannot be edited next time.
  try { accessSync(envFile, 0o2); } catch (e: any) { if (e?.code !== "ENOENT") return fail("the config file is read-only"); }
  // Split without normalising: each line keeps its own ending, so CRLF files stay CRLF.
  const lines: { body: string; eol: string }[] = [];
  for (let i = 0; i < text.length; ) {
    const j = text.indexOf("\n", i);
    if (j < 0) { lines.push({ body: text.slice(i), eol: "" }); break; }
    let body = text.slice(i, j);
    let eol = "\n";
    if (body.endsWith("\r")) { body = body.slice(0, -1); eol = "\r\n"; }
    lines.push({ body, eol });
    i = j + 1;
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const prefixOf = (body: string) => body.match(/^(\s*(?:export\s+)?)MODEL\s*=/)?.[1] ?? "";
  const first = lines.find((l) => MODEL_LINE.test(l.body));
  const prefix = first ? prefixOf(first.body) : "";
  let before: Env;
  try { before = parseEnv(text); } catch (e) { return fail(clean(errText(e))); }
  const others = Object.keys(before).filter((k) => k !== "MODEL");
  // Each value is written in the first quote style (plain, ", ', `) that round-trips through the WHOLE file.
  for (const q of [model, `"${model}"`, `'${model}'`, `\`${model}\``]) {
    const row = { body: `${prefix}MODEL=${q}`, eol };
    const out: { body: string; eol: string }[] = [];
    let placed = false;
    for (const l of lines) {
      if (!MODEL_LINE.test(l.body)) { out.push(l); continue; }
      if (!placed) { out.push({ body: row.body, eol: l.eol || eol }); placed = true; }
    }
    if (!placed) {
      if (out.length) {
        if (!out.at(-1)!.eol) out[out.length - 1] = { ...out.at(-1)!, eol };
        out.push({ body: row.body, eol });
      } else out.push({ body: row.body, eol });
    }
    const next = out.map((l) => l.body + l.eol).join("");
    let parsed: Env;
    try { parsed = parseEnv(next); } catch { continue; }
    if (parsed.MODEL !== model) continue;
    if (others.some((k) => parsed[k] !== before[k])) continue;
    if (Object.keys(parsed).some((k) => k !== "MODEL" && !(k in before))) continue;
    // A unique temp file per write: two saves never share a path, even when a caller bypasses the queue.
    const tmp = `${envFile}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      await Bun.write(tmp, next, { mode: 0o600 });
      if (process.platform !== "win32") chmodSync(tmp, 0o600);
      renameSync(tmp, envFile);
      return undefined;
    } catch (e) {
      try { rmSync(tmp, { force: true }); } catch { /* the original failure is the one to report */ }
      return fail(clean(errText(e)));
    }
  }
  return fail("the model name cannot be quoted safely");
}

// `mte providers <sub> …`: every flag takes one value. The subcommand itself is read from argv before this, so `mte providers`
// with no subcommand is `list`, not an unknown flag.
function parseProviderArgs(argv: string[]) {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        url: { type: "string" },
        key: { type: "string" },
        "auth-header": { type: "string" },
        "auth-scheme": { type: "string" },
        header: { type: "string", multiple: true },
        protocol: { type: "string" },
        "extra-body": { type: "string" },
        format: { type: "string" },
        model: { type: "string" },
        use: { type: "boolean" },
        yes: { type: "boolean", short: "y" },
        help: { type: "boolean", short: "h" },
      },
    });
    return { values, positionals };
  } catch (e) {
    return die(e);
  }
}

const PROVIDERS_USAGE = [
  "usage: mte providers [list | presets | show [name] | use <name>]",
  "       mte providers add [preset-or-name] [--url <url>] [--key <key>] [--auth-header <h>] [--auth-scheme <s>]",
  "                                  [--header <k:v>] [--protocol <chat-completions|responses|anthropic|gemini>]",
  "                                  [--extra-body <json>] [--format <openai|deepseek|openrouter>] [--model <m>] [--use]",
  "       mte providers edit <name> [--url …] [--key …] [--auth-header …] [--auth-scheme …] [--header k:v] [--protocol …] [--extra-body <json>] [--format …] [--model …]",
  "       mte providers remove <name> [--yes]",
].join("\n");

// `--header k:v` pairs, merged left to right; a repeated name (any case) is the last one, exactly as buildAuthHeaders behaves.
function headerFlags(list: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of list ?? []) {
    const i = raw.indexOf(":");
    if (i <= 0) throw new Error(`invalid --header "${raw}" (use name:value)`);
    const name = raw.slice(0, i).trim();
    const value = raw.slice(i + 1).trim();
    if (!name) throw new Error(`invalid --header "${raw}" (the name is empty)`);
    const lower = name.toLowerCase();
    for (const k of Object.keys(out)) if (k.toLowerCase() === lower) delete out[k];
    out[name] = value;
  }
  return out;
}

// The masked, header-free line every mutating CLI command ends with. The key is NEVER printed: maskApiKey shows 4+4 characters.
const profileSaved = (p: ProviderProfile) => `saved provider "${clean(p.name)}" (${clean(hostOf(p.baseUrl))} · key ${maskApiKey(p.apiKey)})`;

// Config belongs to mte: the file comes from `--config <file>` or the mte dir, never from the cwd or the process
// env, because Bun loads a project's .env into process.env and a project must not redirect our config.
export async function resolveConfig(
  flags: { config?: string; setup?: boolean },
  ask: Ask,
  opts?: { nonInteractive?: boolean; onWarning?: (msg: string) => void },
) {
  const envFile = flags.config ?? join(import.meta.dir, "..", ".env");
  const warn = opts?.onWarning ?? ((msg: string) => out(`⚠ ${msg}\n`));
  try {
    // only ENOENT means "no file yet"; EACCES, ENOTDIR, ELOOP... are the real error and go to die() as they are
    const st = await Bun.file(envFile).stat().catch((e) => { if (e?.code === "ENOENT") return undefined; throw e; });
    if (st && !st.isFile()) throw new Error("config path is not a file"); // not even --setup can write there
    // a typo in an explicit --config must not silently start a wizard (or create a file there); the default path may
    if (!st && flags.config !== undefined && !flags.setup) throw new Error("config file not found; use --setup to create it");
    // `--setup` always runs the wizard and writes the .env (architecture §8), whatever the store says: it is the command for
    // "let me type my router and key again", so an active profile must not silently skip it. The wizard writes the .env; the
    // profile store is left alone, and the resolved mode is decided afterwards (`--config` keeps its own priority).
    if (flags.setup) {
      if (st && parseApproval(await ask(`overwrite ${envFile}? [y/N] `)) !== "yes") process.exit(0); // anything but y keeps the file
      ensureWritable(envFile);
      await setup(envFile, ask);
      if (flags.config !== undefined) return { cfg: loadConfig(parseEnv(await Bun.file(envFile).text())), envFile, providers: undefined, mode: "env" as const };
      // No --config with --setup: the .env the user just wrote is the session's router. A saved profile is kept but does not
      // win, or the answers would have no effect. A corrupt store is ONE line, exactly like the normal startup path below, and
      // the session goes on with the empty store it has instead of swallowing the error.
      const ppNow = providersPath();
      let saved: { store: ProvidersStore; exists: boolean; warning?: string } | undefined;
      try {
        saved = await loadProviders(ppNow);
      } catch (e) {
        out(`⚠ ${clean(errText(e))}\n`);
      }
      if (saved?.warning) out(`⚠ ${saved.warning}\n`);
      return {
        cfg: loadConfig(parseEnv(await Bun.file(envFile).text())), envFile,
        providers: { path: ppNow, store: saved?.store ?? emptyStore() }, mode: "env" as const,
      };
    }
    // --config is explicit: the .env keeps its priority, exactly as before, and providers.json is not consulted at all. The file
    // exists here: a missing explicit --config was refused above, and --setup already returned.
    if (flags.config !== undefined) {
      return { cfg: loadConfig(parseEnv(await Bun.file(envFile).text())), envFile, providers: undefined, mode: "env" as const };
    }
    // No --config: an active provider profile drives the session. Its file is mte's own; a missing .env is then not an error (the
    // optional settings fall back to their defaults), but a present one still supplies TAVILY_API_KEY, the timeouts and so on.
    const pp = providersPath();
    // A corrupt store is ONE line, printed here, and the session goes on with the store it has (an empty one): it is never silently
    // replaced, and every mutation re-reads the file (so a broken file can never be written over). Ending the session instead would
    // lock the user out of the very command that shows what is wrong.
    let store: { store: ProvidersStore; exists: boolean; warning?: string };
    try {
      store = await loadProviders(pp);
    } catch (e) {
      warn(clean(errText(e)));
      store = { store: emptyStore(), exists: true };
    }
    // The mode warning belongs to the file, not to the session's router: a store readable by other users is reported whether or not
    // a profile is active, or a saved key would sit unannounced in a world-readable file.
    if (store.warning) warn(store.warning);
    const active = getActiveProvider(store.store);
    if (active) {
      const env = st ? parseEnv(await Bun.file(envFile).text()) : {};
      return { cfg: loadProfileConfig(env, active), envFile, providers: { path: pp, store: store.store }, mode: "profile" as const };
    }
    // The saved profiles travel even with no active one: `/providers list`, a later `use` and the edit/remove paths all start from
    // the store on disk, and replacing it with an empty one would hide every profile the user saved. The session itself is driven
    // by the .env (`mode: "env"`): the store is only there to be listed and switched to later.
    if (st) return { cfg: loadConfig(parseEnv(await Bun.file(envFile).text())), envFile, providers: { path: pp, store: store.store }, mode: "env" as const };
    // Neither an active profile nor a .env: the first-run wizard writes the .env, and a profile added later takes precedence.
    if (opts?.nonInteractive) throw new Error("config file not found; use --setup to create it or configure a provider profile");
    ensureWritable(envFile);
    await setup(envFile, ask);
    return { cfg: loadConfig(parseEnv(await Bun.file(envFile).text())), envFile, providers: { path: pp, store: store.store }, mode: "env" as const };
  } catch (e) {
    if (opts?.nonInteractive) throw new Error(`${errText(e)} (${envFile})`);
    return die(e, ` (${envFile})`);
  }
}

// ---- Provider profiles: the pure CLI side (no terminal), shared by `mte providers` and `settings.provider*` below. ----

// The key and the scheme of a new profile: a preset needs a key (and points at its own router); a bare custom name takes the
// URL from the caller and defaults to `openai`. Returns one line on bad input instead of throwing, so a wizard can re-ask.
function profileFrom(
  o: { name: string; preset?: Preset; baseUrl?: string; apiKey?: string; protocol?: Protocol; format?: Format },
): ProviderProfile | string {
  const preset = o.preset;
  if (!isValidProviderName(o.name)) return `invalid provider name "${o.name}" (lowercase letters, digits, dot, dash, underscore; max 48)`;
  if (preset && o.name !== preset.name) return `preset "${preset.name}" cannot be saved under the name "${o.name}"`;
  const baseUrl = o.baseUrl?.trim() || preset?.baseUrl;
  if (!baseUrl) return "a base URL is required (--url <url>)";
  const apiKey = o.apiKey ?? "";
  if (preset?.requiresKey && !apiKey) return `the ${preset.name} preset needs an API key (--key <key>)`;
  const protocol = o.protocol ?? preset?.protocol;
  const profile: ProviderProfile = {
    name: o.name,
    baseUrl,
    apiKey,
    ...(protocol ? { protocol } : {}),
    // A native preset carries the auth fields its router expects; flags can still override them below.
    ...(preset?.authHeader ? { authHeader: preset.authHeader } : {}),
    ...(preset?.authScheme !== undefined ? { authScheme: preset.authScheme } : {}),
    ...(preset?.headers ? { headers: { ...preset.headers } } : {}),
    reasoningFormat: o.format ?? preset?.reasoningFormat ?? DEFAULT_FORMAT,
  };
  const err = validateProfile(profile);
  return err ?? profile;
}

// `--protocol` is user input: trimmed, case-insensitive, and refused with the profile field's own wording.
function protocolFlag(raw: string | undefined): Protocol | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (!isProtocol(v)) throw new Error(`invalid protocol "${clean(raw)}" (use ${PROTOCOLS.join(", ")})`);
  return v;
}

// A profile with one field changed. An empty value CLEARS an optional field (authHeader, model), which is the only way to get back
// to the default; the API key is only replaced when `apiKey` is given at all, and `authScheme` is stored whenever it is given
// (`""` means a raw key with no `Bearer ` prefix, so it must not be turned back into `undefined`).
function withFields(
  p: ProviderProfile,
  f: {
    baseUrl?: string; apiKey?: string; protocol?: Protocol; authHeader?: string; authScheme?: string;
    headers?: Record<string, string>; extraBody?: Record<string, unknown>; format?: Format; model?: string;
  },
): ProviderProfile | string {
  const next: ProviderProfile = { ...p };
  if (f.baseUrl !== undefined) next.baseUrl = f.baseUrl;
  if (f.apiKey !== undefined) next.apiKey = f.apiKey;
  if (f.protocol !== undefined) next.protocol = f.protocol;
  if (f.authHeader !== undefined) { if (f.authHeader) next.authHeader = f.authHeader; else delete next.authHeader; }
  if (f.authScheme !== undefined) next.authScheme = f.authScheme;
  if (f.headers !== undefined) { if (Object.keys(f.headers).length) next.headers = f.headers; else delete next.headers; }
  // `{}` (or `--extra-body ""`) is the clear; keys whose value is `null` are kept, because they DELETE a default body key.
  if (f.extraBody !== undefined) { if (Object.keys(f.extraBody).length) next.extraBody = f.extraBody; else delete next.extraBody; }
  if (f.format !== undefined) next.reasoningFormat = f.format;
  if (f.model !== undefined) { if (f.model) next.model = f.model; else delete next.model; }
  const err = validateProfile(next);
  return err ?? next;
}

const isHttp = (s: string) => {
  const u = URL.parse(s);
  return u !== null && (u.protocol === "http:" || u.protocol === "https:");
};

async function main() {
  // `mte providers …` is its own command: it manages the store and exits, and never starts a session.
  if (process.argv[2] === "providers") process.exit(await providersCli(process.argv.slice(3)));
  let flags;
  try {
    flags = parseCliFlags();
  } catch (e) {
    console.error(`Error: ${clean(errText(e))}`);
    process.exit(2);
  }
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  const cwd = process.cwd(); // the one working directory: the agent's tools, the write approval and the banner all use it
  const configHome = homedir();
  if (flags.print) {
    let prompt: string;
    try {
      prompt = await resolvePrintPrompt(flags.positionals, process.stdin, Boolean(process.stdin.isTTY));
    } catch (e) {
      console.error(`Error: ${clean(errText(e))}`);
      process.exit(2);
    }
    process.exit(await runPrintMode({ flags, prompt, cwd, home: configHome, resolveConfig }));
  }
  const gitCheck = checkGit(cwd); // runs while config loads; raced against 2 s before the first prompt (a slow git must not hold it up)
  // readline is created only where a line is really read: the wizard, or the line mode. It swallows a half-typed line when it
  // is closed, so in TUI mode it must not exist while the config loads: those bytes belong to the bar (see reader() below).
  let rl: ReturnType<typeof createInterface> | undefined;
  let lines: AsyncIterator<string> | undefined;
  const reader = () => (lines ??= (rl = createInterface({ input: process.stdin }))[Symbol.asyncIterator]());
  let ended = false; // stdin ended at an optional setup prompt: nothing more can be read once the config is written
  const ask: Ask = async (q, eof) => {
    out(q);
    const r = await reader().next();
    if (r.done) {
      if (eof === undefined) throw new Error("stdin closed during setup");
      out("\n"); // the prompt got no line of its own
      ended = true;
      return eof;
    }
    return r.value.trim();
  };

  const { cfg: loaded, envFile, providers, mode: resolvedMode } = await resolveConfig(flags, ask);
  // The mode that decides where `/model` is saved: `profile` writes the profile's own default, `env` writes the .env `MODEL=` line.
  // It is the resolver's answer, not "a store exists", and a live `/providers use` flips it to `profile`.
  let mode: "profile" | "env" = resolvedMode;
  const cfg: Config = loaded; // `/providers` writes the auth fields here; the provider reads it on every request
  // In a terminal, Ctrl+D ends stdin for good: a bar started on it gets no keys and cannot even be quit with Ctrl+C.
  // The config is saved, so stop here; an ended pipe has nothing left to send either.
  if (ended) {
    out(`config saved to ${envFile}; input ended, run mte again to start\n`);
    process.exit(0);
  }

  // Search needs a key, fetch does not: one startup line (the query mode is still in the schema) with the place to create one.
  if (!cfg.tavilyApiKey) out("web search off: TAVILY_API_KEY is not set (URL fetch still works). Create a key at https://app.tavily.com/home to enable web search.\n");

  // The key comes only from the mte config file (plan §8.2): an exported TAVILY_API_KEY is never used as config and must not
  // reach a child command through childEnv(). loadConfig reads the file only, so this delete is the whole env path.
  delete process.env.TAVILY_API_KEY;
  // POSIX: setup writes 0600; an old or hand-made file that group or other can read is only warned about, never silently chmod-ed.
  // A missing `.env` is normal once a provider profile drives the session: there is then no file to check, and no ENOENT crash.
  const envFileStat = await Bun.file(envFile).stat().catch((e) => { if (e?.code === "ENOENT") return undefined; throw e; });
  if (envFileStat && process.platform !== "win32" && (envFileStat.mode & 0o044)) out(`config file is readable by other users; chmod 600 ${envFile}\n`);

  // The keys must not reach commands the model runs: Bun.spawn gets a copy of process.env (childEnv in guard.ts), and a key
  // can sit there under any name (a project .env, an export under another name).
  // shortcut: short placeholder keys (true, ollama) aren't scrubbed, since matching by value would wipe unrelated variables; upgrade if a real short key appears
  for (const key of [cfg.apiKey, cfg.tavilyApiKey]) {
    if (key.length >= 8) for (const [k, v] of Object.entries(process.env)) if (v === key) delete process.env[k];
  }

  const provider = createProvider(cfg); // reads cfg.model on every request, so /model only changes cfg
  let busy = false;
  let crashed = false; // a crash closed the bar: output goes back to the terminal, and no prompt is printed under it
  let term: Term | undefined; // the pinned bar, once the config is read (TTY only)
  let md: ReturnType<typeof createMarkdownStream> | undefined; // the assistant's line-buffered Markdown stream
  let showReasoning = cfg.showReasoning;
  let reasoningStream: ReasoningStream | undefined;
  let batch: ToolRecord[] = []; // completed tools waiting for the next text/approval/end boundary (§7c grouping)
  const color = !process.env.NO_COLOR && Boolean(process.stdout.isTTY); // zero SGR on pipes; NO_COLOR wins everywhere
  // One blank row before a section. In a TTY there is no prompt line to end; in line mode a piped prompt (`› `) may still
  // be open, so that line is ended first and the blank row follows it.
  const lead = () => (term && !crashed ? "\n" : plainCol > 0 ? "\n\n" : "\n");
  const writeStream = (s: string) => {
    if (!s) return;
    if (term && !crashed) term.write(s);
    else out(s);
  };
  const flushReasoning = () => {
    if (!reasoningStream?.active()) return;
    const s = reasoningStream.flush();
    reasoningStream = undefined;
    writeStream(s);
  };
  // The assistant's Markdown renders a whole line at a time; flush it before ANY other output, so a tool row or a prompt can
  // never land in the middle of a model sentence.
  const flushText = () => {
    if (!md) return;
    const s = md.flush();
    md = undefined;
    if (s) out(s);
  };
  const print = (s: string) => {
    flushText();
    flushReasoning();
    if (term && !crashed) term.write(s);
    else out(s);
  };
  const section = (s: string) => {
    flushText();
    flushReasoning();
    print(`${lead()}${s}\n`);
  };
  // Consecutive completed tools are one compact block. It is held until the next text segment, approval, steer, error or the
  // end of the turn, so three tools in a row read as one group instead of three blocks.
  const flushTools = () => {
    if (!batch.length) return;
    flushReasoning();
    const records = batch;
    batch = [];
    section(formatToolGroup(records, cwd, color));
  };
  const startText = () => {
    if (md) return;
    flushReasoning();
    print(`${lead()}${formatAssistantHeader(color)}\n`);
    md = createMarkdownStream({ color, cols: Math.max(1, process.stdout.columns || 80) });
  };
  let last: Promise<void> = Promise.resolve();
  let pending: ((a: Approval) => void) | undefined; // line mode: an approval waiting for the next stdin line
  let askText = ""; // the prompt that approval showed, so an unclear answer asks the same question again
  let askAlways = false; // whether `a` is a valid answer to askText
  // Sessions / context engine. `tracker` and `agent` are assigned after the system prompt is built and the agent exists;
  // the closures below only run from then on.
  let session: SessionStore | undefined;
  let tracker: ContextTracker;
  let agent: Agent;
  let entryId = new WeakMap<Message, string>(); // live message object -> session entry id (for firstKeptEntryId)
  let previousSummary: string | undefined;
  let turn = 0;
  let sessionWarned = false;
  // Step 6a: /plan read-only mode and the live task list bridge (persisted to session JSONL + .live/tasks.json).
  let planMode = false;
  let currentTasks: TaskItem[] = [];
  const taskBridge: TaskBridge = {
    get: () => currentTasks,
    async set(next) {
      currentTasks = next;
      if (session) await session.appendTasks(next).catch(warnSession);
      const root = liveRoot();
      if (root) await writeTasksMirror(root, next);
      try { agent?.emit({ type: "tasks", tasks: next }); } catch {}
    },
  };
  // Step 6b/6c state: live skills registry (frozen system prompt until /clear//resume), plugin tools and MCP manager.
  let skillList: SkillEntry[] = [];
  let skillWarnings: SkillWarning[] = [];
  let pluginState: PluginLoadResult = { tools: [], files: [], warnings: [], skippedProject: false };
  let mcpManager: McpManager | undefined;
  let mcpConfigEnv: Env = {};
  let startupWarnings: string[] = [];
  const refreshLiveSkills = async (): Promise<void> => {
    const r = await discoverSkills(cwd, { home: configHome }).catch(() => ({ skills: [] as SkillEntry[], warnings: [] as SkillWarning[] }));
    skillList = r.skills;
    skillWarnings = r.warnings;
  };
  const activeTools = (): Tool[] => {
    const combined = [...tools, ...pluginState.tools, ...(mcpManager?.tools() ?? [])];
    const seen = new Set<string>();
    const out: Tool[] = [];
    for (const t of combined) {
      if (seen.has(t.name)) continue; // built-ins win; loaders already reject shadows, this is a final guard
      seen.add(t.name);
      out.push(t);
    }
    return out;
  };
  // The turn's checkpoint is captured with the prompt but appended with the turn's first persisted message: a prompt that
  // is aborted or fails before any reply is retracted from the history, and the session must not keep a checkpoint for it.
  let pendingCheckpoint: { turn: number; git?: GitSnapshot } | undefined;
  let persistedThisTurn = false; // whether any message of the current run reached the session
  let retracted = false; // the last prompt persisted nothing, so /undo must not step over an older turn's checkpoint
  let cmdAbort: AbortController | undefined; // explicit /compact, so Ctrl+C can stop it

  const approve = (call: ToolCall, tool: Tool, signal: AbortSignal) =>
    new Promise<Approval>((resolve) => {
      flushText(); // a model sentence ends before the approval details, never after them
      flushReasoning();
      flushTools(); // finished tools are one block above the question
      askAlways = tool.alwaysable !== false;
      askText = formatAsk(call, askAlways, cwd);
      term?.setActivity("Asking");
      // §7c: plain 2-space-indented details in the scroll region (no grey fill), then either the interactive selector in the
      // bar or the line-mode question. The `always` hint is the line-mode wording; the TUI selector names it on choice 3.
      const always = !term && askAlways ? `\n[a]lways = every ${call.function.name} call, for the rest of the session` : "";
      section(`${formatApprovalDetails(call, cwd, color)}${always}`);
      if (term) {
        term.askChoice({ question: askText, tool: call.function.name, alwaysable: askAlways }, signal)
          .then((a) => { term?.setActivity("Thinking"); resolve(a); }, () => resolve("no"));
        return;
      }
      print(`${askText} `); // line mode: the question on its own row, the answer typed after the space
      const onAbort = () => done("no");
      const done = (a: Approval) => {
        signal.removeEventListener("abort", onAbort);
        pending = undefined;
        resolve(a);
      };
      // A submission typed before this question was asked is tagged as text for the agent (Term.submit), so it is never read as
      // the answer here, whatever order the loop's read and this call resume in (docs §7b).
      pending = done;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });

  let retryShown = false; // whether the bar's activity row currently shows a retry wait
  function onEvent(e: AgentEvent) {
    switch (e.type) {
      case "retry": {
        const wait = e.delayMs >= 1000 ? `${(e.delayMs / 1000).toFixed(1)}s` : `${e.delayMs}ms`;
        const msg = `retrying (${e.attempt}/${e.maxRetries}) in ${wait} — ${clean(e.reason)}`;
        retryShown = true;
        term?.setActivity(msg);
        section(theme.dim(msg, color));
        break;
      }
      case "reasoning": {
        if (retryShown) { term?.setActivity("Thinking"); retryShown = false; }
        if (!showReasoning || !e.delta) break;
        flushTools();
        flushText();
        const wasActive = Boolean(reasoningStream?.active());
        const stream = (reasoningStream ??= createReasoningStream({ color }));
        const chunk = stream.push(e.delta);
        if (chunk) {
          if (!wasActive) writeStream(lead());
          writeStream(chunk);
        }
        break;
      }
      case "text": {
        if (retryShown) { term?.setActivity("Thinking"); retryShown = false; }
        if (!e.delta) break; // an empty delta opens nothing
        flushTools(); // the text segment closes a tool group
        flushReasoning();
        startText();
        out(md!.push(e.delta));
        break;
      }
      case "user": // the prompt was typed by the user; a steer or follow-up is acknowledged when it enters the history
        if (e.via !== "prompt") {
          flushText();
          flushReasoning();
          flushTools();
          section(theme.dim(`↳ ${e.via === "steer" ? "steer" : "follow-up"}: ${clean(e.text)}`, color));
        }
        break;
      case "tool_start":
        retryShown = false;
        flushText(); // the label replaces whatever sentence was streaming
        flushReasoning();
        term?.setActivity(formatToolActivity(e.call, cwd));
        break;
      case "tool_end": // held for the group; the next non-tool event flushes it
        flushText();
        flushReasoning();
        batch.push({ call: e.call, result: e.result, error: e.error });
        term?.setActivity("Thinking");
        break;
      case "usage":
        if (e.context) term?.setContext({ used: e.context.used, limit: e.context.limit });
        break;
      case "tasks": {
        currentTasks = e.tasks;
        const counts = { done: e.tasks.filter((t) => t.status === "done").length, total: e.tasks.length };
        term?.setTasks(counts.total > 0 ? counts : undefined);
        break;
      }
      case "subagent_start": {
        flushText();
        flushReasoning();
        flushTools();
        const taskLine = clean(e.task).replace(/\s+/g, " ").trim();
        section(theme.dim(`↳ subagent ${e.profile} (${clean(e.model)}): ${taskLine.length > 120 ? taskLine.slice(0, 119) + "…" : taskLine}`, color));
        break;
      }
      case "subagent_tool": {
        flushText();
        flushReasoning();
        flushTools();
        const mark = e.phase === "start" ? "…" : e.error ? "✗" : "✓";
        print(`  ${theme.dim(mark, color)} ${clean(formatToolActivity(e.call, cwd))}\n`);
        break;
      }
      case "subagent_end": {
        flushText();
        flushReasoning();
        flushTools();
        const end = e.error ? ` — ${clean(e.error)}` : "";
        print(`  ${theme.dim(`↳ subagent ${e.profile} ${e.error ? "failed" : "done"} (${e.turns} turn${e.turns === 1 ? "" : "s"})${end}`, color)}\n`);
        break;
      }
      case "context": {
        flushText();
        flushReasoning();
        flushTools();
        if (e.action === "transcript_sync") {
          section(theme.dim(`context: synced transcript.json (${fmtTokens(e.before)} → ${fmtTokens(e.after)})`, color));
          break;
        }
        if (e.action === "transcript_rollback") {
          section(theme.warn(`⚠ ${clean(e.warning ?? "invalid transcript.json; rolled back to last good state")}`, color));
          break;
        }
        const kind = e.action === "prune" ? "pruned context"
          : e.action === "compact" ? "compacted context"
          : e.action === "overflow_retry" ? "context overflow: compacted and retried"
          : e.action === "reasoning_strip" ? "reasoning data rejected: stripped and retried"
          : "context fallback";
        const chunks = e.chunks && e.chunks > 1 ? ` (${e.chunks} chunks)` : "";
        const warning = e.warning ? ` — ${clean(e.warning)}` : "";
        section(theme.dim(`${kind}: ${e.before} → ${e.after} tokens${chunks}${warning}`, color));
        break;
      }
      case "error": { // one line, no stack; in the TTY it belongs to the scroll area like everything else
        flushText();
        flushReasoning();
        flushTools();
        const msg = theme.error(`Error: ${clean(errText(e.error).replace(/\s+/g, " "))}`, color);
        if (term && !crashed) section(msg);
        else {
          if (plainCol > 0) out("\n");
          console.error(`\n${msg}`);
        }
        break;
      }
      case "end": {
        flushText();
        flushReasoning();
        flushTools();
        retracted = !persistedThisTurn; // nothing of this run reached the session: /undo has no turn of its own to undo
        busy = false;
        retryShown = false;
        term?.setActivity(undefined);
        if (term) {
          term.setBusy(false);
          setMeter();
        }
        // The settled history reaches the live file before the next prompt is offered: a hand edit then starts from the
        // turn's own snapshot instead of racing this write.
        void transcriptOut(agent.messages).then(() => {
          if (!term && !crashed) out("\n› ");
        });
        break;
      }
    }
  }

  const warnSession = (e: unknown) => {
    if (sessionWarned) return;
    sessionWarned = true;
    print(`⚠ session unavailable: ${clean(errText(e))}\n`);
  };
  const setMeter = () => {
    if (!term) return;
    const st = tracker.status(agent.messages, fingerprint());
    term.setContext({ used: st.used, limit: st.limit });
  };

  // ---- Flex context: the limit follows the selected model unless the config or `/context` pins one. ----
  // `manual` and `env` survive `/model` switches; `router` and `default` are the auto mode that follows the model.
  let contextSource: ContextSource = cfg.contextWindowOverride === undefined ? "default" : "env";
  const modelCache = new Map<string, ModelInfo>(); // every id the router listed -> its metadata (the context window lives here)
  let contextGen = 0; // bumped by every explicit context decision: a background /models applies only at its own gen
  let routerGen = 0; // bumped by a provider switch: an answer from the previous router is discarded whole (cache included)
  const bg = new AbortController(); // background /models calls; shutdown aborts them so a hanging list cannot delay the exit
  const autoMode = () => contextSource === "default" || contextSource === "router";
  // The one place a limit takes effect: cfg (prune/compact thresholds), the tracker (the percentage) and the status row.
  const applyContext = (limit: number, source: ContextSource) => {
    cfg.contextWindow = limit;
    contextSource = source;
    tracker.setLimit(limit);
    setMeter();
  };
  // Auto mode for one model: the router's value when the cache has it, the default when the router omitted it.
  const autoContextFor = (model: string): { limit: number; source: "router" | "default" } => {
    const w = findCachedModel(modelCache, model)?.contextWindow;
    return w === undefined ? { limit: DEFAULT_CONTEXT_WINDOW, source: "default" } : { limit: w, source: "router" };
  };
  const resolveModelContext = () => {
    if (!autoMode()) return; // an explicit override: /model must not touch it
    const next = autoContextFor(cfg.model);
    applyContext(next.limit, next.source);
  };
  // One shared rule for both list lookups: a 401/403 means this router's key or auth header is wrong, and silence there would
  // look like a router that simply lists no metadata. Only the status code travels — never the key, never the response body —
  // and only while the answer still belongs to the live router. Every other failure (404/405/500, network, invalid JSON,
  // timeout, abort) stays silent, exactly as before, and the 128k default remains the honest ceiling.
  const warnIfModelListRefused = (e: unknown, router: number) => {
    const status = /^HTTP (401|403)\b/.exec(errText(e))?.[1];
    if (status && router === routerGen) print(`⚠ model list refused (HTTP ${status}): check this provider's key and auth header\n`);
  };
  // A list lookup: it fills the cache, and applies the router's limit only while it is still the newest decision, the user is
  // still on the model it started for, and nothing pinned the limit meanwhile. Both guards are snapshotted at call time, after
  // the caller's own bump, so a switch's own lookup is never fenced out: the gen keeps an older answer from applying, and the
  // router gen keeps an answer from the PREVIOUS router out of the cache too (a profile may name the same model id, so the model
  // id alone cannot tell the two routers apart). A refused key is reported; every other failure stays silent.
  const loadContextInBackground = (startModel: string) => {
    const gen = contextGen;
    const router = routerGen;
    void listModels(cfg, bg.signal, cfg.protocol ?? DEFAULT_PROTOCOL)
      .then((models) => {
        if (router !== routerGen) return; // the router changed: none of this belongs to the live session
        modelCache.clear();
        for (const m of models) modelCache.set(m.id, m);
        if (gen !== contextGen || !autoMode() || cfg.model !== startModel) return;
        const next = autoContextFor(cfg.model);
        applyContext(next.limit, next.source);
      })
      .catch((e) => warnIfModelListRefused(e, router));
  };
  // The switch's own list lookup: AWAITED, so the switch line that follows can print the new router's window instead of the
  // cleared default. Same guards as the background path — the cache is only filled for the router that is still live, and the
  // limit only applies while the user is still on the model the lookup started for — plus a bound: a router that never answers
  // may not hold the switch line. Like `/model`'s list, it is cancellable: cmdAbort, busy and the bar's spinner follow
  // `loadModels`, so Ctrl+C (SIGINT, or the bar's onCtrlC) cancels the fetch alone instead of reaching shutdown. A refusal
  // (401/403) is reported through the shared helper; a cancellation, the 5s bound and every other failure stay silent, and the
  // 128k default remains the honest ceiling.
  const loadContextForSwitch = async (startModel: string) => {
    const gen = contextGen;
    const router = routerGen;
    const ctl = new AbortController();
    cmdAbort = ctl;
    busy = true;
    term?.setBusy(true);
    term?.setActivity("Loading models");
    const timer = setTimeout(() => ctl.abort(), 5_000);
    try {
      const models = await listModels(cfg, AbortSignal.any([bg.signal, ctl.signal]), cfg.protocol ?? DEFAULT_PROTOCOL);
      if (router !== routerGen) return; // a later switch owns the cache and the limit
      modelCache.clear();
      for (const m of models) modelCache.set(m.id, m);
      if (gen !== contextGen || !autoMode() || cfg.model !== startModel) return;
      resolveModelContext(); // the cache is warm now: cfg, the tracker and the bar take the router's own limit
    } catch (e) {
      if (!ctl.signal.aborted) warnIfModelListRefused(e, router);
    } finally {
      clearTimeout(timer);
      cmdAbort = undefined;
      busy = false;
      term?.setActivity(undefined);
      term?.setBusy(false);
    }
  };
  // The router's list with the TUI spinner and Ctrl+C, exactly as /model has always done it: the one loading path.
  const loadModels = async (): Promise<ModelInfo[] | undefined> => {
    const ctl = new AbortController();
    cmdAbort = ctl;
    const spinner = Boolean(term);
    if (spinner) {
      busy = true;
      term!.setBusy(true);
      term!.setActivity("Loading models");
    }
    try {
      return await listModels(cfg, ctl.signal, cfg.protocol ?? DEFAULT_PROTOCOL);
    } catch (e) {
      if (ctl.signal.aborted) print("model list cancelled\n");
      else print(`model list failed: ${clean(errText(e))}${cfg.model ? ` (current: ${clean(cfg.model)})` : ""}\n`);
      return undefined;
    } finally {
      cmdAbort = undefined;
      if (spinner) {
        busy = false;
        term!.setActivity(undefined);
        term!.setBusy(false);
      }
    }
  };
  // After a reload (resume/undo/clear): re-map message objects to session entries so the next compaction can name the
  // first kept entry, and let the tracker start again from a fresh estimate.
  const seat = (ctx: { latestSummary?: string }) => {
    entryId = new WeakMap();
    if (session) for (const e of session.entries()) if (e.type === "message") entryId.set(e.message, e.id);
    previousSummary = ctx.latestSummary;
    tracker.reset();
    setMeter();
  };
  const startSession = async (): Promise<SessionStore | undefined> => {
    try {
      const snap = await captureGitSnapshot(cwd).catch(() => undefined);
      const s = await createSession({
        cwd,
        model: cfg.model,
        ...(snap && { git: { head: snap.head, ...(snap.branch && { branch: snap.branch }) } }),
      });
      entryId = new WeakMap();
      for (const e of s.entries()) if (e.type === "message") entryId.set(e.message, e.id);
      return s;
    } catch (e) {
      warnSession(e);
      return undefined;
    }
  };
  const checkpoint = async () => {
    // The git state is captured now (it describes the tree this turn starts from); the checkpoint entry is appended by
    // the first persisted message, so a run that persists nothing leaves no orphan checkpoint for /undo to trip over.
    persistedThisTurn = false;
    pendingCheckpoint = undefined;
    if (!session) return;
    turn++;
    const snap = await captureGitSnapshot(cwd).catch(() => undefined);
    pendingCheckpoint = { turn, ...(snap && { git: snap }) };
  };
  const refuseBusy = (cmd: string) => print(`cannot run /${cmd} while a turn is in progress (press Ctrl+C to stop first)\n`);
  const gitLabel = (g: { head: string; branch?: string }) => `${g.branch ?? "detached"}@${g.head ? g.head.slice(0, 7) : "unborn"}`;
  const NO_MODEL = "No model selected. Run /model to choose one, or /model <name> to set manually.";

  // ---- Provider profiles, live (`/providers`). The store is re-read before every change so a hand edit or a second mte
  // window is never overwritten with a stale copy; `activeProvider` is the profile driving this session, set only when the
  // resolver says a profile drives it (`mode: "profile"`). A `--setup` or `.env` session must not inherit the saved active row:
  // its banner, `/providers remove` and `/providers edit` would all claim the .env the user just wrote is not the live router. ----
  const storePath = providers?.path ?? providersPath();
  let store: ProvidersStore = providers?.store ?? emptyStore();
  let activeProvider: ProviderProfile | undefined = resolvedMode === "profile" ? getActiveProvider(store) : undefined;
  // `--config` is explicit: that .env is the router, and providers.json must not drive the session (plan §3.4). The store is still
  // listed and edited from `/providers` (so a profile can be prepared before a later run without the flag), but a switch only
  // records the saved active row and prints that it will apply next time: rewriting the live cfg here would silently replace the
  // router the user named on the command line.
  const configOnly = Boolean(flags.config !== undefined);
  const providerFileReal = () => realOrResolve(storePath);
  const scrubEnv = (key: string) => {
    if (key.length < 8) return; // a short placeholder (true, ollama) would wipe unrelated variables
    for (const [k, v] of Object.entries(process.env)) if (v === key) delete process.env[k];
  };
  const reloadStore = async (): Promise<ProvidersStore> => {
    const loaded = await loadProviders(storePath);
    store = loaded.store;
    return store;
  };
  const saveStore = async (next: ProvidersStore) => {
    store = next;
    await saveProviders(storePath, next);
  };
  // A one-line warning instead of a thrown error: a profile that cannot be written must not end the chat session.
  const warnSave = (e: unknown) => `⚠ could not save ${storePath}: ${clean(errText(e))}`;
  const findProvider = (s: ProvidersStore, name: string) => {
    const p = s.providers.find((x) => x.name === name);
    if (!p) throw new Error(`no provider "${clean(name)}" (see /providers list)`);
    return p;
  };

  // Persist a chosen model: in .env-only mode the MODEL line of the file, in provider mode the profile's own default.
  // The mode is decided by `mode` (the resolver's answer), not by `activeProvider`: a session that removed its active profile
  // keeps serving it, and must keep saving into the store rather than write a MODEL line into a `.env` that still has no router
  // (a MODEL-only `.env` would then fail the next startup with `OPENAI_BASE_URL is not set`).
  const saveModel = async (model: string): Promise<string | undefined> => {
    if (mode === "env") return saveModelToEnv(envFile, model);
    const name = activeProvider?.name;
    if (!name) return `no active provider; use /providers use <name> first`;
    try {
      const next = setProviderModel(await reloadStore(), name, model);
      await saveStore(next);
      activeProvider = getActiveProvider(next);
      return undefined;
    } catch (e) {
      return `could not save model to ${storePath}: ${clean(errText(e))}`;
    }
  };
  const savedModel = async (): Promise<string> => {
    if (mode === "profile") return activeProvider?.model ?? ""; // an unset default is "", never a stale `.env` MODEL
    try { return parseEnv(await Bun.file(envFile).text()).MODEL?.trim() ?? ""; } catch { return cfg.model; }
  };

  // The one live switch: cfg is mutated in place (the provider reads it on every request), the profile is activated on disk, the
  // model cache and the background generation are cleared, the new key is scrubbed, and the history is left alone.
  const applyProviderSwitch = async (profile: ProviderProfile) => {
    if (configOnly) {
      // Explicit --config: save the choice, but keep this session on the .env the user named. Saying so is the point: a silent
      // no-op would look like a switch that failed.
      try {
        await saveStore(setActiveProvider(await reloadStore(), profile.name));
      } catch (e) {
        print(`${warnSave(e)}\n`);
      }
      print(`saved provider "${clean(profile.name)}" as active; this session keeps --config ${clean(envFile)} (start mte without --config to use it)\n`);
      return;
    }
    cfg.baseUrl = profile.baseUrl;
    cfg.apiKey = profile.apiKey;
    cfg.protocol = protocolOf(profile);
    if (profile.authHeader) cfg.authHeader = profile.authHeader; else delete cfg.authHeader;
    if (profile.authScheme !== undefined) cfg.authScheme = profile.authScheme; else delete cfg.authScheme;
    if (profile.headers && Object.keys(profile.headers).length) cfg.extraHeaders = { ...profile.headers }; else delete cfg.extraHeaders;
    if (profile.extraBody && Object.keys(profile.extraBody).length) cfg.extraBody = { ...profile.extraBody }; else delete cfg.extraBody;
    cfg.reasoningFormat = profile.reasoningFormat;
    activeProvider = profile;
    mode = "profile"; // from now on `/model` saves into the profile, even in a session that started from the .env
    // The session's model belongs to the profile that supplied it: a profile default moves the session to it, and a profile
    // without one asks for a model again instead of sending the previous router's id to a router that never heard of it.
    cfg.model = profile.model?.trim() ?? "";
    term?.setModel(cfg.model);
    modelCache.clear(); // nothing from the old router may answer for this one (the same id means a different window)
    routerGen++; // ...and an answer already in flight is discarded whole, not just kept from applying
    contextGen++; // a background /models from the OLD router must never land on the new one
    scrubEnv(profile.apiKey);
    try {
      await saveStore(setActiveProvider(await reloadStore(), profile.name));
    } catch (e) {
      print(`${warnSave(e)}\n`);
    }
    // The old router's limit is gone with its cache: in auto mode the 128k default applies until the new router answers, and in
    // `env`/`manual` mode the pinned limit must stay untouched (resolveModelContext returns at once there). This runs BEFORE the
    // no-model branch: a profile without a model must not leave the previous router's limit on the status row.
    resolveModelContext();
    const head = `provider: ${clean(profile.name)} (${clean(hostOf(profile.baseUrl))})`;
    if (!cfg.model) {
      print(`${head}\n`);
      if (term) await chooseModel();
      else print(`${NO_MODEL}\n`);
      return;
    }
    // `/models` is only asked for in auto mode: a pinned limit never needed it, and a router that cannot list its models must not
    // be poked. A model-less profile has nothing to look up (the default is the honest limit until /model picks one). The lookup
    // is awaited so the line below and the status bar already carry the new router's own window; a router that cannot answer
    // leaves the default in place (and a 401/403 says the key or header is wrong instead of staying silent).
    if (autoMode()) await loadContextForSwitch(cfg.model);
    print(`${head} · model: ${clean(cfg.model)} (context: ${fmtTokens(cfg.contextWindow)} ${contextSource})\n`);
  };

  // The TUI add/edit form: `term.pick` for the fixed choices and `term.prompt` for the free text (masked for the key). Returns the
  // profile to save, or undefined when the user cancelled any step. Validation failures are shown and the step is asked again.
  const promptProfile = async (base: ProviderProfile, mode: "add" | "edit"): Promise<ProviderProfile | undefined> => {
    if (!term) return undefined;
    const draft: ProviderProfile = { ...base };
    const ask = async (req: PromptRequest, check: (v: string) => string | undefined): Promise<string | undefined> => {
      const v = await term!.prompt(req);
      if (v === undefined) return undefined;
      const err = check(v);
      if (err) { print(`${err}\n`); return undefined; }
      return v;
    };
    const url = await ask(
      { title: `Base URL (${base.name})`, initial: draft.baseUrl, placeholder: "https://api.example.com/v1" },
      (v) => (isHttp(v) ? undefined : `invalid URL "${clean(v)}" (must be an http:// or https:// URL)`),
    );
    if (url === undefined) return undefined;
    draft.baseUrl = url.trim();
    const key = await term.prompt({
      title: mode === "edit" && draft.apiKey ? `API key (${maskApiKey(draft.apiKey)}; Enter keeps it)` : "API key (Enter for none)",
      mask: true,
      placeholder: "paste the key",
    });
    if (key === undefined) return undefined;
    // A pasted key often carries the space or newline that came with the copy: trim it at the input boundary. The store keeps a
    // key opaque (loadProfileConfig and validateProfile never touch it), so this is the only place a stray blank is removed.
    if (key.trim() || mode === "add") draft.apiKey = key.trim();
    const header = await term.prompt({ title: "Auth header (Enter for Authorization)", initial: draft.authHeader ?? "", placeholder: "Authorization" });
    if (header === undefined) return undefined;
    if (header.trim() && header.trim().toLowerCase() !== "authorization") draft.authHeader = header.trim(); else delete draft.authHeader;
    // An empty Enter KEEPS the saved scheme, and that includes an explicit `""` (a raw key): the field cannot show the
    // difference between unset and `""`, so it must not turn one into the other. `default` clears it back to unset, and `none`
    // stores `""` (a raw key, which is what §3.1 means by a real value).
    const scheme = await term.prompt({
      title: `Auth scheme (Enter keeps ${draft.authScheme === undefined ? "unset" : draft.authScheme === "" ? "none (raw key)" : draft.authScheme}; "none" = raw key, "default" = unset)`,
      initial: draft.authScheme === undefined ? "" : draft.authScheme === "" ? "none" : draft.authScheme,
      // The placeholder is the effective default when the scheme is unset: `Bearer` for the default Authorization header, and
      // no prefix at all for any other header (effectiveScheme's rule), so it must follow the saved header, not the scheme.
      placeholder: draft.authHeader ? "(none)" : "Bearer",
    });
    if (scheme === undefined) return undefined;
    const sw = scheme.trim();
    if (!sw) { /* Enter: keep the saved value exactly */ }
    else if (sw.toLowerCase() === "default") delete draft.authScheme;
    else if (sw.toLowerCase() === "none") draft.authScheme = "";
    else draft.authScheme = sw;
    const protocol = await term.pick({
      title: "Protocol",
      items: PROTOCOLS.map((p) => ({ value: p, label: p })),
      selected: Math.max(0, PROTOCOLS.indexOf(protocolOf(draft))),
    });
    if (!protocol || !isProtocol(protocol)) return undefined;
    draft.protocol = protocol;
    // The reasoning format shapes chat-completions only: a native protocol owns its thinking fields, so the step is hidden.
    if (draft.protocol === DEFAULT_PROTOCOL) {
      const fmt = await term.pick({
        title: "Reasoning format",
        items: FORMATS.map((f) => ({ value: f, label: f })),
        selected: Math.max(0, FORMATS.indexOf(draft.reasoningFormat)),
      });
      if (!fmt || !isFormat(fmt)) return undefined;
      draft.reasoningFormat = fmt;
    }
    const model = await term.prompt({ title: "Default model (Enter for none)", initial: draft.model ?? "", placeholder: "e.g. gpt-4o-mini" });
    if (model === undefined) return undefined;
    if (model.trim()) draft.model = model.trim(); else delete draft.model;
    // Optional JSON object. On edit, Enter keeps the saved keys and `{}`/`clear` removes them; on add, Enter skips. A bad value
    // re-asks with the one-line error (names only: the error never carries the JSON text back).
    for (;;) {
      const raw = await term.prompt({
        title: mode === "edit" ? "Extra body JSON (Enter keeps current; {} clears)" : "Extra body JSON (optional; Enter skips)",
        initial: "",
        placeholder: '{"top_p":0.9}',
      });
      if (raw === undefined) return undefined;
      const text = raw.trim();
      if (!text) break;
      if (text === "{}" || text.toLowerCase() === "clear") { delete draft.extraBody; break; }
      try {
        // A TUI answer is not a .env value: the JSON hint must not tell the user to quote it (a typed quote is part of the value).
        const parsed = parseExtraBody(text, "extraBody", EXTRA_BODY_JSON_HINT, draft.protocol);
        if (Object.keys(parsed).length) draft.extraBody = parsed; else delete draft.extraBody;
        break;
      } catch (e) {
        print(`${clean(errText(e))}\n`);
      }
    }
    const err = validateProfile(draft);
    if (err) { print(`${clean(err)}\n`); return undefined; }
    return draft;
  };

  // `/providers add [preset-or-name]`: a preset fills the URL and the format, a custom name needs a URL.
  const addProvider = async (arg: string) => {
    const preset = presetByName(arg);
    const name = preset?.name ?? arg;
    if (name && !isValidProviderName(name)) { print(`invalid provider name "${clean(name)}" (lowercase letters, digits, dot, dash, underscore; max 48)\n`); return; }
    if (!name) {
      if (!term) { print("usage: /providers add <preset-or-name>\n"); return; }
      const picked = await term.pick({
        title: "Add provider",
        items: [
          ...PROVIDER_PRESETS.map((p) => ({ value: p.name, label: `${p.name}${p.requiresKey ? "" : " (no key)"} · ${p.baseUrl}` })),
          { value: "custom", label: "custom ..." },
        ],
        selected: 0,
        searchable: true,
      });
      if (!picked) return;
      if (picked !== "custom") { await addProvider(picked); return; }
      const custom = await term.prompt({ title: "Provider name", placeholder: "my-router" });
      if (custom === undefined) return;
      await addProvider(custom.trim());
      return;
    }
    const base: ProviderProfile = {
      name,
      baseUrl: preset?.baseUrl ?? "",
      apiKey: "",
      ...(preset?.protocol ? { protocol: preset.protocol } : {}),
      ...(preset?.authHeader ? { authHeader: preset.authHeader } : {}),
      ...(preset?.authScheme !== undefined ? { authScheme: preset.authScheme } : {}),
      ...(preset?.headers ? { headers: { ...preset.headers } } : {}),
      reasoningFormat: preset?.reasoningFormat ?? DEFAULT_FORMAT,
    };
    if (!term) {
      print(`add ${name}: the URL is required (set it in the TUI, or use the CLI: mte providers add ${name} --url <url> --key <key>)\n`);
      return;
    }
    const profile = await promptProfile(base, "add");
    if (!profile) return;
    if (preset?.requiresKey && !profile.apiKey) { print(`the ${preset.name} preset needs an API key\n`); return; }
    // The FIRST profile is activated automatically, the way the CLI does it: a store with rows and `active: null` keeps the user's
    // choice not to have one (the .env still drives the session), and `/providers use` activates it when they want it. "First" is
    // read from the store that is actually written (`reloadStore`, not the copy this session started with): another window, or a
    // `--config` session (whose in-memory store is empty on purpose), must not activate a profile against the file on disk.
    let next: ProvidersStore;
    let first: boolean;
    try {
      const onDisk = await reloadStore();
      first = onDisk.providers.length === 0;
      next = upsertProvider(onDisk, profile, first);
      await saveStore(next);
    } catch (e) {
      print(`${warnSave(e)}\n`);
      return;
    }
    print(`${profileSaved(profile)}\n`);
    // `--config` keeps its .env live, so a first profile must not switch the session: the row is saved and that is all (a second
    // save of the same row would only reload the file). Otherwise the new profile drives the session from here.
    if (first && configOnly) print(`saved provider "${clean(profile.name)}" as active; this session keeps --config ${clean(envFile)} (start mte without --config to use it)\n`);
    else if (first) await applyProviderSwitch(profile);
  };

  // `/providers edit [name]`: the TUI form starts from the saved profile; in line mode a flag-less edit has nothing to ask.
  const editProvider = async (arg: string) => {
    let s: ProvidersStore;
    try {
      s = await reloadStore();
    } catch (e) {
      print(`${clean(errText(e))}\n`);
      return;
    }
    let name = arg || s.active || "";
    if (!name && term) {
      const picked = await term.pick({ title: "Edit provider", items: s.providers.map((p) => ({ value: p.name, label: p.name })), selected: 0 });
      if (!picked) return;
      name = picked;
    }
    if (!name) { print("usage: /providers edit <name>\n"); return; }
    let base: ProviderProfile;
    try {
      base = findProvider(s, name);
    } catch (e) {
      print(`${clean(errText(e))}\n`);
      return;
    }
    if (!term) { print(`edit ${clean(name)}: use the TUI form or the CLI (mte providers edit ${clean(name)} --url <url> …)\n`); return; }
    const profile = await promptProfile(base, "edit");
    if (!profile) return;
    try {
      await saveStore(upsertProvider(await reloadStore(), profile));
    } catch (e) {
      print(`${warnSave(e)}\n`);
      return;
    }
    print(`${profileSaved(profile)}\n`);
    // Only the profile that is actually driving the session is switched in. In `env` mode (a `--setup` or `.env` session) the
    // saved active row is not live, and re-applying it would silently replace the .env router the user is running.
    if (mode === "profile" && activeProvider?.name === profile.name) await applyProviderSwitch(profile);
  };

  // `/providers remove [name]`: always confirmed (the key is deleted with the profile); the running session keeps serving the
  // profile it removed until the next switch. The TUI confirms with a picker that defaults to "No, keep it"; line mode asks the
  // same `[y/N]` question the CLI asks, so a key is never deleted by a command alone. With no name the TUI opens a picker over the
  // saved profiles; line mode can only print the usage line (there is nothing to pick).
  const removeProviderCmd = async (arg: string) => {
    if (!arg && !term) { print("usage: /providers remove <name>\n"); return; }
    let s: ProvidersStore;
    try {
      s = await reloadStore();
    } catch (e) {
      print(`${clean(errText(e))}\n`);
      return;
    }
    if (!s.providers.length && !arg) { print("no saved providers\n"); return; }
    let name = arg;
    if (!s.providers.some((p) => p.name === name) && term) {
      const picked = await term.pick({ title: "Remove provider", items: s.providers.map((p) => ({ value: p.name, label: p.name })), selected: 0 });
      if (!picked) return;
      name = picked;
    }
    let victim: ProviderProfile;
    try {
      victim = findProvider(s, name);
    } catch (e) {
      print(`${clean(errText(e))}\n`);
      return;
    }
    if (term) {
      const ok = await term.pick({
        title: `Remove provider ${clean(victim.name)}?`,
        items: [{ value: "no", label: "No, keep it" }, { value: "yes", label: "Yes, remove it and its key" }],
        selected: 0,
      });
      if (ok !== "yes") { print("cancelled\n"); return; }
    } else {
      // Line mode has no picker: the same `[y/N]` question the CLI asks, answered on the next line. Anything but yes keeps it.
      const answer = await askLine(`remove provider "${clean(victim.name)}" (${clean(hostOf(victim.baseUrl))}) and its key? [y/N] `);
      if (answer === undefined) { print("cancelled\n"); return; }
      if (parseApproval(answer) !== "yes") { print("cancelled\n"); return; }
    }
    try {
      await saveStore(removeProvider(await reloadStore(), victim.name));
    } catch (e) {
      print(`${warnSave(e)}\n`);
      return;
    }
    if (activeProvider?.name === victim.name) {
      // Keep serving: the live cfg stays as it is, and the profile keeps driving the session (only its saved row is gone).
      // `activeProvider` is NOT cleared: the session's mode is still "profile", so a later `/model` saves to the profile (and says
      // it cannot, now that the row is gone) instead of writing a MODEL line into a `.env` that may not even exist.
      print(`removed ${clean(victim.name)} (the running session keeps using it until you switch)\n`);
      return;
    }
    print(`removed ${clean(victim.name)}\n`);
  };

  const providerUser = async (name: string) => {
    try {
      const saved = findProvider(await reloadStore(), name);
      await applyProviderSwitch(saved);
    } catch (e) {
      print(`${clean(errText(e))}\n`);
    }
  };

  // `/providers` with no argument: the interactive menu (TUI) or the same list line mode prints.
  const providerMenu = async () => {
    let s: ProvidersStore;
    try {
      s = await reloadStore();
    } catch (e) {
      print(`${clean(errText(e))}\n`);
      return;
    }
    if (!term) {
      print(`${formatProviderList(s, cfg.baseUrl, color)}\n`);
      return;
    }
    const items = [
      ...s.providers.map((p) => ({
        value: `use:${p.name}`,
        label: `${clean(p.name)}${p.name === s.active ? " (active)" : ""} · ${clean(hostOf(p.baseUrl))}${p.model ? ` · ${clean(p.model)}` : ""}`,
      })),
      { value: "add", label: "+ Add provider..." },
      { value: "edit", label: "✎ Edit provider..." },
      { value: "remove", label: "✕ Remove provider..." },
    ];
    const picked = await term.pick({ title: "Providers", items, selected: Math.max(0, s.providers.findIndex((p) => p.name === s.active)), hint: "↑/↓ move · Enter select · Esc cancel" });
    if (!picked) return;
    if (picked === "add") { await addProvider(""); return; }
    if (picked === "edit") { await editProvider(""); return; }
    if (picked === "remove") { await removeProviderCmd(""); return; }
    await providerUser(picked.slice("use:".length));
  };

  const providerCommand = async (args: string) => {
    const [sub = "", ...rest] = args.split(/\s+/).filter(Boolean);
    const arg = rest.join(" ");
    switch (sub) {
      case "":
        await providerMenu();
        return;
      case "list": {
        try {
          print(`${formatProviderList(await reloadStore(), cfg.baseUrl, color)}\n`);
        } catch (e) {
          print(`${clean(errText(e))}\n`);
        }
        return;
      }
      case "presets":
        print(`${formatPresetList(color)}\n`);
        return;
      case "show": {
        let s: ProvidersStore;
        try {
          s = await reloadStore();
          const name = arg || s.active || "";
          if (!name) { print(s.providers.length ? "usage: /providers show <name>\n" : "no saved providers\n"); return; }
          print(`${formatProviderDetail(findProvider(s, name), color)}\n`);
        } catch (e) {
          print(`${clean(errText(e))}\n`);
        }
        return;
      }
      case "use":
        if (!arg) { print("usage: /providers use <name>\n"); return; }
        await providerUser(arg);
        return;
      case "add":
        await addProvider(arg);
        return;
      case "edit":
        await editProvider(arg);
        return;
      case "remove":
        await removeProviderCmd(arg);
        return;
      default:
        print(`unknown /providers subcommand "${clean(sub)}" (use list, presets, show, use, add, edit or remove)\n`);
    }
  };

  // /model with no argument: load every model the router lists and let the user choose. In line mode the same list is
  // printed with the manual command. `startup` only changes what happens when the picker closes without a model: the
  // session then says why, and stays usable for /model <name>.
  const chooseModel = async (startup = false) => {
    if (busy) {
      refuseBusy("model");
      return;
    }
    // The list may be large (hundreds of models) or paginated: Ctrl+C cancels it, like /compact.
    const models = await loadModels();
    if (!models) {
      print("use /model <name> to set one manually\n");
      return;
    }
    modelCache.clear();
    for (const m of models) modelCache.set(m.id, m); // the context badge and the /model resolution read this cache
    if (!models.length) {
      print("model list is empty\nuse /model <name> to set one manually\n");
      return;
    }
    if (!term) {
      print(`model: ${cfg.model ? clean(cfg.model) : "(none)"}\n`);
      print(`${models.map((m, i) => `${i + 1}. ${clean(m.id).replace(/\s+/g, " ").trim()}${m.contextWindow !== undefined ? ` (${fmtTokens(m.contextWindow)})` : ""}`).join("\n")}\nuse /model <name> to select\n`);
      return;
    }
    // The default is the MODEL line in the config, not the session's current model: Ctrl+S can save one without selecting it.
    let saved = cfg.model;
    saved = await savedModel();
    const picked = await term.pick({
      title: "Select model",
      items: models.map((m) => ({ value: m.id, label: `${clean(m.id)}${m.contextWindow !== undefined ? ` (${fmtTokens(m.contextWindow)})` : ""}` })),
      selected: Math.max(0, models.findIndex((m) => m.id === cfg.model)),
      searchable: true,
      saved,
      hint: "↑/↓ move · Enter select · Ctrl+S save default · Esc cancel",
      onSave: async (v: string) => {
        const warning = await saveModel(v);
        if (warning) throw new Error(warning); // the picker keeps the old (default) label and shows the warning
        return "saved as default";
      },
    });
    if (!picked) {
      if (startup && !cfg.model) print(`${NO_MODEL}\n`);
      return;
    }
    cfg.model = picked;
    term.setModel(picked);
    contextGen++; // an explicit model choice: an older background lookup must not land on it
    resolveModelContext(); // the list is in the cache, so the router's limit is applied right away
    const warning = await saveModel(picked);
    print(`model: ${clean(picked)} (context: ${fmtTokens(cfg.contextWindow)} ${contextSource})\n`);
    if (warning) print(`⚠ ${clean(warning)}\n`);
  };

  // The first kept message is normally the exact object the session stored. After a resume, the message that opens a
  // previous summary is a NEW object (summary merged into the user turn); match the kept text back to its entry so a
  // second compaction still names firstKeptEntryId.
  const entryIdFor = (m: Message): string | null => {
    const direct = entryId.get(m);
    if (direct) return direct;
    if (!session || m.role !== "user") return null;
    for (const e of session.activeLineage()) {
      if (e.type === "message" && e.message.role === "user" && m.content.endsWith(e.message.content)) return e.id;
    }
    return null;
  };

  // ---- Context resilience (plan-context-resilience): the session cap, the usage fingerprint, and the `.live/` artifacts. ----
  // `/context cap <value|off|auto>`: `undefined` is the default rule (200k above a 250k window, none below), `null` is off,
  // a positive integer is the session's own cap. It never touches `.env`, exactly like the limit itself.
  let softCap: number | null | undefined;
  // What `/context cap` reports: `off` when no cap applies (either because the user turned it off, or because the window is
  // small enough for the default rule not to cap it).
  const capLabel = (): string => {
    if (softCap === null) return "off";
    if (typeof softCap === "number") return `${fmtTokens(softCap)} (manual)`;
    return cfg.contextWindow > SOFT_CAP_MIN_WINDOW ? `${fmtTokens(DEFAULT_SOFT_CAP)} (default)` : "off";
  };
  // The same thing as a field of the `/context` line, which only names an ACTIVE cap (plan: "the active softCap, if any").
  const capSuffix = (): string => {
    if (softCap === null) return " · cap: off";
    if (typeof softCap === "number") return ` · cap: ${fmtTokens(softCap)} (manual)`;
    return cfg.contextWindow > SOFT_CAP_MIN_WINDOW ? ` · cap: ${fmtTokens(DEFAULT_SOFT_CAP)} (default)` : "";
  };
  const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
  // What a usage record is only valid under: the model, the system prompt and the tool schemas. A /model or /providers switch,
  // a rebuilt system prompt or a different tool set invalidates the router's count and the tracker falls back to its estimate.
  let toolsHash = "";
  let systemHash = "";
  const fingerprint = (): UsageFingerprint => ({ model: cfg.model, systemHash, toolsHash });

  // Private artifacts of THIS session: `<id>.live/archives/compact-NNN.json`, `<id>.live/outputs/tNNN_cK.txt` and the live
  // editable `transcript.json`/`transcript.last_good.json`. They live under ~/.mte/sessions/<encoded-cwd>/ (never in cwd),
  // in 0o700 directories, and every file inside is 0o600.
  const liveRoot = () => (session ? join(homedir(), ".mte", "sessions", encodeProjectPath(cwd), `${session.id}.live`) : undefined);
  const privateDir = async (dir: string) => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      await chmod(dir, 0o700).catch(() => {});
      const parent = dirname(dir); // `.live` itself was just created by the recursive mkdir
      if (parent.endsWith(".live")) await chmod(parent, 0o700).catch(() => {});
    }
  };
  // A whole file or nothing: a temp file next to it, then a rename. A killed process leaves the old file intact.
  const writePrivate = async (path: string, data: string) => {
    const tmp = `${path}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
      if (process.platform !== "win32") await chmod(tmp, 0o600).catch(() => {});
      await rename(tmp, path);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  };
  // ---- Live editable transcript (plan-editable-transcript): `<id>.live/transcript.json`, synced in before every model call. ----
  let transcriptSync: TranscriptSync | undefined;
  let lastRollbackReason: string | undefined;
  // One write order for syncOut: an end-of-turn write lands before the next syncIn compares hashes, and a session switch never
  // lets a queued write from the old session touch the new sync. The writer snapshots the history at call time, so a /clear,
  // /undo or /resume that replaces `agent.messages` before the queued write runs cannot corrupt the previous transcript.
  const transcriptWriter = createTranscriptWriter(() => transcriptSync);
  const transcriptOut = transcriptWriter.out;
  // A new active session (/clear, /resume) gets its own `.live/` and an immediate snapshot; the old allowlist is gone at once.
  const refreshTranscriptSync = (): Promise<void> => {
    const root = liveRoot();
    transcriptSync = root ? createTranscriptSync(root) : undefined;
    lastRollbackReason = undefined;
    return transcriptOut(agent.messages);
  };

  // The pre-compaction snapshot. Best-effort: an unwritable HOME must never stop the compaction it protects.
  let archiveRoot: string | undefined;
  let archiveSeq = 0;
  const archiveMessages = async (messages: readonly Message[]) => {
    const root = liveRoot();
    if (!root) return;
    const dir = join(root, "archives");
    if (root !== archiveRoot) {
      archiveRoot = root;
      // A resumed session keeps its own archives: continue after the highest number already there, never overwrite one.
      const names = await readdir(dir).catch(() => [] as string[]);
      archiveSeq = names.reduce((max, n) => Math.max(max, Number(/^compact-(\d+)\.json$/.exec(n)?.[1] ?? 0)), 0);
    }
    await privateDir(dir);
    archiveSeq++;
    await writePrivate(join(dir, `compact-${String(archiveSeq).padStart(3, "0")}.json`), JSON.stringify(messages, null, 2));
  };
  // The full text of a tool result over the clip limit, named by the `clip()` marker. Best-effort, like the archive.
  const spillOutput = async (_toolName: string, callIndex: number, turn: number, fullOutput: string): Promise<string | undefined> => {
    const root = liveRoot();
    if (!root) return undefined;
    try {
      const dir = join(root, "outputs");
      await privateDir(dir);
      const base = `t${String(turn).padStart(3, "0")}_c${callIndex}`;
      // The turn counter restarts with every prompt, so a later run can land on the same name. A number the history still
      // cites must never be overwritten: the first free suffix wins (the documented name is used whenever it is free).
      let path = join(dir, `${base}.txt`);
      for (let n = 2; await Bun.file(path).exists(); n++) path = join(dir, `${base}-${n}.txt`);
      await writePrivate(path, fullOutput);
      return path;
    } catch {
      return undefined; // a full disk or a read-only HOME: the clipped result is still a valid answer
    }
  };

  // Persist and publish one completed compaction: the session entry naming the first kept message, the durable-memory
  // distillation (best-effort), a fresh tracker and the one `context` event the UI prints.
  const commitCompaction = async (
    source: readonly Message[],
    res: CompactResult,
    action: "compact" | "fallback" | "overflow_retry",
  ) => {
    const firstKept = source[res.firstKeptIndex];
    const firstKeptEntryId = firstKept ? entryIdFor(firstKept) : null;
    if (session) {
      await session.appendCompaction({
        summary: res.summary,
        firstKeptEntryId,
        tokensBefore: res.tokensBefore,
        tokensAfter: res.tokensAfter,
        ...(res.chunks && { chunks: res.chunks }),
      }).catch(warnSession);
    }
    previousSummary = res.summary || undefined;
    const distilled = await distillMemoryFromSummary(cwd, res.summary).catch(() => undefined);
    if (distilled && (distilled.notesAdded > 0 || distilled.notesUpdated > 0)) {
      const counts = [
        distilled.notesAdded > 0 ? `+${distilled.notesAdded} added` : "",
        distilled.notesUpdated > 0 ? `~${distilled.notesUpdated} updated` : "",
      ].filter(Boolean).join(", ");
      const topics = distilled.updatedTopics.length ? ` (${distilled.updatedTopics.join(", ")})` : "";
      print(`memory: ${counts}${topics}\n`);
    }
    tracker.reset();
    agent.emit({
      type: "context",
      action,
      before: res.tokensBefore,
      after: res.tokensAfter,
      ...(res.chunks && { chunks: res.chunks }),
      ...(res.warning && { warning: res.warning }),
    });
  };

  const beforeModelCall = async (messages: Message[], signal: AbortSignal): Promise<Message[] | void> => {
    // Editable transcript first, BEFORE the compaction line: a valid trim from the model (or the user) can keep the turn under
    // the threshold. The merge appends whatever the last syncOut did not see (the new prompt, the tool call doing the edit).
    let working = messages;
    let updated = false;
    if (transcriptSync) {
      await transcriptWriter.settled(); // an end-of-turn write must land before the hashes are compared
      let sync: SyncInResult | undefined;
      try {
        sync = await transcriptSync.syncIn(messages);
      } catch {
        sync = undefined; // a read-only HOME or a vanished dir: the in-memory history stays authoritative
      }
      if (sync?.status === "updated") {
        const beforeTokens = estimateMessagesTokens(messages, system);
        lastRollbackReason = undefined;
        tracker.reset();
        working = sync.messages;
        updated = true;
        const afterTokens = estimateMessagesTokens(working, system);
        // A trailing user turn has no session entry yet: it is the new prompt, a queued steer, or text a hand edit left
        // unanswered. A run that ends before the model answers retracts it, so a snapshot holding it would resurrect a
        // prompt the model never answered on /resume. Persist the settled history only: the answer boundary appends the
        // user turn itself (`onMessage`), and the checkpoint comes first.
        const settled = working.at(-1)?.role === "user" ? working.slice(0, -1) : working;
        if (session && settled.length > 0) {
          await session.appendTranscript({ messages: settled, tokensBefore: beforeTokens, tokensAfter: afterTokens }).catch(warnSession);
        }
        agent.emit({ type: "context", action: "transcript_sync", before: beforeTokens, after: afterTokens });
      } else if (sync?.status === "rolled_back") {
        const st = tracker.status(messages, fingerprint());
        lastRollbackReason = sync.reason;
        agent.emit({
          type: "context",
          action: "transcript_rollback",
          before: st.used,
          after: st.used,
          warning: `invalid transcript.json (${sync.reason}); rolled back to last good state`,
        });
      }
    }
    // No in-place pruning here: the request prefix stays byte-identical from 0% up to the compaction line, so a router's
    // prompt cache keeps hitting (plan-context-resilience §1). `pruneToolResults` stays exported for an emergency caller.
    const before = tracker.status(working, fingerprint()); // the router's own usage while it still describes this request
    if (before.used < before.compactLimit) {
      await transcriptOut(working); // the live file holds the exact history the model is about to receive
      return updated ? working : undefined;
    }
    const res = await compactMessages(working, {
      provider,
      contextWindow: cfg.contextWindow,
      system,
      previousSummary,
      signal,
      allowFallback: true,
    });
    if (res.skipped || (res.chunks === 0 && !res.fallback)) {
      // The sanity guard rejected the summary (or there was nothing old enough): the history stays exactly as it was.
      if (res.warning) {
        agent.emit({ type: "context", action: "compact", before: res.tokensBefore, after: res.tokensAfter, warning: res.warning });
      }
      await transcriptOut(working);
      return updated ? working : undefined;
    }
    await archiveMessages(working).catch(() => {}); // the pre-compaction history, before it is replaced
    await commitCompaction(working, res, res.fallback ? "fallback" : "compact");
    await transcriptOut(res.messages);
    return res.messages;
  };
  let sessionUsage = { prompt: 0, completion: 0, cached: 0, calls: 0 };
  const resetSessionUsage = () => {
    sessionUsage = { prompt: 0, completion: 0, cached: 0, calls: 0 };
  };
  const addSessionUsage = (u: Usage) => {
    sessionUsage.prompt += u.prompt_tokens;
    sessionUsage.completion += u.completion_tokens;
    sessionUsage.cached += u.cached_tokens ?? 0;
    sessionUsage.calls += 1;
  };
  const hydrateSessionUsage = (entries: readonly SessionEntry[]) => {
    resetSessionUsage();
    for (const e of entries) if (e.type === "message" && e.usage) addSessionUsage(e.usage);
  };
  const onUsage = (usage: Usage, count: number) => {
    addSessionUsage(usage);
    // The record is tied to the exact prefix that produced it plus the request metadata: any later edit of that prefix (or a
    // /model switch) makes `status` fall back to its own estimate instead of the stale router count.
    tracker.recordUsage(usage, agent.messages.slice(0, count), fingerprint());
    return tracker.status(agent.messages, fingerprint());
  };
  // Reactive recovery (plan-context-resilience §3.4): one compaction on an overflow, one strip on a reasoning rejection.
  // The agent enforces the at-most-once rule; this hook only decides what the error is.
  const onModelError = async (
    err: unknown,
    messages: Message[],
    signal: AbortSignal,
    attempt: { overflowRetried: boolean; reasoningRetried: boolean },
  ): Promise<{ action: "retry"; messages: Message[]; kind: "overflow" | "reasoning" } | { action: "fail" }> => {
    if (signal.aborted) return { action: "fail" };
    if (!attempt.overflowRetried && isContextOverflowError(err)) {
      const res = await compactMessages(messages, {
        provider,
        contextWindow: cfg.contextWindow,
        system,
        previousSummary,
        signal,
        allowFallback: true,
      });
      if (signal.aborted) return { action: "fail" };
      // Retrying an unchanged prompt would just fail the same way: only a compaction that really changed something retries.
      if (res.skipped || (res.chunks === 0 && !res.fallback)) return { action: "fail" };
      await archiveMessages(messages).catch(() => {});
      await commitCompaction(messages, res, "overflow_retry");
      await transcriptOut(res.messages); // the live file must match the history the retry sends
      return { action: "retry", messages: res.messages, kind: "overflow" };
    }
    if (!attempt.reasoningRetried && isReasoningRejectError(err)) {
      const stripped = stripReasoningFields(messages);
      if (stripped.strippedCount === 0) return { action: "fail" };
      agent.emit({
        type: "context",
        action: "reasoning_strip",
        before: estimateMessagesTokens(messages, system),
        after: estimateMessagesTokens(stripped.messages, system),
      });
      await transcriptOut(stripped.messages); // the live file must match the history the retry sends
      return { action: "retry", messages: stripped.messages, kind: "reasoning" };
    }
    return { action: "fail" };
  };
  // Awaiting this keeps the session append ordered; the agent swallows failures so a disk error never kills a run.
  const onMessage = (m: Message, usage?: Usage) => {
    if (!session) return;
    const store = session;
    // The checkpoint precedes the message: its parent is the history from BEFORE the turn, which is where /undo returns.
    // A failed checkpoint is warned about but never costs the message: the history is the part that must survive.
    const cp = pendingCheckpoint;
    pendingCheckpoint = undefined;
    const ready = cp ? store.appendCheckpoint(cp.turn, cp.git).catch(warnSession) : Promise.resolve();
    return ready
      .then(() => store.appendMessage(m, usage))
      .then((entry) => {
        persistedThisTurn = true;
        entryId.set(m, entry.id);
      })
      .catch(warnSession);
  };

  // ---- Step 6b/6c startup: config env for MCP, project trust gate, skills, plugins, parallel MCP connect. ----
  try {
    mcpConfigEnv = parseEnv(await Bun.file(envFile).text());
  } catch {
    mcpConfigEnv = {}; // no .env (provider profile only): no MCP config env, never process.env
  }
  const projectMcpPath = join(cwd, ".mte", "mcp.json");
  let hasProjectMcp = false;
  try {
    const st = lstatSync(projectMcpPath);
    if (st.isFile()) hasProjectMcp = true;
    else startupWarnings.push(`project ${projectMcpPath} skipped: not a regular file`);
  } catch {
    // missing project config is normal
  }
  const projectPluginList = (await pluginFiles(cwd, configHome)).filter((f) => f.scope === "project");
  const hasProjectArtifacts = hasProjectMcp || projectPluginList.length > 0;
  let projectTrusted = await isProjectTrusted(cwd, { home: configHome }).catch(() => false);
  if (hasProjectArtifacts && !projectTrusted) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      let ans = "no";
      try {
        ans = (await ask("trust project plugins/MCP? [y/N] ", "no")).trim().toLowerCase();
      } catch {
        ans = "no";
      }
      if (ans === "y" || ans === "yes") {
        try {
          await trustProject(cwd, { home: configHome });
          projectTrusted = true;
        } catch (e) {
          startupWarnings.push(`could not save project trust: ${errText(e)}`);
        }
      } else {
        startupWarnings.push("untrusted project .mte config/plugins skipped (answer yes to trust)");
      }
    } else {
      startupWarnings.push("untrusted project .mte config/plugins skipped (run mte interactively to trust)");
    }
  }
  await refreshLiveSkills();
  let system = await buildSystem(cwd, { home: configHome, skills: skillList }).catch((e) => die(e, " (system prompt)"));
  systemHash = sha256(system);
  pluginState = await loadPluginTools({
    cwd,
    home: configHome,
    env: { ...mcpConfigEnv, HOME: configHome, USERPROFILE: configHome },
    trusted: projectTrusted,
    bustCache: false,
  }).catch((e) => ({ tools: [], files: [], warnings: [`plugin load failed: ${errText(e)}`], skippedProject: false }));
  for (const w of pluginState.warnings) {
    if (!projectTrusted && /project plugin tools skipped/.test(w)) continue; // already named in the one startup warning
    startupWarnings.push(w);
  }
  mcpManager = await connectMcpServers({
    cwd,
    home: configHome,
    configEnv: mcpConfigEnv,
    allowProject: projectTrusted,
    onWarning: (w) => startupWarnings.push(w),
  }).catch((e) => {
    startupWarnings.push(`MCP startup failed: ${errText(e)}`);
    return undefined;
  });
  for (const w of skillWarnings) startupWarnings.push(`skill ${w.path}: ${w.reason}`);
  startupWarnings = [...new Set(startupWarnings)];
  const computeToolsHash = () => sha256(JSON.stringify(activeTools().map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))));
  toolsHash = computeToolsHash();
  tracker = createContextTracker({ contextWindow: cfg.contextWindow, system });
  let startupResumed: { id: string; messageCount: number; headerGit?: { head: string; branch?: string } } | undefined;
  let startupResumedMessages: Message[] | undefined;
  if (flags.continue || flags.resume !== undefined) {
    let loaded: SessionStore;
    try {
      const target = await resolveSessionTarget(cwd, { continue: flags.continue, resume: flags.resume }, { home: configHome });
      loaded = await loadSession(target.path);
    } catch (e) {
      die(e);
    }
    const ctx = buildSessionContext(loaded!.entries());
    session = loaded!;
    startupResumedMessages = ctx.messages;
    previousSummary = ctx.latestSummary;
    currentTasks = loaded!.activeTasks();
    hydrateSessionUsage(loaded!.activeLineage());
    entryId = new WeakMap();
    for (const e of loaded!.entries()) if (e.type === "message") entryId.set(e.message, e.id);
    const header = loaded!.entries()[0];
    startupResumed = {
      id: loaded!.id,
      messageCount: ctx.messages.length,
      ...(header?.type === "session" && header.git && { headerGit: header.git }),
    };
  } else {
    session = await startSession();
  }
  const agentOpts = {
    provider,
    tools: activeTools,
    cwd,
    system: () => system,
    env: { TAVILY_API_KEY: cfg.tavilyApiKey },
    protectedPaths: [realOrResolve(envFile), providerFileReal()],
    allowedReadDirs: () => (transcriptSync ? [transcriptSync.liveDir] : undefined),
    allowedWritePaths: () => (transcriptSync ? [transcriptSync.transcriptPath] : undefined),
    autoApproveWritePaths: () => (transcriptSync ? [transcriptSync.transcriptPath] : undefined),
    formatContextMeter: (messages: readonly Message[], meta?: { turn: number; maxTurns: number; elapsedMs: number }) => {
      if (!transcriptSync) return undefined;
      const st = tracker.status(messages, fingerprint());
      const budget = meta ? ` · turn ${meta.turn}/${meta.maxTurns} · elapsed ${fmtElapsed(meta.elapsedMs)}` : "";
      let line = `[context: ${fmtTokens(st.used)}/${fmtTokens(st.limit)} (${st.percent}%) · compact at ${fmtTokens(st.compactLimit)}${budget} · transcript: ${transcriptSync.transcriptPath}]`;
      if (planMode) line += " · mode: plan (read-only)";
      // The one-turn rollback note: the model must learn its edit was rejected, and why, in the request that follows.
      if (lastRollbackReason !== undefined) {
        line += ` · note: last transcript.json edit rolled back (${lastRollbackReason})`;
        lastRollbackReason = undefined;
      }
      const tasksCtx = formatTasksForContext(currentTasks);
      return tasksCtx ? `${line}\n${tasksCtx}` : line;
    },
    beforeModelCall,
    onUsage,
    onModelError,
    spillOutput,
    onMessage,
    readOnlyMode: () => planMode,
    tasks: taskBridge,
    onSkillsChanged: refreshLiveSkills,
    runSubagent: async (args: Record<string, unknown>, ctx: ToolCtx) => {
      const profile = args.profile === "research" || args.profile === "worker" ? args.profile : undefined;
      return runSubagent({
        ...(profile !== undefined && { profile }),
        task: typeof args.task === "string" ? args.task : "",
        ...(typeof args.context === "string" && { context: args.context }),
        ...(typeof args.model === "string" && { modelOverride: args.model }),
        subagentModel: cfg.subagentModel,
        activeModel: cfg.model,
        ...(typeof args.max_turns === "number" && { maxTurns: args.max_turns }),
        cwd,
        tools: activeTools(),
        providerFor: (model: string) => createProvider({ ...cfg, model }),
        env: { TAVILY_API_KEY: cfg.tavilyApiKey, HOME: configHome, USERPROFILE: configHome },
        protectedPaths: agentOpts.protectedPaths,
        home: configHome,
        liveDir: liveRoot(),
        tasks: taskBridge,
        onSkillsChanged: refreshLiveSkills,
        signal: ctx.signal,
        approve,
        onEvent: (ev) => agent.emit(ev),
      });
    },
    approve,
    onEvent,
  };
  agentOpts.protectedPaths.push(
    realOrResolve(join(configHome, ".mte", "mcp.json")),
    realOrResolve(trustedPath(configHome)),
    realOrResolve(join(cwd, ".mte", "mcp.json")),
  );
  agent = createAgent(agentOpts);
  cfg.onRetry = (info) => agent.emit({ type: "retry", ...info });
  await refreshTranscriptSync(); // the live transcript exists before the first prompt, even when it is still `[]`

  // A configured model in auto mode: ask the router once, in the background, so neither the header nor the first prompt
  // waits for /models. A pinned CONTEXT_WINDOW needs no lookup at all.
  if (cfg.model !== "" && contextSource !== "env") loadContextInBackground(cfg.model);

  // EOF, SIGTERM, SIGHUP, a crash: stop the run first, so the shell tool kills its command instead of orphaning it.
  let closing: Promise<void> | undefined;
  let exitCode = 0;
  const shutdown = (code: number) => {
    exitCode = Math.max(exitCode, code); // a later, milder reason must not turn a failure into a success
    return (closing ??= (async () => {
      bg.abort(); // a background /models that never answers must not hold the exit
      agent.abort();
      await Promise.race([last, Bun.sleep(2_000)]); // the agent gives a running tool ~1s to clean up; a wedged run must not hang the exit
      if (mcpManager) await Promise.race([mcpManager.close().catch(() => {}), Bun.sleep(1_000)]); // no orphaned stdio children
      process.exit(exitCode);
    })());
  };
  // A turn cut short names its reason on one line, wherever output goes: the scroll area, or the plain terminal after a crash.
  const aborted = (why: string) => {
    if (!busy || closing) return;
    if (term && !crashed) print(`\n${why}: the running turn was aborted\n`);
    else console.error(`\n${why}: the running turn was aborted`);
  };
  // a run still going when stdin closes or a signal arrives is cut short: a failure, and it says why; idle, it is a normal end
  const stop = (why: string) => {
    aborted(why);
    return shutdown(busy ? 1 : 0);
  };
  process.on("SIGINT", () => {
    if (cmdAbort) cmdAbort.abort();
    else if (busy) agent.abort();
    else void shutdown(0);
  });
  for (const s of ["SIGTERM", "SIGHUP"] as const) process.on(s, () => void stop(s));
  // a crash is a bug: keep the stack, but cleaned (a router's text may be in it). The terminal comes back first: the stack
  // would otherwise be printed over the bar, unreadable. Bun does not route a rejection to uncaughtException.
  const crash = (e: unknown) => {
    const msg = clean(e instanceof Error ? (e.stack ?? e.message) : String(e));
    // The terminal comes back first, or the stack is printed over the bar and unreadable. The bar is then gone as a writer too: a
    // closed Term.write drops everything, so output goes straight to the terminal (print checks `crashed`) and the turn being
    // aborted under the stack still has its error, tool and reason lines to print. `crashed` keeps the line mode's "› " out too:
    // nothing is waiting for input, the process is exiting. The closed bar stays in `term`: read() keeps blocking on it, so no
    // line mode can start on the stdin it just gave back.
    term?.close();
    out = (s) => void process.stdout.write(s);
    crashed = true;
    console.error(msg);
    aborted("crash"); // its own line, under the stack
    void shutdown(1);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);

  // A TTY gets the pinned bar: readline is done, and every byte mte prints now goes through the bar's writer.
  if (isTui()) {
    if (rl) { // a wizard ran: readline is done, and the bar owns stdin from here
      rl.close();
      process.stdin.removeAllListeners(); // Bun leaves stdin silent after readline's close until its own listeners are gone
    }
    const t = (term = createTerm({
      model: cfg.model,
      cwd,
      // Ctrl+C is a byte in raw mode, not a signal: same rules as the SIGINT handler (stop the turn/compact, or leave)
      onCtrlC: () => {
        if (cmdAbort) cmdAbort.abort();
        else if (busy) agent.abort();
        else void shutdown(0);
      },
      onExit: () => void shutdown(0),
      // Ctrl+T cycles reasoning effort live on the status row (fx-style), with no scrollback clutter.
      onCtrlT: () => {
        const next = EFFORTS[(EFFORTS.indexOf(cfg.reasoningEffort) + 1) % EFFORTS.length]!;
        cfg.reasoningEffort = next;
        term?.setEffort(next);
      },
      complete: (text, cursor) => completeSlashCommand(text, cursor, skillList.map((s) => `/${s.name}`)),
    }));
    out = (s) => t.write(s);
    process.stdin.resume(); // raw mode reads its own bytes; say so instead of relying on the listener alone
    // a wizard's leftover whole lines are taken in as submissions, not dropped
    if (lines) {
      const it = lines;
      for (let r = await it.next(); !r.done; r = await it.next()) t.send(r.value);
    }
  }

  const git = await Promise.race([gitCheck, Bun.sleep(2_000).then(() => undefined)]); // a slow git must not hold up the prompt
  // §7c: one compact `fx`-style header, `mte · /model · /thinking · /exit`; the model, cwd and branch live on the status row.
  const branch = git?.ok ? git.branch : undefined;
  if (term) {
    // Set branch and effort before printing the header so the first bar drawn under the header already carries them.
    term.setBranch(branch);
    term.setEffort(cfg.reasoningEffort);
    setMeter(); // the fixed system prompt already occupies part of the window
  }
  out(`${formatHeader(cfg.model, cwd, { home: homedir(), branch, color, width: process.stdout.isTTY ? Math.max(1, process.stdout.columns || 80) : undefined })}\n`);
  // Which router this session talks to. A profile drives it when one is active: the banner alone would leave the user guessing
  // whether the .env or the saved profile won. `hostOf` is a host, never a path or a query that could carry a secret.
  if (activeProvider) out(`provider: ${clean(activeProvider.name)} (${clean(hostOf(cfg.baseUrl))})\n`);
  if (git && !git.ok) out(`${theme.warn(git.message, color)}\n`);
  for (const w of startupWarnings) out(`${theme.warn(`⚠ ${clean(w)}`, color)}\n`);
  if (startupResumed) {
    if (startupResumedMessages?.length) agent.replaceMessages(startupResumedMessages);
    term?.setTasks(currentTasks.length ? { done: currentTasks.filter((t) => t.status === "done").length, total: currentTasks.length } : undefined);
    setMeter();
    await refreshTranscriptSync();
    { const root = liveRoot(); if (root) await writeTasksMirror(root, currentTasks); }
    if (startupResumed.headerGit) {
      const now = await captureGitSnapshot(cwd).catch(() => undefined);
      if (!now || now.head !== startupResumed.headerGit.head || now.branch !== startupResumed.headerGit.branch) {
        const cur = now ? clean(gitLabel(now)) : "not a git repository";
        out(`${theme.warn(`⚠ Repo state changed since session was saved (saved: ${clean(gitLabel(startupResumed.headerGit))}, now: ${cur}). /undo will not overwrite newer commits.`, color)}\n`);
      }
    }
    out(`resumed session ${startupResumed.id.slice(0, 8)} (${startupResumed.messageCount} messages)\n`);
  }
  if (!term) {
    if (!cfg.model.trim()) out(`${NO_MODEL}\n`);
    out("\n› ");
  }
  // No MODEL in the config: the session starts, loads the router's list, and opens the picker right away. Esc or a
  // router error leaves the user in the CLI with the manual /model <name> path still open.
  if (term && !cfg.model.trim()) await chooseModel(true);

  // Line mode has ONE read in flight and keeps its result in `nextLine` until a consumer takes it. A gather race that
  // pauses therefore never drops the line typed while a command runs, and never delivers it twice.
  let nextLine: Submission | undefined;
  let nextDone = false;
  let pendingRead: Promise<void> | undefined;
  const pump = () => {
    if (pendingRead || nextLine !== undefined || nextDone) return;
    pendingRead = reader().next().then((r) => {
      if (r.done) nextDone = true;
      else nextLine = { text: r.value, answer: pending !== undefined };
    }, () => { nextDone = true; }).finally(() => { pendingRead = undefined; });
  };
  const resetCol = () => { if (process.stdin.isTTY && process.stdout.isTTY) plainCol = 0; }; // the echoed line already ended the prompt's row
  const take = async (): Promise<IteratorResult<Submission>> => {
    if (nextLine !== undefined) {
      const value = nextLine;
      nextLine = undefined;
      resetCol();
      return { done: false, value };
    }
    if (nextDone) return { done: true, value: undefined };
    pump();
    await pendingRead;
    return take();
  };
  const read = async (): Promise<IteratorResult<Submission>> => {
    if (term) { // one bar submission is one block: the editor already handled the keys, so there is nothing to gather
      const v = await term.read();
      return v === undefined ? { done: true, value: undefined } : { done: false, value: v };
    }
    return take();
  };
  // A line-mode question a command asks itself (the `/providers remove` confirmation): the next submission is the answer, never a
  // prompt for the model and never a steer. In the TUI a command asks with `term.pick` instead; if EOF ends stdin, the answer is
  // undefined, so the command cancels rather than keeping or deleting the profile by accident.
  const askLine = async (q: string): Promise<string | undefined> => {
    if (term) return undefined; // the TUI path never reaches here (removeProviderCmd uses term.pick)
    print(q);
    const r = await take();
    return r.done || r.value === undefined ? undefined : r.value.text.trim();
  };
  const PAUSE = Symbol("pause");
  // Lines typed or pasted together arrive before the event loop goes idle (and a pipe delivers them in one chunk): gather
  // them into ONE block, so a paste is one prompt (or one steer) instead of one turn per line.
  const gather = async (first: string) => {
    const block = [first];
    for (;;) {
      if (nextLine !== undefined) {
        block.push(nextLine.text);
        nextLine = undefined;
        resetCol();
        continue;
      }
      if (nextDone) return { block, eof: true };
      pump();
      const r = await Promise.race([pendingRead, new Promise<typeof PAUSE>((res) => setImmediate(() => res(PAUSE)))]);
      if (r === PAUSE) return { block }; // the pending read keeps its line for the next loop turn
    }
  };

  const startPrompt = async (text: string, cardText?: string): Promise<boolean> => {
    if (!cfg.model.trim()) { // the picker was skipped or cancelled: never send a request with an empty model
      print(`${NO_MODEL}\n`);
      if (!term) print("› ");
      return false;
    }
    busy = true;
    if (term) { // raw mode does not echo: the sent prompt goes back to the scroll area as a ┃ card
      term.setBusy(true);
      section(formatUserCard(cardText ?? text, Math.max(1, process.stdout.columns || 80), color));
      term.setActivity("Thinking");
    }
    await checkpoint(); // the checkpoint's parent is the history BEFORE this turn: /undo returns there
    last = agent.prompt(text);
    return true;
  };

  let eof = false; // stdin ended inside a gathered block: the block is still handled, then the loop ends
  while (!eof) {
    const r = await read();
    if (r.done) break;
    if (crashed) break; // the terminal is already back: never start a line mode (or a new turn) after the crash
    if (r.value.answer) { // typed while the question was showing: an answer, never a steer
      if (!pending) continue; // the question went away before this was read (abort): it is not a command either
      const a = parseApproval(r.value.text);
      const reask = () => print(`${askText} `); // line mode only: a TUI selector never reaches this path
      // `a` where it is not offered is not an answer (it means "this once" for a write, never a silent denial): ask again
      if (a && a === "always" && !askAlways) reask();
      else if (a) pending(a);
      else reask();
      continue;
    }
    let block: string[];
    if (term) block = r.value.text.split("\n"); // the bar submits its whole text: several lines are never a command
    else {
      const g = await gather(r.value.text);
      eof = Boolean(g.eof);
      block = g.block;
    }
    const m = routeBlock(block, busy);
    if (!m) { if (!busy && !term) print("› "); continue; } // a blank block: the prompt is shown again
    if (m.kind === "prompt") {
      let promptText = m.text;
      let cardText: string | undefined;
      // Step 6b: /<skill-name> [args] when it is not a built-in command (built-ins were already routed as commands).
      if (!promptText.includes("\n")) {
        const mSkill = /^\/([a-z0-9][a-z0-9_-]{0,63})(?:\s+([\s\S]*))?$/.exec(promptText.trim());
        if (mSkill) {
          const entry = skillList.find((sk) => sk.name === mSkill[1]);
          if (entry) {
            try {
              cardText = promptText.trim();
              const body = await readSkill(entry);
              promptText = expandSkillPrompt(entry, body, mSkill[2] ?? "");
              print(`running skill ${entry.name}\n`);
            } catch (e) {
              print(`skill failed: ${clean(errText(e))}\n`);
              if (!term) print("› ");
              continue;
            }
          }
        }
      }
      await startPrompt(promptText, cardText);
    } else if (m.kind === "steer") agent.steer(m.text);
    else if (m.kind === "followUp") agent.followUp(m.text);
    else {
      switch (m.name) {
        case "exit":
          await shutdown(0);
          break;
        case "model": {
          flushText();
          flushTools();
          if (m.args) { // a named model: switch at once, and remember it as the default in the config
            cfg.model = m.args;
            term?.setModel(cfg.model);
            contextGen++; // an explicit model choice: an older background lookup must not land on it
            resolveModelContext(); // a warm cache applies the router's limit now; a cold one stays on the default
            const warning = await saveModel(cfg.model);
            // The save awaits file I/O. A startup (or earlier) background /models may have finished during it: its stale
            // contextGen kept it from applying, but it filled modelCache. Re-read the cache now, or start the lookup when
            // the model is still unknown, so a warm cache is never mistaken for "already resolved" and the limit cannot
            // stay stuck on the default for the rest of the session.
            if (autoMode()) {
              if (findCachedModel(modelCache, cfg.model)) resolveModelContext();
              else loadContextInBackground(cfg.model);
            }
            print(`model: ${clean(cfg.model)} (context: ${fmtTokens(cfg.contextWindow)} ${contextSource})\n`);
            if (warning) print(`⚠ ${clean(warning)}\n`);
          } else {
            await chooseModel();
          }
          break;
        }
        case "context": {
          flushText();
          flushTools();
          const arg = m.args.trim();
          // `/context cap [<value>|off|auto]` (plan-context-resilience §3.4): the session's own anti-context-rot cap. A bad
          // value changes nothing, exactly like a bad limit.
          const capArg = /^cap(?:\s+(\S+))?$/.exec(arg);
          if (capArg) {
            const value = capArg[1];
            if (value === undefined) {
              print(`context cap: ${capLabel()}\n`);
              break;
            }
            const lower = value.toLowerCase();
            if (lower === "off" || lower === "auto") {
              softCap = lower === "off" ? null : undefined;
              tracker.setSoftCap(softCap);
              print(`context cap: ${capLabel()}\n`);
              break;
            }
            const cap = parseContextWindow(value);
            if (cap === null) {
              print(`context: invalid cap "${clean(value)}" (use a positive integer, e.g. 200k, or "off"/"auto")\n`);
              break;
            }
            softCap = cap;
            tracker.setSoftCap(cap);
            print(`context cap: ${capLabel()}\n`);
            break;
          }
          if (arg.toLowerCase() === "auto") {
            contextGen++; // an explicit decision: an older background lookup must not land on it
            if (!cfg.model.trim()) {
              applyContext(DEFAULT_CONTEXT_WINDOW, "default");
              print(`context: ${fmtTokens(cfg.contextWindow)} (${contextSource})\n`);
              break;
            }
            if (!findCachedModel(modelCache, cfg.model)) {
              if (busy) {
                // No list while a turn runs: the default is the honest ceiling to report.
                applyContext(DEFAULT_CONTEXT_WINDOW, "default");
                print(`context: ${fmtTokens(cfg.contextWindow)} (${contextSource}; model metadata unavailable while busy)\n`);
                break;
              }
              const models = await loadModels();
              if (models) {
                modelCache.clear();
                for (const m of models) modelCache.set(m.id, m);
              }
            }
            const next = autoContextFor(cfg.model);
            applyContext(next.limit, next.source);
            print(`context: ${fmtTokens(cfg.contextWindow)} (${contextSource})\n`);
            break;
          }
          if (!arg) {
            const st = tracker.status(agent.messages, fingerprint());
            const cache = st.cacheHitRate !== undefined ? ` · cache: ${Math.round(st.cacheHitRate * 100)}%` : "";
            print(`context: ${fmtTokens(st.used)}/${fmtTokens(st.limit)} (${st.percent}%) · limit: ${st.limit} (${contextSource})${capSuffix()}${cache}\n`);
            break;
          }
          const limit = parseContextWindow(arg);
          if (limit === null) {
            // The rejected value came from the user's own line: it is cleaned like every other echoed input, and the
            // previous limit and source stay exactly as they were.
            print(`context: invalid limit "${clean(arg)}" (use a positive integer, e.g. 128000, 128k, 1m, or "auto")\n`);
            break;
          }
          contextGen++; // pinned for the rest of the session, across /model switches, until /context auto
          applyContext(limit, "manual");
          print(`context: ${fmtTokens(cfg.contextWindow)} (${contextSource})\n`);
          break;
        }
        case "thinking": {
          // Session-only, like /model: the file is never rewritten and the old level survives a bad argument.
          flushText();
          flushTools();
          // Native protocols own their thinking fields; show the protocol where a chat-completions session shows its format.
          const thinkingName = (cfg.protocol ?? DEFAULT_PROTOCOL) === DEFAULT_PROTOCOL ? cfg.reasoningFormat : cfg.protocol!;
          const level = m.args.toLowerCase();
          if (level) {
            if (isEffort(level)) cfg.reasoningEffort = level;
            else {
              // The rejected value came from the user's own line: it is cleaned like every other echoed input.
              print(`thinking: unknown level "${clean(m.args)}" (use ${EFFORTS.join("|")})\n`);
              break;
            }
            if (term) term.setEffort(cfg.reasoningEffort);
            else print(formatThinking(thinkingName, cfg.reasoningEffort) + "\n");
            break;
          }
          if (term) {
            const picked = await term.pick({
              title: `Thinking effort (${thinkingName})`,
              items: EFFORTS.map((e) => ({ value: e, label: e })),
              selected: Math.max(0, EFFORTS.indexOf(cfg.reasoningEffort)),
              hint: "↑/↓ move · Enter select · Esc cancel · Ctrl+T cycle",
            });
            if (picked && isEffort(picked)) {
              cfg.reasoningEffort = picked;
              term.setEffort(picked);
            }
            break;
          }
          print(formatThinking(thinkingName, cfg.reasoningEffort) + "\n");
          break;
        }
        case "reasoning": {
          const opt = m.args.toLowerCase();
          if (!opt) {
            showReasoning = !showReasoning;
            if (!showReasoning) flushReasoning();
            print(`reasoning: ${showReasoning ? "shown" : "hidden"}\n`);
          } else if (opt === "on" || opt === "show") {
            showReasoning = true;
            print("reasoning: shown\n");
          } else if (opt === "off" || opt === "hide") {
            showReasoning = false;
            flushReasoning();
            print("reasoning: hidden\n");
          } else {
            print(`reasoning: unknown option "${clean(m.args)}" (use on|off|show|hide)\n`);
          }
          break;
        }
        case "clear": {
          if (busy) {
            refuseBusy("clear");
            break;
          }
          agent.replaceMessages([]);
          previousSummary = undefined;
          turn = 0;
          retracted = false;
          pendingCheckpoint = undefined;
          planMode = false;
          term?.setPlan(false);
          currentTasks = [];
          term?.setTasks(undefined);
          await refreshLiveSkills();
          try {
            system = await buildSystem(cwd, { home: configHome, skills: skillList });
            systemHash = sha256(system);
          } catch (e) {
            print(`⚠ could not rebuild system prompt: ${clean(errText(e))}\n`);
          }
          session = await startSession();
          entryId = new WeakMap();
          resetSessionUsage();
          tracker.setSystem(system);
          tracker.setSoftCap(softCap);
          tracker.reset();
          await refreshTranscriptSync(); // the new session's .live/ takes over at once; the old one is no longer readable
          // The meter stays: the limit still applies to the fresh history, so the row shows `0/<limit> (0%)` instead of
          // dropping the context badge until the next usage event.
          setMeter();
          print(session ? `cleared: started new session ${session.id.slice(0, 8)}\n` : "cleared: history reset (sessions unavailable)\n");
          break;
        }
        case "undo": {
          if (busy) {
            refuseBusy("undo");
            break;
          }
          // The last prompt was retracted (aborted or failed before any reply): the checkpoint /undo would read belongs to
          // an older turn, and following it would silently drop that turn too. The flag clears so the next /undo targets it.
          if (retracted) {
            retracted = false;
            print("nothing to undo\n");
            break;
          }
          const lastTurn = session?.lastTurnCheckpoint();
          if (!session || !lastTurn) {
            print("nothing to undo\n");
            break;
          }
          try {
            await session.moveHead(lastTurn.parentBeforeTurn, "undo");
          } catch (e) {
            print(`undo failed: ${clean(errText(e))}\n`);
            break;
          }
          const ctx = buildSessionContext(session.entries());
          agent.replaceMessages(ctx.messages);
          hydrateSessionUsage(session.activeLineage());
          seat(ctx);
          currentTasks = session.activeTasks();
          term?.setTasks(currentTasks.length ? { done: currentTasks.filter((t) => t.status === "done").length, total: currentTasks.length } : undefined);
          agent.emit({ type: "tasks", tasks: currentTasks });
          { const root = liveRoot(); if (root) await writeTasksMirror(root, currentTasks); }
          await transcriptOut(agent.messages); // the live file follows the undone history
          if (lastTurn.checkpoint.git) {
            const r = await restoreGitSnapshot(cwd, lastTurn.checkpoint.git).catch((e) => ({ ok: false, restored: 0, removed: 0, reason: errText(e) }));
            if (r.ok) print(`undid last turn (restored ${r.restored} files, removed ${r.removed} files)\n`);
            else print(`undid last turn in chat; files not restored: ${clean(r.reason ?? "unknown error")}\n`);
          } else print("undid last turn\n");
          break;
        }
        case "resume": {
          if (busy) {
            refuseBusy("resume");
            break;
          }
          let sessions: SessionSummary[];
          try {
            sessions = await listSessions(cwd);
          } catch (e) {
            print(`resume failed: ${clean(errText(e))}\n`);
            break;
          }
          let target: SessionSummary | undefined;
          if (m.args) {
            const exact = sessions.find((s) => s.id === m.args);
            const matches = exact ? [exact] : sessions.filter((s) => s.id.startsWith(m.args));
            if (!matches.length) {
              print(`no session matches "${clean(m.args)}"\n`);
              break;
            }
            if (matches.length > 1) {
              print(`session id "${clean(m.args)}" is ambiguous (${matches.length} matches)\n`);
              break;
            }
            target = matches[0];
          } else if (!sessions.length) {
            print("no saved sessions for this project\n");
            break;
          } else if (term) {
            const picked = await term.pick({
              title: "Resume session",
              items: sessions.slice(0, 20).map((s) => ({
                value: s.id,
                label: `${s.id.slice(0, 8)} · ${s.messageCount} messages · ${clean(s.preview || "(no preview)")}`,
              })),
              selected: 0,
              hint: "↑/↓ move · Enter resume · Esc cancel",
            });
            if (!picked) break;
            target = sessions.find((s) => s.id === picked);
          } else {
            const rows = sessions.slice(0, 10).map((s, i) => `${i + 1}. ${s.id.slice(0, 8)} · ${s.messageCount} messages · ${clean(s.preview || "(no preview)")}`);
            print(`sessions:\n${rows.join("\n")}\nresume with /resume <id>\n`);
            break;
          }
          if (!target) break;
          try {
            const loaded = await loadSession(target.path);
            const ctx = buildSessionContext(loaded.entries());
            session = loaded;
            retracted = false;
            pendingCheckpoint = undefined;
            agent.replaceMessages(ctx.messages);
            hydrateSessionUsage(loaded.activeLineage());
            await refreshLiveSkills();
            try {
              system = await buildSystem(cwd, { home: configHome, skills: skillList });
              systemHash = sha256(system);
            } catch (e) {
              print(`⚠ could not rebuild system prompt: ${clean(errText(e))}\n`);
            }
            tracker.setSystem(system);
            tracker.setSoftCap(softCap);
            seat(ctx);
            currentTasks = loaded.activeTasks();
            term?.setTasks(currentTasks.length ? { done: currentTasks.filter((t) => t.status === "done").length, total: currentTasks.length } : undefined);
            agent.emit({ type: "tasks", tasks: currentTasks });
            await refreshTranscriptSync(); // the resumed session's .live/ replaces the previous one
            { const root = liveRoot(); if (root) await writeTasksMirror(root, currentTasks); }
            const header = loaded.entries()[0];
            if (header?.type === "session" && header.git) {
              const now = await captureGitSnapshot(cwd).catch(() => undefined);
              if (!now || now.head !== header.git.head || now.branch !== header.git.branch) {
                const cur = now ? clean(gitLabel(now)) : "not a git repository";
                print(`⚠ Repo state changed since session was saved (saved: ${clean(gitLabel(header.git))}, now: ${cur}). /undo will not overwrite newer commits.\n`);
              }
            }
            print(`resumed session ${loaded.id.slice(0, 8)} (${ctx.messages.length} messages)\n`);
          } catch (e) {
            print(`resume failed: ${clean(errText(e))}\n`);
          }
          break;
        }
        case "tree": {
          if (busy) {
            refuseBusy("tree");
            break;
          }
          if (!session) {
            print("no active session\n");
            break;
          }
          const nodes = buildSessionTree(session.entries(), session.leafId());
          if (!nodes.length) {
            print("session tree is empty\n");
            break;
          }
          let target: TreeNode | undefined;
          if (m.args) {
            const exact = nodes.find((n) => n.id === m.args);
            const matches = exact ? [exact] : nodes.filter((n) => n.id.startsWith(m.args));
            if (!matches.length) {
              print(`tree: no entry matches "${clean(m.args)}"\n`);
              break;
            }
            if (matches.length > 1) {
              print(`tree: entry id "${clean(m.args)}" is ambiguous (${matches.length} matches)\n`);
              break;
            }
            target = matches[0]!;
          } else if (term) {
            const selected = Math.max(0, nodes.findIndex((n) => n.isHead));
            const picked = await term.pick({
              title: "Session tree",
              items: nodes.map((n) => ({ value: n.id, label: formatTreeLine(n) })),
              selected,
              searchable: true,
              hint: "↑/↓ move · type to filter · Enter switch · Esc cancel",
            });
            if (!picked) break;
            target = nodes.find((n) => n.id === picked);
          } else {
            print(nodes.map(formatTreeLine).join("\n") + "\nswitch branch with /tree <id>\n");
            break;
          }
          if (!target) break;
          if (target.id === session.leafId()) {
            print(`already at ${target.id.slice(0, 8)}\n`);
            break;
          }
          try {
            await session.moveHead(target.id, "tree");
          } catch (e) {
            print(`tree failed: ${clean(errText(e))}\n`);
            break;
          }
          const ctx = buildSessionContext(session.entries());
          retracted = false;
          pendingCheckpoint = undefined;
          agent.replaceMessages(ctx.messages);
          hydrateSessionUsage(session.activeLineage());
          seat(ctx);
          currentTasks = session.activeTasks();
          term?.setTasks(currentTasks.length ? { done: currentTasks.filter((t) => t.status === "done").length, total: currentTasks.length } : undefined);
          agent.emit({ type: "tasks", tasks: currentTasks });
          { const root = liveRoot(); if (root) await writeTasksMirror(root, currentTasks); }
          await transcriptOut(agent.messages);
          print(`switched to ${target.id.slice(0, 8)} (${ctx.messages.length} messages)\n`);
          break;
        }
        case "tasks": {
          flushText();
          flushTools();
          if (m.args === "clear") {
            await taskBridge.set([]);
            print("tasks cleared\n");
          } else {
            print(`${formatTaskList(currentTasks)}\n`);
          }
          break;
        }
        case "plan": {
          flushText();
          flushTools();
          const arg = m.args.trim().toLowerCase();
          if (arg === "") planMode = !planMode;
          else if (arg === "on") planMode = true;
          else if (arg === "off") planMode = false;
          else {
            print("usage: /plan [on|off]\n");
            break;
          }
          term?.setPlan(planMode);
          print(planMode ? "plan mode: on (read-only)\n" : "plan mode: off\n");
          break;
        }
        case "skills": {
          flushText();
          flushTools();
          const arg = m.args.trim();
          if (arg === "" || arg === "list") {
            if (!skillList.length) print("no skills available\n");
            else {
              const builtins: Record<string, true> = {
                exit: true, model: true, thinking: true, resume: true, context: true, clear: true, undo: true,
                compact: true, remember: true, memory: true, providers: true, tasks: true, plan: true,
                skills: true, skill: true, mcp: true, plugins: true,
              };
              const rows = skillList.map((sk) => {
                const hint = sk.argumentHint ? ` ${sk.argumentHint}` : "";
                const row = `- ${sk.name}${hint} [${sk.scope}]: ${sk.description}`;
                return builtins[sk.name] === true ? `${row} (use /skill ${sk.name})` : row;
              });
              print(`${rows.join("\n")}\n`);
            }
            for (const w of skillWarnings) print(`⚠ skill ${clean(w.path)}: ${clean(w.reason)}\n`);
            break;
          }
          if (arg === "reload") {
            await refreshLiveSkills();
            print(`skills reloaded (${skillList.length})\n`);
            for (const w of skillWarnings) print(`⚠ skill ${clean(w.path)}: ${clean(w.reason)}\n`);
            break;
          }
          if (arg.startsWith("read ")) {
            const name = arg.slice("read ".length).trim();
            const entry = skillList.find((sk) => sk.name === name);
            if (!entry) {
              print(`unknown skill "${clean(name)}" (see /skills list)\n`);
              break;
            }
            try {
              const body = await readSkill(entry);
              print(clean(body).replace(/\n?$/, "\n"));
            } catch (e) {
              print(`skill failed: ${clean(errText(e))}\n`);
            }
            break;
          }
          break;
        }
        case "skill": {
          flushText();
          flushTools();
          if (busy) {
            refuseBusy("skill");
            break;
          }
          const rest = m.args.trim();
          if (!rest) {
            print("usage: /skill <name> [args]\n");
            break;
          }
          const sp = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
          const name = sp?.[1] ?? "";
          const skillArgs = sp?.[2] ?? "";
          const entry = skillList.find((sk) => sk.name === name);
          if (!entry) {
            print(`unknown skill "${clean(name)}" (see /skills list)\n`);
            break;
          }
          try {
            const body = await readSkill(entry);
            const expanded = expandSkillPrompt(entry, body, skillArgs);
            print(`running skill ${entry.name}\n`);
            await startPrompt(expanded, `/skill ${rest}`);
          } catch (e) {
            print(`skill failed: ${clean(errText(e))}\n`);
            if (!term) print("› ");
          }
          break;
        }
        case "mcp": {
          flushText();
          flushTools();
          if (busy) {
            refuseBusy("mcp");
            break;
          }
          const arg = m.args.trim();
          const statusLines = (only?: string) => {
            const rows = (mcpManager?.servers() ?? []).filter((s) => !only || s.name === only);
            if (!rows.length) return only ? `unknown MCP server "${clean(only)}"` : "no MCP servers configured";
            return rows
              .map((s) => {
                const bits = [s.name, s.status, s.transport, `${s.toolCount} tool${s.toolCount === 1 ? "" : "s"}`];
                if (s.error) bits.push(`error: ${clean(s.error)}`);
                return bits.join(" · ");
              })
              .join("\n");
          };
          if (arg === "" || arg === "list") {
            print(`${statusLines()}\n`);
            break;
          }
          if (arg === "reconnect" || arg.startsWith("reconnect ")) {
            const target = arg === "reconnect" ? undefined : arg.slice("reconnect ".length).trim();
            if (!mcpManager) {
              print(`${statusLines(target)}\n`);
              break;
            }
            if (target && !mcpManager.servers().some((s) => s.name === target)) {
              print(`unknown MCP server "${clean(target)}"\n`);
              break;
            }
            const seenWarnings = mcpManager.warnings().length;
            await mcpManager.reconnect(target);
            for (const w of mcpManager.warnings().slice(seenWarnings)) print(`⚠ ${clean(w)}\n`);
            toolsHash = computeToolsHash();
            tracker.reset();
            setMeter();
            print(`${statusLines(target)}\n`);
            break;
          }
          print("usage: /mcp [list | reconnect [server]]\n");
          break;
        }
        case "plugins": {
          flushText();
          flushTools();
          if (busy) {
            refuseBusy("plugins");
            break;
          }
          const arg = m.args.trim();
          if (arg === "" || arg === "list") {
            print(`${pluginsSummary(pluginState)}\n`);
            break;
          }
          if (arg === "reload") {
            const trusted = await isProjectTrusted(cwd, { home: configHome }).catch(() => false);
            pluginState = await loadPluginTools({
              cwd,
              home: configHome,
              env: { ...mcpConfigEnv, HOME: configHome, USERPROFILE: configHome },
              trusted,
              bustCache: true,
            }).catch((e) => ({ tools: [], files: [], warnings: [`plugin reload failed: ${errText(e)}`], skippedProject: false }));
            toolsHash = computeToolsHash();
            tracker.reset();
            setMeter();
            print(`${pluginsSummary(pluginState)}\n`);
            break;
          }
          print("usage: /plugins [list | reload]\n");
          break;
        }
        case "compact": {
          if (busy) {
            refuseBusy("compact");
            break;
          }
          flushText();
          flushTools();
          busy = true;
          term?.setBusy(true);
          term?.setActivity("Compacting");
          const ctl = new AbortController();
          cmdAbort = ctl;
          try {
            const compactOpts = {
              provider,
              contextWindow: cfg.contextWindow,
              system,
              previousSummary,
              focus: m.args || undefined,
              signal: ctl.signal,
            };
            const res = await compactMessages(agent.messages, compactOpts);
            if (res.skipped) {
              // The sanity guard rejected the summary: the history was not replaced, so nothing is persisted.
              print(`compact: ${res.warning ?? "compaction summary did not reduce context size; kept original history"}\n`);
              break;
            }
            if (res.chunks === 0) {
              print(`compact: ${res.warning ?? "nothing to compact"}\n`);
              break;
            }
            const firstKept = agent.messages[res.firstKeptIndex];
            const firstKeptEntryId = firstKept ? entryIdFor(firstKept) : null;
            if (session) {
              await session.appendCompaction({
                summary: res.summary,
                firstKeptEntryId,
                tokensBefore: res.tokensBefore,
                tokensAfter: res.tokensAfter,
                ...(res.chunks && { chunks: res.chunks }),
              }).catch(warnSession);
            }
            previousSummary = res.summary || undefined;
            const distilled = await distillMemoryFromSummary(cwd, res.summary).catch(() => undefined);
            if (distilled && (distilled.notesAdded > 0 || distilled.notesUpdated > 0)) {
              const counts = [
                distilled.notesAdded > 0 ? `+${distilled.notesAdded} added` : "",
                distilled.notesUpdated > 0 ? `~${distilled.notesUpdated} updated` : "",
              ].filter(Boolean).join(", ");
              const topics = distilled.updatedTopics.length ? ` (${distilled.updatedTopics.join(", ")})` : "";
              print(`memory: ${counts}${topics}\n`);
            }
            agent.replaceMessages(res.messages);
            tracker.reset();
            await transcriptOut(agent.messages); // the compacted history replaces the live transcript too
            setMeter();
            print(`compacted: ${res.tokensBefore} → ${res.tokensAfter} tokens (${res.chunks} chunk(s))\n`);
          } catch (e) {
            print(ctl.signal.aborted ? "compact aborted\n" : `compact failed: ${clean(errText(e))}\n`);
          } finally {
            busy = false;
            cmdAbort = undefined;
            term?.setActivity(undefined);
            term?.setBusy(false);
          }
          break;
        }
        case "remember": {
          flushText();
          flushTools();
          if (!m.args) {
            print("usage: /remember [global:] [topic:] <note>\n");
            break;
          }
          let scope: MemoryScope = "project";
          let topic = "decisions";
          let note = m.args;
          // An explicit `topic: <note>` names the shard in both forms. A bare `topic <note>` names it only in the tight
          // `global:<topic> <note>` form: a whitespace right after `global:` means the rest is the note, so
          // `/remember global: always use bun test` stays in the default `decisions` shard instead of naming `always`.
          const colonTopic = /^([a-z0-9][a-z0-9-]{0,47}):\s+([\s\S]+)$/;
          const tightTopic = /^([a-z0-9][a-z0-9-]{0,47})(?::\s*|\s+)([\s\S]+)$/;
          if (m.args.startsWith("global:")) {
            scope = "global";
            const tail = m.args.slice("global:".length);
            const spaced = /^\s/.test(tail);
            const named = spaced ? tail.trim().match(colonTopic) : tail.match(tightTopic);
            if (named && isValidTopic(named[1]!)) {
              topic = named[1]!;
              note = named[2]!.trim();
            } else {
              note = tail.trim();
            }
          } else {
            // Existing project grammar, unchanged: only a `topic:` prefix names the shard.
            const prefixed = m.args.match(/^([a-z0-9][a-z0-9-]{0,47}):\s+(.+)$/s);
            if (prefixed && isValidTopic(prefixed[1]!)) {
              topic = prefixed[1]!;
              note = prefixed[2]!;
            }
          }
          if (!note) {
            print("usage: /remember [global:] [topic:] <note>\n");
            break;
          }
          try {
            const r = await appendMemoryNote(cwd, topic, note, { scope });
            const where = scope === "global" ? `memory/_global/${topic}.md` : `memory/${topic}.md`;
            print(r.added ? `remembered in ${where}\n` : `already in ${where}\n`);
          } catch (e) {
            print(`remember failed: ${clean(errText(e))}\n`);
          }
          break;
        }
        case "memory": {
          flushText();
          flushTools();
          const arg = m.args.trim();
          const usage = "usage: /memory [list | read [global:]<topic> | search <query> | recall <query> | delete [global:]<topic> <match>]\n";
          const scopedTopic = (raw: string): { scope: MemoryScope; topic: string } => {
            const value = raw.trim();
            return value.startsWith("global:")
              ? { scope: "global", topic: value.slice("global:".length).trim() }
              : { scope: "project", topic: value };
          };
          const shardLabel = (scope: MemoryScope, topic: string) =>
            scope === "global" ? `memory/_global/${topic}.md` : `memory/${topic}.md`;
          if (arg === "" || arg === "list") {
            try {
              const project = await listShards(cwd, { scope: "project" });
              const global = await listShards(cwd, { scope: "global" });
              if (!project.length && !global.length) print("no memory shards yet\n");
              else {
                const rows = [
                  ...project.map((s) => `memory/${s.topic}.md · ${s.lines} lines · ${s.chars} chars\n  ${clean(s.summary || "(no summary)")}`),
                  ...global.map((s) => `memory/_global/${s.topic}.md · ${s.lines} lines · ${s.chars} chars\n  ${clean(s.summary || "(no summary)")}`),
                ];
                print(`${rows.join("\n")}\n`);
              }
            } catch (e) {
              print(`memory failed: ${clean(errText(e))}\n`);
            }
            break;
          }
          const space = arg.indexOf(" ");
          const verb = space < 0 ? arg : arg.slice(0, space);
          const rest = space < 0 ? "" : arg.slice(space + 1).trim();
          if (verb === "read") {
            const { scope, topic } = scopedTopic(rest);
            if (!topic) {
              print(usage);
              break;
            }
            if (!isValidTopic(topic)) {
              print(`invalid topic "${clean(topic)}" (lowercase letters, digits, dashes)\n`);
              break;
            }
            try {
              const text = await readShard(cwd, topic, { scope });
              if (text === undefined) {
                print(scope === "global" ? `no global memory shard "${clean(topic)}"\n` : `no memory shard "${clean(topic)}"\n`);
              } else print(clean(text).replace(/\n?$/, "\n"));
            } catch (e) {
              print(`memory failed: ${clean(errText(e))}\n`);
            }
            break;
          }
          if (verb === "search" || verb === "recall") {
            if (!rest) {
              print(usage);
              break;
            }
            try {
              if (verb === "search") {
                const hits = await searchMemory(cwd, rest, { scope: "all" });
                if (!hits.length) print(`no memory matches for "${clean(rest)}"\n`);
                else print(`${hits.map((h) => `[${h.scope}:${h.topic}:${h.line}] ${clean(h.text)}`).join("\n")}\n`);
              } else {
                const hits = await recallMemory(cwd, rest, { scope: "all" });
                if (!hits.length) print(`no relevant memory found for "${clean(rest)}"\n`);
                else print(`${hits.map((h) => `[${h.scope}:${h.topic}${h.date ? ` ${h.date}` : ""}] ${clean(h.note).replace(/\s*\n+\s*/g, " ")}`).join("\n")}\n`);
              }
            } catch (e) {
              print(`memory failed: ${clean(errText(e))}\n`);
            }
            break;
          }
          if (verb === "delete") {
            const parts = rest.match(/^(\S+)\s+([\s\S]+)$/);
            if (!parts) {
              print(usage);
              break;
            }
            const { scope, topic } = scopedTopic(parts[1]!);
            if (!isValidTopic(topic)) {
              print(`invalid topic "${clean(topic)}" (lowercase letters, digits, dashes)\n`);
              break;
            }
            try {
              const r = await deleteMemoryNote(cwd, topic, parts[2]!, { scope });
              print(r.shardRemoved
                ? `deleted note and removed empty shard ${shardLabel(scope, topic)}\n`
                : `deleted note from ${shardLabel(scope, topic)}\n`);
            } catch (e) {
              print(`memory failed: ${clean(errText(e))}\n`);
            }
            break;
          }
          print(usage);
          break;
        }
        case "help": {
          flushText();
          flushTools();
          print(`${formatHelp()}\n`);
          break;
        }
        case "status": {
          flushText();
          flushTools();
          const st = tracker.status(agent.messages, fingerprint());
          print(`${formatStatus({
            provider: activeProvider?.name,
            protocol: cfg.protocol ?? DEFAULT_PROTOCOL,
            model: cfg.model,
            thinking: formatThinking(cfg.reasoningFormat, cfg.reasoningEffort).split("\n")[0]!.replace(/^thinking: /, ""),
            showReasoning,
            contextUsed: fmtTokens(st.used),
            contextLimit: fmtTokens(st.limit),
            contextPercent: st.percent,
            contextSource,
            compactLimit: fmtTokens(st.compactLimit),
            softCap: softCap === null ? "off" : typeof softCap === "number" ? fmtTokens(softCap) : undefined,
            cacheHitRate: st.cacheHitRate,
            sessionId: session?.id,
            messageCount: agent.messages.length,
            promptTokens: fmtTokens(sessionUsage.prompt),
            completionTokens: fmtTokens(sessionUsage.completion),
            cachedTokens: fmtTokens(sessionUsage.cached),
            usageCalls: sessionUsage.calls,
            planMode,
            tasksDone: currentTasks.filter((t) => t.status === "done").length,
            tasksTotal: currentTasks.length,
            skillsCount: skillList.length,
            pluginsCount: pluginState.tools.length,
            mcpCount: mcpManager?.servers().length ?? 0,
          })}\n`);
          break;
        }
        case "diff": {
          flushText();
          flushTools();
          if (busy) {
            refuseBusy("diff");
            break;
          }
          const mode = m.args.trim();
          const diffArgs = mode === "--stat" ? ["diff", "--stat"] : mode === "staged" ? ["diff", "--cached"] : ["diff"];
          const ctl = new AbortController();
          cmdAbort = ctl;
          const timer = setTimeout(() => ctl.abort(), 5_000);
          try {
            const insideProc = spawnTool(["git", "rev-parse", "--is-inside-work-tree"], {
              cwd, stdout: "pipe", stderr: "ignore", stdin: "ignore", signal: ctl.signal,
            });
            const [insideOut, insideCode] = await Promise.all([new Response(insideProc.stdout).text(), insideProc.exited]);
            if (insideCode !== 0 || insideOut.trim() !== "true") {
              print("diff: not a git repository\n");
              break;
            }
            const proc = spawnTool(["git", ...diffArgs], {
              cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", signal: ctl.signal,
            });
            const [diffOut, diffErr, diffCode] = await Promise.all([
              new Response(proc.stdout).text(),
              new Response(proc.stderr).text(),
              proc.exited,
            ]);
            if (diffCode !== 0) {
              print(`diff failed: ${clean(diffErr.trim() || `git exited ${diffCode}`)}\n`);
              break;
            }
            if (!diffOut.trim()) {
              print(mode === "staged" ? "no staged changes\n" : "working tree clean (no diff)\n");
              break;
            }
            const DIFF_CAP = 64 * 1024;
            if (diffOut.length > DIFF_CAP) {
              print(`${clean(diffOut.slice(0, DIFF_CAP))}\n… [diff truncated at 64 KB]\n`);
            } else {
              print(`${clean(diffOut)}${diffOut.endsWith("\n") ? "" : "\n"}`);
            }
          } catch (e) {
            print(`diff failed: ${clean(errText(e))}\n`);
          } finally {
            clearTimeout(timer);
            cmdAbort = undefined;
          }
          break;
        }
        case "export": {
          flushText();
          flushTools();
          if (busy) {
            refuseBusy("export");
            break;
          }
          if (!agent.messages.length) {
            print("nothing to export (conversation is empty)\n");
            break;
          }
          const targetRel = m.args || `mte-session-${(session?.id ?? "current").slice(0, 8)}.md`;
          try {
            const real = realTargetIn(cwd, targetRel, [realOrResolve(envFile), providerFileReal()]);
            const md = formatSessionMarkdown(agent.messages, {
              sessionId: session?.id,
              model: cfg.model,
              cwd,
            });
            await replaceFile(real, md);
            print(`exported ${agent.messages.length} messages to ${clean(targetRel)}\n`);
          } catch (e) {
            print(`export failed: ${clean(errText(e))}\n`);
          }
          break;
        }
        case "providers": {
          if (busy) {
            refuseBusy("providers");
            break;
          }
          flushText();
          flushTools();
          await providerCommand(m.args);
          break;
        }
        default: {
          const _: never = m.name; // a new command in routeInput needs its own branch here, or this fails to compile
        }
      }
      if (!busy && !term) print("› ");
    }
  }
  await stop("stdin closed"); // EOF during a turn is a failure; EOF while idle is a normal end
}

// ---- `mte providers …`: the CLI side of the store (no session, no bar). Declared after `main` so the REPL code reads first. ----

// Read one line from a pipe or a terminal, for the `mte providers` wizard. A closed stdin ends the wizard (undefined).
async function readLine(prefix: string): Promise<string | undefined> {
  const rl = wizardRl();
  out(prefix);
  const r = await rl.next();
  if (r.done) { out("\n"); return undefined; }
  return r.value;
}

// ONE readline for the whole wizard: creating a second one on the same stdin drops a line the first one already buffered (a pipe
// delivers the whole answer at once), so the questions would go out of step.
let wizardLines: AsyncIterator<string> | undefined;
let wizardIf: ReturnType<typeof createInterface> | undefined;
const wizardRl = () => (wizardLines ??= (wizardIf = createInterface({ input: process.stdin }))[Symbol.asyncIterator]());

// Detach the wizard's readline before another reader takes the stream. readline keeps the stream flowing and echoes nothing back to
// it, so a raw-mode read started while it lives would interleave its bytes with readline's own buffer (and its line discipline).
// Closing it is the only state change readline's `question()` allows before it is written to, and the next `readLine()` builds a
// fresh one, so the remaining answers still arrive in order.
function closeWizard(): void {
  const rl = wizardIf;
  wizardIf = undefined;
  wizardLines = undefined;
  try { rl?.close(); } catch { /* already closed by EOF */ }
}

// A masked line for an API key: raw mode (no echo), keys read one event at a time, `•` per grapheme drawn after the prompt. A
// terminal that refuses raw mode falls back to the plain reader (the key is then visible while typing, but the wizard still works).
async function readMasked(prefix: string): Promise<string | undefined> {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return readLine(prefix);
  closeWizard();
  out(prefix);
  let state: PromptState = { text: "", cursor: 0 };
  const bullets = (s: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)].length;
  const draw = () => out(`\r${prefix}${"•".repeat(bullets(state.text))}\x1b[K`);
  // A key can split a multi-byte character or an escape sequence across two reads: the pending bytes wait for the next chunk.
  const decoder = new TextDecoder();
  let pending = "";
  return await new Promise<string | undefined>((resolve) => {
    let settled = false;
    let escTimer: ReturnType<typeof setTimeout> | undefined;
    // `rest` is an unfinished escape sequence: after this long it is a lone Esc, and a lone Esc cancels (a real sequence
    // arrives whole, or its next chunk follows at once).
    const flushPending = () => {
      pending = "";
      if (escTimer) { clearTimeout(escTimer); escTimer = undefined; }
    };
    // The reader set belongs to this ONE read: readline is gone, so no byte is read twice.
    const finish = (v: string | undefined): void => {
      if (settled) return;
      settled = true;
      flushPending();
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("close", onEnd);
      process.off("SIGINT", onSigint);
      try { stdin.setRawMode(false); } catch { /* the tty is already gone */ }
      stdin.pause(); // it was flowing only for this read: a later readline resumes it
      out("\n");
      resolve(v);
    };
    const feed = (): void => {
      const par = parseKeys(pending);
      pending = par.rest;
      for (const k of par.events) {
        const r = promptEdit(state, k);
        state = r.state;
        if (r.cancel) { finish(undefined); return; }
        if (r.submit !== undefined) { finish(r.submit); return; }
        draw();
      }
      if (pending) {
        if (escTimer) clearTimeout(escTimer);
        escTimer = setTimeout(() => { const p = pending; flushPending(); if (p === "\x1b") finish(undefined); }, 50);
      }
    };
    function onData(chunk: Buffer): void {
      pending += decoder.decode(chunk, { stream: true });
      feed();
    }
    const onEnd = () => finish(undefined);
    const onSigint = () => finish(undefined); // Ctrl+C is a signal in raw mode, not a key
    stdin.setRawMode(true); // WITHOUT this the terminal echoes every byte of the key
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("close", onEnd);
    process.on("SIGINT", onSigint);
    stdin.resume();
    draw();
  });
}

// `mte providers …`: manage the store without starting the session. Every command prints its own result and returns an exit code;
// `die()` handles a thrown error (one line, no stack).
async function providersCli(argv: string[]): Promise<number> {
  const { values, positionals } = parseProviderArgs(argv);
  const [sub = "list", ...rest] = positionals;
  const file = providersPath();
  try {
    if (values.help || sub === "help") {
      out(`${PROVIDERS_USAGE}\n`);
      return 0;
    }
    // Every command reads the store first: the active row and the profile being edited must be the ones on disk now.
    const loaded = await loadProviders(file);
    if (loaded.warning) out(`⚠ ${loaded.warning}\n`);
    const store = loaded.store;
    switch (sub) {
      case "list":
        out(`${formatProviderList(store, undefined, Boolean(process.stdout.isTTY) && !process.env.NO_COLOR)}\n`);
        return 0;
      case "presets":
        out(`${formatPresetList(Boolean(process.stdout.isTTY) && !process.env.NO_COLOR)}\n`);
        return 0;
      case "show": {
        const name = rest[0] ?? store.active;
        if (!name) throw new Error(store.providers.length ? "usage: mte providers show <name>" : "no saved providers; add one with `mte providers add`");
        const p = store.providers.find((x) => x.name === name);
        if (!p) throw new Error(`no provider "${name}" (see \`mte providers list\`)`);
        out(`${formatProviderDetail(p, Boolean(process.stdout.isTTY) && !process.env.NO_COLOR)}\n`);
        return 0;
      }
      case "use": {
        const name = rest[0];
        if (!name) throw new Error("usage: mte providers use <name>");
        const next = setActiveProvider(store, name);
        await saveProviders(file, next);
        out(`active provider: ${clean(name)}\n`);
        return 0;
      }
      case "remove":
      case "rm": {
        const name = rest[0];
        if (!name) throw new Error("usage: mte providers remove <name> [--yes]");
        const victim = store.providers.find((x) => x.name === name);
        if (!victim) throw new Error(`no provider "${name}" (see \`mte providers list\`)`);
        if (!values.yes) {
          const answer = await readLine(`remove provider "${clean(victim.name)}" (${clean(hostOf(victim.baseUrl))}) and its key? [y/N] `);
          if (parseApproval(answer ?? "") !== "yes") { out("cancelled\n"); return 0; }
        }
        await saveProviders(file, removeProvider(store, victim.name));
        out(`removed provider "${clean(victim.name)}"\n`);
        return 0;
      }
      case "add":
      case "edit":
        return sub === "add" ? await providersAdd(file, store, rest[0], values) : await providersEdit(file, store, rest[0], values);
      default:
        throw new Error(`unknown command "${clean(sub)}"\n${PROVIDERS_USAGE}`);
    }
  } catch (e) {
    return die(e, ` (${file})`);
  }
}

// A first line of "how do I run mte now": the profile is usable, and the API key is never printed.
const wired = (p: ProviderProfile) => `provider "${clean(p.name)}" is active: mte now uses ${clean(hostOf(p.baseUrl))}${p.model ? ` · model ${clean(p.model)}` : ""}`;

async function providersAdd(file: string, store: ProvidersStore, arg: string | undefined, f: ReturnType<typeof parseProviderArgs>["values"]): Promise<number> {
  if (f.format !== undefined && !isFormat(f.format)) throw new Error(`invalid --format "${clean(f.format)}" (use ${FORMATS.join(", ")})`);
  const protocol = protocolFlag(f.protocol);
  const preset = arg === undefined ? undefined : presetByName(arg);
  const name = preset?.name ?? arg ?? "";
  if (name && !isValidProviderName(name)) throw new Error(`invalid provider name "${clean(name)}" (lowercase letters, digits, dot, dash, underscore; max 48)`);
  // The flags that make an add fully non-interactive. `--key ""` is the explicit "no key" (a local router) and is not a prompt.
  const flagged = name !== "" && (f.url !== undefined || preset !== undefined || f.key !== undefined || protocol !== undefined || f["extra-body"] !== undefined);
  let profile: ProviderProfile;
  if (flagged) {
    // `--key` is user input like a pasted answer: a copy that carried a space must not become an Authorization header the
    // router rejects. The trim happens here, at the boundary; a saved key is never altered on READ (it is opaque on disk).
    const made = profileFrom({ name, preset, baseUrl: f.url, apiKey: f.key?.trim(), protocol, format: f.format });
    if (typeof made === "string") throw new Error(made);
    profile = made;
    if (f["auth-header"] !== undefined) profile.authHeader = f["auth-header"];
    if (f["auth-scheme"] !== undefined) profile.authScheme = f["auth-scheme"];
    const headers = headerFlags(f.header);
    if (f.header !== undefined) profile.headers = headers;
    if (f["extra-body"] !== undefined) {
      const extraBody = parseExtraBody(f["extra-body"], "extraBody", EXTRA_BODY_JSON_HINT, profile.protocol);
      if (Object.keys(extraBody).length) profile.extraBody = extraBody; else delete profile.extraBody;
    }
    if (f.model !== undefined) profile.model = f.model;
    if (profile.authHeader === "") delete profile.authHeader;
    if (profile.headers && !Object.keys(profile.headers).length) delete profile.headers;
    const err = validateProfile(profile);
    if (err) throw new Error(err);
  } else {
    // The wizard: name, URL, key, auth header, auth scheme, protocol, format (chat-completions only), model. Enter keeps the
    // value shown; a preset fills its own protocol and auth fields, EOF stops before saving.
    out(`Adding a provider (Enter keeps the value shown, Ctrl+C stops)\n`);
    let pick = arg;
    if (!pick) {
      out(`presets: ${PROVIDER_PRESETS.map((p) => p.name).join(", ")}\n`);
      const answer = await readLine("preset or name [custom]: ");
      if (answer === undefined) return 0;
      pick = answer.trim() || "custom";
    }
    const chosen = presetByName(pick);
    let pname = chosen?.name ?? (pick === "custom" ? "" : pick);
    if (!pname) {
      const answer = await readLine("name: ");
      if (answer === undefined) return 0;
      pname = answer.trim();
    }
    if (!isValidProviderName(pname)) throw new Error(`invalid provider name "${clean(pname)}" (lowercase letters, digits, dot, dash, underscore; max 48)`);
    const url = await readLine(`base URL [${chosen?.baseUrl ?? ""}]: `);
    if (url === undefined) return 0;
    const baseUrl = url.trim() || chosen?.baseUrl;
    if (!baseUrl) throw new Error("a base URL is required");
    const key = await readMasked("API key (hidden, Enter for none): ");
    if (key === undefined) return 0;
    // A pasted key often carries the copy's trailing space: trim at the input boundary only (the store keeps a key opaque).
    const apiKey = key.trim();
    if (chosen?.requiresKey && !apiKey) throw new Error(`the ${chosen.name} preset needs an API key`);
    profile = {
      name: pname,
      baseUrl,
      apiKey,
      ...(chosen?.protocol ? { protocol: chosen.protocol } : {}),
      ...(chosen?.authHeader ? { authHeader: chosen.authHeader } : {}),
      ...(chosen?.authScheme !== undefined ? { authScheme: chosen.authScheme } : {}),
      ...(chosen?.headers ? { headers: { ...chosen.headers } } : {}),
      reasoningFormat: chosen?.reasoningFormat ?? DEFAULT_FORMAT,
    };
    const headerBefore = profile.authHeader;
    const header = await readLine(`auth header [${profile.authHeader ?? "Authorization"}]: `);
    if (header === undefined) return 0;
    if (header.trim()) {
      if (header.trim().toLowerCase() === "authorization") delete profile.authHeader;
      else profile.authHeader = header.trim();
    }
    // A scheme inherited from the preset belongs to the preset's header. When the header changes, drop it so Enter at
    // the scheme prompt accepts the NEW header's default (Bearer for Authorization, no prefix for any other header)
    // instead of silently keeping the preset's raw-key "".
    if ((profile.authHeader ?? undefined) !== headerBefore) delete profile.authScheme;
    const schemeDefault = profile.authHeader ? "(none)" : "Bearer";
    const scheme = await readLine(`auth scheme [${schemeDefault}]: `);
    if (scheme === undefined) return 0;
    if (scheme.trim().toLowerCase() === "none") profile.authScheme = "";
    else if (scheme.trim()) profile.authScheme = scheme.trim();
    const protocolAnswer = await readLine(`protocol [${protocolOf(profile)}]: `);
    if (protocolAnswer === undefined) return 0;
    if (protocolAnswer.trim()) {
      const p = protocolAnswer.trim().toLowerCase();
      if (!isProtocol(p)) throw new Error(`invalid protocol "${clean(protocolAnswer)}" (use ${PROTOCOLS.join(", ")})`);
      profile.protocol = p;
    }
    if (protocolOf(profile) === DEFAULT_PROTOCOL) {
      const format = await readLine(`format [${profile.reasoningFormat}]: `);
      if (format === undefined) return 0;
      const fmt = format.trim();
      if (fmt) {
        if (!isFormat(fmt)) throw new Error(`invalid format "${clean(fmt)}" (use ${FORMATS.join(", ")})`);
        profile.reasoningFormat = fmt;
      }
    }
    const model = await readLine("default model [none]: ");
    if (model === undefined) return 0;
    if (model.trim()) profile.model = model.trim();
    const err = validateProfile(profile);
    if (err) throw new Error(err);
  }
  // The first profile is always activated; `--use` activates any profile. "First" means the store held no profile: with an
  // `active: null` and saved rows, a new profile is only added (the user's choice not to activate one is respected) unless --use.
  const first = store.providers.length === 0;
  const next = upsertProvider(store, profile, first || Boolean(f.use));
  await saveProviders(file, next);
  out(`${profileSaved(profile)}\n`);
  if (next.active === profile.name) out(`${wired(profile)}\n`);
  return 0;
}

async function providersEdit(file: string, store: ProvidersStore, name: string | undefined, f: ReturnType<typeof parseProviderArgs>["values"]): Promise<number> {
  if (f.format !== undefined && !isFormat(f.format)) throw new Error(`invalid --format "${clean(f.format)}" (use ${FORMATS.join(", ")})`);
  const protocol = protocolFlag(f.protocol);
  const target = name ?? store.active;
  if (!target) throw new Error("usage: mte providers edit <name>");
  const base = store.providers.find((x) => x.name === target);
  if (!base) throw new Error(`no provider "${target}" (see \`mte providers list\`)`);
  const headers = f.header === undefined ? undefined : headerFlags(f.header);
  const flagMode = f.url !== undefined || f.key !== undefined || protocol !== undefined || f["auth-header"] !== undefined
    || f["auth-scheme"] !== undefined || headers !== undefined || f["extra-body"] !== undefined || f.format !== undefined || f.model !== undefined;
  let profile: ProviderProfile;
  if (flagMode) {
    const next = withFields(base, {
      ...(f.url !== undefined && { baseUrl: f.url }),
      ...(f.key !== undefined && { apiKey: f.key.trim() }),
      ...(protocol !== undefined && { protocol }),
      ...(f["auth-header"] !== undefined && { authHeader: f["auth-header"] }),
      ...(f["auth-scheme"] !== undefined && { authScheme: f["auth-scheme"] }),
      ...(headers !== undefined && { headers }),
      ...(f["extra-body"] !== undefined && { extraBody: parseExtraBody(f["extra-body"], "extraBody", EXTRA_BODY_JSON_HINT, protocol ?? base.protocol) }),
      ...(f.format !== undefined && { format: f.format }),
      ...(f.model !== undefined && { model: f.model }),
    });
    if (typeof next === "string") throw new Error(next);
    profile = next;
  } else {
    // Interactive: every field shows its current value; an empty Enter keeps it. The key is masked, and Enter keeps it.
    out(`Editing provider "${clean(base.name)}" (Enter keeps the value shown)\n`);
    const url = await readLine(`base URL [${base.baseUrl}]: `);
    if (url === undefined) return 0;
    const key = await readMasked(`API key [${maskApiKey(base.apiKey)}]: `);
    if (key === undefined) return 0;
    // Same rule as add: a pasted key loses its stray leading/trailing blanks here, never on disk.
    const trimmedKey = key.trim();
    const header = await readLine(`auth header [${base.authHeader ?? "Authorization"}]: `);
    if (header === undefined) return 0;
    const scheme = await readLine(`auth scheme [${base.authScheme !== undefined ? base.authScheme || "none" : "(default)"}]: `);
    if (scheme === undefined) return 0;
    const protocolAnswer = await readLine(`protocol [${protocolOf(base)}]: `);
    if (protocolAnswer === undefined) return 0;
    const typedProtocol = protocolAnswer.trim().toLowerCase();
    if (typedProtocol && !isProtocol(typedProtocol)) throw new Error(`invalid protocol "${clean(protocolAnswer)}" (use ${PROTOCOLS.join(", ")})`);
    const nextProtocol = typedProtocol || protocolOf(base);
    let fmt = "";
    if (nextProtocol === DEFAULT_PROTOCOL) {
      const format = await readLine(`format [${base.reasoningFormat}]: `);
      if (format === undefined) return 0;
      fmt = format.trim();
      if (fmt && !isFormat(fmt)) throw new Error(`invalid format "${clean(fmt)}" (use ${FORMATS.join(", ")})`);
    }
    const model = await readLine(`default model [${base.model ?? "none"}]: `);
    if (model === undefined) return 0;
    const next = withFields(base, {
      ...(url.trim() && { baseUrl: url.trim() }),
      ...(trimmedKey && { apiKey: trimmedKey }),
      ...(typedProtocol && { protocol: typedProtocol as Protocol }),
      ...(header.trim() && { authHeader: header.trim() }),
      ...(scheme.trim() && { authScheme: scheme.trim().toLowerCase() === "none" ? "" : scheme.trim() }),
      ...(fmt && { format: fmt as Format }),
      ...(model.trim() && { model: model.trim() }),
    });
    if (typeof next === "string") throw new Error(next);
    profile = next;
  }
  await saveProviders(file, upsertProvider(store, profile));
  out(`${profileSaved(profile)}\n`);
  return 0;
}

if (import.meta.main) await main();
