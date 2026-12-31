// Interactive REPL slash-command handlers and `/providers` TUI flows. Extracted from src/index.ts.
import { type Agent, errText } from "./agent.ts";
import type { Config, ContextSource } from "./config.ts";
import { findCachedModel, findExactCachedModel } from "./config.ts";
import {
  type CompactResult,
  type ContextTracker,
  compactMessages,
  DEFAULT_CONTEXT_WINDOW,
  fmtTokens,
  parseContextWindow,
  type UsageFingerprint,
} from "./context.ts";
import type { McpActionResult, McpManager, McpServerStatus } from "./mcp.ts";
import {
  appendMemoryNote,
  deleteMemoryNote,
  isValidTopic,
  listShards,
  type MemoryScope,
  readShard,
  recallMemory,
  searchMemory,
} from "./memory.ts";
import type { CatalogRefreshResult, CatalogSnapshot } from "./model-catalog.ts";
import {
  effortOptionsFor,
  effortWarningFor,
  formatModelDetails,
  formatModelHeading,
  nativeMappedEffortLabel,
  originOf,
  stripUrlQuery,
  suggestProfileName,
  validateDiscoveryUrl,
  validateManualModelId,
} from "./model-info.ts";
import { loadPluginTools, type PluginLoadResult, pluginsSummary } from "./plugins.ts";
import {
  computeDestinationFingerprint,
  type DestinationFingerprint,
  formatSafeErrorForModel,
  isPrivacySafeError,
  type PrivacyController,
  type PrivacyGrantKind,
} from "./privacy.ts";
import { buildSystem } from "./prompt.ts";
import {
  classifyDiscoveryError,
  discoverModels,
  EXTRA_BODY_JSON_HINT,
  EXTRA_HEADERS_JSON_HINT,
  isDiscoveryError,
  type Message,
  type ModelInfo,
  makeDiscoveryError,
  type Provider,
  parseExtraBody,
  parseExtraHeaders,
} from "./provider.ts";
import {
  DEFAULT_PROTOCOL,
  getActiveProvider,
  hostOf,
  isProtocol,
  isValidProviderName,
  loadProviders,
  maskApiKey,
  mergeEditedProfile,
  PROTOCOLS,
  PROVIDER_PRESETS,
  type ProviderProfile,
  type ProvidersStore,
  presetByName,
  protocolOf,
  removeProvider,
  saveProviders,
  setActiveProvider,
  setProviderModel,
  upsertProvider,
  validateProfile,
} from "./providers.ts";
import { profileSaved } from "./providers-cli.ts";
import { DEFAULT_FORMAT, EFFORTS, type Effort, FORMATS, isEffort, isFormat } from "./reasoning.ts";
import { sha256Hex } from "./runtime.ts";
import {
  buildSessionContext,
  buildSessionTree,
  captureGitSnapshot,
  listSessions,
  loadSession,
  restoreGitSnapshot,
  type SessionStore,
  type SessionSummary,
  type TreeNode,
} from "./session.ts";
import { expandSkillPrompt, readSkill, type SkillEntry, type SkillWarning } from "./skills.ts";
import { formatTaskList, type TaskBridge, type TaskItem, writeTasksMirror } from "./tasks.ts";
import type { PromptRequest, Term } from "./term.ts";
import { cutAt, gitEnv, realTargetIn, replaceFile, safeGitArgs, spawnTool } from "./tools/guard.ts";
import { isProjectTrusted } from "./trust.ts";
import {
  clean,
  formatHelp,
  formatPresetList,
  formatProviderDetail,
  formatProviderList,
  formatSessionMarkdown,
  formatStatus,
  formatThinking,
  formatTreeLine,
  parseApproval,
  type RouteCommandName,
  SLASH_COMMANDS,
} from "./ui.ts";

export type CommandCtx = {
  cwd: string;
  configHome: string;
  envFile: string;
  storePath: string;
  configOnly: boolean;
  color: boolean;
  cfg: Config;
  provider: Provider;
  agent: Agent;
  term: Term | undefined;
  tracker: ContextTracker;
  modelCache: Map<string, ModelInfo>;
  mcpManager: McpManager | undefined;
  mcpConfigEnv: Record<string, string | undefined>;
  taskBridge: TaskBridge;
  protectedPaths: string[];
  noModelMessage: string;
  privacy?: PrivacyController;
  getDestination?: () => DestinationFingerprint | undefined;
  getDestinationFor?: (profile: ProviderProfile | undefined, model?: string) => DestinationFingerprint | undefined;
  clearForCleanSession?: () => Promise<void>;
  // state getters / setters
  getBusy: () => boolean;
  setBusy: (b: boolean) => void;
  getCmdAbort?: () => AbortController | undefined;
  setCmdAbort: (ctl: AbortController | undefined) => void;
  getSession: () => SessionStore | undefined;
  setSession: (s: SessionStore | undefined) => void;
  getMode: () => "profile" | "env";
  setMode: (m: "profile" | "env") => void;
  getStore: () => ProvidersStore;
  setStore: (s: ProvidersStore) => void;
  getActiveProvider: () => ProviderProfile | undefined;
  setActiveProvider: (p: ProviderProfile | undefined) => void;
  getContextSource: () => ContextSource;
  getContextGen?: () => number;
  bumpContextGen: () => number;
  getRouterGen?: () => number;
  bumpRouterGen: () => number;
  getSoftCap: () => number | null | undefined;
  setSoftCap: (cap: number | null | undefined) => void;
  getSystem: () => string;
  setSystem: (sys: string, hash: string) => void;
  refreshSystemPrompt?: () => Promise<void>;
  recomputeToolsHash: () => void;
  getFingerprint: () => UsageFingerprint;
  getPreviousSummary: () => string | undefined;
  setPreviousSummary: (summary: string | undefined) => void;
  setTurn: (t: number) => void;
  getRetracted: () => boolean;
  setRetracted: (r: boolean) => void;
  clearPendingCheckpoint: () => void;
  getPlanMode: () => boolean;
  setPlanMode: (p: boolean) => void;
  getShowReasoning: () => boolean;
  setShowReasoning: (s: boolean) => void;
  getCurrentTasks: () => TaskItem[];
  setCurrentTasks: (tasks: TaskItem[]) => void;
  getSkillList: () => SkillEntry[];
  getSkillWarnings: () => SkillWarning[];
  refreshLiveSkills: () => Promise<void>;
  checkProjectTrust?: () => Promise<boolean>;
  getPluginState: () => PluginLoadResult;
  setPluginState: (p: PluginLoadResult) => void;
  getSessionUsage: () => { prompt: number; completion: number; cached: number; calls: number };
  resetSessionUsage: () => void;
  hydrateSessionUsage: (entries: readonly import("./session.ts").SessionEntry[]) => void;
  resetEntryId: () => void;
  // shared helpers
  print: (s: string) => void;
  flushText: () => void;
  flushReasoning: () => void;
  flushTools: () => void;
  refuseBusy: (cmd: string) => void;
  setMeter: () => void;
  autoMode: () => boolean;
  applyContext: (limit: number, source: ContextSource) => void;
  autoContextFor: (model: string) => { limit: number; source: "router" | "default" };
  resolveModelContext: () => void;
  loadContextInBackground: (startModel: string) => void;
  loadContextForSwitch: (startModel: string) => Promise<void>;
  loadModels: () => Promise<ModelInfo[] | undefined>;
  chooseModel: (startup?: boolean) => Promise<void>;
  saveModel: (
    model: string,
    opts?: {
      expectedProfile?: ProviderProfile;
      expectedCatalogGen?: number;
      requireCatalogMember?: boolean;
      beforeWrite?: () => void;
    },
  ) => Promise<string | undefined>;
  syncCatalogConnection?: (profile: ProviderProfile | undefined, opts?: { fetch?: boolean }) => void;
  getCatalogSnapshot?: () => CatalogSnapshot;
  getCapabilityModel?: () => ModelInfo | undefined;
  refreshCatalog?: (opts?: { manual?: boolean; signal?: AbortSignal }) => Promise<CatalogRefreshResult>;
  subscribeCatalog?: (fn: (snap: CatalogSnapshot) => void) => () => void;
  isCatalogOptedIn?: () => boolean;
  seat: (ctx: { latestSummary?: string }) => void;
  startSession: () => Promise<SessionStore | undefined>;
  liveRoot: () => string | undefined;
  transcriptOut: (messages: readonly Message[]) => Promise<void>;
  refreshTranscriptSync: () => Promise<void>;
  archiveMessages: (messages: readonly Message[]) => Promise<void>;
  entryIdFor: (m: Message) => string | null;
  commitCompaction: (
    source: readonly Message[],
    res: CompactResult,
    action: "compact" | "fallback" | "overflow_retry",
    opts?: { emit?: boolean; hasUnpersistedTrailingUser?: boolean },
  ) => Promise<void>;
  warnSession: (e: unknown) => void;
  gitLabel: (g: { head: string; branch?: string }) => string;
  askLine: (q: string) => Promise<string | undefined>;
  scrubEnv: (keys: readonly (string | undefined)[]) => void;
  startPrompt: (text: string, cardText?: string) => Promise<boolean>;
  shutdown: (code: number) => Promise<void>;
};

const isHttp = (s: string) => {
  const u = URL.parse(s);
  return u !== null && (u.protocol === "http:" || u.protocol === "https:");
};

const BUILTIN_SLASH_NAMES = new Set<string>(SLASH_COMMANDS.map((c) => c.slice(1)));
const lvIsUnavailable = (lv: Effort, unavailable: readonly Effort[]) => unavailable.includes(lv);

async function promptCleanSession(ctx: Pick<CommandCtx, "term" | "askLine" | "print">): Promise<boolean> {
  const items = [
    { value: "clean", label: "Clean session" },
    { value: "cancel", label: "Cancel" },
  ];
  if (ctx.term) {
    const picked = await ctx.term.pick({
      title: "Privacy: destination switch with restricted session data",
      items,
      selected: 1,
      hint: "Restricted history cannot be replayed to a new destination; only a clean session is allowed",
    });
    return picked === "clean";
  }
  const answer = await ctx.askLine("privacy: destination switch with restricted data — [Clean session / Cancel] ");
  if (answer === undefined) return false;
  return /^(?:c|clean|clean session|1)$/i.test(answer.trim());
}

export type DestinationSwitchCtx = Pick<
  CommandCtx,
  "privacy" | "term" | "askLine" | "print" | "agent" | "clearForCleanSession"
> & {
  getActiveProvider?: () => ProviderProfile | undefined;
};

export async function confirmDestinationSwitch(
  ctx: DestinationSwitchCtx,
  nextDest: DestinationFingerprint | undefined,
): Promise<boolean> {
  if (!ctx.privacy) return true;
  const check = ctx.privacy.checkDestinationSwitch(nextDest);
  if (check.allowed) return true;
  ctx.print(`${clean(check.message)} (${check.code})\n`);
  const ok = await promptCleanSession(ctx);
  if (!ok) {
    ctx.print("cancelled: provider/model unchanged\n");
    return false;
  }
  if (ctx.clearForCleanSession) {
    await ctx.clearForCleanSession();
  } else {
    ctx.agent.clearApprovals();
    ctx.agent.replaceMessages([]);
    ctx.privacy.resetForCleanSession();
  }
  ctx.print("clean session started; fresh grants are required for restricted data\n");
  return true;
}

function destinationForProfile(
  ctx: Pick<CommandCtx, "getDestinationFor" | "cfg" | "getActiveProvider">,
  profile: ProviderProfile | undefined,
  model?: string,
): DestinationFingerprint | undefined {
  if (ctx.getDestinationFor) return ctx.getDestinationFor(profile, model);
  const nextModel = model ?? profile?.model?.trim() ?? ctx.cfg.model;
  if (profile) {
    return computeDestinationFingerprint(
      { baseUrl: profile.baseUrl, protocol: protocolOf(profile), model: nextModel },
      { mode: "profile", profileName: profile.name },
    );
  }
  return computeDestinationFingerprint(
    { baseUrl: ctx.cfg.baseUrl, protocol: ctx.cfg.protocol ?? DEFAULT_PROTOCOL, model: nextModel },
    { mode: "env" },
  );
}

function safeErrorText(ctx: Pick<CommandCtx, "privacy">, e: unknown): string {
  if (ctx.privacy?.isGuarded()) {
    const safe = isPrivacySafeError(e) ? formatSafeErrorForModel(e) : ctx.privacy.scrubText(errText(e));
    return clean(safe);
  }
  return clean(errText(e));
}

