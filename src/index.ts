#!/usr/bin/env -S bun --no-env-file
// Entry point: CLI dispatch, startup wiring, TUI/line-mode loop, event rendering, and shutdown.
// Config, runtime, provider CLI, and slash commands live in config.ts, runtime.ts, providers-cli.ts, and commands.ts.
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseEnv } from "node:util";
import { type Agent, type AgentEvent, type Approval, createAgent, errText } from "./agent.ts";
import {
  type CommandCtx,
  confirmDestinationSwitch,
  runPrivacyCommand,
  runSlashCommand,
  selectManualModel,
} from "./commands.ts";
import {
  type Ask,
  type Config,
  type ContextSource,
  checkGit,
  type Env,
  findCachedModel,
  findExactCachedModel,
  loadConfig,
  loadProfileConfig,
  realOrResolve,
  resolveConfig,
  saveModelToEnv,
} from "./config.ts";
import {
  type ContextTracker,
  createContextTracker,
  DEFAULT_CONTEXT_WINDOW,
  fmtTokens,
  type UsageFingerprint,
} from "./context.ts";
import { createMcpManager, filterMcpConfigEnv, type McpManager } from "./mcp.ts";
import { createMarkdownStream } from "./md.ts";
import { type CatalogConnection, type CatalogSnapshot, createModelCatalog } from "./model-catalog.ts";
import { formatModelDetails, formatModelHeading, nextEffortFor, validateManualModelId } from "./model-info.ts";
import { loadPluginTools, type PluginLoadResult, pluginFiles } from "./plugins.ts";
import { createPolicyAuditLogger } from "./policy.ts";
import { packageVersion, parseCliFlags, resolvePrintPrompt, runPrintMode, USAGE } from "./print.ts";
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
  createProvider,
  listModels,
  type Message,
  type ModelInfo,
  makeDiscoveryError,
  type ToolCall,
  type Usage,
  urlSecretsOf,
} from "./provider.ts";
import {
  DEFAULT_PROTOCOL,
  emptyStore,
  getActiveProvider,
  hostOf,
  loadProviders,
  PROVIDER_CHANGED_MESSAGE,
  type ProviderProfile,
  type ProvidersStore,
  protocolOf,
  providersPath,
  sameProviderIdentity,
  saveProviders,
  setProviderModel,
} from "./providers.ts";
import { providersCli } from "./providers-cli.ts";
import {
  buildProtectedPaths,
  computeToolsHash,
  createLiveArtifacts,
  createSessionRuntime,
  createSubagentRunner,
  extraProtectedPaths,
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
  loadSession,
  resolveSessionTarget,
  type SessionEntry,
  type SessionStore,
  sessionDir,
} from "./session.ts";
import {
  discoverSkills,
  expandSkillPrompt,
  hasProjectSkills,
  readSkill,
  type SkillEntry,
  type SkillWarning,
} from "./skills.ts";
import { type TaskBridge, type TaskItem, writeTasksMirror } from "./tasks.ts";
import { createTerm, isTui, type Submission, type Term } from "./term.ts";
import * as theme from "./theme.ts";
import { isInside, type Tool } from "./tools/guard.ts";
import { tools } from "./tools/index.ts";
import { createTranscriptSync, createTranscriptWriter, type TranscriptSync } from "./transcript.ts";
import { describeProjectTrust, isProjectTrusted, projectNonSkillTrustHash, trustProject } from "./trust.ts";
import {
  clean,
  completeSlashCommand,
  createReasoningStream,
  formatApprovalDetails,
  formatAsk,
  formatAssistantHeader,
  formatHeader,
  formatToolActivity,
  formatToolGroup,
  formatUserCard,
  parseApproval,
  type ReasoningStream,
  routeBlock,
  type ToolRecord,
} from "./ui.ts";

export { type Config, checkGit, findCachedModel, loadConfig, loadProfileConfig, resolveConfig, saveModelToEnv };

let plainCol = 0;
let out: (s: string) => void = (s) => {
  const nl = s.lastIndexOf("\n");
  const rest = Bun.stripANSI(nl >= 0 ? s.slice(nl + 1) : s);
  plainCol = nl >= 0 ? Bun.stringWidth(rest) : plainCol + Bun.stringWidth(rest);
  void process.stdout.write(s);
};

const die = (e: unknown, where = ""): never => {
  console.error(`Error: ${clean(errText(e))}${where}`);
  process.exit(1);
};

