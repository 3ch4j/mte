// Shared session/context/capability runtime used by both interactive (index.ts) and headless (print.ts) modes.
// Eliminates duplicated wiring for protected paths, secret scrubbing, tool merging, live artifacts, compaction,
// reactive model recovery, transcript sync, in-context meter, and subagent execution.
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { AgentEvent, Approval } from "./agent.ts";
import { type Config, realOrResolve } from "./config.ts";
import {
  type CompactResult,
  type ContextTracker,
  compactMessages,
  estimateMessagesTokens,
  fmtElapsed,
  fmtTokens,
  isContextOverflowError,
  isReasoningRejectError,
  stripReasoningFields,
  type UsageFingerprint,
} from "./context.ts";
import { distillMemoryFromSummary, type MemoryDistillResult } from "./memory.ts";
import type { HostIsolationProbe, PolicyAuditSink } from "./policy.ts";
import {
  type DestinationFingerprint,
  type PrivacyController,
  PrivacySafeError,
  privacyPolicyPath,
  projectPrivacyPolicyPath,
} from "./privacy.ts";
import { createProvider, type Message, type Provider, type ToolCall, type Usage } from "./provider.ts";
import { providersPath } from "./providers.ts";
import {
  formatCompactionMessage,
  type GitSnapshot,
  type SessionEntry,
  type SessionStore,
  SUMMARY_HEADER,
} from "./session.ts";
import { runSubagent, type SubagentProfile } from "./subagent.ts";
import { formatTasksForContext, type TaskBridge, type TaskItem } from "./tasks.ts";
import { assertSafeLiveDir, ensurePrivateDir, type Tool, type ToolCtx, writePrivateFile } from "./tools/guard.ts";
import type { SyncInResult, TranscriptSync, TranscriptWriter } from "./transcript.ts";
import { trustedPath } from "./trust.ts";

export function sessionAuditPath(sessionFilePath: string): string {
  const name = basename(sessionFilePath);
  const stem = name.toLowerCase().endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : name;
  return join(dirname(sessionFilePath), "audit", `${stem}.jsonl`);
}

export function extraProtectedPaths(cwd: string, home: string): string[] {
  return [
    realOrResolve(join(home, ".xlr", "mcp.json")),
    realOrResolve(join(home, ".xlr", "mcp-state.json")),
    realOrResolve(trustedPath(home)),
    realOrResolve(privacyPolicyPath(home)),
    realOrResolve(join(cwd, ".xlr", "mcp.json")),
    realOrResolve(projectPrivacyPolicyPath(cwd)),
  ];
}

export function buildProtectedPaths(envFile: string, cwd: string, home: string, storePath?: string): string[] {
  return [realOrResolve(envFile), realOrResolve(storePath ?? providersPath(home)), ...extraProtectedPaths(cwd, home)];
}

export function scrubProcessSecrets(values: readonly (string | undefined)[]): void {
  delete process.env.TAVILY_API_KEY;
  const targets = new Set<string>();
  for (const raw of values) {
    if (!raw) continue;
    if (raw.length >= 8) targets.add(raw);
    const trimmed = raw.trim();
    if (trimmed.length >= 8) targets.add(trimmed); // short placeholders (true, ollama) would wipe unrelated env vars
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== "string") continue;
    if (targets.has(v) || targets.has(v.trim())) delete process.env[k];
  }
}

export function mergeActiveTools(
  builtIns: readonly Tool[],
  pluginTools: readonly Tool[],
  mcpTools: readonly Tool[],
  onWarning?: (msg: string) => void,
): Tool[] {
  const combined = [...builtIns, ...pluginTools, ...mcpTools];
  const seen = new Set<string>();
  const out: Tool[] = [];
  for (const t of combined) {
    if (seen.has(t.name)) {
      onWarning?.(`duplicate tool "${t.name}" ignored (already registered)`);
      continue; // built-ins win; loaders already reject shadows, this is a final guard
    }
    seen.add(t.name);
    out.push(t);
  }
  return out;
}

export const sha256Hex = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");

export function computeToolsHash(toolList: readonly Tool[]): string {
  return sha256Hex(
    JSON.stringify(toolList.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))),
  );
}