function formatPrivacyStatus(ctx: CommandCtx): string {
  const privacy = ctx.privacy;
  if (!privacy) return "privacy: unavailable\n";
  const st = privacy.statusSummary();
  const dest = ctx.getDestination?.();
  const grants = st.grants;
  const lines = [
    `privacy: ${st.privacyMode ? "on" : "off"} · tainted: ${st.tainted ? "yes" : "no"} · persistence frozen: ${st.persistenceFrozen ? "yes" : "no"}`,
    `grants: processing=${grants.processing ? "granted" : "denied"} persistence=${grants.persistence ? "granted" : "denied"} disclosure=${grants.disclosureDestinationId ? `bound ${clean(grants.disclosureDestinationId)}` : "none"} http-mcp=${grants.httpMcpCount}`,
    `bound destination: ${st.boundDestinationId ? clean(st.boundDestinationId) : "none"}`,
    `rules: restrictedPaths=${st.restrictedPathRuleCount} restrictedMcp=${st.restrictedMcpCount} aliases=${st.aliasCount}`,
    dest
      ? `destination: id=${clean(dest.id)} hash=${clean(dest.hash)} loopback=${dest.isLoopback ? "yes" : "no"} (loopback is NOT isolation)`
      : "destination: unknown (fail-closed for restricted disclosure)",
  ];
  return lines.join("\n");
}

