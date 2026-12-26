// Headless single-turn print mode (`mte -p` / `--print`). See docs/plan-print-mode.md.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { createAgent, errText, type Agent, type AgentEvent, type Approval } from "./agent.ts";
import type { Config } from "./config.ts";
import { createContextTracker } from "./context.ts";
import { connectMcpServers, filterMcpConfigEnv, type McpManager } from "./mcp.ts";
import { loadPluginTools, pluginFiles, type PluginLoadResult } from "./plugins.ts";
import { buildSystem } from "./prompt.ts";
import { createProvider, type Message, type ToolCall, type Usage } from "./provider.ts";
import {
  buildProtectedPaths, computeToolsHash, createLiveArtifacts, createSessionRuntime, createSubagentRunner,
  mergeActiveTools, scrubProcessSecrets, sha256Hex, type PendingCheckpoint,
} from "./runtime.ts";
import {
  buildSessionContext, captureGitSnapshot, createSession, loadSession, resolveSessionTarget, sessionDir, type SessionStore,
} from "./session.ts";
import { discoverSkills, hasProjectSkills, type SkillEntry, type SkillWarning } from "./skills.ts";
import { writeTasksMirror, type TaskBridge, type TaskItem } from "./tasks.ts";
import { tools } from "./tools/index.ts";
import { isInside, type Tool } from "./tools/guard.ts";
import { createTranscriptSync, createTranscriptWriter, type TranscriptSync } from "./transcript.ts";
import { isProjectTrusted, projectNonSkillTrustHash, trustProject } from "./trust.ts";
import { clean } from "./ui.ts";

export const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const MCP_CLOSE_TIMEOUT_MS = 1_000;
const DENY_HINT = "denied (non-interactive mode; pass --yes to auto-approve dangerous tools)";

export const USAGE = [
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
  "  --plan              Read-only plan mode; overrides --yes (requires --print)",
  "  -y, --yes           Auto-approve dangerous tools (requires --print)",
  "  --json              Emit NDJSON events on stdout (requires --print)",
  "  --max-turns <n>     Positive integer turn limit (requires --print)",
  "  --no-session        Do not write session or .live files (requires --print)",
  "  -h, --help          Show this help text and exit",
].join("\n");

export type CliFlags = {
  config?: string;
  setup?: boolean;
  continue?: boolean;
  resume?: string;
  print?: boolean;
  model?: string;
  plan?: boolean;
  yes?: boolean;
  json?: boolean;
  maxTurns?: number;
  noSession?: boolean;
  help?: boolean;
  positionals: string[];
};

export type PrintNdjsonEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_end"; call: ToolCall; result: string; error: boolean }
  | { type: "usage"; usage: Usage }
  | { type: "error"; message: string }
  | { type: "result"; ok: boolean; text: string; exitCode: 0 | 1 };