export function createLiveArtifacts(
  getLiveRoot: () => string | undefined,
  opts?: { canPersist?: (kind: "spill" | "archive") => boolean },
) {
  let archiveRoot: string | undefined;
  let archiveSeq = 0;

  const archiveMessages = async (messages: readonly Message[]): Promise<void> => {
    if (opts?.canPersist && !opts.canPersist("archive")) return;
    const root = getLiveRoot();
    if (!root) return;
    const dir = assertSafeLiveDir(root, "archives");
    if (root !== archiveRoot) {
      archiveRoot = root;
      const names = await readdir(dir).catch(() => [] as string[]);
      archiveSeq = names.reduce((max, n) => Math.max(max, Number(/^compact-(\d+)\.json$/.exec(n)?.[1] ?? 0)), 0);
    }
    await ensurePrivateDir(dir);
    archiveSeq++;
    await writePrivateFile(
      join(dir, `compact-${String(archiveSeq).padStart(3, "0")}.json`),
      JSON.stringify(messages, null, 2),
    );
  };

  const spillOutput = async (
    _toolName: string,
    callIndex: number,
    turn: number,
    fullOutput: string,
  ): Promise<string | undefined> => {
    if (opts?.canPersist && !opts.canPersist("spill")) return undefined;
    const root = getLiveRoot();
    if (!root) return undefined;
    try {
      const dir = assertSafeLiveDir(root, "outputs");
      await ensurePrivateDir(dir);
      const base = `t${String(turn).padStart(3, "0")}_c${callIndex}`;
      let name = `${base}.txt`;
      for (let n = 2; await Bun.file(join(dir, name)).exists(); n++) name = `${base}-${n}.txt`;
      await writePrivateFile(join(dir, name), fullOutput);
      // Preserve caller's `root` path spelling (e.g. Windows 8.3 short paths / macOS /var) after realpath check above.
      return join(root, "outputs", name);
    } catch {
      return undefined;
    }
  };

  return { archiveMessages, spillOutput };
}

export type PendingCheckpoint = { turn: number; git?: GitSnapshot };