async function main() {
  if (process.argv[2] === "providers") process.exit(await providersCli(process.argv.slice(3)));
  let flags;
  try {
    flags = parseCliFlags();
  } catch (e) {
    console.error(`Error: ${clean(errText(e))}`);
    process.exit(2);
  }
  if (flags.version) {
    process.stdout.write(`${packageVersion()}\n`);
    process.exit(0);
  }
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  const cwd = process.cwd();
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

  const gitCheck = checkGit(cwd);
  let rl: ReturnType<typeof createInterface> | undefined;
  let lines: AsyncIterator<string> | undefined;
  const reader = () => (lines ??= (rl = createInterface({ input: process.stdin }))[Symbol.asyncIterator]());
  let ended = false;
  const ask: Ask = async (q, eof) => {
    out(q);
    const r = await reader().next();
    if (r.done) {
      if (eof === undefined) throw new Error("stdin closed during setup");
      out("\n");
      ended = true;
      return eof;
    }
    return r.value.trim();
  };

  const {
    cfg: loaded,
    envFile,
    providers,
    mode: resolvedMode,
  } = await resolveConfig(flags, ask, { write: (s) => out(s) });
  let mode: "profile" | "env" = resolvedMode;
  const cfg: Config = loaded;
  if (ended) {
    out(`config saved to ${envFile}; input ended, run mte again to start\n`);
    process.exit(0);
  }

  if (!cfg.tavilyApiKey) {
    out(
      "web search off: TAVILY_API_KEY is not set (URL fetch still works). Create a key at https://app.tavily.com/home to enable web search.\n",
    );
  }
  const envFileStat = await Bun.file(envFile)
    .stat()
    .catch((e) => {
      if (e?.code === "ENOENT") return undefined;
      throw e;
    });
  if (envFileStat && process.platform !== "win32" && envFileStat.mode & 0o077) {
    const kind = envFileStat.mode & 0o044 ? "readable" : envFileStat.mode & 0o022 ? "writable" : "accessible";
    out(`config file is ${kind} by other users; chmod 600 ${envFile}\n`);
  }
  scrubProcessSecrets([cfg.apiKey, cfg.tavilyApiKey, ...Object.values(cfg.extraHeaders ?? {})]);

  // Local privacy policy is loaded before any provider/MCP/agent is created and fails closed when malformed.
  let privacy: PrivacyController;
  const encryptionWarnings: string[] = [];
  try {
    const loadedPolicy = await loadPrivacyPolicy(cwd, { home: configHome, forcePrivacyMode: flags.privacy });
    privacy = createPrivacyController({ cwd, policy: loadedPolicy.policy });
    encryptionWarnings.push(...loadedPolicy.warnings);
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
    encryptionWarnings.push("privacy policy could not be loaded; privacy mode forced on");
  }
  const scrub = (s: string): string => (privacy.isGuarded() ? privacy.scrubText(s) : s);

  let provider!: ReturnType<typeof createProvider>;
  let busy = false;
  let crashed = false;
  let term: Term | undefined;
  let askLine: (q: string) => Promise<string | undefined> = async () => undefined;
  let md: ReturnType<typeof createMarkdownStream> | undefined;
  let showReasoning = cfg.showReasoning;
  let reasoningStream: ReasoningStream | undefined;
  let batch: ToolRecord[] = [];
  const color = !process.env.NO_COLOR && Boolean(process.stdout.isTTY);
  const lead = () => (term && !crashed ? "\n" : plainCol > 0 ? "\n\n" : "\n");
  const writeStream = (s: string) => {
    if (!s) return;
    if (term && !crashed) term.write(scrub(s));
    else out(scrub(s));
  };
  const flushReasoning = () => {
    if (!reasoningStream?.active()) return;
    const s = reasoningStream.flush();
    reasoningStream = undefined;
    writeStream(s);
  };
  const flushText = () => {
    if (!md) return;
    const s = md.flush();
    md = undefined;
    if (s) out(scrub(s));
  };
  const print = (s: string) => {
    flushText();
    flushReasoning();
    if (term && !crashed) term.write(scrub(s));
    else out(scrub(s));
  };
  const section = (s: string) => {
    flushText();
    flushReasoning();
    print(`${lead()}${s}\n`);
  };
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
  let pending: ((a: Approval) => void) | undefined;
  let askText = "";
  let askAlways = false;
  let session: SessionStore | undefined;
  let tracker: ContextTracker;
  let agent: Agent;
  let entryId = new WeakMap<Message, string>();
  let previousSummary: string | undefined;
  let turn = 0;
  let sessionWarned = false;
  let planMode = false;
  let currentTasks: TaskItem[] = [];
  let skillList: SkillEntry[] = [];
  let skillWarnings: SkillWarning[] = [];
  let pluginState: PluginLoadResult = { tools: [], files: [], warnings: [], skippedProject: false };
  let mcpManager: McpManager | undefined;
  let runtimeReady = false;
  let mcpConfigEnv: Env = {};
  let startupWarnings: string[] = [];
  let pendingCheckpoint: PendingCheckpoint | undefined;
  let persistedThisTurn = false;
  let retracted = false;
  let cmdAbort: AbortController | undefined;
  let retryShown = false;

  const policyAudit = createPolicyAuditLogger({
    filePath: () => (session ? sessionAuditPath(session.path) : undefined),
    getSecrets: () =>
      [cfg.apiKey, cfg.tavilyApiKey, ...urlSecretsOf(cfg.baseUrl), ...Object.values(cfg.extraHeaders ?? {})].filter(
        (s): s is string => typeof s === "string" && s.length > 0,
      ),
  });

  const warnSession = (e: unknown) => {
    if (sessionWarned) return;
    sessionWarned = true;
    print(`⚠ session unavailable: ${clean(errText(e))}\n`);
  };
  const gitSnapshot = async () =>
    captureGitSnapshot(cwd, {
      shouldSkip: () => privacy.canCaptureGitSnapshot(cwd),
      onWarning: (msg) => print(`⚠ ${clean(msg)}\n`),
    }).catch(() => undefined);
  const clearForCleanSession = async (): Promise<void> => {
    agent.clearApprovals();
    agent.replaceMessages([]);
    entryId = new WeakMap();
    previousSummary = undefined;
    privacy.resetForCleanSession();
  };
  let projectTrusted = false;
  let trustedNonSkillHash: string | undefined;
  const liveRoot = () => {
    if (!session) return undefined;
    const baseDir = sessionDir(cwd, configHome);
    const dir = join(baseDir, `${session.id}.live`);
    return isInside(baseDir, dir) ? dir : undefined;
  };
  const taskBridge: TaskBridge = {
    get: () => currentTasks,
    async set(next) {
      currentTasks = next;
      if (session && privacy.canPersist("tasks")) await session.appendTasks(next).catch(warnSession);
      const root = liveRoot();
      if (root && privacy.canPersist("tasks")) await writeTasksMirror(root, next);
      try {
        agent?.emit({ type: "tasks", tasks: next });
      } catch {}
    },
  };
  const checkProjectTrust = async (): Promise<boolean> => {
    projectTrusted = await isProjectTrusted(cwd, { home: configHome }).catch(() => false);
    trustedNonSkillHash = projectTrusted ? await projectNonSkillTrustHash(cwd).catch(() => undefined) : undefined;
    return projectTrusted;
  };
  const refreshLiveSkills = async (change?: {
    action: "save" | "delete";
    scope: "project" | "global";
  }): Promise<void> => {
    // Only auto-refresh trust hash when the project was ALREADY trusted before a user-approved project skill edit
    // AND non-skill artifacts (.mte/mcp.json, .mte/tools/**) have not changed since trust was last confirmed.
    if (change?.scope === "project" && projectTrusted && trustedNonSkillHash !== undefined) {
      const currentNonSkill = await projectNonSkillTrustHash(cwd).catch(() => undefined);
      if (currentNonSkill === trustedNonSkillHash) {
        await trustProject(cwd, { home: configHome }).catch(() => {});
      }
    }
    await checkProjectTrust();
    const r = await discoverSkills(cwd, { home: configHome, allowProject: projectTrusted }).catch(() => ({
      skills: [] as SkillEntry[],
      warnings: [] as SkillWarning[],
    }));
    skillList = r.skills;
    skillWarnings = r.warnings;
  };
  const activeTools = (): Tool[] => {
    const mcpMeta = mcpManager?.metaTool();
    return mergeActiveTools([...tools, ...(mcpMeta ? [mcpMeta] : [])], pluginState.tools, mcpManager?.tools() ?? []);
  };

  const approve = (call: ToolCall, tool: Tool, signal: AbortSignal) =>
    new Promise<Approval>((resolve) => {
      flushText();
      flushReasoning();
      flushTools();
      askAlways = tool.alwaysable !== false;
      askText = formatAsk(call, askAlways, cwd);
      term?.setActivity("Asking");
      const always =
        !term && askAlways ? `\n[a]lways = every ${call.function.name} call, for the rest of the session` : "";
      section(`${formatApprovalDetails(call, cwd, color)}${always}`);
      if (term) {
        term.askChoice({ question: askText, tool: call.function.name, alwaysable: askAlways }, signal).then(
          (a) => {
            term?.setActivity("Thinking");
            resolve(a);
          },
          () => resolve("no"),
        );
        return;
      }
      print(`${askText} `);
      const onAbort = () => done("no");
      const done = (a: Approval) => {
        signal.removeEventListener("abort", onAbort);
        pending = undefined;
        resolve(a);
      };
      pending = done;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });

  let transcriptSync: TranscriptSync | undefined;
  let lastRollbackReason: string | undefined;
  const transcriptWriter = createTranscriptWriter(() => transcriptSync, {
    canWrite: () => privacy.canPersist("transcript"),
  });
  const transcriptOut = transcriptWriter.out;
  const refreshTranscriptSync = (): Promise<void> => {
    const root = liveRoot();
    transcriptSync = root
      ? createTranscriptSync(root, { canWrite: () => privacy.canPersist("transcript") })
      : undefined;
    lastRollbackReason = undefined;
    return transcriptOut(agent.messages);
  };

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
        if (retryShown) {
          term?.setActivity("Thinking");
          retryShown = false;
        }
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
        if (retryShown) {
          term?.setActivity("Thinking");
          retryShown = false;
        }
        if (!e.delta) break;
        flushTools();
        flushReasoning();
        startText();
        out(md!.push(e.delta));
        break;
      }
      case "user":
        if (e.via !== "prompt") {
          flushText();
          flushReasoning();
          flushTools();
          section(theme.dim(`↳ ${e.via === "steer" ? "steer" : "follow-up"}: ${clean(e.text)}`, color));
        }
        break;
      case "tool_start":
        retryShown = false;
        flushText();
        flushReasoning();
        term?.setActivity(formatToolActivity(e.call, cwd));
        break;
      case "tool_end":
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
        section(
          theme.dim(
            `↳ subagent ${e.profile} (${clean(e.model)}): ${taskLine.length > 120 ? taskLine.slice(0, 119) + "…" : taskLine}`,
            color,
          ),
        );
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
        print(
          `  ${theme.dim(`↳ subagent ${e.profile} ${e.error ? "failed" : "done"} (${e.turns} turn${e.turns === 1 ? "" : "s"})${end}`, color)}\n`,
        );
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
          section(
            theme.warn(`⚠ ${clean(e.warning ?? "invalid transcript.json; rolled back to last good state")}`, color),
          );
          break;
        }
        const kind =
          e.action === "prune"
            ? "pruned context"
            : e.action === "compact"
              ? "compacted context"
              : e.action === "overflow_retry"
                ? "context overflow: compacted and retried"
                : e.action === "reasoning_strip"
                  ? "reasoning data rejected: stripped and retried"
                  : "context fallback";
        const chunks = e.chunks && e.chunks > 1 ? ` (${e.chunks} chunks)` : "";
        const warning = e.warning ? ` — ${clean(e.warning)}` : "";
        section(theme.dim(`${kind}: ${e.before} → ${e.after} tokens${chunks}${warning}`, color));
        break;
      }
      case "error": {
        flushText();
        flushReasoning();
        flushTools();
        const raw = isPrivacySafeError(e.error)
          ? formatSafeErrorForModel(e.error)
          : privacy.isGuarded()
            ? privacy.scrubText(errText(e.error))
            : errText(e.error);
        const msg = theme.error(`Error: ${clean(raw.replace(/\s+/g, " "))}`, color);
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
        retracted = !persistedThisTurn;
        busy = false;
        retryShown = false;
        term?.setActivity(undefined);
        if (term) {
          term.setBusy(false);
          setMeter();
        }
        void transcriptOut(agent.messages).then(() => {
          if (!term && !crashed) out("\n› ");
        });
        break;
      }
    }
  }

  let toolsHash = "";
  let systemHash = "";
  const fingerprint = (): UsageFingerprint => ({ model: cfg.model, systemHash, toolsHash });
  const setMeter = () => {
    if (!term) return;
    const st = tracker.status(agent.messages, fingerprint());
    term.setContext({ used: st.used, limit: st.limit });
  };

  let contextSource: ContextSource = cfg.contextWindowOverride === undefined ? "default" : "env";
  let softCap: number | null | undefined;
  const modelCache = new Map<string, ModelInfo>();
  let contextGen = 0;
  let routerGen = 0;
  const bg = new AbortController();
  const modelCatalog = createModelCatalog({
    onUpdate: (snap) => {
      if (snap.generation !== modelCatalog.getGeneration()) return;
      if (snap.pausedAuth) {
        modelCache.clear();
        return;
      }
      if (snap.hasComplete && !snap.stale) {
        modelCache.clear();
        for (const m of snap.models) modelCache.set(m.id, m);
      }
    },
  });
  const connectionOfProfile = (profile: ProviderProfile): CatalogConnection => ({
    baseUrl: profile.baseUrl,
    apiKey: profile.apiKey,
    protocol: protocolOf(profile),
    ...(profile.authHeader !== undefined ? { authHeader: profile.authHeader } : {}),
    ...(profile.authScheme !== undefined ? { authScheme: profile.authScheme } : {}),
    ...(profile.headers && Object.keys(profile.headers).length ? { extraHeaders: { ...profile.headers } } : {}),
    autoDiscover: profile.autoDiscover === true,
    ...(cfg.connectTimeoutMs !== undefined ? { connectTimeoutMs: cfg.connectTimeoutMs } : {}),
    ...(cfg.idleTimeoutMs !== undefined ? { idleTimeoutMs: cfg.idleTimeoutMs } : {}),
  });
  const syncCatalogConnection = (profile: ProviderProfile | undefined, opts?: { fetch?: boolean }) => {
    if (mode === "profile" && !configOnly && profile) {
      modelCatalog.setConnection(connectionOfProfile(profile), opts);
    } else {
      modelCatalog.setConnection(undefined, { fetch: false });
    }
  };
  const getCapabilityModel = (): ModelInfo | undefined =>
    modelCatalog.isOptedIn() ? modelCatalog.getModel(cfg.model) : findExactCachedModel(modelCache, cfg.model);
  const autoMode = () => contextSource === "default" || contextSource === "router";
  const applyContext = (limit: number, source: ContextSource) => {
    cfg.contextWindow = limit;
    contextSource = source;
    tracker.setLimit(limit);
    setMeter();
  };
  const autoContextFor = (model: string): { limit: number; source: "router" | "default" } => {
    const w = findCachedModel(modelCache, model)?.contextWindow;
    return w === undefined ? { limit: DEFAULT_CONTEXT_WINDOW, source: "default" } : { limit: w, source: "router" };
  };
  const resolveModelContext = () => {
    if (!autoMode()) return;
    const next = autoContextFor(cfg.model);
    applyContext(next.limit, next.source);
  };
  const warnIfModelListRefused = (e: unknown, router: number) => {
    const status = /^HTTP (401|403)\b/.exec(errText(e))?.[1];
    if (status && router === routerGen)
      print(`⚠ model list refused (HTTP ${status}): check this provider's key and auth header\n`);
  };
  const loadContextInBackground = (startModel: string) => {
    const gen = contextGen;
    const router = routerGen;
    if (modelCatalog.isOptedIn()) {
      const catGen = modelCatalog.getGeneration();
      void modelCatalog.refresh({ manual: false }).then((res) => {
        if (bg.signal.aborted || !res.ok || res.generation !== catGen || modelCatalog.getGeneration() !== catGen)
          return;
        if (router !== routerGen || gen !== contextGen || !autoMode() || cfg.model !== startModel) return;
        const next = autoContextFor(cfg.model);
        applyContext(next.limit, next.source);
      });
      return;
    }
    void listModels(cfg, bg.signal, cfg.protocol ?? DEFAULT_PROTOCOL)
      .then((models) => {
        if (router !== routerGen) return;
        modelCache.clear();
        for (const m of models) modelCache.set(m.id, m);
        if (gen !== contextGen || !autoMode() || cfg.model !== startModel) return;
        const next = autoContextFor(cfg.model);
        applyContext(next.limit, next.source);
      })
      .catch((e) => warnIfModelListRefused(e, router));
  };
  const loadContextForSwitch = async (startModel: string) => {
    const gen = contextGen;
    const router = routerGen;
    const catGen = modelCatalog.getGeneration();
    const ctl = new AbortController();
    cmdAbort = ctl;
    busy = true;
    term?.setBusy(true);
    term?.setActivity("Loading models");
    const timer = setTimeout(() => ctl.abort(), 5_000);
    try {
      if (modelCatalog.isOptedIn()) {
        const res = await modelCatalog.refresh({ manual: true, signal: AbortSignal.any([bg.signal, ctl.signal]) });
        if (ctl.signal.aborted || bg.signal.aborted || router !== routerGen || modelCatalog.getGeneration() !== catGen)
          return;
        if (res.ok && res.generation === catGen) {
          if (gen === contextGen && autoMode() && cfg.model === startModel) resolveModelContext();
        } else if (!res.ok && res.error.authFailure) {
          print(`⚠ ${clean(res.error.message)}\n`);
        }
        return;
      }
      const models = await listModels(cfg, AbortSignal.any([bg.signal, ctl.signal]), cfg.protocol ?? DEFAULT_PROTOCOL);
      if (router !== routerGen) return;
      modelCache.clear();
      for (const m of models) modelCache.set(m.id, m);
      if (gen !== contextGen || !autoMode() || cfg.model !== startModel) return;
      resolveModelContext();
    } catch (e) {
      if (!ctl.signal.aborted) warnIfModelListRefused(e, router);
    } finally {
      clearTimeout(timer);
      // R04: never clear another command's abort handle or busy state.
      if (cmdAbort === ctl) {
        cmdAbort = undefined;
        busy = false;
        term?.setActivity(undefined);
        term?.setBusy(false);
      }
    }
  };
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

  const seat = (ctx: { latestSummary?: string }) => {
    entryId = new WeakMap();
    if (session) for (const e of session.entries()) if (e.type === "message") entryId.set(e.message, e.id);
    previousSummary = ctx.latestSummary;
    tracker.reset();
    setMeter();
  };
  const startSession = async (): Promise<SessionStore | undefined> => {
    try {
      const snap = await gitSnapshot();
      const meta = privacy.safePersistenceMetadata();
      const s = await createSession({
        cwd,
        model: cfg.model,
        home: configHome,
        ...(meta && { privacy: meta }),
        canWrite: () => privacy.canPersist("session"),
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
    persistedThisTurn = false;
    pendingCheckpoint = undefined;
    if (!session) return;
    turn++;
    const snap = await gitSnapshot();
    pendingCheckpoint = { turn, ...(snap && { git: snap }) };
    if (privacy.canPersist("session") && session) {
      const meta = privacy.safePersistenceMetadata();
      if (meta) await session.appendPrivacy(meta).catch(() => {});
    }
  };
  const refuseBusy = (cmd: string) =>
    print(`cannot run /${cmd} while a turn is in progress (press Ctrl+C to stop first)\n`);
  const gitLabel = (g: { head: string; branch?: string }) =>
    `${g.branch ?? "detached"}@${g.head ? g.head.slice(0, 7) : "unborn"}`;
  const NO_MODEL = "No model selected. Run /model to choose one, or /model <name> to set manually.";

  const storePath = providers?.path ?? providersPath(configHome);
  let store: ProvidersStore = providers?.store ?? emptyStore();
  let activeProvider: ProviderProfile | undefined = resolvedMode === "profile" ? getActiveProvider(store) : undefined;
  const configOnly = Boolean(flags.config !== undefined);
  const providerFileReal = () => realOrResolve(storePath);
  const destinationForActive = (): DestinationFingerprint | undefined =>
    computeDestinationFingerprint(cfg, {
      mode: mode === "profile" ? "profile" : "env",
      ...(mode === "profile" && activeProvider?.name ? { profileName: activeProvider.name } : {}),
    });
  const destinationFor = (profile: ProviderProfile | undefined, model?: string): DestinationFingerprint | undefined => {
    const nextModel = model?.trim() || (profile ? (profile.model?.trim() ?? "") : cfg.model);
    const useProfile = mode === "profile";
    if (useProfile) {
      if (!profile) {
        return computeDestinationFingerprint(
          { baseUrl: cfg.baseUrl, protocol: cfg.protocol ?? DEFAULT_PROTOCOL, model: nextModel },
          { mode: "profile", ...(activeProvider?.name ? { profileName: activeProvider.name } : {}) },
        );
      }
      return computeDestinationFingerprint(
        { baseUrl: profile.baseUrl, protocol: protocolOf(profile), model: nextModel },
        { mode: "profile", profileName: profile.name },
      );
    }
    return computeDestinationFingerprint(
      { baseUrl: cfg.baseUrl, protocol: cfg.protocol ?? DEFAULT_PROTOCOL, model: nextModel },
      { mode: "env" },
    );
  };
  provider = createProvider(cfg, {
    beforeSend: (purpose) => {
      const gate = privacy.checkBeforeSend(destinationForActive(), { purpose });
      if (!gate.allowed) throw new PrivacySafeError(gate.code, gate.message);
    },
  });

  const saveModel = async (
    model: string,
    opts?: {
      expectedProfile?: ProviderProfile;
      expectedCatalogGen?: number;
      requireCatalogMember?: boolean;
      beforeWrite?: () => void;
    },
  ): Promise<string | undefined> => {
    if (mode === "env") {
      opts?.beforeWrite?.();
      return saveModelToEnv(envFile, model);
    }
    const targetProfile = opts?.expectedProfile ?? activeProvider;
    const name = targetProfile?.name;
    if (!name || !targetProfile) return "no active provider; use /providers use <name> first";
    try {
      const loaded = await loadProviders(storePath);
      store = loaded.store;
      const latestProfile = store.providers.find((x) => x.name === name);
      if (!latestProfile || !sameProviderIdentity(targetProfile, latestProfile)) {
        return PROVIDER_CHANGED_MESSAGE;
      }
      // R05: recheck catalog generation and membership AFTER awaiting disk read, before applying or writing.
      if (opts?.expectedCatalogGen !== undefined) {
        if (modelCatalog.getGeneration() !== opts.expectedCatalogGen) return "model list changed; select again";
        if (opts.requireCatalogMember && !modelCatalog.getSnapshot().byId.has(model)) {
          return "model list changed; select again";
        }
      }
      opts?.beforeWrite?.();
      const next = setProviderModel(store, name, model);
      store = next;
      await saveProviders(storePath, next);
      if (activeProvider?.name === name && sameProviderIdentity(activeProvider, targetProfile)) {
        activeProvider = next.providers.find((x) => x.name === name);
      }
      return undefined;
    } catch (e) {
      return `could not save model to ${storePath}: ${clean(errText(e))}`;
    }
  };
  const savedModel = async (): Promise<string> => {
    if (mode === "profile") return activeProvider?.model ?? "";
    try {
      return parseEnv(await Bun.file(envFile).text()).MODEL?.trim() ?? "";
    } catch {
      return cfg.model;
    }
  };
  const noticeForCatalog = (snap: CatalogSnapshot): string | undefined => {
    const parts: string[] = [];
    if (snap.stale) parts.push(`stale catalog${snap.error ? `: ${snap.error.message}` : ""}`);
    if (snap.hasComplete && cfg.model.trim() && !snap.byId.has(cfg.model.trim())) {
      parts.push("current model is no longer listed for this key");
    }
    return parts.length ? parts.join(" · ") : undefined;
  };
  const chooseModel = async (startup = false) => {
    if (busy) {
      refuseBusy("model");
      return;
    }
    if (modelCatalog.isOptedIn()) {
      const ctl = new AbortController();
      cmdAbort = ctl;
      const spinner = Boolean(term);
      if (spinner) {
        busy = true;
        term!.setBusy(true);
        term!.setActivity("Loading models");
      }
      let res;
      try {
        res = await modelCatalog.refresh({ manual: true, signal: ctl.signal });
      } finally {
        if (cmdAbort === ctl) {
          cmdAbort = undefined;
          if (spinner) {
            busy = false;
            term!.setActivity(undefined);
            term!.setBusy(false);
          }
        }
      }
      if (ctl.signal.aborted) {
        print("model list cancelled\n");
        return;
      }
      const snap = res.snapshot;
      if (!res.ok) {
        // F04: distinguish stale empty snapshot from no snapshot (never claim delisted before a complete response).
        if (!snap.hasComplete || !snap.stale || !snap.models.length) {
          if (snap.hasComplete && snap.stale && snap.models.length === 0) {
            const notice = noticeForCatalog(snap);
            if (notice) print(`⚠ ${clean(notice)}\n`);
            print(
              `${clean(res.error.message)}${cfg.model ? ` (current: ${clean(cfg.model)})` : ""}\nuse /model <name> to set one manually\n`,
            );
          } else {
            print(
              `${clean(res.error.message)}${cfg.model ? ` (current: ${clean(cfg.model)})` : ""}\nuse /model <name> to set one manually\n`,
            );
          }
          return;
        }
      } else if (!snap.models.length) {
        const notice = noticeForCatalog(snap);
        if (notice) print(`⚠ ${clean(notice)}\n`);
        print(`${makeDiscoveryError("no_compatible_models").message}\nuse /model <name> to set one manually\n`);
        return;
      }
      const notice = noticeForCatalog(snap);
      if (!term) {
        print(`model: ${cfg.model ? clean(cfg.model) : "(none)"}\n`);
        if (notice) print(`⚠ ${clean(notice)}\n`);
        print(
          `${snap.models.map((m, i) => `${i + 1}. ${clean(formatModelDetails(m))}`).join("\n")}\nuse /model <name> to select\n`,
        );
        return;
      }
      const pickerGen = snap.generation;
      const pickerProfile = activeProvider;
      const saved = await savedModel();
      const MANUAL_SENTINEL = "\0__mte_manual__";
      const buildItems = (models: readonly ModelInfo[]) => [
        ...models.map((m) => ({
          value: m.id,
          label: formatModelHeading(m),
          detail: formatModelDetails(m),
        })),
        { value: MANUAL_SENTINEL, label: "Enter model ID manually..." },
      ];
      const picked = await term.pick({
        title: "Select model",
        items: buildItems(snap.models),
        selected: Math.max(
          0,
          snap.models.findIndex((m) => m.id === cfg.model),
        ),
        searchable: true,
        saved,
        notice,
        status: !res.ok && res.error.code === "retry_later" ? res.error.message : undefined,
        hint: "↑/↓ move · Enter select · Ctrl+S save default · Esc cancel",
        subscribe: (update) =>
          modelCatalog.subscribe((nextSnap) => {
            if (nextSnap.generation !== pickerGen) return;
            update({
              items: buildItems(nextSnap.models),
              notice: noticeForCatalog(nextSnap),
              ...(nextSnap.error && !nextSnap.loading ? { status: nextSnap.error.message } : {}),
            });
          }),
        canConfirm: (v) => {
          if (v === MANUAL_SENTINEL) return true;
          return modelCatalog.getGeneration() === pickerGen && modelCatalog.getSnapshot().byId.has(v);
        },
        onSave: async (v: string) => {
          if (v === MANUAL_SENTINEL) throw new Error("select a model to save as default");
          if (
            !(await confirmDestinationSwitch(
              { privacy, term, askLine, print, agent, clearForCleanSession, getActiveProvider: () => activeProvider },
              destinationFor(pickerProfile, v),
            ))
          )
            throw new Error("cancelled: destination switch requires a clean session");
          const warning = await saveModel(v, {
            expectedProfile: pickerProfile,
            expectedCatalogGen: pickerGen,
            requireCatalogMember: true,
          });
          if (warning) throw new Error(warning);
          return "saved as default";
        },
      });
      if (!picked) {
        if (startup && !cfg.model) print(`${NO_MODEL}\n`);
        return;
      }
      if (picked === MANUAL_SENTINEL) {
        let manualId: string | undefined;
        for (;;) {
          const raw = await term.prompt({ title: "Model ID", placeholder: "e.g. demo-a" });
          if (raw === undefined) {
            if (startup && !cfg.model) print(`${NO_MODEL}\n`);
            return;
          }
          const checked = validateManualModelId(raw);
          if (checked.id) {
            manualId = checked.id;
            break;
          }
          print(`${checked.error ?? "model ID is required"}\n`);
        }
        await selectManualModel(
          {
            cfg,
            term,
            modelCache,
            print,
            autoMode,
            getContextSource: () => contextSource,
            bumpContextGen: () => ++contextGen,
            resolveModelContext,
            loadContextInBackground,
            saveModel,
            isCatalogOptedIn: () => modelCatalog.isOptedIn(),
            privacy,
            getDestination: () => destinationForActive(),
            getDestinationFor: destinationFor,
            getActiveProvider: () => activeProvider,
            clearForCleanSession,
            agent,
            askLine,
          },
          manualId,
          { expectedProfile: pickerProfile, requireValidId: true },
        );
        return;
      }
      if (
        !(await confirmDestinationSwitch(
          { privacy, term, askLine, print, agent, clearForCleanSession, getActiveProvider: () => activeProvider },
          destinationFor(pickerProfile, picked),
        ))
      )
        return;
      let applied = false;
      const warning = await saveModel(picked, {
        expectedProfile: pickerProfile,
        expectedCatalogGen: pickerGen,
        requireCatalogMember: true,
        beforeWrite: () => {
          applied = true;
          cfg.model = picked;
          term?.setModel(picked);
          contextGen++;
          resolveModelContext();
        },
      });
      if (applied) {
        print(`model: ${clean(picked)} (context: ${fmtTokens(cfg.contextWindow)} ${contextSource})\n`);
      }
      if (warning) print(`⚠ ${clean(warning)}\n`);
      return;
    }
    const models = await loadModels();
    if (!models) {
      print("use /model <name> to set one manually\n");
      return;
    }
    modelCache.clear();
    for (const m of models) modelCache.set(m.id, m);
    if (!models.length) {
      print("model list is empty\nuse /model <name> to set one manually\n");
      return;
    }
    if (!term) {
      print(`model: ${cfg.model ? clean(cfg.model) : "(none)"}\n`);
      print(
        `${models.map((m, i) => `${i + 1}. ${clean(m.id).replace(/\s+/g, " ").trim()}${m.contextWindow !== undefined ? ` (${fmtTokens(m.contextWindow)})` : ""}`).join("\n")}\nuse /model <name> to select\n`,
      );
      return;
    }
    const saved = await savedModel();
    const picked = await term.pick({
      title: "Select model",
      items: models.map((m) => ({
        value: m.id,
        label: `${clean(m.id)}${m.contextWindow !== undefined ? ` (${fmtTokens(m.contextWindow)})` : ""}`,
        detail: formatModelDetails(m),
      })),
      selected: Math.max(
        0,
        models.findIndex((m) => m.id === cfg.model),
      ),
      searchable: true,
      saved,
      hint: "↑/↓ move · Enter select · Ctrl+S save default · Esc cancel",
      onSave: async (v: string) => {
        if (
          !(await confirmDestinationSwitch(
            { privacy, term, askLine, print, agent, clearForCleanSession, getActiveProvider: () => activeProvider },
            destinationFor(activeProvider, v),
          ))
        )
          throw new Error("cancelled: destination switch requires a clean session");
        const warning = await saveModel(v);
        if (warning) throw new Error(warning);
        return "saved as default";
      },
    });
    if (!picked) {
      if (startup && !cfg.model) print(`${NO_MODEL}\n`);
      return;
    }
    if (
      !(await confirmDestinationSwitch(
        { privacy, term, askLine, print, agent, clearForCleanSession, getActiveProvider: () => activeProvider },
        destinationFor(activeProvider, picked),
      ))
    )
      return;
    cfg.model = picked;
    term.setModel(picked);
    contextGen++;
    resolveModelContext();
    const warning = await saveModel(picked);
    print(`model: ${clean(picked)} (context: ${fmtTokens(cfg.contextWindow)} ${contextSource})\n`);
    if (warning) print(`⚠ ${clean(warning)}\n`);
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
    tracker.recordUsage(usage, agent.messages.slice(0, count), fingerprint());
    return tracker.status(agent.messages, fingerprint());
  };

  const { archiveMessages, spillOutput } = createLiveArtifacts(liveRoot, {
    canPersist: (kind) => privacy.canPersist(kind),
  });
  const runtime = createSessionRuntime({
    cwd,
    home: configHome,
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
    getPlanMode: () => planMode,
    getCurrentTasks: () => currentTasks,
    archiveMessages,
    warnSession,
    privacy,
    getDestination: () => destinationForActive(),
    onMessagePersisted: () => {
      persistedThisTurn = true;
    },
    onDistilled: (distilled) => {
      const counts = [
        distilled.notesAdded > 0 ? `+${distilled.notesAdded} added` : "",
        distilled.notesUpdated > 0 ? `~${distilled.notesUpdated} updated` : "",
      ]
        .filter(Boolean)
        .join(", ");
      const topics = distilled.updatedTopics.length ? ` (${distilled.updatedTopics.join(", ")})` : "";
      print(`memory: ${counts}${topics}\n`);
    },
    emitContext: (ev) => agent.emit(ev),
    emitCompactionSkipped: (res) => {
      if (res.warning) {
        agent.emit({
          type: "context",
          action: "compact",
          before: res.tokensBefore,
          after: res.tokensAfter,
          warning: res.warning,
        });
      }
    },
  });

  try {
    mcpConfigEnv = filterMcpConfigEnv(parseEnv(await Bun.file(envFile).text()), [
      cfg.apiKey,
      cfg.tavilyApiKey,
      ...Object.values(cfg.extraHeaders ?? {}),
    ]);
  } catch {
    mcpConfigEnv = {};
  }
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
  const projectPluginList = (await pluginFiles(cwd, configHome)).filter((f) => f.scope === "project");
  const hasProjectSkillFiles = await hasProjectSkills(cwd);
  const hasProjectArtifacts = hasProjectMcp || projectPluginList.length > 0 || hasProjectSkillFiles;
  projectTrusted = await isProjectTrusted(cwd, { home: configHome }).catch(() => false);
  if (projectTrusted) trustedNonSkillHash = await projectNonSkillTrustHash(cwd).catch(() => undefined);
  if (hasProjectArtifacts && !projectTrusted) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      const desc = await describeProjectTrust(cwd, configHome);
      const summaryLines: string[] = [];
      for (const s of desc.mcpServers) {
        const envInfo = s.envVars.length ? ` (env: ${s.envVars.join(", ")})` : "";
        const shadow = s.shadowsGlobal ? " [SHADOWS GLOBAL]" : "";
        summaryLines.push(`  mcp ${clean(s.name)}: ${clean(s.target)}${envInfo}${shadow}`);
      }
      for (const f of desc.pluginFiles) summaryLines.push(`  plugin ${clean(f)}`);
      for (const f of desc.skillFiles) summaryLines.push(`  skill ${clean(f)}`);
      for (const w of desc.warnings) summaryLines.push(`  ⚠ ${clean(w)}`);
      if (summaryLines.length)
        out(`Project .mte artifacts (hash ${desc.hash.slice(0, 12)}):\n${summaryLines.join("\n")}\n`);
      let ans = "no";
      try {
        ans = (await ask("trust project .mte config/plugins/skills? [y/N] ", "no")).trim().toLowerCase();
      } catch {
        ans = "no";
      }
      if (ans === "y" || ans === "yes") {
        try {
          await trustProject(cwd, { home: configHome, expectedHash: desc.hash });
          projectTrusted = true;
          trustedNonSkillHash = await projectNonSkillTrustHash(cwd).catch(() => undefined);
        } catch (e) {
          startupWarnings.push(`could not save project trust: ${errText(e)}`);
        }
      } else {
        startupWarnings.push("untrusted project .mte config/plugins/skills skipped (answer yes to trust)");
      }
    } else {
      startupWarnings.push("untrusted project .mte config/plugins/skills skipped (run mte interactively to trust)");
    }
  }
  await refreshLiveSkills();
  const startupProtectedPaths = buildProtectedPaths(envFile, cwd, configHome);
  pluginState = await loadPluginTools({
    cwd,
    home: configHome,
    env: { ...mcpConfigEnv, HOME: configHome, USERPROFILE: configHome },
    trusted: projectTrusted,
    bustCache: false,
  }).catch((e) => ({ tools: [], files: [], warnings: [`plugin load failed: ${errText(e)}`], skippedProject: false }));
  for (const w of pluginState.warnings) {
    if (!projectTrusted && /project plugin tools skipped/.test(w)) continue;
    startupWarnings.push(w);
  }
  mcpManager = await createMcpManager({
    cwd,
    home: configHome,
    configEnv: mcpConfigEnv,
    allowProject: projectTrusted,
    isProjectAllowed: () => isProjectTrusted(cwd, { home: configHome }),
    protectedPaths: startupProtectedPaths,
    audit: policyAudit,
    defaultStartup: "on-demand",
    onChange: () => {
      toolsHash = computeToolsHash(activeTools());
      if (runtimeReady && term) setMeter();
    },
    onWarning: (w) => startupWarnings.push(w),
    privacy,
    getDestination: () => destinationForActive(),
  }).catch((e) => {
    startupWarnings.push(`MCP startup failed: ${errText(e)}`);
    return undefined;
  });
  for (const w of skillWarnings) startupWarnings.push(`skill ${w.path}: ${w.reason}`);
  startupWarnings = [...new Set(startupWarnings), ...encryptionWarnings];
  const privacyPromptOpts = () =>
    privacy.isGuarded()
      ? {
          privacy: {
            active: true,
            allowedMcpNames: new Set(
              (mcpManager?.catalog() ?? [])
                .map((entry) => entry.name)
                .filter((name) => privacy.classifyMcpServer(name) === "standard"),
            ),
          },
        }
      : {};
  let system = "";
  try {
    system = await buildSystem(cwd, {
      home: configHome,
      skills: skillList,
      mcpCatalog: mcpManager?.catalog(),
      ...privacyPromptOpts(),
    });
  } catch (e) {
    if (mcpManager) await mcpManager.close().catch(() => {});
    die(e, " (system prompt)");
  }
  systemHash = sha256Hex(system);
  toolsHash = computeToolsHash(activeTools());
  tracker = createContextTracker({ contextWindow: cfg.contextWindow, system });
  const refreshSystemPrompt = async (): Promise<void> => {
    try {
      const next = await buildSystem(cwd, {
        home: configHome,
        skills: skillList,
        mcpCatalog: mcpManager?.catalog(),
        ...privacyPromptOpts(),
      });
      system = next;
      systemHash = sha256Hex(next);
      tracker.setSystem(next);
    } catch (e) {
      print(`⚠ could not rebuild system prompt: ${clean(errText(e))}\n`);
    }
  };

  let startupResumed: { id: string; messageCount: number; headerGit?: { head: string; branch?: string } } | undefined;
  let startupResumedMessages: Message[] | undefined;
  if (flags.continue || flags.resume !== undefined) {
    let loadedSession: SessionStore;
    try {
      const target = await resolveSessionTarget(
        cwd,
        { continue: flags.continue, resume: flags.resume },
        { home: configHome },
      );
      loadedSession = await loadSession(target.path, { canWrite: () => privacy.canPersist("session") });
    } catch (e) {
      die(e);
    }
    const ctx = buildSessionContext(loadedSession!.entries());
    if (ctx.privacy?.restricted) {
      privacy.markResumedRestricted(ctx.privacy);
      startupWarnings.push(
        "resumed session carries restricted metadata: destination re-verification and fresh grants are required before sending",
      );
    }
    session = loadedSession!;
    startupResumedMessages = ctx.messages;
    previousSummary = ctx.latestSummary;
    currentTasks = loadedSession!.activeTasks();
    hydrateSessionUsage(loadedSession!.activeLineage());
    entryId = new WeakMap();
    for (const e of loadedSession!.entries()) if (e.type === "message") entryId.set(e.message, e.id);
    const header = loadedSession!.entries()[0];
    startupResumed = {
      id: loadedSession!.id,
      messageCount: ctx.messages.length,
      ...(header?.type === "session" && header.git && { headerGit: header.git }),
    };
  } else {
    session = await startSession();
  }

  const protectedList = (): string[] => agentOpts.protectedPaths;
  const agentOpts: Parameters<typeof createAgent>[0] & { protectedPaths: string[] } = {
    provider,
    tools: activeTools,
    cwd,
    system: () => system,
    env: { TAVILY_API_KEY: cfg.tavilyApiKey, HOME: configHome, USERPROFILE: configHome },
    protectedPaths: [realOrResolve(envFile), providerFileReal()],
    allowedReadDirs: () => (transcriptSync ? [transcriptSync.liveDir] : undefined),
    allowedWritePaths: () => (transcriptSync ? [transcriptSync.transcriptPath] : undefined),
    autoApproveWritePaths: () => (transcriptSync ? [transcriptSync.transcriptPath] : undefined),
    formatContextMeter: runtime.formatContextMeter,
    beforeModelCall: runtime.beforeModelCall,
    onUsage,
    onModelError: runtime.onModelError,
    spillOutput,
    onMessage: runtime.onMessage,
    readOnlyMode: () => planMode,
    audit: policyAudit,
    tasks: taskBridge,
    onSkillsChanged: refreshLiveSkills,
    allowProjectSkills: checkProjectTrust,
    runSubagent: createSubagentRunner({
      cwd,
      home: configHome,
      cfg,
      getTools: activeTools,
      getProtectedPaths: protectedList,
      getLiveDir: liveRoot,
      tasks: taskBridge,
      onSkillsChanged: refreshLiveSkills,
      readOnlyMode: () => planMode,
      allowProjectSkills: checkProjectTrust,
      audit: policyAudit,
      approve,
      onEvent: (ev) => agent.emit(ev),
      privacy,
      getDestinationForModel: (model) => destinationFor(activeProvider, model),
    }),
    approve,
    onEvent,
    privacy,
    getDestination: () => destinationForActive(),
  };
  agentOpts.protectedPaths.push(...extraProtectedPaths(cwd, configHome));
  if (session) agentOpts.protectedPaths.push(realOrResolve(sessionAuditPath(session.path)));
  agent = createAgent(agentOpts);
  runtimeReady = true;
  cfg.onRetry = (info) => agent.emit({ type: "retry", ...info });
  await refreshTranscriptSync();

  if (mode === "profile" && !configOnly && activeProvider?.autoDiscover === true) {
    // Opted-in live catalog refreshes on session entry even when context is pinned or model is unset.
    syncCatalogConnection(activeProvider, { fetch: false });
    if (cfg.model !== "" && contextSource !== "env") loadContextInBackground(cfg.model);
    else void modelCatalog.refresh({ manual: false });
  } else if (cfg.model !== "" && contextSource !== "env") {
    loadContextInBackground(cfg.model);
  }

  let closing: Promise<void> | undefined;
  let exitCode = 0;
  const shutdown = (code: number) => {
    exitCode = Math.max(exitCode, code);
    return (closing ??= (async () => {
      bg.abort();
      modelCatalog.dispose();
      agent.abort();
      await Promise.race([last, Bun.sleep(2_000)]);
      if (mcpManager) await Promise.race([mcpManager.close().catch(() => {}), Bun.sleep(1_000)]);
      await policyAudit.flush().catch(() => {});
      process.exit(exitCode);
    })());
  };
  const aborted = (why: string) => {
    if (!busy || closing) return;
    if (term && !crashed) print(`\n${why}: the running turn was aborted\n`);
    else console.error(`\n${why}: the running turn was aborted`);
  };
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
  const crash = (e: unknown) => {
    const raw = e instanceof Error ? (e.stack ?? e.message) : String(e);
    const msg = clean(privacy.isGuarded() ? privacy.scrubText(raw) : raw);
    term?.close();
    out = (s) => void process.stdout.write(s);
    crashed = true;
    console.error(msg);
    aborted("crash");
    void shutdown(1);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);

  if (isTui()) {
    if (rl) {
      rl.close();
      process.stdin.removeAllListeners();
    }
    const t = (term = createTerm({
      model: cfg.model,
      cwd,
      onCtrlC: () => {
        if (cmdAbort) cmdAbort.abort();
        else if (busy) agent.abort();
        else void shutdown(0);
      },
      onExit: () => void shutdown(0),
      onCtrlT: () => {
        const next = nextEffortFor(cfg.reasoningEffort, getCapabilityModel(), cfg.protocol ?? DEFAULT_PROTOCOL);
        cfg.reasoningEffort = next;
        term?.setEffort(next);
      },
      complete: (text, cursor) =>
        completeSlashCommand(
          text,
          cursor,
          skillList.map((s) => `/${s.name}`),
        ),
    }));
    out = (s) => t.write(s);
    process.stdin.resume();
    if (lines) {
      const it = lines;
      for (let r = await it.next(); !r.done; r = await it.next()) t.send(r.value);
    }
  }

  const git = await Promise.race([gitCheck, Bun.sleep(2_000).then(() => undefined)]);
  const branch = git?.ok ? git.branch : undefined;
  if (term) {
    term.setBranch(branch);
    term.setEffort(cfg.reasoningEffort);
    setMeter();
  }
  out(
    `${formatHeader(cfg.model, cwd, { home: configHome, branch, color, width: process.stdout.isTTY ? Math.max(1, process.stdout.columns || 80) : undefined })}\n`,
  );
  if (activeProvider) out(`provider: ${clean(activeProvider.name)} (${clean(hostOf(cfg.baseUrl))})\n`);
  if (git && !git.ok) out(`${theme.warn(git.message, color)}\n`);
  for (const w of startupWarnings) out(`${theme.warn(`⚠ ${clean(w)}`, color)}\n`);
  if (startupResumed) {
    if (startupResumedMessages?.length) agent.replaceMessages(startupResumedMessages);
    term?.setTasks(
      currentTasks.length
        ? { done: currentTasks.filter((t) => t.status === "done").length, total: currentTasks.length }
        : undefined,
    );
    setMeter();
    await refreshTranscriptSync();
    {
      const root = liveRoot();
      if (root) await writeTasksMirror(root, currentTasks);
    }
    if (startupResumed.headerGit) {
      const now = await captureGitSnapshot(cwd).catch(() => undefined);
      if (!now || now.head !== startupResumed.headerGit.head || now.branch !== startupResumed.headerGit.branch) {
        const cur = now ? clean(gitLabel(now)) : "not a git repository";
        out(
          `${theme.warn(`⚠ Repo state changed since session was saved (saved: ${clean(gitLabel(startupResumed.headerGit))}, now: ${cur}). /undo will not overwrite newer commits.`, color)}\n`,
        );
      }
    }
    out(`resumed session ${startupResumed.id.slice(0, 8)} (${startupResumed.messageCount} messages)\n`);
  }
  if (!term) {
    if (!cfg.model.trim()) out(`${NO_MODEL}\n`);
    out("\n› ");
  }
  if (term && !cfg.model.trim()) await chooseModel(true);

  let nextLine: Submission | undefined;
  let nextDone = false;
  let pendingRead: Promise<void> | undefined;
  const pump = () => {
    if (pendingRead || nextLine !== undefined || nextDone) return;
    pendingRead = reader()
      .next()
      .then(
        (r) => {
          if (r.done) nextDone = true;
          else nextLine = { text: r.value, answer: pending !== undefined };
        },
        () => {
          nextDone = true;
        },
      )
      .finally(() => {
        pendingRead = undefined;
      });
  };
  const resetCol = () => {
    if (process.stdin.isTTY && process.stdout.isTTY) plainCol = 0;
  };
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
    if (term) {
      const v = await term.read();
      return v === undefined ? { done: true, value: undefined } : { done: false, value: v };
    }
    return take();
  };
  askLine = async (q: string): Promise<string | undefined> => {
    if (term) return undefined;
    print(q);
    const r = await take();
    return r.done || r.value === undefined ? undefined : r.value.text.trim();
  };
  const PAUSE = Symbol("pause");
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
      if (r === PAUSE) return { block };
    }
  };

  const startPrompt = async (text: string, cardText?: string): Promise<boolean> => {
    if (!cfg.model.trim()) {
      print(`${NO_MODEL}\n`);
      if (!term) print("› ");
      return false;
    }
    busy = true;
    if (term) {
      term.setBusy(true);
      section(formatUserCard(cardText ?? text, Math.max(1, process.stdout.columns || 80), color));
      term.setActivity("Thinking");
    }
    await checkpoint();
    last = agent.prompt(text);
    return true;
  };

  const cmdCtx: CommandCtx = {
    cwd,
    configHome,
    envFile,
    storePath,
    configOnly,
    color,
    cfg,
    provider,
    agent,
    term,
    tracker,
    modelCache,
    mcpManager,
    mcpConfigEnv,
    taskBridge,
    protectedPaths: agentOpts.protectedPaths,
    noModelMessage: NO_MODEL,
    privacy,
    getDestination: () => destinationForActive(),
    getDestinationFor: destinationFor,
    clearForCleanSession,
    getBusy: () => busy,
    setBusy: (b) => {
      busy = b;
    },
    getCmdAbort: () => cmdAbort,
    setCmdAbort: (ctl) => {
      cmdAbort = ctl;
    },
    getSession: () => session,
    setSession: (s) => {
      session = s;
      if (s) {
        const auditPath = realOrResolve(sessionAuditPath(s.path));
        if (!agentOpts.protectedPaths.includes(auditPath)) agentOpts.protectedPaths.push(auditPath);
      }
    },
    getMode: () => mode,
    setMode: (m) => {
      mode = m;
    },
    getStore: () => store,
    setStore: (s) => {
      store = s;
    },
    getActiveProvider: () => activeProvider,
    setActiveProvider: (p) => {
      activeProvider = p;
    },
    getContextSource: () => contextSource,
    getContextGen: () => contextGen,
    bumpContextGen: () => ++contextGen,
    getRouterGen: () => routerGen,
    bumpRouterGen: () => ++routerGen,
    getSoftCap: () => softCap,
    setSoftCap: (cap) => {
      softCap = cap;
    },
    getSystem: () => system,
    setSystem: (sys, hash) => {
      system = sys;
      systemHash = hash;
    },
    refreshSystemPrompt,
    recomputeToolsHash: () => {
      toolsHash = computeToolsHash(activeTools());
    },
    getFingerprint: fingerprint,
    getPreviousSummary: () => previousSummary,
    setPreviousSummary: (s) => {
      previousSummary = s;
    },
    setTurn: (t) => {
      turn = t;
    },
    getRetracted: () => retracted,
    setRetracted: (r) => {
      retracted = r;
    },
    clearPendingCheckpoint: () => {
      pendingCheckpoint = undefined;
    },
    getPlanMode: () => planMode,
    setPlanMode: (p) => {
      planMode = p;
    },
    getShowReasoning: () => showReasoning,
    setShowReasoning: (s) => {
      showReasoning = s;
    },
    getCurrentTasks: () => currentTasks,
    setCurrentTasks: (t) => {
      currentTasks = t;
    },
    getSkillList: () => skillList,
    getSkillWarnings: () => skillWarnings,
    refreshLiveSkills,
    checkProjectTrust,
    getPluginState: () => pluginState,
    setPluginState: (p) => {
      pluginState = p;
    },
    getSessionUsage: () => sessionUsage,
    resetSessionUsage,
    hydrateSessionUsage,
    resetEntryId: () => {
      entryId = new WeakMap();
    },
    print,
    flushText,
    flushReasoning,
    flushTools,
    refuseBusy,
    setMeter,
    autoMode,
    applyContext,
    autoContextFor,
    resolveModelContext,
    loadContextInBackground,
    loadContextForSwitch,
    loadModels,
    chooseModel,
    saveModel,
    syncCatalogConnection,
    getCatalogSnapshot: () => modelCatalog.getSnapshot(),
    getCapabilityModel,
    refreshCatalog: (opts) => modelCatalog.refresh(opts),
    subscribeCatalog: (fn) => modelCatalog.subscribe(fn),
    isCatalogOptedIn: () => modelCatalog.isOptedIn(),
    seat,
    startSession,
    liveRoot,
    transcriptOut,
    refreshTranscriptSync,
    archiveMessages,
    entryIdFor: runtime.entryIdFor,
    commitCompaction: runtime.commitCompaction,
    warnSession,
    gitLabel,
    askLine,
    scrubEnv: scrubProcessSecrets,
    startPrompt,
    shutdown,
  };

  let eof = false;
  while (!eof) {
    const r = await read();
    if (r.done) break;
    if (crashed) break;
    if (r.value.answer) {
      if (!pending) continue;
      const a = parseApproval(r.value.text);
      const reask = () => print(`${askText} `);
      if (a && a === "always" && !askAlways) reask();
      else if (a) pending(a);
      else reask();
      continue;
    }
    let block: string[];
    if (term) block = r.value.text.split("\n");
    else {
      const g = await gather(r.value.text);
      eof = Boolean(g.eof);
      block = g.block;
    }
    // ui.ts does not define a /privacy route; intercept the whole-line command here before routeBlock.
    if (block.length === 1 && /^\/privacy(?:\s|$)/.test(block[0]!.trim())) {
      const args = block[0]!
        .trim()
        .replace(/^\/privacy/, "")
        .trim();
      if (busy) refuseBusy("privacy");
      else await runPrivacyCommand(args, cmdCtx);
      if (!busy && !term) print("› ");
      continue;
    }
    const m = routeBlock(block, busy);
    if (!m) {
      if (!busy && !term) print("› ");
      continue;
    }
    if (m.kind === "prompt") {
      let promptText = m.text;
      let cardText: string | undefined;
      if (!promptText.includes("\n")) {
        const mSkill = /^\/([a-z0-9][a-z0-9_-]{0,63})(?:\s+([\s\S]*))?$/.exec(promptText.trim());
        if (mSkill) {
          const entry = skillList.find((sk) => sk.name === mSkill[1]);
          if (entry) {
            if (entry.scope === "project" && !(await checkProjectTrust())) {
              print(`project skill "${clean(entry.name)}" skipped: project trust changed or revoked\n`);
              if (!term) print("› ");
              continue;
            }
            try {
              cardText = promptText.trim();
              const body = await readSkill(entry);
              promptText = expandSkillPrompt(entry, body, mSkill[2] ?? "");
              print(`running skill ${entry.name} [${entry.scope}]\n`);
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
      await runSlashCommand(m.name, m.args, cmdCtx);
      if (!busy && !term) print("› ");
    }
  }
  await stop("stdin closed");
}

if (import.meta.main) await main();