export type ResolveConfigFn = (
  flags: { config?: string; setup?: boolean },
  ask: (q: string, eof?: string) => Promise<string>,
  opts?: { nonInteractive?: boolean; onWarning?: (msg: string) => void },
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
      plan: { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      json: { type: "boolean" },
      "max-turns": { type: "string" },
      "no-session": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    return {
      help: true,
      config: values.config,
      setup: values.setup,
      continue: values.continue,
      resume: values.resume,
      print: values.print,
      model: values.model,
      plan: values.plan,
      yes: values.yes,
      json: values.json,
      noSession: values["no-session"],
      positionals,
    };
  }

  if (values.config === "") throw new Error("Option '--config' needs a file path");
  if (values.resume !== undefined && !values.resume.trim()) throw new Error("Option '--resume' needs a session id");
  if (values.model !== undefined && !values.model.trim()) throw new Error("Option '--model' needs a model name");
  if (values.continue && values.resume !== undefined) throw new Error("--continue cannot be combined with --resume");
  if ((values.continue || values.resume !== undefined) && values.setup) throw new Error("--continue/--resume cannot be combined with --setup");
  if ((values.continue || values.resume !== undefined) && values["no-session"]) throw new Error("--continue/--resume cannot be combined with --no-session");

  let maxTurns: number | undefined;
  if (values["max-turns"] !== undefined) {
    const raw = values["max-turns"].trim();
    if (!/^[1-9]\d*$/.test(raw)) throw new Error("Option '--max-turns' must be a positive integer");
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed)) throw new Error("Option '--max-turns' must be a positive integer");
    maxTurns = parsed;
  }

  if (values.print && values.setup) throw new Error("--print cannot be combined with --setup");

  if (!values.print) {
    if (values.json) throw new Error("Option '--json' requires --print");
    if (values.yes) throw new Error("Option '--yes' requires --print");
    if (values["no-session"]) throw new Error("Option '--no-session' requires --print");
    if (values.plan) throw new Error("Option '--plan' requires --print");
    if (values.model !== undefined) throw new Error("Option '--model' requires --print");
    if (values["max-turns"] !== undefined) throw new Error("Option '--max-turns' requires --print");
    if (positionals.length > 0) throw new Error(`Unexpected argument '${positionals[0]}'`);
  }

  return {
    ...(values.config !== undefined && { config: values.config }),
    ...(values.setup && { setup: true }),
    ...(values.continue && { continue: true }),
    ...(values.resume !== undefined && { resume: values.resume.trim() }),
    ...(values.print && { print: true }),
    ...(values.model !== undefined && { model: values.model.trim() }),
    ...(values.plan && { plan: true }),
    ...(values.yes && { yes: true }),
    ...(values.json && { json: true }),
    ...(maxTurns !== undefined && { maxTurns }),
    ...(values["no-session"] && { noSession: true }),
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

export function createPrintApprove(yes: boolean): (call: ToolCall, tool: Tool, signal: AbortSignal) => Promise<Approval> {
  return async () => (yes ? "yes" : "no");
}

function normalizedSecrets(secrets: readonly string[]): string[] {
  return [...new Set(secrets.filter((s) => typeof s === "string" && s.length >= 8))].sort((a, b) => b.length - a.length);
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  if (!text || secrets.length === 0) return text;
  const list = normalizedSecrets(secrets);
  if (list.length === 0) return text;
  let out = text;
  for (const secret of list) out = out.split(secret).join("[REDACTED]");
  return out;
}

function pendingSecretPrefixLen(text: string, list: readonly string[]): number {
  let maxKeep = 0;
  for (const secret of list) {
    const limit = Math.min(secret.length - 1, text.length);
    for (let k = limit; k > maxKeep; k--) {
      if (text.endsWith(secret.slice(0, k))) {
        maxKeep = k;
        break;
      }
    }
  }
  return maxKeep;
}

function createSecretStream(getSecrets: () => readonly string[], onChunk: (chunk: string) => void) {
  let buf = "";
  const emit = (final: boolean) => {
    if (!buf) return;
    const list = normalizedSecrets(getSecrets());
    if (list.length === 0) {
      const out = buf;
      buf = "";
      onChunk(out);
      return;
    }
    const redacted = redactSecrets(buf, list);
    if (final) {
      buf = "";
      onChunk(redacted);
      return;
    }
    const keep = pendingSecretPrefixLen(redacted, list);
    const ready = keep > 0 ? redacted.slice(0, -keep) : redacted;
    buf = keep > 0 ? redacted.slice(-keep) : "";
    if (ready) onChunk(ready);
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
  };
}

function sanitizeValue<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") return clean(redactSecrets(value, secrets)) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, secrets)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeValue(v, secrets);
    return out as T;
  }
  return value;
}