export function createSessionRuntime(o: {
  cwd: string;
  home: string;
  cfg: Config;
  provider: Provider;
  getSystem: () => string;
  getSession: () => SessionStore | undefined;
  getTracker: () => ContextTracker;
  getFingerprint: () => UsageFingerprint;
  getTranscriptSync: () => TranscriptSync | undefined;
  getTranscriptWriter: () => TranscriptWriter;
  getEntryId: () => WeakMap<Message, string>;
  getPreviousSummary: () => string | undefined;
  setPreviousSummary: (summary: string | undefined) => void;
  getPendingCheckpoint: () => PendingCheckpoint | undefined;
  clearPendingCheckpoint: () => void;
  getLastRollbackReason: () => string | undefined;
  setLastRollbackReason: (reason: string | undefined) => void;
  getPlanMode: () => boolean;
  allowMemoryDistill?: () => boolean;
  getCurrentTasks: () => readonly TaskItem[];
  archiveMessages: (messages: readonly Message[]) => Promise<void>;
  archiveOnCompaction?: boolean;
  warnSession: (e: unknown) => void;
  onMessagePersisted?: () => void;
  onDistilled?: (res: MemoryDistillResult) => void;
  emitContext?: (ev: Extract<AgentEvent, { type: "context" }>) => void;
  emitCompactionSkipped?: (res: CompactResult) => void;
  privacy?: PrivacyController;
  getDestination?: () => DestinationFingerprint | undefined;
}) {
  const activeWindow = (
    lineage: readonly SessionEntry[],
  ): { floor: number; transcript?: Extract<SessionEntry, { type: "transcript" }> } => {
    for (let i = lineage.length - 1; i >= 0; i--) {
      const e = lineage[i]!;
      if (e.type === "transcript") return { floor: i + 1, transcript: e };
      if (e.type === "compaction") {
        const at = e.firstKeptEntryId === null ? -1 : lineage.findIndex((x) => x.id === e.firstKeptEntryId);
        return { floor: at >= 0 ? at : i + 1 };
      }
    }
    return { floor: 0 };
  };

  const findPersistedTailUser = (
    lineage: readonly SessionEntry[],
    window: { floor: number; transcript?: Extract<SessionEntry, { type: "transcript" }> },
  ): { content: string; entryId: string | null } | undefined => {
    const parts: string[] = [];
    let earliestId: string | null = null;
    let hitNonUser = false;
    for (let i = lineage.length - 1; i >= window.floor; i--) {
      const e = lineage[i]!;
      if (e.type !== "message") continue;
      if (e.message.role === "system") continue;
      if (e.message.role !== "user") {
        hitNonUser = true;
        break;
      }
      parts.push(e.message.content);
      earliestId = e.id;
    }
    let fromTranscript = false;
    if (!hitNonUser && window.transcript) {
      for (let i = window.transcript.messages.length - 1; i >= 0; i--) {
        const m = window.transcript.messages[i]!;
        if (m.role === "system") continue;
        if (m.role !== "user") break;
        parts.push(m.content);
        fromTranscript = true;
      }
    }
    if (parts.length === 0) return undefined;
    const joined = parts.reverse().join("\n\n");
    if (joined.length === 0) return undefined;
    return { content: joined, entryId: fromTranscript ? null : earliestId };
  };

  const entryIdFor = (m: Message): string | null => {
    const direct = o.getEntryId().get(m);
    const session = o.getSession();
    if (!session) return direct ?? null;
    const lineage = session.activeLineage();
    const window = activeWindow(lineage);
    if (direct) {
      for (let i = lineage.length - 1; i >= window.floor; i--) {
        if (lineage[i]!.id === direct) return direct;
      }
      return null;
    }
    if (m.role !== "user") return null;
    let targetText: string | undefined;
    if (m.content.startsWith(SUMMARY_HEADER)) {
      const prev = o.getPreviousSummary()?.trim();
      if (!prev) return null;
      const head = formatCompactionMessage(prev);
      if (m.content === head) return null;
      if (!m.content.startsWith(`${head}\n\n`)) return null;
      targetText = m.content.slice(head.length + 2);
    }
    const target = targetText ?? m.content;
    if (!target) return null;
    const candidateHeads = new Set<string>();
    if (window.transcript) {
      const prev = o.getPreviousSummary()?.trim();
      if (prev) candidateHeads.add(formatCompactionMessage(prev));
      const snapSummary = typeof window.transcript.summary === "string" ? window.transcript.summary.trim() : "";
      if (snapSummary) candidateHeads.add(formatCompactionMessage(snapSummary));
    }
    let sawNonSystem = false;
    let firstIsUser = false;
    let userEntries: Array<{ text: string; entryId: string | null }> = [];
    let blockIdx = 0;
    let matchedId: string | null = null;
    const flushUserBlock = (): boolean => {
      if (userEntries.length === 0) return false;
      const entries = userEntries;
      userEntries = [];
      const isFirst = blockIdx === 0 && firstIsUser;
      blockIdx++;
      const block = entries.map((x) => x.text).join("\n\n");
      if (block.length > 0) {
        let blockMatches = block === target || block === m.content;
        if (!blockMatches && isFirst && window.transcript) {
          for (const head of candidateHeads) {
            if (block.startsWith(`${head}\n\n`) && block.slice(head.length + 2) === target) {
              blockMatches = true;
              break;
            }
          }
        }
        if (blockMatches) {
          const fromTranscript = entries.some((x) => x.entryId === null);
          const firstId = entries[0]?.entryId ?? null;
          if (fromTranscript || firstId === null) return true;
          if (matchedId !== null) return true;
          matchedId = firstId;
          return false;
        }
      }
      if (entries.length > 1) {
        for (const entry of entries) {
          if (entry.text.length === 0) continue;
          if (entry.text === target || entry.text === m.content) {
            if (entry.entryId === null) return true;
            if (matchedId !== null) return true;
            matchedId = entry.entryId;
          }
        }
      }
      return false;
    };
    const visitMessage = (msg: Message, entryId: string | null): boolean => {
      if (msg.role === "system") return false;
      if (!sawNonSystem) {
        sawNonSystem = true;
        firstIsUser = msg.role === "user";
      }
      if (msg.role === "user") {
        userEntries.push({ text: msg.content, entryId });
        return false;
      }
      return flushUserBlock();
    };
    if (window.transcript) {
      for (const sm of window.transcript.messages) {
        if (visitMessage(sm, null)) return null;
      }
    }
    for (let i = window.floor; i < lineage.length; i++) {
      const e = lineage[i]!;
      if (e.type !== "message") continue;
      if (visitMessage(e.message, e.id)) return null;
    }
    if (flushUserBlock()) return null;
    return matchedId;
  };

  const commitCompaction = async (
    source: readonly Message[],
    res: CompactResult,
    action: "compact" | "fallback" | "overflow_retry",
    opts: { emit?: boolean; hasUnpersistedTrailingUser?: boolean } = {},
  ): Promise<void> => {
    const lastSource = source.at(-1);
    const trailingUnpersisted =
      opts.hasUnpersistedTrailingUser ??
      (lastSource !== undefined && lastSource.role === "user" && !o.getEntryId().has(lastSource));
    const firstKept = source[res.firstKeptIndex];
    const session = o.getSession();
    const inferredTrailingUnpersisted = opts.hasUnpersistedTrailingUser === undefined;
    let adjacentUnmergedUser = false;
    for (let i = source.length - 2; i >= 0; i--) {
      if (source[i]!.role === "system") continue;
      adjacentUnmergedUser = source[i]!.role === "user";
      break;
    }
    let persistedTail: { content: string; entryId: string | null } | undefined;
    let exactPersistedTail = false;
    let mergedUnpersistedSuffix: string | undefined;
    if (session && trailingUnpersisted && lastSource?.role === "user") {
      const lineage = session.activeLineage();
      const window = activeWindow(lineage);
      persistedTail = findPersistedTailUser(lineage, window);
      if (persistedTail && !adjacentUnmergedUser) {
        if (inferredTrailingUnpersisted && lastSource.content === persistedTail.content) {
          exactPersistedTail = true;
        } else if (lastSource.content.startsWith(`${persistedTail.content}\n\n`)) {
          mergedUnpersistedSuffix = lastSource.content.slice(persistedTail.content.length + 2);
        }
      }
    }
    const effectiveTrailingUnpersisted = trailingUnpersisted && !exactPersistedTail;
    let isUnpersistedTrailingUser = false;
    let firstKeptEntryId: string | null = null;
    if (trailingUnpersisted && res.firstKeptIndex === source.length - 1) {
      if (persistedTail && (exactPersistedTail || mergedUnpersistedSuffix !== undefined)) {
        isUnpersistedTrailingUser = false;
        firstKeptEntryId = persistedTail.entryId;
      } else {
        isUnpersistedTrailingUser = true;
        firstKeptEntryId = null;
      }
    } else {
      isUnpersistedTrailingUser = false;
      firstKeptEntryId = firstKept ? entryIdFor(firstKept) : null;
    }
    if (session && (!o.privacy || o.privacy.canPersist("summary"))) {
      const needsTranscript =
        (res.fallback && !res.summary && res.split) ||
        (firstKept !== undefined && !isUnpersistedTrailingUser && firstKeptEntryId === null);
      let settled: readonly Message[] | undefined;
      if (needsTranscript) {
        const lastRes = res.messages.at(-1);
        if (effectiveTrailingUnpersisted && lastRes?.role === "user") {
          if (mergedUnpersistedSuffix !== undefined) {
            const suffix = `\n\n${mergedUnpersistedSuffix}`;
            settled = lastRes.content.endsWith(suffix)
              ? [...res.messages.slice(0, -1), { ...lastRes, content: lastRes.content.slice(0, -suffix.length) }]
              : res.messages.slice(0, -1);
          } else {
            settled = res.messages.slice(0, -1);
          }
        } else {
          settled = res.messages;
        }
      }
      if (settled && settled.length > 0) {
        await session
          .appendTranscript({
            messages: [...settled],
            tokensBefore: res.tokensBefore,
            tokensAfter: res.tokensAfter,
            ...(res.summary ? { summary: res.summary } : {}),
          })
          .catch(o.warnSession);
      } else {
        await session
          .appendCompaction({
            summary: res.summary,
            firstKeptEntryId,
            tokensBefore: res.tokensBefore,
            tokensAfter: res.tokensAfter,
            ...(res.chunks && { chunks: res.chunks }),
          })
          .catch(o.warnSession);
      }
    }
    o.setPreviousSummary(res.summary || undefined);
    if (!o.getPlanMode() && o.allowMemoryDistill?.() !== false) {
      if (!o.privacy || o.privacy.canPersist("memory")) {
        const distilled = await distillMemoryFromSummary(o.cwd, res.summary, { home: o.home }).catch(() => undefined);
        if (distilled && (distilled.notesAdded > 0 || distilled.notesUpdated > 0)) {
          o.onDistilled?.(distilled);
        }
      }
    }
    o.getTracker().reset();
    if (opts.emit !== false) {
      o.emitContext?.({
        type: "context",
        action,
        before: res.tokensBefore,
        after: res.tokensAfter,
        ...(res.chunks && { chunks: res.chunks }),
        ...(res.warning && { warning: res.warning }),
      });
    }
  };

  const shouldArchive = () => o.archiveOnCompaction !== false;

  const beforeModelCall = async (messages: Message[], signal: AbortSignal): Promise<Message[] | void> => {
    const transcriptSync = o.getTranscriptSync();
    const transcriptWriter = o.getTranscriptWriter();
    const system = o.getSystem();
    const tracker = o.getTracker();
    const fp = o.getFingerprint();
    let working = messages;
    let updated = false;
    const canTranscript = !o.privacy || o.privacy.canPersist("transcript");
    if (transcriptSync && canTranscript) {
      await transcriptWriter.settled();
      let sync: SyncInResult | undefined;
      try {
        sync = await transcriptSync.syncIn(messages);
      } catch {
        sync = undefined;
      }
      if (sync?.status === "updated") {
        const beforeTokens = estimateMessagesTokens(messages, system);
        o.setLastRollbackReason(undefined);
        tracker.reset();
        working = sync.messages;
        updated = true;
        const afterTokens = estimateMessagesTokens(working, system);
        const settled = working.at(-1)?.role === "user" ? working.slice(0, -1) : working;
        const session = o.getSession();
        if (session && settled.length > 0) {
          await session
            .appendTranscript({ messages: settled, tokensBefore: beforeTokens, tokensAfter: afterTokens })
            .catch(o.warnSession);
        }
        o.emitContext?.({ type: "context", action: "transcript_sync", before: beforeTokens, after: afterTokens });
      } else if (sync?.status === "rolled_back") {
        const st = tracker.status(messages, fp);
        o.setLastRollbackReason(sync.reason);
        o.emitContext?.({
          type: "context",
          action: "transcript_rollback",
          before: st.used,
          after: st.used,
          warning: `invalid transcript.json (${sync.reason}); rolled back to last good state`,
        });
      }
    }
    const before = tracker.status(working, fp);
    if (before.used < before.compactLimit) {
      if (transcriptSync && canTranscript) await transcriptWriter.out(working);
      return updated ? working : undefined;
    }
    if (o.privacy) {
      const gate = o.privacy.checkBeforeSend(o.getDestination?.(), { purpose: "compact" });
      if (!gate.allowed) throw new PrivacySafeError(gate.code, gate.message);
    }
    const res = await compactMessages(working, {
      provider: o.provider,
      contextWindow: o.cfg.contextWindow,
      system,
      previousSummary: o.getPreviousSummary(),
      signal,
      allowFallback: true,
    });
    if (res.skipped || (res.chunks === 0 && !res.fallback)) {
      o.emitCompactionSkipped?.(res);
      if (transcriptSync && canTranscript) await transcriptWriter.out(working);
      return updated ? working : undefined;
    }
    if (shouldArchive() && (!o.privacy || o.privacy.canPersist("archive")))
      await o.archiveMessages(working).catch(() => {});
    await commitCompaction(working, res, res.fallback ? "fallback" : "compact");
    if (transcriptSync && canTranscript) await transcriptWriter.out(res.messages);
    return res.messages;
  };

  const onModelError = async (
    err: unknown,
    messages: Message[],
    signal: AbortSignal,
    attempt: { overflowRetried: boolean; reasoningRetried: boolean },
  ): Promise<{ action: "retry"; messages: Message[]; kind: "overflow" | "reasoning" } | { action: "fail" }> => {
    if (signal.aborted) return { action: "fail" };
    const transcriptSync = o.getTranscriptSync();
    const transcriptWriter = o.getTranscriptWriter();
    const canTranscript = !o.privacy || o.privacy.canPersist("transcript");
    if (!attempt.overflowRetried && isContextOverflowError(err)) {
      if (o.privacy) {
        const gate = o.privacy.checkBeforeSend(o.getDestination?.(), { purpose: "compact" });
        if (!gate.allowed) throw new PrivacySafeError(gate.code, gate.message);
      }
      const res = await compactMessages(messages, {
        provider: o.provider,
        contextWindow: o.cfg.contextWindow,
        system: o.getSystem(),
        previousSummary: o.getPreviousSummary(),
        signal,
        allowFallback: true,
      });
      if (signal.aborted || res.skipped || (res.chunks === 0 && !res.fallback)) return { action: "fail" };
      if (shouldArchive() && (!o.privacy || o.privacy.canPersist("archive")))
        await o.archiveMessages(messages).catch(() => {});
      await commitCompaction(messages, res, "overflow_retry");
      if (transcriptSync && canTranscript) await transcriptWriter.out(res.messages);
      return { action: "retry", messages: res.messages, kind: "overflow" };
    }
    if (!attempt.reasoningRetried && isReasoningRejectError(err)) {
      const stripped = stripReasoningFields(messages);
      if (stripped.strippedCount === 0) return { action: "fail" };
      o.emitContext?.({
        type: "context",
        action: "reasoning_strip",
        before: estimateMessagesTokens(messages, o.getSystem()),
        after: estimateMessagesTokens(stripped.messages, o.getSystem()),
      });
      if (transcriptSync && canTranscript) await transcriptWriter.out(stripped.messages);
      return { action: "retry", messages: stripped.messages, kind: "reasoning" };
    }
    return { action: "fail" };
  };

  const onMessage = (m: Message, usage?: Usage) => {
    if (o.privacy && !o.privacy.canPersist("session")) return;
    const store = o.getSession();
    if (!store) return;
    const cp = o.getPendingCheckpoint();
    o.clearPendingCheckpoint();
    const ready = cp ? store.appendCheckpoint(cp.turn, cp.git).catch(o.warnSession) : Promise.resolve();
    return ready
      .then(() => store.appendMessage(m, usage))
      .then((entry) => {
        o.onMessagePersisted?.();
        o.getEntryId().set(m, entry.id);
      })
      .catch(o.warnSession);
  };

  const formatContextMeter = (
    messages: readonly Message[],
    meta?: { turn: number; maxTurns: number; elapsedMs: number },
  ) => {
    const transcriptSync = o.getTranscriptSync();
    if (!transcriptSync) return undefined;
    const st = o.getTracker().status(messages, o.getFingerprint());
    const budget = meta ? ` · turn ${meta.turn}/${meta.maxTurns} · elapsed ${fmtElapsed(meta.elapsedMs)}` : "";
    const transcriptPart = o.privacy?.isGuarded() ? "" : ` · transcript: ${transcriptSync.transcriptPath}`;
    let line = `[context: ${fmtTokens(st.used)}/${fmtTokens(st.limit)} (${st.percent}%) · compact at ${fmtTokens(st.compactLimit)}${budget}${transcriptPart}]`;
    if (o.getPlanMode()) line += " · mode: plan (read-only)";
    const rollback = o.getLastRollbackReason();
    if (rollback !== undefined) {
      line += ` · note: last transcript.json edit rolled back (${rollback})`;
      o.setLastRollbackReason(undefined);
    }
    const tasksCtx = formatTasksForContext(o.getCurrentTasks());
    return tasksCtx ? `${line}\n${tasksCtx}` : line;
  };

  return { entryIdFor, commitCompaction, beforeModelCall, onModelError, onMessage, formatContextMeter };
}