// Helper to handle /providers subcommands and TUI menus.
export function createProviderCommands(ctx: CommandCtx) {
  const reloadStore = async (): Promise<ProvidersStore> => {
    const loaded = await loadProviders(ctx.storePath);
    ctx.setStore(loaded.store);
    return loaded.store;
  };
  const saveStore = async (next: ProvidersStore) => {
    ctx.setStore(next);
    await saveProviders(ctx.storePath, next);
  };
  const warnSave = (e: unknown) => `⚠ could not save ${ctx.storePath}: ${clean(errText(e))}`;
  const findProvider = (s: ProvidersStore, name: string) => {
    const p = s.providers.find((x) => x.name === name);
    if (!p) throw new Error(`no provider "${clean(name)}" (see /providers list)`);
    return p;
  };

  const applyProviderSwitch = async (profile: ProviderProfile) => {
    const nextDest = destinationForProfile(ctx, profile, profile.model?.trim() ?? "");
    // Switching destinations with restricted history is gated even when --config keeps this session's connection:
    // the saved profile is the next destination for a later launch.
    if (!(await confirmDestinationSwitch(ctx, nextDest))) return;
    if (ctx.configOnly) {
      try {
        await saveStore(setActiveProvider(await reloadStore(), profile.name));
      } catch (e) {
        ctx.print(`${warnSave(e)}\n`);
      }
      ctx.print(
        `saved provider "${clean(profile.name)}" as active; this session keeps --config ${clean(ctx.envFile)} (start mte without --config to use it)\n`,
      );
      return;
    }
    const cfg = ctx.cfg;
    cfg.baseUrl = profile.baseUrl;
    cfg.apiKey = profile.apiKey;
    cfg.protocol = protocolOf(profile);
    if (profile.authHeader) cfg.authHeader = profile.authHeader;
    else delete cfg.authHeader;
    if (profile.authScheme !== undefined) cfg.authScheme = profile.authScheme;
    else delete cfg.authScheme;
    if (profile.headers && Object.keys(profile.headers).length) cfg.extraHeaders = { ...profile.headers };
    else delete cfg.extraHeaders;
    if (profile.extraBody && Object.keys(profile.extraBody).length) cfg.extraBody = { ...profile.extraBody };
    else delete cfg.extraBody;
    if (profile.autoDiscover !== undefined) cfg.autoDiscover = profile.autoDiscover;
    else delete cfg.autoDiscover;
    cfg.reasoningFormat = profile.reasoningFormat;
    ctx.setActiveProvider(profile);
    ctx.setMode("profile");
    cfg.model = profile.model?.trim() ?? "";
    ctx.term?.setModel(cfg.model);
    ctx.modelCache.clear();
    ctx.bumpRouterGen();
    ctx.bumpContextGen();
    // Synchronously invalidate previous generation's catalog before any async work or fetch.
    ctx.syncCatalogConnection?.(profile, { fetch: false });
    ctx.scrubEnv([profile.apiKey, ...Object.values(profile.headers ?? {})]);
    try {
      await saveStore(setActiveProvider(await reloadStore(), profile.name));
    } catch (e) {
      ctx.print(`${warnSave(e)}\n`);
    }
    ctx.resolveModelContext();
    const head = `provider: ${clean(profile.name)} (${clean(hostOf(profile.baseUrl))})`;
    if (!cfg.model) {
      ctx.print(`${head}\n`);
      if (ctx.term) await ctx.chooseModel();
      else {
        if (ctx.isCatalogOptedIn?.()) void ctx.refreshCatalog?.({ manual: false });
        ctx.print(`${ctx.noModelMessage}\n`);
      }
      return;
    }
    if (ctx.autoMode()) await ctx.loadContextForSwitch(cfg.model);
    else if (ctx.isCatalogOptedIn?.()) void ctx.refreshCatalog?.({ manual: false });
    ctx.print(
      `${head} · model: ${clean(cfg.model)} (context: ${fmtTokens(cfg.contextWindow)} ${ctx.getContextSource()})\n`,
    );
  };

  const promptManualModelTui = async (term: Term): Promise<string | undefined> => {
    for (;;) {
      const raw = await term.prompt({ title: "Model ID", placeholder: "e.g. demo-a" });
      if (raw === undefined) return undefined;
      const res = validateManualModelId(raw);
      if (res.id) return res.id;
      ctx.print(`${res.error ?? "model ID is required"}\n`);
    }
  };

  const customWizardTui = async (prefilledName?: string): Promise<void> => {
    const term = ctx.term;
    if (!term) return;
    let existingNames: string[] = [];
    try {
      existingNames = (await reloadStore()).providers.map((p) => p.name);
    } catch {
      existingNames = ctx.getStore().providers.map((p) => p.name);
    }
    const draft: ProviderProfile = {
      name: prefilledName ?? "",
      baseUrl: "",
      apiKey: "",
      protocol: DEFAULT_PROTOCOL,
      reasoningFormat: DEFAULT_FORMAT,
    };
    let lastOrigin: string | undefined;
    let previewHost = "";
    let previewPath = "";

    const editConnection = async (): Promise<boolean> => {
      let validated: ReturnType<typeof validateDiscoveryUrl> & { ok: true };
      const shownUrl = draft.baseUrl ? stripUrlQuery(draft.baseUrl) : "";
      for (;;) {
        const raw = await term.prompt({
          title: shownUrl
            ? `Custom provider base URL (${clean(shownUrl)}; Enter keeps current)`
            : "Custom provider base URL (HTTPS or loopback HTTP)",
          initial: "",
          placeholder: shownUrl || "https://api.example.com/v1",
        });
        if (raw === undefined) return false;
        const input = raw.trim() || draft.baseUrl;
        const res = validateDiscoveryUrl(input);
        if (!res.ok) {
          ctx.print(`${res.error}\n`);
          continue;
        }
        validated = res;
        break;
      }
      const originChanged = lastOrigin !== undefined && validated.origin !== lastOrigin;
      if (originChanged) {
        draft.apiKey = "";
        delete draft.headers;
        ctx.print("origin changed: re-enter API key and custom headers\n");
      }
      lastOrigin = validated.origin;
      draft.baseUrl = validated.baseUrl;
      previewHost = validated.host;
      previewPath = validated.catalogPath;

      const suggested = draft.name || suggestProfileName(validated.baseUrl, existingNames);
      for (;;) {
        const rawName = await term.prompt({ title: "Profile name", initial: suggested, placeholder: suggested });
        if (rawName === undefined) return false;
        const candidate = rawName.trim() || suggested;
        if (!isValidProviderName(candidate)) {
          ctx.print(
            `invalid provider name "${clean(candidate)}" (lowercase letters, digits, dot, dash, underscore; max 48)\n`,
          );
          continue;
        }
        if (existingNames.includes(candidate)) {
          ctx.print(`provider "${clean(candidate)}" already exists\n`);
          continue;
        }
        draft.name = candidate;
        break;
      }

      const key = await term.prompt({
        title:
          !originChanged && draft.apiKey
            ? `API key (${maskApiKey(draft.apiKey)}; Enter keeps it)`
            : "API key (Enter for none)",
        mask: true,
        placeholder: "paste the key",
      });
      if (key === undefined) return false;
      const trimmedKey = key.trim();
      if (trimmedKey || originChanged) draft.apiKey = trimmedKey;

      if (validated.strippedEndpoint === "/responses" || validated.strippedEndpoint === "/messages") {
        const inferred: "responses" | "anthropic" =
          validated.strippedEndpoint === "/responses" ? "responses" : "anthropic";
        const confirmed = await term.pick({
          title: `Confirm protocol for ${validated.strippedEndpoint}`,
          items: [
            { value: inferred, label: inferred },
            { value: "chat-completions", label: "chat-completions" },
          ],
          selected: 0,
        });
        if (!confirmed || !isProtocol(confirmed)) return false;
        draft.protocol = confirmed;
      }

      const adv = await term.pick({
        title: "Connection options",
        items: [
          {
            value: "defaults",
            label: `Use defaults (${protocolOf(draft)}, ${draft.authHeader ?? "Authorization"}/${draft.authScheme === "" ? "none" : (draft.authScheme ?? (draft.authHeader ? "none" : "Bearer"))})`,
          },
          { value: "advanced", label: "Advanced options (protocol, auth, headers, format, extra body)" },
        ],
        selected: 0,
      });
      if (!adv) return false;
      if (adv === "advanced") {
        const headerBefore = draft.authHeader;
        const header = await term.prompt({
          title: "Auth header (Enter for Authorization)",
          initial: draft.authHeader ?? "",
          placeholder: "Authorization",
        });
        if (header === undefined) return false;
        if (header.trim() && header.trim().toLowerCase() !== "authorization") draft.authHeader = header.trim();
        else delete draft.authHeader;
        if ((draft.authHeader ?? undefined) !== headerBefore) delete draft.authScheme;
        const scheme = await term.prompt({
          title: `Auth scheme ("none" = raw key, "default" = unset)`,
          initial: draft.authScheme === undefined ? "" : draft.authScheme === "" ? "none" : draft.authScheme,
          placeholder: draft.authHeader ? "(none)" : "Bearer",
        });
        if (scheme === undefined) return false;
        const sw = scheme.trim();
        if (!sw) {
          /* keep */
        } else if (sw.toLowerCase() === "default") delete draft.authScheme;
        else if (sw.toLowerCase() === "none") draft.authScheme = "";
        else draft.authScheme = sw;
        for (;;) {
          const rawHeaders = await term.prompt({
            title: "Extra headers JSON (optional; Enter keeps/skips; {} clears)",
            initial: "",
            placeholder: '{"X-Org":"acme"}',
          });
          if (rawHeaders === undefined) return false;
          const ht = rawHeaders.trim();
          if (!ht) break;
          if (ht === "{}") {
            delete draft.headers;
            break;
          }
          try {
            const parsed = parseExtraHeaders(ht, "headers", EXTRA_HEADERS_JSON_HINT);
            if (Object.keys(parsed).length) draft.headers = parsed;
            else delete draft.headers;
            break;
          } catch (e) {
            ctx.print(`${clean(errText(e))}\n`);
          }
        }
        const proto = await term.pick({
          title: "Protocol",
          items: PROTOCOLS.map((p) => ({ value: p, label: p })),
          selected: Math.max(0, PROTOCOLS.indexOf(protocolOf(draft))),
        });
        if (!proto || !isProtocol(proto)) return false;
        draft.protocol = proto;
        if (draft.protocol === DEFAULT_PROTOCOL) {
          const fmt = await term.pick({
            title: "Reasoning format",
            items: FORMATS.map((f) => ({ value: f, label: f })),
            selected: Math.max(0, FORMATS.indexOf(draft.reasoningFormat)),
          });
          if (!fmt || !isFormat(fmt)) return false;
          draft.reasoningFormat = fmt;
        }
        for (;;) {
          const rawBody = await term.prompt({
            title: "Extra body JSON (optional; Enter keeps/skips; {} clears)",
            initial: "",
            placeholder: '{"top_p":0.9}',
          });
          if (rawBody === undefined) return false;
          const bt = rawBody.trim();
          if (!bt) break;
          if (bt === "{}") {
            delete draft.extraBody;
            break;
          }
          try {
            const parsed = parseExtraBody(bt, "extraBody", EXTRA_BODY_JSON_HINT, draft.protocol);
            if (Object.keys(parsed).length) draft.extraBody = parsed;
            else delete draft.extraBody;
            break;
          } catch (e) {
            ctx.print(`${clean(errText(e))}\n`);
          }
        }
      }
      const err = validateProfile(draft);
      if (err) {
        ctx.print(`${clean(err)}\n`);
        return false;
      }
      ctx.print(`destination: ${clean(previewHost)}${clean(previewPath)}\n`);
      return true;
    };

    if (!(await editConnection())) return;

    let chosenModel: string | undefined;
    let usedDiscovery = false;
    let action: "discover" | "manual" | undefined;
    for (;;) {
      if (!action) {
        const picked = await term.pick({
          title: `Destination: ${clean(previewHost)}${clean(previewPath)}`,
          items: [
            { value: "discover", label: "Discover models" },
            { value: "manual", label: "Enter model ID" },
            { value: "cancel", label: "Cancel" },
          ],
          selected: 0,
        });
        if (!picked || picked === "cancel") return;
        action = picked === "manual" ? "manual" : "discover";
      }
      if (action === "manual") {
        const id = await promptManualModelTui(term);
        if (!id) return;
        chosenModel = id;
        usedDiscovery = false;
        break;
      }
      const ctl = new AbortController();
      ctx.setCmdAbort(ctl);
      ctx.setBusy(true);
      term.setBusy(true);
      term.setActivity(`Discovering models (${previewHost})`);
      let models: ModelInfo[] | undefined;
      let discoveryErr: string | undefined;
      try {
        models = await discoverModels(
          {
            baseUrl: draft.baseUrl,
            apiKey: draft.apiKey,
            ...(draft.authHeader !== undefined ? { authHeader: draft.authHeader } : {}),
            ...(draft.authScheme !== undefined ? { authScheme: draft.authScheme } : {}),
            ...(draft.headers ? { extraHeaders: draft.headers } : {}),
          },
          { protocol: protocolOf(draft), signal: ctl.signal },
        );
        if (!models.length) discoveryErr = makeDiscoveryError("no_compatible_models").message;
      } catch (e) {
        if (ctl.signal.aborted || (isDiscoveryError(e) && e.discovery.code === "aborted")) {
          ctx.print("cancelled\n");
          return;
        }
        discoveryErr = classifyDiscoveryError(e).message;
      } finally {
        ctx.setCmdAbort(undefined);
        ctx.setBusy(false);
        term.setActivity(undefined);
        term.setBusy(false);
      }
      if (discoveryErr || !models?.length) {
        const msg = discoveryErr ?? makeDiscoveryError("no_compatible_models").message;
        ctx.print(`${clean(msg)}\n`);
        const next = await term.pick({
          title: clean(msg),
          items: [
            { value: "retry", label: "Retry" },
            { value: "edit", label: "Edit connection" },
            { value: "manual", label: "Enter model ID" },
            { value: "cancel", label: "Cancel" },
          ],
          selected: 0,
        });
        if (!next || next === "cancel") return;
        if (next === "manual") {
          action = "manual";
          continue;
        }
        if (next === "edit") {
          if (!(await editConnection())) return;
          action = undefined;
          continue;
        }
        action = "discover";
        continue;
      }
      const MANUAL_SENTINEL = "\0__mte_manual__";
      const picked = await term.pick({
        title: `Select model (${clean(previewHost)}${clean(previewPath)})`,
        items: [
          ...models.map((m) => ({
            value: m.id,
            label: formatModelHeading(m),
            detail: formatModelDetails(m),
          })),
          { value: MANUAL_SENTINEL, label: "Enter model ID manually..." },
        ],
        selected: 0,
        searchable: true,
        hint: "↑/↓ move · type to filter · Enter select · Esc cancel",
      });
      if (!picked) return;
      if (picked === MANUAL_SENTINEL) {
        const id = await promptManualModelTui(term);
        if (!id) return;
        chosenModel = id;
        usedDiscovery = true;
        break;
      }
      chosenModel = picked;
      usedDiscovery = true;
      break;
    }

    draft.model = chosenModel;
    // F02: let the user toggle auto-refresh before saving (default On for discovery, Off for manual).
    let autoRefresh = usedDiscovery;
    let confirmedSave = false;
    for (;;) {
      const saveChoice = await term.pick({
        title: `Save provider "${clean(draft.name)}"?`,
        notice: `Auto-refresh model list about once a minute while active: ${autoRefresh ? "On" : "Off"}`,
        items: [
          { value: "save", label: `Save ${clean(draft.name)} (${clean(draft.model ?? "")})` },
          {
            value: "toggle",
            label: `Auto-refresh model list about once a minute while active: ${autoRefresh ? "On" : "Off"} (Enter to toggle)`,
          },
          { value: "cancel", label: "Cancel" },
        ],
        selected: 0,
      });
      if (!saveChoice || saveChoice === "cancel") return;
      if (saveChoice === "toggle") {
        autoRefresh = !autoRefresh;
        continue;
      }
      confirmedSave = true;
      break;
    }
    if (!confirmedSave) return;
    if (autoRefresh) draft.autoDiscover = true;
    else if (usedDiscovery) draft.autoDiscover = false;
    else delete draft.autoDiscover;
    const err = validateProfile(draft);
    if (err) {
      ctx.print(`${clean(err)}\n`);
      return;
    }
    ctx.print(`${formatProviderDetail({ ...draft, baseUrl: stripUrlQuery(draft.baseUrl) }, ctx.color)}\n`);
    let first: boolean;
    try {
      const onDisk = await reloadStore();
      first = onDisk.providers.length === 0;
      await saveStore(upsertProvider(onDisk, draft, first));
    } catch (e) {
      ctx.print(`${warnSave(e)}\n`);
      return;
    }
    ctx.print(`${profileSaved(draft)}\n`);
    if (first && ctx.configOnly)
      ctx.print(
        `saved provider "${clean(draft.name)}" as active; this session keeps --config ${clean(ctx.envFile)} (start mte without --config to use it)\n`,
      );
    else if (first) await applyProviderSwitch(draft);
  };

  const promptProfile = async (base: ProviderProfile, mode: "add" | "edit"): Promise<ProviderProfile | undefined> => {
    const term = ctx.term;
    if (!term) return undefined;
    const draft: ProviderProfile = { ...base };
    const ask = async (req: PromptRequest, check: (v: string) => string | undefined): Promise<string | undefined> => {
      const v = await term.prompt(req);
      if (v === undefined) return undefined;
      const err = check(v);
      if (err) {
        ctx.print(`${err}\n`);
        return undefined;
      }
      return v;
    };
    const url = await ask(
      { title: `Base URL (${base.name})`, initial: draft.baseUrl, placeholder: "https://api.example.com/v1" },
      (v) => (isHttp(v) ? undefined : `invalid URL "${clean(v)}" (must be an http:// or https:// URL)`),
    );
    if (url === undefined) return undefined;
    draft.baseUrl = url.trim();
    const originChanged = mode === "edit" && originOf(draft.baseUrl) !== originOf(base.baseUrl);
    if (originChanged) {
      draft.apiKey = "";
      delete draft.headers;
      ctx.print("origin changed: re-enter API key and custom headers\n");
    }
    const key = await term.prompt({
      title:
        mode === "edit" && draft.apiKey && !originChanged
          ? `API key (${maskApiKey(draft.apiKey)}; Enter keeps it)`
          : "API key (Enter for none)",
      mask: true,
      placeholder: "paste the key",
    });
    if (key === undefined) return undefined;
    if (key.trim() || mode === "add" || originChanged) draft.apiKey = key.trim();
    const header = await term.prompt({
      title: "Auth header (Enter for Authorization)",
      initial: draft.authHeader ?? "",
      placeholder: "Authorization",
    });
    if (header === undefined) return undefined;
    if (header.trim() && header.trim().toLowerCase() !== "authorization") draft.authHeader = header.trim();
    else delete draft.authHeader;
    const scheme = await term.prompt({
      title: `Auth scheme (Enter keeps ${draft.authScheme === undefined ? "unset" : draft.authScheme === "" ? "none (raw key)" : draft.authScheme}; "none" = raw key, "default" = unset)`,
      initial: draft.authScheme === undefined ? "" : draft.authScheme === "" ? "none" : draft.authScheme,
      placeholder: draft.authHeader ? "(none)" : "Bearer",
    });
    if (scheme === undefined) return undefined;
    const sw = scheme.trim();
    if (!sw) {
      /* keep */
    } else if (sw.toLowerCase() === "default") delete draft.authScheme;
    else if (sw.toLowerCase() === "none") draft.authScheme = "";
    else draft.authScheme = sw;
    const protocol = await term.pick({
      title: "Protocol",
      items: PROTOCOLS.map((p) => ({ value: p, label: p })),
      selected: Math.max(0, PROTOCOLS.indexOf(protocolOf(draft))),
    });
    if (!protocol || !isProtocol(protocol)) return undefined;
    draft.protocol = protocol;
    if (draft.protocol === DEFAULT_PROTOCOL) {
      const fmt = await term.pick({
        title: "Reasoning format",
        items: FORMATS.map((f) => ({ value: f, label: f })),
        selected: Math.max(0, FORMATS.indexOf(draft.reasoningFormat)),
      });
      if (!fmt || !isFormat(fmt)) return undefined;
      draft.reasoningFormat = fmt;
    }
    const model = await term.prompt({
      title: "Default model (Enter for none)",
      initial: draft.model ?? "",
      placeholder: "e.g. gpt-4o-mini",
    });
    if (model === undefined) return undefined;
    if (model.trim()) draft.model = model.trim();
    else delete draft.model;
    for (;;) {
      const raw = await term.prompt({
        title:
          mode === "edit"
            ? "Extra body JSON (Enter keeps current; {} clears)"
            : "Extra body JSON (optional; Enter skips)",
        initial: "",
        placeholder: '{"top_p":0.9}',
      });
      if (raw === undefined) return undefined;
      const text = raw.trim();
      if (!text) break;
      if (text === "{}" || text.toLowerCase() === "clear") {
        delete draft.extraBody;
        break;
      }
      try {
        const parsed = parseExtraBody(text, "extraBody", EXTRA_BODY_JSON_HINT, draft.protocol);
        if (Object.keys(parsed).length) draft.extraBody = parsed;
        else delete draft.extraBody;
        break;
      } catch (e) {
        ctx.print(`${clean(errText(e))}\n`);
      }
    }
    const err = validateProfile(draft);
    if (err) {
      ctx.print(`${clean(err)}\n`);
      return undefined;
    }
    return draft;
  };

  const addProvider = async (arg: string) => {
    const preset = presetByName(arg);
    const name = preset?.name ?? arg;
    if (name && !isValidProviderName(name)) {
      ctx.print(`invalid provider name "${clean(name)}" (lowercase letters, digits, dot, dash, underscore; max 48)\n`);
      return;
    }
    if (!name) {
      if (!ctx.term) {
        ctx.print("usage: /providers add <preset-or-name>\n");
        return;
      }
      const picked = await ctx.term.pick({
        title: "Add provider",
        items: [
          ...PROVIDER_PRESETS.map((p) => ({
            value: p.name,
            label: `${p.name}${p.requiresKey ? "" : " (no key)"} · ${p.baseUrl}`,
          })),
          { value: "custom", label: "Custom (URL & model discovery)" },
        ],
        selected: 0,
        searchable: true,
      });
      if (!picked) return;
      if (picked !== "custom") {
        await addProvider(picked);
        return;
      }
      await customWizardTui();
      return;
    }
    if (!preset && ctx.term) {
      await customWizardTui(name);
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
    if (!ctx.term) {
      ctx.print(
        `add ${name}: the URL is required (set it in the TUI, or use the CLI: mte providers add ${name} --url <url> --key <key>)\n`,
      );
      return;
    }
    const profile = await promptProfile(base, "add");
    if (!profile) return;
    if (preset?.requiresKey && !profile.apiKey) {
      ctx.print(`the ${preset.name} preset needs an API key\n`);
      return;
    }
    let first: boolean;
    try {
      const onDisk = await reloadStore();
      first = onDisk.providers.length === 0;
      await saveStore(upsertProvider(onDisk, profile, first));
    } catch (e) {
      ctx.print(`${warnSave(e)}\n`);
      return;
    }
    ctx.print(`${profileSaved(profile)}\n`);
    if (first && ctx.configOnly)
      ctx.print(
        `saved provider "${clean(profile.name)}" as active; this session keeps --config ${clean(ctx.envFile)} (start mte without --config to use it)\n`,
      );
    else if (first) await applyProviderSwitch(profile);
  };

  const editProvider = async (arg: string) => {
    let s: ProvidersStore;
    try {
      s = await reloadStore();
    } catch (e) {
      ctx.print(`${clean(errText(e))}\n`);
      return;
    }
    let name = arg || s.active || "";
    if (!name && ctx.term) {
      const picked = await ctx.term.pick({
        title: "Edit provider",
        items: s.providers.map((p) => ({ value: p.name, label: p.name })),
        selected: 0,
      });
      if (!picked) return;
      name = picked;
    }
    if (!name) {
      ctx.print("usage: /providers edit <name>\n");
      return;
    }
    let base: ProviderProfile;
    try {
      base = findProvider(s, name);
    } catch (e) {
      ctx.print(`${clean(errText(e))}\n`);
      return;
    }
    if (!ctx.term) {
      ctx.print(`edit ${clean(name)}: use the TUI form or the CLI (mte providers edit ${clean(name)} --url <url> …)\n`);
      return;
    }
    const profile = await promptProfile(base, "edit");
    if (!profile) return;
    let mergedProfile: ProviderProfile;
    try {
      const latest = await reloadStore();
      const merged = mergeEditedProfile(
        base,
        latest.providers.find((x) => x.name === base.name),
        profile,
      );
      if (typeof merged === "string") {
        ctx.print(`${clean(merged)}\n`);
        return;
      }
      mergedProfile = merged;
      await saveStore(upsertProvider(latest, mergedProfile));
    } catch (e) {
      ctx.print(`${warnSave(e)}\n`);
      return;
    }
    ctx.print(`${profileSaved(mergedProfile)}\n`);
    if (ctx.getMode() === "profile" && ctx.getActiveProvider()?.name === mergedProfile.name)
      await applyProviderSwitch(mergedProfile);
  };

  const removeProviderCmd = async (arg: string) => {
    if (!arg && !ctx.term) {
      ctx.print("usage: /providers remove <name>\n");
      return;
    }
    let s: ProvidersStore;
    try {
      s = await reloadStore();
    } catch (e) {
      ctx.print(`${clean(errText(e))}\n`);
      return;
    }
    if (!s.providers.length && !arg) {
      ctx.print("no saved providers\n");
      return;
    }
    let name = arg;
    if (!s.providers.some((p) => p.name === name) && ctx.term) {
      const picked = await ctx.term.pick({
        title: "Remove provider",
        items: s.providers.map((p) => ({ value: p.name, label: p.name })),
        selected: 0,
      });
      if (!picked) return;
      name = picked;
    }
    let victim: ProviderProfile;
    try {
      victim = findProvider(s, name);
    } catch (e) {
      ctx.print(`${clean(errText(e))}\n`);
      return;
    }
    if (ctx.term) {
      const ok = await ctx.term.pick({
        title: `Remove provider ${clean(victim.name)}?`,
        items: [
          { value: "no", label: "No, keep it" },
          { value: "yes", label: "Yes, remove it and its key" },
        ],
        selected: 0,
      });
      if (ok !== "yes") {
        ctx.print("cancelled\n");
        return;
      }
    } else {
      const answer = await ctx.askLine(
        `remove provider "${clean(victim.name)}" (${clean(hostOf(victim.baseUrl))}) and its key? [y/N] `,
      );
      if (answer === undefined) {
        ctx.print("cancelled\n");
        return;
      }
      if (parseApproval(answer) !== "yes") {
        ctx.print("cancelled\n");
        return;
      }
    }
    try {
      await saveStore(removeProvider(await reloadStore(), victim.name));
    } catch (e) {
      ctx.print(`${warnSave(e)}\n`);
      return;
    }
    if (ctx.getActiveProvider()?.name === victim.name) {
      // Stop polling the removed profile while keeping the active config untouched until the user switches.
      ctx.syncCatalogConnection?.(undefined, { fetch: false });
      ctx.print(`removed ${clean(victim.name)} (the running session keeps using it until you switch)\n`);
      return;
    }
    ctx.print(`removed ${clean(victim.name)}\n`);
  };

  const providerUser = async (name: string) => {
    try {
      await applyProviderSwitch(findProvider(await reloadStore(), name));
    } catch (e) {
      ctx.print(`${clean(errText(e))}\n`);
    }
  };

  const providerMenu = async () => {
    let s: ProvidersStore;
    try {
      s = await reloadStore();
    } catch (e) {
      ctx.print(`${clean(errText(e))}\n`);
      return;
    }
    if (!ctx.term) {
      ctx.print(`${formatProviderList(s, ctx.cfg.baseUrl, ctx.color)}\n`);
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
    const picked = await ctx.term.pick({
      title: "Providers",
      items,
      selected: Math.max(
        0,
        s.providers.findIndex((p) => p.name === s.active),
      ),
      hint: "↑/↓ move · Enter select · Esc cancel",
    });
    if (!picked) return;
    if (picked === "add") {
      await addProvider("");
      return;
    }
    if (picked === "edit") {
      await editProvider("");
      return;
    }
    if (picked === "remove") {
      await removeProviderCmd("");
      return;
    }
    await providerUser(picked.slice("use:".length));
  };

  const providerCommand = async (args: string) => {
    const [sub = "", ...rest] = args.split(/\s+/).filter(Boolean);
    const arg = rest.join(" ");
    switch (sub) {
      case "":
        await providerMenu();
        return;
      case "list":
        try {
          ctx.print(`${formatProviderList(await reloadStore(), ctx.cfg.baseUrl, ctx.color)}\n`);
        } catch (e) {
          ctx.print(`${clean(errText(e))}\n`);
        }
        return;
      case "presets":
        ctx.print(`${formatPresetList(ctx.color)}\n`);
        return;
      case "show":
        try {
          const s = await reloadStore();
          const name = arg || s.active || "";
          if (!name) {
            ctx.print(s.providers.length ? "usage: /providers show <name>\n" : "no saved providers\n");
            return;
          }
          ctx.print(`${formatProviderDetail(findProvider(s, name), ctx.color)}\n`);
        } catch (e) {
          ctx.print(`${clean(errText(e))}\n`);
        }
        return;
      case "use":
        if (!arg) {
          ctx.print("usage: /providers use <name>\n");
          return;
        }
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
        ctx.print(
          `unknown /providers subcommand "${clean(sub)}" (use list, presets, show, use, add, edit or remove)\n`,
        );
    }
  };

  return { providerCommand };
}

export type ManualModelCtx = Pick<
  CommandCtx,
  | "cfg"
  | "term"
  | "modelCache"
  | "print"
  | "autoMode"
  | "getContextSource"
  | "bumpContextGen"
  | "resolveModelContext"
  | "loadContextInBackground"
  | "saveModel"
  | "isCatalogOptedIn"
  | "privacy"
  | "getDestination"
  | "getDestinationFor"
  | "getActiveProvider"
  | "clearForCleanSession"
  | "agent"
  | "askLine"
>;

export async function selectManualModel(
  ctx: ManualModelCtx,
  rawModel: string,
  opts?: { expectedProfile?: ProviderProfile; requireValidId?: boolean },
): Promise<void> {
  let model = rawModel;
  if (opts?.requireValidId || ctx.isCatalogOptedIn?.()) {
    const checked = validateManualModelId(rawModel);
    if (!checked.id) {
      ctx.print(`${checked.error ?? "model ID is required"}\n`);
      return;
    }
    model = checked.id;
  }
  if (ctx.privacy) {
    const profile = opts?.expectedProfile ?? (ctx.getActiveProvider ? ctx.getActiveProvider() : undefined);
    const dest = destinationForProfile(ctx as CommandCtx, profile, model);
    if (!(await confirmDestinationSwitch(ctx, dest))) return;
  }
  const apply = () => {
    ctx.cfg.model = model;
    ctx.term?.setModel(ctx.cfg.model);
    ctx.bumpContextGen();
    ctx.resolveModelContext();
  };
  let applied = false;
  let warning: string | undefined;
  if (opts?.expectedProfile) {
    warning = await ctx.saveModel(model, {
      expectedProfile: opts.expectedProfile,
      requireCatalogMember: false,
      beforeWrite: () => {
        applied = true;
        apply();
      },
    });
  } else {
    applied = true;
    apply();
    warning = await ctx.saveModel(model);
  }
  if (applied) {
    if (ctx.autoMode()) {
      if (findCachedModel(ctx.modelCache, ctx.cfg.model)) ctx.resolveModelContext();
      else ctx.loadContextInBackground(ctx.cfg.model);
    }
    ctx.print(
      `model: ${clean(ctx.cfg.model)} (context: ${fmtTokens(ctx.cfg.contextWindow)} ${ctx.getContextSource()})\n`,
    );
  }
  if (warning) ctx.print(`⚠ ${clean(warning)}\n`);
}

// `/privacy` is handled before routeBlock (ui.ts owns the route table), so it lives in its own entry point.
export async function runPrivacyCommand(args: string, ctx: CommandCtx): Promise<void> {
  const { print } = ctx;
  ctx.flushText();
  ctx.flushTools();
  const privacy = ctx.privacy;
  if (!privacy) {
    print("privacy: unavailable in this session\n");
    return;
  }
  const [sub = "", ...rest] = args.trim().split(/\s+/).filter(Boolean);
  const arg = rest.join(" ");
  const refresh = async () => {
    if (ctx.refreshSystemPrompt) await ctx.refreshSystemPrompt();
    ctx.recomputeToolsHash();
  };
  switch (sub) {
    case "":
    case "status": {
      print(`${formatPrivacyStatus(ctx)}\n`);
      return;
    }
    case "on": {
      const r = privacy.setPrivacyMode(true);
      await refresh();
      print(`${clean(r.message)}\n`);
      return;
    }
    case "off": {
      const r = privacy.setPrivacyMode(false);
      if (r.ok) await refresh();
      print(`${clean(r.message)}\n`);
      return;
    }
    case "attach": {
      if (!arg) {
        print("usage: /privacy attach <path>\n");
        return;
      }
      const r = privacy.attachLocalPath(arg, ctx.cwd);
      if (!r.ok) {
        print(`privacy: ${clean(r.message)} (${r.code})\n`);
        return;
      }
      print(`attached as ${r.alias} (alias only; no processing, persistence or disclosure grant)\n`);
      return;
    }
    case "grant": {
      const kind = arg.trim().toLowerCase();
      if (kind === "processing") {
        privacy.grantProcessing();
        await refresh();
        print("granted: local processing\n");
        return;
      }
      if (kind === "persistence") {
        privacy.grantPersistence();
        print(
          "granted: local persistence (safe metadata only; restricted content artifacts stay disabled while tainted)\n",
        );
        return;
      }
      if (kind === "disclosure") {
        const dest = ctx.getDestination?.();
        if (!dest) {
          print("denied: outbound destination is unknown; disclosure grant fails closed (set provider/model first)\n");
          return;
        }
        privacy.grantDisclosure(dest);
        print(`granted: disclosure to ${clean(dest.id)} (hash ${clean(dest.hash)})\n`);
        return;
      }
      print("usage: /privacy grant processing|persistence|disclosure\n");
      return;
    }
    case "revoke": {
      const kind = (arg.trim().toLowerCase() || "all") as PrivacyGrantKind | "all";
      if (kind !== "all" && kind !== "processing" && kind !== "persistence" && kind !== "disclosure") {
        print("usage: /privacy revoke [processing|persistence|disclosure|all]\n");
        return;
      }
      privacy.revoke(kind);
      await refresh();
      print(`revoked: ${kind}\n`);
      return;
    }
    default:
      print("usage: /privacy [status | on | off | attach <path> | grant <kind> | revoke [kind|all]]\n");
  }
}

export async function runSlashCommand(name: RouteCommandName, args: string, ctx: CommandCtx): Promise<void> {
  const { cfg, agent, term, tracker, print, cwd, configHome } = ctx;
  const capLabel = (): string => {
    const softCap = ctx.getSoftCap();
    if (softCap === null) return "off";
    if (typeof softCap === "number") return `${fmtTokens(softCap)} (manual)`;
    return cfg.contextWindow > 250_000 ? `${fmtTokens(200_000)} (default)` : "off";
  };
  const capSuffix = (): string => {
    const softCap = ctx.getSoftCap();
    if (softCap === null) return " · cap: off";
    if (typeof softCap === "number") return ` · cap: ${fmtTokens(softCap)} (manual)`;
    return cfg.contextWindow > 250_000 ? ` · cap: ${fmtTokens(200_000)} (default)` : "";
  };
  const thinkingName = () =>
    (cfg.protocol ?? DEFAULT_PROTOCOL) === DEFAULT_PROTOCOL ? cfg.reasoningFormat : cfg.protocol!;

  switch (name) {
    case "exit":
      await ctx.shutdown(0);
      return;
    case "model": {
      ctx.flushText();
      ctx.flushTools();
      if (args) {
        await selectManualModel(ctx, args);
      } else {
        await ctx.chooseModel();
      }
      return;
    }
    case "context": {
      ctx.flushText();
      ctx.flushTools();
      const arg = args.trim();
      const capArg = /^cap(?:\s+(\S+))?$/.exec(arg);
      if (capArg) {
        const value = capArg[1];
        if (value === undefined) {
          print(`context cap: ${capLabel()}\n`);
          return;
        }
        const lower = value.toLowerCase();
        if (lower === "off" || lower === "auto") {
          const nextCap = lower === "off" ? null : undefined;
          ctx.setSoftCap(nextCap);
          tracker.setSoftCap(nextCap);
          print(`context cap: ${capLabel()}\n`);
          return;
        }
        const cap = parseContextWindow(value);
        if (cap === null) {
          print(`context: invalid cap "${clean(value)}" (use a positive integer, e.g. 200k, or "off"/"auto")\n`);
          return;
        }
        ctx.setSoftCap(cap);
        tracker.setSoftCap(cap);
        print(`context cap: ${capLabel()}\n`);
        return;
      }
      if (arg.toLowerCase() === "auto") {
        const startModel = cfg.model;
        const ctxGen = ctx.bumpContextGen();
        const rGen = ctx.getRouterGen?.();
        const catGen = ctx.getCatalogSnapshot?.().generation;
        if (!startModel.trim()) {
          ctx.applyContext(DEFAULT_CONTEXT_WINDOW, "default");
          print(`context: ${fmtTokens(cfg.contextWindow)} (${ctx.getContextSource()})\n`);
          return;
        }
        if (!findCachedModel(ctx.modelCache, startModel)) {
          if (ctx.getBusy()) {
            ctx.applyContext(DEFAULT_CONTEXT_WINDOW, "default");
            print(
              `context: ${fmtTokens(cfg.contextWindow)} (${ctx.getContextSource()}; model metadata unavailable while busy)\n`,
            );
            return;
          }
          if (ctx.isCatalogOptedIn?.() && ctx.refreshCatalog) {
            const ctl = new AbortController();
            ctx.setCmdAbort(ctl);
            const spinner = Boolean(term);
            if (spinner) {
              ctx.setBusy(true);
              term!.setBusy(true);
              term!.setActivity("Loading models");
            }
            let res: CatalogRefreshResult;
            try {
              res = await ctx.refreshCatalog({ manual: true, signal: ctl.signal });
            } finally {
              // R04: only clear abort/busy state owned by this waiter.
              if (!ctx.getCmdAbort || ctx.getCmdAbort() === ctl) {
                ctx.setCmdAbort(undefined);
                if (spinner) {
                  ctx.setBusy(false);
                  term!.setActivity(undefined);
                  term!.setBusy(false);
                }
              }
            }
            if (ctl.signal.aborted) return;
            // R04: recheck all captured guards after awaiting before applying context.
            if (ctx.getContextGen && ctx.getContextGen() !== ctxGen) return;
            if (rGen !== undefined && ctx.getRouterGen && ctx.getRouterGen() !== rGen) return;
            if (catGen !== undefined && ctx.getCatalogSnapshot && ctx.getCatalogSnapshot().generation !== catGen)
              return;
            if (cfg.model !== startModel) return;
            if (!res.ok) print(`${clean(res.error.message)}\n`);
          } else {
            const models = await ctx.loadModels();
            if (ctx.getContextGen && ctx.getContextGen() !== ctxGen) return;
            if (rGen !== undefined && ctx.getRouterGen && ctx.getRouterGen() !== rGen) return;
            if (cfg.model !== startModel) return;
            if (models) {
              ctx.modelCache.clear();
              for (const m of models) ctx.modelCache.set(m.id, m);
            }
          }
        }
        if (ctx.getContextGen && ctx.getContextGen() !== ctxGen) return;
        if (rGen !== undefined && ctx.getRouterGen && ctx.getRouterGen() !== rGen) return;
        if (cfg.model !== startModel) return;
        const next = ctx.autoContextFor(cfg.model);
        ctx.applyContext(next.limit, next.source);
        print(`context: ${fmtTokens(cfg.contextWindow)} (${ctx.getContextSource()})\n`);
        return;
      }
      if (!arg) {
        const st = tracker.status(agent.messages, ctx.getFingerprint());
        const cache = st.cacheHitRate !== undefined ? ` · cache: ${Math.round(st.cacheHitRate * 100)}%` : "";
        print(
          `context: ${fmtTokens(st.used)}/${fmtTokens(st.limit)} (${st.percent}%) · limit: ${st.limit} (${ctx.getContextSource()})${capSuffix()}${cache}\n`,
        );
        return;
      }
      const limit = parseContextWindow(arg);
      if (limit === null) {
        print(`context: invalid limit "${clean(arg)}" (use a positive integer, e.g. 128000, 128k, 1m, or "auto")\n`);
        return;
      }
      ctx.bumpContextGen();
      ctx.applyContext(limit, "manual");
      print(`context: ${fmtTokens(cfg.contextWindow)} (${ctx.getContextSource()})\n`);
      return;
    }
    case "thinking": {
      ctx.flushText();
      ctx.flushTools();
      const tn = thinkingName();
      const proto = cfg.protocol ?? DEFAULT_PROTOCOL;
      const capModel = ctx.getCapabilityModel
        ? ctx.getCapabilityModel()
        : findExactCachedModel(ctx.modelCache, cfg.model);
      const level = args.toLowerCase();
      if (level) {
        if (isEffort(level)) cfg.reasoningEffort = level;
        else {
          print(`thinking: unknown level "${clean(args)}" (use ${EFFORTS.join("|")})\n`);
          return;
        }
        const warn = effortWarningFor(level, capModel);
        if (term) {
          term.setEffort(cfg.reasoningEffort);
          if (warn) print(`⚠ ${clean(warn)}\n`);
        } else {
          print(formatThinking(tn, cfg.reasoningEffort, { model: capModel, protocol: proto }) + "\n");
        }
        return;
      }
      if (term) {
        const buildItems = (m?: ModelInfo) => {
          const opts = effortOptionsFor(m, proto);
          // R01: display advertised levels in provider order, marking unrepresentable ones unavailable without substituting.
          const list: Effort[] =
            opts.restricted && !opts.thinkingDisabled ? [...opts.advertised, "default"] : [...opts.options];
          // Keep current setting visible in the picker if it disappeared from the newly advertised list.
          if (!list.includes(cfg.reasoningEffort)) list.unshift(cfg.reasoningEffort);
          return list.map((lv) => {
            const unavail = lvIsUnavailable(lv, opts.unavailable);
            const mapped = unavail ? nativeMappedEffortLabel(proto, lv) : undefined;
            const currentNote = !opts.options.includes(lv) && !unavail ? " (not advertised)" : "";
            const unavailNote = unavail ? ` (not available with this protocol${mapped ? `: ${mapped}` : ""})` : "";
            return {
              value: lv,
              label: `${lv}${lv === "default" ? " (reset)" : ""}${unavailNote}${currentNote}`,
            };
          });
        };
        const snap = ctx.getCatalogSnapshot?.();
        const items = buildItems(capModel);
        const optedIn = Boolean(ctx.isCatalogOptedIn?.());
        const picked = await term.pick({
          title: `Thinking effort (${tn})`,
          items,
          selected: Math.max(
            0,
            items.findIndex((i) => i.value === cfg.reasoningEffort),
          ),
          notice: snap?.stale ? `stale catalog${snap.error ? `: ${snap.error.message}` : ""}` : undefined,
          hint: "↑/↓ move · Enter select · Esc cancel · Ctrl+T cycle",
          subscribe:
            optedIn && ctx.subscribeCatalog
              ? (update) =>
                  ctx.subscribeCatalog!((nextSnap) => {
                    const nextModel = ctx.getCapabilityModel
                      ? ctx.getCapabilityModel()
                      : findExactCachedModel(ctx.modelCache, cfg.model);
                    update({
                      items: buildItems(nextModel),
                      notice: nextSnap.stale
                        ? `stale catalog${nextSnap.error ? `: ${nextSnap.error.message}` : ""}`
                        : undefined,
                    });
                  })
              : undefined,
          canConfirm: (val) => {
            if (!isEffort(val)) return false;
            const latestModel = ctx.getCapabilityModel
              ? ctx.getCapabilityModel()
              : findExactCachedModel(ctx.modelCache, cfg.model);
            const latestOpts = effortOptionsFor(latestModel, proto);
            if (lvIsUnavailable(val, latestOpts.unavailable)) return "not available with this protocol";
            if (optedIn && val !== cfg.reasoningEffort && !latestOpts.options.includes(val)) return false;
            return true;
          },
        });
        if (picked && isEffort(picked)) {
          cfg.reasoningEffort = picked;
          term.setEffort(picked);
          const warn = effortWarningFor(
            picked,
            ctx.getCapabilityModel ? ctx.getCapabilityModel() : findExactCachedModel(ctx.modelCache, cfg.model),
          );
          if (warn) print(`⚠ ${clean(warn)}\n`);
        }
        return;
      }
      print(formatThinking(tn, cfg.reasoningEffort, { model: capModel, protocol: proto }) + "\n");
      return;
    }
    case "reasoning": {
      const opt = args.toLowerCase();
      if (!opt) {
        const next = !ctx.getShowReasoning();
        ctx.setShowReasoning(next);
        if (!next) ctx.flushReasoning();
        print(`reasoning: ${next ? "shown" : "hidden"}\n`);
      } else if (opt === "on" || opt === "show") {
        ctx.setShowReasoning(true);
        print("reasoning: shown\n");
      } else if (opt === "off" || opt === "hide") {
        ctx.setShowReasoning(false);
        ctx.flushReasoning();
        print("reasoning: hidden\n");
      } else {
        print(`reasoning: unknown option "${clean(args)}" (use on|off|show|hide)\n`);
      }
      return;
    }
    case "clear": {
      if (ctx.getBusy()) {
        ctx.refuseBusy("clear");
        return;
      }
      ctx.privacy?.resetForCleanSession();
      agent.clearApprovals();
      agent.replaceMessages([]);
      ctx.setPreviousSummary(undefined);
      ctx.setTurn(0);
      ctx.setRetracted(false);
      ctx.clearPendingCheckpoint();
      ctx.setPlanMode(false);
      term?.setPlan(false);
      ctx.setCurrentTasks([]);
      term?.setTasks(undefined);
      await ctx.refreshLiveSkills();
      if (ctx.refreshSystemPrompt) {
        await ctx.refreshSystemPrompt();
      } else {
        try {
          const sys = await buildSystem(cwd, {
            home: configHome,
            skills: ctx.getSkillList(),
            mcpCatalog: ctx.mcpManager?.catalog(),
          });
          ctx.setSystem(sys, sha256Hex(sys));
        } catch (e) {
          print(`⚠ could not rebuild system prompt: ${clean(errText(e))}\n`);
        }
      }
      const nextSession = await ctx.startSession();
      ctx.setSession(nextSession);
      ctx.resetEntryId();
      ctx.resetSessionUsage();
      tracker.setSystem(ctx.getSystem());
      tracker.setSoftCap(ctx.getSoftCap());
      tracker.reset();
      await ctx.refreshTranscriptSync();
      ctx.setMeter();
      print(
        nextSession
          ? `cleared: started new session ${nextSession.id.slice(0, 8)}\n`
          : "cleared: history reset (sessions unavailable)\n",
      );
      return;
    }
    case "undo": {
      if (ctx.getBusy()) {
        ctx.refuseBusy("undo");
        return;
      }
      if (ctx.getRetracted()) {
        ctx.setRetracted(false);
        print("nothing to undo\n");
        return;
      }
      const session = ctx.getSession();
      const lastTurn = session?.lastTurnCheckpoint();
      if (!session || !lastTurn) {
        print("nothing to undo\n");
        return;
      }
      try {
        await session.moveHead(lastTurn.parentBeforeTurn, "undo");
      } catch (e) {
        print(`undo failed: ${clean(errText(e))}\n`);
        return;
      }
      const built = buildSessionContext(session.entries());
      agent.replaceMessages(built.messages);
      ctx.hydrateSessionUsage(session.activeLineage());
      ctx.seat(built);
      const tasks = session.activeTasks();
      ctx.setCurrentTasks(tasks);
      term?.setTasks(
        tasks.length ? { done: tasks.filter((t) => t.status === "done").length, total: tasks.length } : undefined,
      );
      agent.emit({ type: "tasks", tasks });
      {
        const root = ctx.liveRoot();
        if (root) await writeTasksMirror(root, tasks);
      }
      await ctx.transcriptOut(agent.messages);
      if (lastTurn.checkpoint.git) {
        const r = await restoreGitSnapshot(cwd, lastTurn.checkpoint.git).catch((e) => ({
          ok: false,
          restored: 0,
          removed: 0,
          reason: errText(e),
        }));
        if (r.ok) print(`undid last turn (restored ${r.restored} files, removed ${r.removed} files)\n`);
        else print(`undid last turn in chat; files not restored: ${clean(r.reason ?? "unknown error")}\n`);
      } else print("undid last turn\n");
      return;
    }
    case "resume": {
      if (ctx.getBusy()) {
        ctx.refuseBusy("resume");
        return;
      }
      let sessions: SessionSummary[];
      try {
        sessions = await listSessions(cwd, { home: configHome });
      } catch (e) {
        print(`resume failed: ${clean(errText(e))}\n`);
        return;
      }
      let target: SessionSummary | undefined;
      if (args) {
        const exact = sessions.find((s) => s.id === args);
        const matches = exact ? [exact] : sessions.filter((s) => s.id.startsWith(args));
        if (!matches.length) {
          print(`no session matches "${clean(args)}"\n`);
          return;
        }
        if (matches.length > 1) {
          print(`session id "${clean(args)}" is ambiguous (${matches.length} matches)\n`);
          return;
        }
        target = matches[0];
      } else if (!sessions.length) {
        print("no saved sessions for this project\n");
        return;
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
        if (!picked) return;
        target = sessions.find((s) => s.id === picked);
      } else {
        const rows = sessions
          .slice(0, 10)
          .map(
            (s, i) =>
              `${i + 1}. ${s.id.slice(0, 8)} · ${s.messageCount} messages · ${clean(s.preview || "(no preview)")}`,
          );
        print(`sessions:\n${rows.join("\n")}\nresume with /resume <id>\n`);
        return;
      }
      if (!target) return;
      try {
        const loaded = await loadSession(target.path, {
          ...(ctx.privacy && { canWrite: () => ctx.privacy!.canPersist("session") }),
        });
        const built = buildSessionContext(loaded.entries());
        if (built.privacy?.restricted) {
          ctx.privacy?.markResumedRestricted(built.privacy);
          print(
            "⚠ resumed session carries restricted metadata: destination re-verification and fresh grants are required before sending\n",
          );
        }
        ctx.setSession(loaded);
        ctx.setRetracted(false);
        ctx.clearPendingCheckpoint();
        agent.clearApprovals();
        agent.replaceMessages(built.messages);
        ctx.hydrateSessionUsage(loaded.activeLineage());
        await ctx.refreshLiveSkills();
        if (ctx.refreshSystemPrompt) {
          await ctx.refreshSystemPrompt();
        } else {
          try {
            const sys = await buildSystem(cwd, {
              home: configHome,
              skills: ctx.getSkillList(),
              mcpCatalog: ctx.mcpManager?.catalog(),
            });
            ctx.setSystem(sys, sha256Hex(sys));
          } catch (e) {
            print(`⚠ could not rebuild system prompt: ${clean(errText(e))}\n`);
          }
        }
        tracker.setSystem(ctx.getSystem());
        tracker.setSoftCap(ctx.getSoftCap());
        ctx.seat(built);
        const tasks = loaded.activeTasks();
        ctx.setCurrentTasks(tasks);
        term?.setTasks(
          tasks.length ? { done: tasks.filter((t) => t.status === "done").length, total: tasks.length } : undefined,
        );
        agent.emit({ type: "tasks", tasks });
        await ctx.refreshTranscriptSync();
        {
          const root = ctx.liveRoot();
          if (root) await writeTasksMirror(root, tasks);
        }
        const header = loaded.entries()[0];
        if (header?.type === "session" && header.git) {
          const now = await captureGitSnapshot(cwd, {
            ...(ctx.privacy && {
              shouldSkip: () => ctx.privacy!.canCaptureGitSnapshot(cwd),
              onWarning: (msg) => print(`⚠ ${clean(msg)}\n`),
            }),
          }).catch(() => undefined);
          if (!now || now.head !== header.git.head || now.branch !== header.git.branch) {
            const cur = now ? clean(ctx.gitLabel(now)) : "not a git repository";
            print(
              `⚠ Repo state changed since session was saved (saved: ${clean(ctx.gitLabel(header.git))}, now: ${cur}). /undo will not overwrite newer commits.\n`,
            );
          }
        }
        print(`resumed session ${loaded.id.slice(0, 8)} (${built.messages.length} messages)\n`);
      } catch (e) {
        print(`resume failed: ${clean(errText(e))}\n`);
      }
      return;
    }
    case "tree": {
      if (ctx.getBusy()) {
        ctx.refuseBusy("tree");
        return;
      }
      const session = ctx.getSession();
      if (!session) {
        print("no active session\n");
        return;
      }
      const nodes = buildSessionTree(session.entries(), session.leafId());
      if (!nodes.length) {
        print("session tree is empty\n");
        return;
      }
      let target: TreeNode | undefined;
      if (args) {
        const exact = nodes.find((n) => n.id === args);
        const matches = exact ? [exact] : nodes.filter((n) => n.id.startsWith(args));
        if (!matches.length) {
          print(`tree: no entry matches "${clean(args)}"\n`);
          return;
        }
        if (matches.length > 1) {
          print(`tree: entry id "${clean(args)}" is ambiguous (${matches.length} matches)\n`);
          return;
        }
        target = matches[0]!;
      } else if (term) {
        const selected = Math.max(
          0,
          nodes.findIndex((n) => n.isHead),
        );
        const picked = await term.pick({
          title: "Session tree",
          items: nodes.map((n) => ({ value: n.id, label: formatTreeLine(n) })),
          selected,
          searchable: true,
          hint: "↑/↓ move · type to filter · Enter switch · Esc cancel",
        });
        if (!picked) return;
        target = nodes.find((n) => n.id === picked);
      } else {
        print(nodes.map(formatTreeLine).join("\n") + "\nswitch branch with /tree <id>\n");
        return;
      }
      if (!target) return;
      if (target.id === session.leafId()) {
        print(`already at ${target.id.slice(0, 8)}\n`);
        return;
      }
      try {
        await session.moveHead(target.id, "tree");
      } catch (e) {
        print(`tree failed: ${clean(errText(e))}\n`);
        return;
      }
      const built = buildSessionContext(session.entries());
      if (built.privacy?.restricted) {
        ctx.privacy?.markResumedRestricted(built.privacy);
        print(
          "⚠ switched branch carries restricted metadata: destination re-verification and fresh grants are required before sending\n",
        );
      }
      ctx.setRetracted(false);
      ctx.clearPendingCheckpoint();
      agent.clearApprovals();
      agent.replaceMessages(built.messages);
      ctx.hydrateSessionUsage(session.activeLineage());
      ctx.seat(built);
      const tasks = session.activeTasks();
      ctx.setCurrentTasks(tasks);
      term?.setTasks(
        tasks.length ? { done: tasks.filter((t) => t.status === "done").length, total: tasks.length } : undefined,
      );
      agent.emit({ type: "tasks", tasks });
      {
        const root = ctx.liveRoot();
        if (root) await writeTasksMirror(root, tasks);
      }
      await ctx.transcriptOut(agent.messages);
      print(`switched to ${target.id.slice(0, 8)} (${built.messages.length} messages)\n`);
      return;
    }
    case "tasks": {
      ctx.flushText();
      ctx.flushTools();
      if (args === "clear") {
        await ctx.taskBridge.set([]);
        print("tasks cleared\n");
      } else {
        print(`${formatTaskList(ctx.getCurrentTasks())}\n`);
      }
      return;
    }
    case "plan": {
      ctx.flushText();
      ctx.flushTools();
      const arg = args.trim().toLowerCase();
      let next: boolean;
      if (arg === "") next = !ctx.getPlanMode();
      else if (arg === "on") next = true;
      else if (arg === "off") next = false;
      else {
        print("usage: /plan [on|off]\n");
        return;
      }
      ctx.setPlanMode(next);
      if (next) ctx.agent.clearApprovals();
      term?.setPlan(next);
      print(next ? "plan mode: on (read-only)\n" : "plan mode: off\n");
      return;
    }
    case "skills": {
      ctx.flushText();
      ctx.flushTools();
      const arg = args.trim();
      const skillList = ctx.getSkillList();
      const skillWarnings = ctx.getSkillWarnings();
      if (arg === "" || arg === "list") {
        if (!skillList.length) print("no skills available\n");
        else {
          const rows = skillList.map((sk) => {
            const hint = sk.argumentHint ? ` ${clean(sk.argumentHint)}` : "";
            const name = clean(sk.name);
            const row = `- ${name}${hint} [${sk.scope}]: ${clean(sk.description)}`;
            return BUILTIN_SLASH_NAMES.has(sk.name) ? `${row} (use /skill ${name})` : row;
          });
          print(`${rows.join("\n")}\n`);
        }
        for (const w of skillWarnings) print(`⚠ skill ${clean(w.path)}: ${clean(w.reason)}\n`);
        return;
      }
      if (arg === "reload") {
        await ctx.refreshLiveSkills();
        const reloaded = ctx.getSkillList();
        print(`skills reloaded (${reloaded.length})\n`);
        for (const w of ctx.getSkillWarnings()) print(`⚠ skill ${clean(w.path)}: ${clean(w.reason)}\n`);
        return;
      }
      if (arg.startsWith("read ")) {
        const skillName = arg.slice("read ".length).trim();
        const entry = skillList.find((sk) => sk.name === skillName);
        if (!entry) {
          print(`unknown skill "${clean(skillName)}" (see /skills list)\n`);
          return;
        }
        if (entry.scope === "project") {
          const trusted = await (ctx.checkProjectTrust
            ? ctx.checkProjectTrust()
            : isProjectTrusted(ctx.cwd, { home: ctx.configHome })
          ).catch(() => false);
          if (!trusted) {
            print(`project skill "${clean(entry.name)}" skipped: project trust changed or revoked\n`);
            return;
          }
        }
        try {
          const body = await readSkill(entry);
          print(clean(body).replace(/\n?$/, "\n"));
        } catch (e) {
          print(`skill failed: ${clean(errText(e))}\n`);
        }
        return;
      }
      return;
    }
    case "skill": {
      ctx.flushText();
      ctx.flushTools();
      if (ctx.getBusy()) {
        ctx.refuseBusy("skill");
        return;
      }
      const rest = args.trim();
      if (!rest) {
        print("usage: /skill <name> [args]\n");
        return;
      }
      const sp = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
      const skillName = sp?.[1] ?? "";
      const skillArgs = sp?.[2] ?? "";
      const entry = ctx.getSkillList().find((sk) => sk.name === skillName);
      if (!entry) {
        print(`unknown skill "${clean(skillName)}" (see /skills list)\n`);
        return;
      }
      if (entry.scope === "project") {
        const trusted = await (ctx.checkProjectTrust
          ? ctx.checkProjectTrust()
          : isProjectTrusted(ctx.cwd, { home: ctx.configHome })
        ).catch(() => false);
        if (!trusted) {
          print(`project skill "${clean(entry.name)}" skipped: project trust changed or revoked\n`);
          if (!term) print("› ");
          return;
        }
      }
      try {
        const body = await readSkill(entry);
        const expanded = expandSkillPrompt(entry, body, skillArgs);
        print(`running skill ${entry.name} [${entry.scope}]\n`);
        await ctx.startPrompt(expanded, `/skill ${rest}`);
      } catch (e) {
        print(`skill failed: ${clean(errText(e))}\n`);
        if (!term) print("› ");
      }
      return;
    }
    case "mcp": {
      ctx.flushText();
      ctx.flushTools();
      if (ctx.getBusy()) {
        ctx.refuseBusy("mcp");
        return;
      }
      const arg = args.trim();
      const mcpManager = ctx.mcpManager;
      const usage =
        "usage: /mcp [list | status [server] | inspect <server> | start <server> | stop [server] | enable <server> | disable <server> | reconnect [server] | reload | doctor [server]]\n";
      const statusLine = (s: McpServerStatus): string => {
        const bits = [
          clean(s.name),
          s.status,
          s.scope,
          s.startup,
          s.transport,
          `${s.toolCount} tool${s.toolCount === 1 ? "" : "s"}`,
        ];
        if (s.inFlight > 0) bits.push(`inFlight: ${s.inFlight}`);
        if (s.disabledSource) bits.push(`disabledSource: ${s.disabledSource}`);
        if (s.driftedTools?.length) bits.push(`driftedTools: ${s.driftedTools.map(clean).join(", ")}`);
        if (s.error) bits.push(`error: ${clean(s.error)}`);
        return bits.join(" · ");
      };
      const statusLines = (only?: string): string => {
        const all = mcpManager?.servers() ?? [];
        const rows = only === undefined ? all : all.filter((s) => s.name === only);
        if (!rows.length)
          return only !== undefined ? `unknown MCP server "${clean(only)}"` : "no MCP servers configured";
        return rows.map(statusLine).join("\n");
      };
      const printNewWarnings = (seen: number) => {
        if (!mcpManager) return;
        for (const w of mcpManager.warnings().slice(seen)) print(`⚠ ${clean(w)}\n`);
      };
      const refreshPrompt = async (needed: boolean) => {
        if (!needed) return;
        try {
          await ctx.refreshSystemPrompt?.();
        } catch (e) {
          print(`⚠ could not rebuild system prompt: ${clean(errText(e))}\n`);
        }
      };
      const afterMutation = async (seenWarnings: number, refreshCatalog: boolean) => {
        printNewWarnings(seenWarnings);
        await refreshPrompt(refreshCatalog);
        ctx.recomputeToolsHash();
        tracker.reset();
        ctx.setMeter();
      };
      const showResult = (res: McpActionResult, statusTarget: string | undefined, showAll: boolean) => {
        print(`${res.ok ? "" : "✗ "}${clean(res.message)}\n`);
        if (!res.ok) return;
        print(`${statusLines(showAll ? undefined : statusTarget)}\n`);
      };
      const space = arg.indexOf(" ");
      const sub = space < 0 ? arg : arg.slice(0, space);
      const target = (space < 0 ? "" : arg.slice(space + 1)).trim();
      switch (sub) {
        case "":
        case "list": {
          if (target) {
            print(usage);
            return;
          }
          print(`${statusLines()}\n`);
          return;
        }
        case "status": {
          print(`${statusLines(target || undefined)}\n`);
          return;
        }
        case "inspect": {
          if (!target) {
            print(usage);
            return;
          }
          const info = mcpManager?.inspect(target);
          if (!info) {
            print(`unknown MCP server "${clean(target)}"\n`);
            return;
          }
          const lines: string[] = [];
          lines.push(`MCP server ${clean(info.name)}`);
          lines.push(`  scope: ${info.scope}`);
          lines.push(`  startup: ${info.startup}`);
          lines.push(
            `  status: ${info.status}${info.disabledSource ? ` (disabledSource: ${info.disabledSource})` : ""}`,
          );
          lines.push(`  transport: ${info.transport}`);
          lines.push(`  target: ${clean(info.target)}`);
          if (info.cwd) lines.push(`  cwd: ${clean(info.cwd)}`);
          if (info.description) lines.push(`  description: ${clean(info.description)}`);
          lines.push(`  envKeys: ${info.envKeys.length ? info.envKeys.map(clean).join(", ") : "(none)"}`);
          lines.push(`  headerKeys: ${info.headerKeys.length ? info.headerKeys.map(clean).join(", ") : "(none)"}`);
          lines.push(
            `  capabilities: ${info.capabilities?.length ? info.capabilities.map(clean).join(", ") : "(undeclared)"}`,
          );
          if (info.requireIsolation?.length) {
            lines.push(`  requireIsolation: ${info.requireIsolation.map(clean).join(", ")}`);
          }
          if (info.sensitiveData === true) lines.push("  sensitiveData: true");
          if (info.allowInsecureLoopback === true) lines.push("  allowInsecureLoopback: true");
          lines.push(
            `  bounds: idleTimeoutMs=${info.bounds.idleTimeoutMs} · maxConcurrent=${info.bounds.maxConcurrent} · timeoutMs=${info.bounds.timeoutMs ?? "default"} · maxResultBytes=${info.bounds.maxResultBytes}`,
          );
          lines.push(`  autoApprove: ${info.autoApprove.length ? info.autoApprove.map(clean).join(", ") : "(none)"}`);
          lines.push(
            `  driftedTools: ${info.driftedTools.length ? info.driftedTools.map(clean).join(", ") : "(none)"}`,
          );
          if (info.tools.length) {
            lines.push(`  tools (${info.tools.length}):`);
            for (const t of info.tools) {
              const bits = [`requiresApproval: ${t.requiresApproval}`, `autoApprove: ${t.autoApprove}`];
              if (t.denied) bits.push("denied: true");
              if (t.capabilities?.length) bits.push(`capabilities: ${t.capabilities.map(clean).join(", ")}`);
              lines.push(`    - ${clean(t.name)} (${bits.join(", ")})`);
            }
          } else {
            lines.push("  tools: (none)");
          }
          if (info.error) lines.push(`  error: ${clean(info.error)}`);
          print(`${lines.join("\n")}\n`);
          return;
        }
        case "start": {
          if (!target) {
            print(usage);
            return;
          }
          if (!mcpManager) {
            print(`${statusLines(target)}\n`);
            return;
          }
          const seen = mcpManager.warnings().length;
          const res = await mcpManager.start(target);
          await afterMutation(seen, false);
          showResult(res, target, false);
          return;
        }
        case "stop": {
          if (!mcpManager) {
            print(`${statusLines(target || undefined)}\n`);
            return;
          }
          const seen = mcpManager.warnings().length;
          const res = await mcpManager.stop(target || undefined);
          await afterMutation(seen, false);
          showResult(res, target || undefined, !target);
          return;
        }
        case "enable": {
          if (!target) {
            print(usage);
            return;
          }
          if (!mcpManager) {
            print(`${statusLines(target)}\n`);
            return;
          }
          const seen = mcpManager.warnings().length;
          const res = await mcpManager.enable(target);
          await afterMutation(seen, res.ok);
          showResult(res, target, false);
          return;
        }
        case "disable": {
          if (!target) {
            print(usage);
            return;
          }
          if (!mcpManager) {
            print(`${statusLines(target)}\n`);
            return;
          }
          const seen = mcpManager.warnings().length;
          const res = await mcpManager.disable(target);
          await afterMutation(seen, res.ok);
          showResult(res, target, false);
          return;
        }
        case "reconnect": {
          if (!mcpManager) {
            print(`${statusLines(target || undefined)}\n`);
            return;
          }
          const seen = mcpManager.warnings().length;
          await mcpManager.reconnect(target || undefined);
          await afterMutation(seen, false);
          print(`${statusLines(target || undefined)}\n`);
          return;
        }
        case "reload": {
          if (target) {
            print(usage);
            return;
          }
          if (!mcpManager) {
            print(`${statusLines()}\n`);
            return;
          }
          const seen = mcpManager.warnings().length;
          const res = await mcpManager.reload();
          await afterMutation(seen, res.ok);
          showResult(res, undefined, true);
          return;
        }
        case "doctor": {
          if (!mcpManager) {
            print(target ? `unknown MCP server "${clean(target)}"\n` : "no MCP servers configured\n");
            return;
          }
          try {
            const checks = await mcpManager.doctor(target || undefined);
            if (!checks.length) {
              print("no diagnostics\n");
              return;
            }
            for (const check of checks) {
              const server = check.server ? `${clean(check.server)} ` : "";
              print(`${check.ok ? "✓" : "✗"} ${server}${clean(check.check)}: ${clean(check.message)}\n`);
            }
          } catch (e) {
            print(`mcp doctor failed: ${clean(errText(e))}\n`);
          }
          return;
        }
        default:
          print(usage);
          return;
      }
    }
    case "plugins": {
      ctx.flushText();
      ctx.flushTools();
      if (ctx.getBusy()) {
        ctx.refuseBusy("plugins");
        return;
      }
      const arg = args.trim();
      if (arg === "" || arg === "list") {
        print(`${pluginsSummary(ctx.getPluginState())}\n`);
        return;
      }
      if (arg === "reload") {
        const trusted = await isProjectTrusted(cwd, { home: configHome }).catch(() => false);
        const reloaded = await loadPluginTools({
          cwd,
          home: configHome,
          env: { ...ctx.mcpConfigEnv, HOME: configHome, USERPROFILE: configHome },
          trusted,
          bustCache: true,
        }).catch((e) => ({
          tools: [],
          files: [],
          warnings: [`plugin reload failed: ${errText(e)}`],
          skippedProject: false,
        }));
        ctx.setPluginState(reloaded);
        ctx.recomputeToolsHash();
        tracker.reset();
        ctx.setMeter();
        print(`${pluginsSummary(reloaded)}\n`);
        return;
      }
      print("usage: /plugins [list | reload]\n");
      return;
    }
    case "compact": {
      if (ctx.getBusy()) {
        ctx.refuseBusy("compact");
        return;
      }
      ctx.flushText();
      ctx.flushTools();
      ctx.setBusy(true);
      term?.setBusy(true);
      term?.setActivity("Compacting");
      const ctl = new AbortController();
      ctx.setCmdAbort(ctl);
      try {
        if (ctx.privacy) {
          const gate = ctx.privacy.checkBeforeSend(ctx.getDestination?.(), { purpose: "compact" });
          if (!gate.allowed) {
            print(`compact denied: ${clean(gate.message)} (${gate.code})\n`);
            return;
          }
        }
        const res = await compactMessages(agent.messages, {
          provider: ctx.provider,
          contextWindow: cfg.contextWindow,
          system: ctx.getSystem(),
          previousSummary: ctx.getPreviousSummary(),
          focus: args || undefined,
          signal: ctl.signal,
        });
        if (res.skipped) {
          print(`compact: ${res.warning ?? "compaction summary did not reduce context size; kept original history"}\n`);
          return;
        }
        if (res.chunks === 0) {
          print(`compact: ${res.warning ?? "nothing to compact"}\n`);
          return;
        }
        if (!ctx.privacy || ctx.privacy.canPersist("archive"))
          await ctx.archiveMessages(agent.messages).catch(() => {});
        if (!ctx.privacy || ctx.privacy.canPersist("summary")) {
          await ctx.commitCompaction(agent.messages, res, "compact", {
            emit: false,
            hasUnpersistedTrailingUser: false,
          });
        }
        agent.replaceMessages(res.messages);
        if (!ctx.privacy || ctx.privacy.canPersist("transcript")) await ctx.transcriptOut(agent.messages);
        ctx.setMeter();
        print(`compacted: ${res.tokensBefore} → ${res.tokensAfter} tokens (${res.chunks} chunk(s))\n`);
      } catch (e) {
        print(ctl.signal.aborted ? "compact aborted\n" : `compact failed: ${clean(errText(e))}\n`);
      } finally {
        ctx.setBusy(false);
        ctx.setCmdAbort(undefined);
        term?.setActivity(undefined);
        term?.setBusy(false);
      }
      return;
    }
    case "remember": {
      ctx.flushText();
      ctx.flushTools();
      if (ctx.privacy && !ctx.privacy.canPersist("memory")) {
        print("denied: memory persistence is disabled while persistence is frozen or not granted\n");
        return;
      }
      if (!args) {
        print("usage: /remember [global:] [topic:] <note>\n");
        return;
      }
      let scope: MemoryScope = "project";
      let topic = "decisions";
      let note = args;
      const colonTopic = /^([a-z0-9][a-z0-9-]{0,47}):\s+([\s\S]+)$/;
      const tightTopic = /^([a-z0-9][a-z0-9-]{0,47})(?::\s*|\s+)([\s\S]+)$/;
      if (args.startsWith("global:")) {
        scope = "global";
        const tail = args.slice("global:".length);
        const spaced = /^\s/.test(tail);
        const named = spaced ? tail.trim().match(colonTopic) : tail.match(tightTopic);
        if (named && isValidTopic(named[1]!)) {
          topic = named[1]!;
          note = named[2]!.trim();
        } else {
          note = tail.trim();
        }
      } else {
        const prefixed = args.match(/^([a-z0-9][a-z0-9-]{0,47}):\s+(.+)$/s);
        if (prefixed && isValidTopic(prefixed[1]!)) {
          topic = prefixed[1]!;
          note = prefixed[2]!;
        }
      }
      if (!note) {
        print("usage: /remember [global:] [topic:] <note>\n");
        return;
      }
      try {
        const r = await appendMemoryNote(cwd, topic, note, { home: configHome, scope });
        const where = scope === "global" ? `memory/_global/${topic}.md` : `memory/${topic}.md`;
        print(r.added ? `remembered in ${where}\n` : `already in ${where}\n`);
      } catch (e) {
        print(`remember failed: ${clean(errText(e))}\n`);
      }
      return;
    }
    case "memory": {
      ctx.flushText();
      ctx.flushTools();
      const arg = args.trim();
      const usage =
        "usage: /memory [list | read [global:]<topic> | search <query> | recall <query> | delete [global:]<topic> <match>]\n";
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
          const project = await listShards(cwd, { home: configHome, scope: "project" });
          const global = await listShards(cwd, { home: configHome, scope: "global" });
          if (!project.length && !global.length) print("no memory shards yet\n");
          else {
            const rows = [
              ...project.map(
                (s) =>
                  `memory/${s.topic}.md · ${s.lines} lines · ${s.chars} chars\n  ${clean(s.summary || "(no summary)")}`,
              ),
              ...global.map(
                (s) =>
                  `memory/_global/${s.topic}.md · ${s.lines} lines · ${s.chars} chars\n  ${clean(s.summary || "(no summary)")}`,
              ),
            ];
            print(`${rows.join("\n")}\n`);
          }
        } catch (e) {
          print(`memory failed: ${clean(errText(e))}\n`);
        }
        return;
      }
      const space = arg.indexOf(" ");
      const verb = space < 0 ? arg : arg.slice(0, space);
      const rest = space < 0 ? "" : arg.slice(space + 1).trim();
      if (verb === "read") {
        const { scope, topic } = scopedTopic(rest);
        if (!topic) {
          print(usage);
          return;
        }
        if (!isValidTopic(topic)) {
          print(`invalid topic "${clean(topic)}" (lowercase letters, digits, dashes)\n`);
          return;
        }
        try {
          const text = await readShard(cwd, topic, { home: configHome, scope });
          if (text === undefined) {
            print(
              scope === "global" ? `no global memory shard "${clean(topic)}"\n` : `no memory shard "${clean(topic)}"\n`,
            );
          } else print(clean(text).replace(/\n?$/, "\n"));
        } catch (e) {
          print(`memory failed: ${clean(errText(e))}\n`);
        }
        return;
      }
      if (verb === "search" || verb === "recall") {
        if (!rest) {
          print(usage);
          return;
        }
        try {
          if (verb === "search") {
            const hits = await searchMemory(cwd, rest, { home: configHome, scope: "all" });
            if (!hits.length) print(`no memory matches for "${clean(rest)}"\n`);
            else print(`${hits.map((h) => `[${h.scope}:${h.topic}:${h.line}] ${clean(h.text)}`).join("\n")}\n`);
          } else {
            const hits = await recallMemory(cwd, rest, { home: configHome, scope: "all" });
            if (!hits.length) print(`no relevant memory found for "${clean(rest)}"\n`);
            else
              print(
                `${hits.map((h) => `[${h.scope}:${h.topic}${h.date ? ` ${h.date}` : ""}] ${clean(h.note).replace(/\s*\n+\s*/g, " ")}`).join("\n")}\n`,
              );
          }
        } catch (e) {
          print(`memory failed: ${clean(errText(e))}\n`);
        }
        return;
      }
      if (verb === "delete") {
        if (ctx.privacy && !ctx.privacy.canPersist("memory")) {
          print("denied: memory persistence is disabled while persistence is frozen or not granted\n");
          return;
        }
        const parts = rest.match(/^(\S+)\s+([\s\S]+)$/);
        if (!parts) {
          print(usage);
          return;
        }
        const { scope, topic } = scopedTopic(parts[1]!);
        if (!isValidTopic(topic)) {
          print(`invalid topic "${clean(topic)}" (lowercase letters, digits, dashes)\n`);
          return;
        }
        try {
          const r = await deleteMemoryNote(cwd, topic, parts[2]!, { home: configHome, scope });
          print(
            r.shardRemoved
              ? `deleted note and removed empty shard ${shardLabel(scope, topic)}\n`
              : `deleted note from ${shardLabel(scope, topic)}\n`,
          );
        } catch (e) {
          print(`memory failed: ${clean(errText(e))}\n`);
        }
        return;
      }
      print(usage);
      return;
    }
    case "help": {
      ctx.flushText();
      ctx.flushTools();
      print(
        `${formatHelp().replace("\n  Model & Provider:\n", "\n  Privacy:\n    /privacy [status|on|off|attach <path>|grant <kind>|revoke [kind|all]]  Inspect or manage local privacy controls\n  Model & Provider:\n")}\n`,
      );
      return;
    }
    case "status": {
      ctx.flushText();
      ctx.flushTools();
      const st = tracker.status(agent.messages, ctx.getFingerprint());
      const sessionUsage = ctx.getSessionUsage();
      const softCap = ctx.getSoftCap();
      const currentTasks = ctx.getCurrentTasks();
      print(
        `${formatStatus({
          provider: ctx.getActiveProvider()?.name,
          protocol: cfg.protocol ?? DEFAULT_PROTOCOL,
          model: cfg.model,
          thinking: formatThinking(thinkingName(), cfg.reasoningEffort, {
            model: ctx.getCapabilityModel ? ctx.getCapabilityModel() : findExactCachedModel(ctx.modelCache, cfg.model),
            protocol: cfg.protocol ?? DEFAULT_PROTOCOL,
          })
            .split("\n")[0]!
            .replace(/^thinking: /, ""),
          showReasoning: ctx.getShowReasoning(),
          contextUsed: fmtTokens(st.used),
          contextLimit: fmtTokens(st.limit),
          contextPercent: st.percent,
          contextSource: ctx.getContextSource(),
          compactLimit: fmtTokens(st.compactLimit),
          softCap: softCap === null ? "off" : typeof softCap === "number" ? fmtTokens(softCap) : undefined,
          cacheHitRate: st.cacheHitRate,
          sessionId: ctx.getSession()?.id,
          messageCount: agent.messages.length,
          promptTokens: fmtTokens(sessionUsage.prompt),
          completionTokens: fmtTokens(sessionUsage.completion),
          cachedTokens: fmtTokens(sessionUsage.cached),
          usageCalls: sessionUsage.calls,
          planMode: ctx.getPlanMode(),
          tasksDone: currentTasks.filter((t) => t.status === "done").length,
          tasksTotal: currentTasks.length,
          skillsCount: ctx.getSkillList().length,
          pluginsCount: ctx.getPluginState().tools.length,
          mcpCount: ctx.mcpManager?.servers().length ?? 0,
        })}\n`,
      );
      return;
    }
    case "diff": {
      ctx.flushText();
      ctx.flushTools();
      if (ctx.getBusy()) {
        ctx.refuseBusy("diff");
        return;
      }
      const mode = args.trim();
      const diffArgs =
        mode === "--stat"
          ? ["diff", "--no-ext-diff", "--no-textconv", "--stat"]
          : mode === "staged"
            ? ["diff", "--no-ext-diff", "--no-textconv", "--cached"]
            : ["diff", "--no-ext-diff", "--no-textconv"];
      const ctl = new AbortController();
      ctx.setCmdAbort(ctl);
      const timer = setTimeout(() => ctl.abort(), 5_000);
      const DIFF_CAP = 64 * 1024;
      try {
        const env = gitEnv();
        const insideProc = spawnTool(["git", ...safeGitArgs(["rev-parse", "--is-inside-work-tree"])], {
          cwd,
          env,
          stdout: "pipe",
          stderr: "ignore",
          stdin: "ignore",
          signal: ctl.signal,
        });
        const [insideOut, insideCode] = await Promise.all([new Response(insideProc.stdout).text(), insideProc.exited]);
        if (insideCode !== 0 || insideOut.trim() !== "true") {
          print("diff: not a git repository\n");
          return;
        }
        const proc = spawnTool(["git", ...safeGitArgs(diffArgs)], {
          cwd,
          env,
          stdout: "pipe",
          stderr: "pipe",
          stdin: "ignore",
          signal: ctl.signal,
        });
        const errP = new Response(proc.stderr).text().catch(() => "");
        const reader = proc.stdout.getReader();
        const decoder = new TextDecoder();
        let diffOut = "";
        let truncated = false;
        let eof = false;
        try {
          for (let r = await reader.read(); !r.done; r = await reader.read()) {
            const chunk = decoder.decode(r.value, { stream: true });
            const room = DIFF_CAP - diffOut.length;
            if (chunk.length > room) {
              if (room > 0) diffOut += chunk.slice(0, cutAt(chunk, room));
              truncated = true;
              break;
            }
            diffOut += chunk;
          }
          if (!truncated) {
            eof = true;
            const tail = decoder.decode();
            const room = DIFF_CAP - diffOut.length;
            if (tail.length > room) {
              if (room > 0) diffOut += tail.slice(0, cutAt(tail, room));
              truncated = true;
            } else {
              diffOut += tail;
            }
          }
        } finally {
          if (!eof && proc.exitCode === null) proc.kill();
          if (truncated) await reader.cancel().catch(() => {});
        }
        const [diffErr, diffCode] = await Promise.all([errP, proc.exited]);
        if (!truncated && diffCode !== 0) {
          print(`diff failed: ${clean(diffErr.trim() || `git exited ${diffCode}`)}\n`);
          return;
        }
        if (!diffOut.trim()) {
          print(mode === "staged" ? "no staged changes\n" : "working tree clean (no diff)\n");
          return;
        }
        if (truncated) {
          print(`${clean(diffOut)}\n… [diff truncated at 64 KB]\n`);
        } else {
          print(`${clean(diffOut)}${diffOut.endsWith("\n") ? "" : "\n"}`);
        }
      } catch (e) {
        print(`diff failed: ${clean(errText(e))}\n`);
      } finally {
        clearTimeout(timer);
        ctx.setCmdAbort(undefined);
      }
      return;
    }
    case "export": {
      ctx.flushText();
      ctx.flushTools();
      if (ctx.getBusy()) {
        ctx.refuseBusy("export");
        return;
      }
      if (ctx.privacy && !ctx.privacy.canPersist("export")) {
        print("denied: /export is disabled while persistence is frozen or not granted\n");
        return;
      }
      if (!agent.messages.length) {
        print("nothing to export (conversation is empty)\n");
        return;
      }
      const targetRel = args || `mte-session-${(ctx.getSession()?.id ?? "current").slice(0, 8)}.md`;
      try {
        const real = realTargetIn(cwd, targetRel, ctx.protectedPaths);
        const md = formatSessionMarkdown(agent.messages, {
          sessionId: ctx.getSession()?.id,
          model: cfg.model,
          cwd,
        });
        await replaceFile(real, md);
        print(`exported ${agent.messages.length} messages to ${clean(targetRel)}\n`);
      } catch (e) {
        print(`export failed: ${clean(errText(e))}\n`);
      }
      return;
    }
    case "providers": {
      if (ctx.getBusy()) {
        ctx.refuseBusy("providers");
        return;
      }
      ctx.flushText();
      ctx.flushTools();
      await createProviderCommands(ctx).providerCommand(args);
      return;
    }
    default: {
      const _: never = name;
    }
  }
}