export function formatNdjsonEvent(event: PrintNdjsonEvent, secrets: readonly string[] = []): string {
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
  const writeStdout = o.stdout ?? ((s: string) => { void process.stdout.write(s); });
  const writeStderr = o.stderr ?? ((s: string) => { void process.stderr.write(s); });

  let secrets: string[] = [];
  let hadError = false;
  let aborted = false;
  let emittedError = false;
  let finalized = false;
  let fullText = "";
  let plainEmitted = false;
  let plainLastChar = "";

  const textStream = createSecretStream(
    () => secrets,
    (chunk) => {
      if (!chunk) return;
      if (flags.json) {
        writeStdout(formatNdjsonEvent({ type: "text", delta: chunk }, secrets));
      } else {
        const cleanChunk = Bun.stripANSI(chunk);
        if (!cleanChunk) return;
        plainEmitted = true;
        plainLastChar = cleanChunk.at(-1) ?? plainLastChar;
        writeStdout(cleanChunk);
      }
    },
  );

  let showReasoning = false;
  const reasoningStream = createSecretStream(
    () => secrets,
    (chunk) => {
      if (!chunk || !flags.json || !showReasoning) return;
      writeStdout(formatNdjsonEvent({ type: "reasoning", delta: chunk }, secrets));
    },
  );

  const flushStreams = () => {
    reasoningStream.flush();
    textStream.flush();
  };

  const warn = (msg: string) => {
    writeStderr(`⚠ ${clean(redactSecrets(msg, secrets))}\n`);
  };

  const emitError = (msg: string) => {
    hadError = true;
    const normalized = clean(redactSecrets(msg.replace(/\s+/g, " ").trim(), secrets));
    if (flags.json) {
      emittedError = true;
      writeStdout(formatNdjsonEvent({ type: "error", message: normalized }, secrets));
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
      writeStdout(formatNdjsonEvent({
        type: "result",
        ok: code === 0,
        text: clean(redactSecrets(fullText, secrets)),
        exitCode: code,
      }, secrets));
    }
  };

  const configWarnings: string[] = [];
  let cfg: Config;
  let envFile: string;
  try {
    const resolved = await o.resolveConfig(
      { config: flags.config, setup: false },
      async () => { throw new Error("interactive prompt is disabled in --print mode"); },
      { nonInteractive: true, onWarning: (msg) => configWarnings.push(msg) },
    );
    cfg = resolved.cfg;
    envFile = resolved.envFile;
  } catch (e) {
    for (const w of configWarnings) warn(w);
    emitError(errText(e));
    finalize(1);
    return 1;
  }

  secrets = [cfg.apiKey, cfg.tavilyApiKey, ...Object.values(cfg.extraHeaders ?? {})];
  showReasoning = cfg.showReasoning;
  for (const w of configWarnings) warn(w);

  if (flags.model) cfg.model = flags.model;
  if (!cfg.model.trim()) {
    emitError("No model selected. Set MODEL in config or pass --model <name>.");
    finalize(1);
    return 1;
  }

  scrubProcessSecrets(secrets);

  const envFileStat = await Bun.file(envFile).stat().catch((e: any) => {
    if (e?.code === "ENOENT") return undefined;
    throw e;
  });
  if (envFileStat && process.platform !== "win32" && (envFileStat.mode & 0o077)) {
    const kind = (envFileStat.mode & 0o044) ? "readable" : (envFileStat.mode & 0o022) ? "writable" : "accessible";
    warn(`config file is ${kind} by other users; chmod 600 ${envFile}`);
  }

  let mcpConfigEnv: Record<string, string | undefined> = {};
  try {
    mcpConfigEnv = filterMcpConfigEnv(parseEnv(await Bun.file(envFile).text()), secrets);
  } catch {
    mcpConfigEnv = {};
  }

  let startupWarnings: string[] = [];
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
    trustedNonSkillHash = projectTrusted
      ? await projectNonSkillTrustHash(cwd).catch(() => undefined)
      : undefined;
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
    const r = await discoverSkills(cwd, { home, allowProject: projectTrusted }).catch(() => ({ skills: [] as SkillEntry[], warnings: [] as SkillWarning[] }));
    skillList = r.skills;
    skillWarnings = r.warnings;
  };
  await refreshLiveSkills();

  let system: string;
  try {
    system = await buildSystem(cwd, { home, skills: skillList });
  } catch (e) {
    emitError(errText(e));
    finalize(1);
    return 1;
  }
  const systemHash = sha256Hex(system);

  let pluginState: PluginLoadResult = await loadPluginTools({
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
    if (closing) return;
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

  const protectedPaths = buildProtectedPaths(envFile, cwd, home);
  try {
    mcpManager = await connectMcpServers({
      cwd,
      home,
      configEnv: mcpConfigEnv,
      allowProject: projectTrusted,
      isProjectAllowed: () => isProjectTrusted(cwd, { home }),
      protectedPaths,
      onWarning: (w) => startupWarnings.push(w),
    }).catch((e) => {
      startupWarnings.push(`MCP startup failed: ${errText(e)}`);
      return undefined;
    });
    for (const w of skillWarnings) startupWarnings.push(`skill ${w.path}: ${w.reason}`);
    startupWarnings = [...new Set(startupWarnings)];
    for (const w of startupWarnings) warn(w);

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
    const activeTools = (): Tool[] => mergeActiveTools(effectiveBuiltIns, pluginState.tools, mcpManager?.tools() ?? []);
    const toolsHash = computeToolsHash(activeTools());
    const fingerprint = () => ({ model: cfg.model, systemHash, toolsHash });
    const tracker = createContextTracker({ contextWindow: cfg.contextWindow, system });
    const provider = createProvider(cfg);

    let session: SessionStore | undefined;
    let sessionWarned = false;
    let entryId = new WeakMap<Message, string>();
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
    const { archiveMessages, spillOutput: rawSpill } = createLiveArtifacts(liveRoot);
    const spillOutput = flags.noSession ? undefined : rawSpill;

    let resumedMessages: Message[] = [];
    if (flags.continue || flags.resume !== undefined) {
      const target = await resolveSessionTarget(cwd, { continue: flags.continue, resume: flags.resume }, { home });
      session = await loadSession(target.path);
      const ctx = buildSessionContext(session.entries());
      resumedMessages = ctx.messages;
      previousSummary = ctx.latestSummary;
      currentTasks = session.activeTasks();
      for (const e of session.entries()) if (e.type === "message") entryId.set(e.message, e.id);
      const snap = await captureGitSnapshot(cwd).catch(() => undefined);
      pendingCheckpoint = { turn: 1, ...(snap && { git: snap }) };
    } else if (!flags.noSession) {
      try {
        const snap = await captureGitSnapshot(cwd).catch(() => undefined);
        session = await createSession({
          cwd,
          model: cfg.model,
          home,
          ...(snap && { git: { head: snap.head, ...(snap.branch && { branch: snap.branch }) } }),
        });
        for (const e of session.entries()) if (e.type === "message") entryId.set(e.message, e.id);
        pendingCheckpoint = { turn: 1, ...(snap && { git: snap }) };
      } catch (e) {
        warnSession(e);
      }
    }

    const rootDir = liveRoot();
    const transcriptSync: TranscriptSync | undefined = rootDir ? createTranscriptSync(rootDir) : undefined;
    const transcriptWriter = createTranscriptWriter(() => transcriptSync);

    const taskBridge: TaskBridge = {
      get: () => currentTasks,
      async set(next) {
        currentTasks = next;
        if (session) await session.appendTasks(next).catch(warnSession);
        const root = liveRoot();
        if (root) await writeTasksMirror(root, next);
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
      setPreviousSummary: (s) => { previousSummary = s; },
      getPendingCheckpoint: () => pendingCheckpoint,
      clearPendingCheckpoint: () => { pendingCheckpoint = undefined; },
      getLastRollbackReason: () => lastRollbackReason,
      setLastRollbackReason: (r) => { lastRollbackReason = r; },
      getPlanMode: () => Boolean(flags.plan),
      allowMemoryDistill: () => !flags.noSession,
      getCurrentTasks: () => currentTasks,
      archiveMessages,
      archiveOnCompaction: !flags.noSession,
      warnSession,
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
          reasoningStream.flush();
          fullText += e.delta;
          textStream.push(e.delta);
          break;
        case "reasoning":
          if (!flags.json || !showReasoning || !e.delta) break;
          textStream.flush();
          reasoningStream.push(e.delta);
          break;
        case "tool_start":
          flushStreams();
          if (flags.json) writeStdout(formatNdjsonEvent({ type: "tool_start", call: e.call }, secrets));
          break;
        case "tool_end": {
          flushStreams();
          const wasDenied = deniedCalls.has(e.call);
          if (wasDenied) deniedCalls.delete(e.call);
          const result = wasDenied ? `Error: ${DENY_HINT}` : e.result;
          const isError = wasDenied ? true : e.error;
          if (flags.json) {
            writeStdout(formatNdjsonEvent({ type: "tool_end", call: e.call, result, error: isError }, secrets));
          } else if (wasDenied) {
            writeStderr(`Error: ${clean(redactSecrets(`${e.call.function.name}: ${DENY_HINT}`, secrets))}\n`);
          }
          break;
        }
        case "usage":
          if (flags.json) writeStdout(formatNdjsonEvent({ type: "usage", usage: e.usage }, secrets));
          break;
        case "error":
          flushStreams();
          emitError(errText(e.error));
          break;
        case "end":
          flushStreams();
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
        approve,
        onEvent: (ev) => currentAgent.emit(ev),
      }),
      approve,
      onEvent,
    });
    agent = currentAgent;
    if (resumedMessages.length) currentAgent.replaceMessages(resumedMessages);
    if (flags.continue || flags.resume !== undefined) {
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
    emitError(errText(e));
    finalize(1);
    return 1;
  } finally {
    for (const sig of signals) process.removeListener(sig, onSignal);
  }
}