export function createSubagentRunner(o: {
  cwd: string;
  home: string;
  cfg: Config;
  getTools: () => Tool[];
  getProtectedPaths: () => string[];
  getLiveDir: () => string | undefined;
  tasks: TaskBridge;
  onSkillsChanged: (change?: { action: "save" | "delete"; scope: "project" | "global" }) => void | Promise<void>;
  readOnlyMode?: () => boolean;
  allowProjectSkills?: () => boolean | Promise<boolean>;
  isolationProbe?: HostIsolationProbe;
  nonInteractive?: boolean;
  audit?: PolicyAuditSink;
  approve: (call: ToolCall, tool: Tool, signal: AbortSignal) => Promise<Approval>;
  onEvent: (ev: AgentEvent) => void;
  privacy?: PrivacyController;
  getDestinationForModel?: (model: string) => DestinationFingerprint | undefined;
}) {
  return async (args: Record<string, unknown>, ctx: ToolCtx): Promise<string> => {
    let profile: SubagentProfile | undefined;
    if (args.profile !== undefined && args.profile !== null) {
      if (args.profile !== "research" && args.profile !== "worker") {
        throw new Error(`invalid subagent profile "${String(args.profile)}" (must be research or worker)`);
      }
      profile = args.profile;
    }
    let context: string | undefined;
    if (args.context !== undefined && args.context !== null) {
      if (typeof args.context !== "string") throw new Error('argument "context" must be a string');
      context = args.context;
    }
    let modelOverride: string | undefined;
    if (args.model !== undefined && args.model !== null) {
      if (typeof args.model !== "string") throw new Error('argument "model" must be a string');
      modelOverride = args.model;
    }
    let maxTurns: number | undefined;
    if (args.max_turns !== undefined && args.max_turns !== null) {
      if (typeof args.max_turns !== "number" || !Number.isFinite(args.max_turns)) {
        throw new Error('argument "max_turns" must be a number');
      }
      maxTurns = args.max_turns;
    }
    return runSubagent({
      ...(profile !== undefined && { profile }),
      task: typeof args.task === "string" ? args.task : "",
      ...(context !== undefined && { context }),
      ...(modelOverride !== undefined && { modelOverride }),
      subagentModel: o.cfg.subagentModel,
      activeModel: o.cfg.model,
      ...(maxTurns !== undefined && { maxTurns }),
      cwd: o.cwd,
      tools: o.getTools(),
      providerFor: (model: string) => {
        if (!o.privacy) return createProvider({ ...o.cfg, model });
        return createProvider(
          { ...o.cfg, model },
          {
            beforeSend: (purpose) => {
              const gate = o.privacy!.checkBeforeSend(o.getDestinationForModel?.(model), { purpose });
              if (!gate.allowed) throw new PrivacySafeError(gate.code, gate.message);
            },
          },
        );
      },
      env: { TAVILY_API_KEY: o.cfg.tavilyApiKey, HOME: o.home, USERPROFILE: o.home },
      protectedPaths: o.getProtectedPaths(),
      home: o.home,
      liveDir: o.getLiveDir(),
      tasks: o.tasks,
      onSkillsChanged: o.onSkillsChanged,
      ...(o.readOnlyMode && { readOnlyMode: o.readOnlyMode }),
      ...(o.allowProjectSkills && { allowProjectSkills: o.allowProjectSkills }),
      ...(o.isolationProbe !== undefined && { isolationProbe: o.isolationProbe }),
      ...(o.nonInteractive !== undefined && { nonInteractive: o.nonInteractive }),
      ...(o.audit !== undefined && { audit: o.audit }),
      signal: ctx.signal,
      approve: o.approve,
      onEvent: o.onEvent,
      ...(o.privacy !== undefined && { privacy: o.privacy }),
      ...(o.getDestinationForModel !== undefined && { getDestinationForModel: o.getDestinationForModel }),
    });
  };
}
