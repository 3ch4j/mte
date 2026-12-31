// Synchronous, strictly sequential subagent runner (Step 6d). See docs/plan-step-6-capabilities.md §3.4.
// One call runs ONE child agent (research or worker) to completion and returns its final report; no parallel fan-out.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { type Agent, type AgentEvent, type Approval, createAgent, errText } from "./agent.ts";
import type { HostIsolationProbe, PolicyAuditSink } from "./policy.ts";
import {
  type DestinationFingerprint,
  formatSafeErrorForModel,
  type PrivacyController,
  PrivacySafeError,
} from "./privacy.ts";
import type { Message, Provider, ToolCall, Usage } from "./provider.ts";
import type { TaskBridge } from "./tasks.ts";
import {
  clip,
  ensurePrivateDir,
  isInside,
  MAX_RESULT,
  realTarget,
  type Tool,
  writePrivateFile,
} from "./tools/guard.ts";

export type SubagentProfile = "research" | "worker";
export type SubagentStatus = "done" | "error" | "aborted";

export const DEFAULT_SUBAGENT_MAX_TURNS = 20;
export const MAX_SUBAGENT_MAX_TURNS = 50;
export const RESEARCH_TOOL_NAMES = ["read", "search", "glob", "web", "memory", "skill"] as const;
export const RESEARCH_SYSTEM_PROMPT =
  "You are a research subagent. Investigate the assigned task thoroughly using read-only tools and return a concise, factual report with file paths and line numbers.";
export const WORKER_SYSTEM_PROMPT =
  "You are a worker subagent. Complete the assigned task using the available tools. Make focused changes, verify them, and return a concise summary.";

export type SubagentTranscript = {
  id: string;
  profile: SubagentProfile;
  model: string;
  task: string;
  turns: number;
  usage: Usage;
  status: SubagentStatus;
  messages: Message[];
};

export type SubagentOpts = {
  profile?: SubagentProfile;
  task: string;
  context?: string;
  // Per-call override (from the subagent tool's `model` argument); wins over SUBAGENT_MODEL and the active model.
  modelOverride?: string;
  subagentModel?: string;
  // Active session model (fallback when no override is set). `activeModel` is an alias for callers that pass both.
  model?: string;
  activeModel?: string;
  maxTurns?: number;
  max_turns?: number; // tolerate the raw tool argument shape
  cwd: string;
  tools: Tool[];
  providerFor: (model: string) => Provider;
  env?: Record<string, string | undefined>;
  protectedPaths?: string[];
  home?: string;
  liveDir?: string;
  tasks?: TaskBridge; // parent's live task bridge, so a worker's task tool updates the parent session
  onSkillsChanged?: (change?: { action: "save" | "delete"; scope: "project" | "global" }) => void | Promise<void>; // parent's live skill registry refresh hook
  readOnlyMode?: () => boolean; // parent's live /plan toggle, enforced on workers too
  allowProjectSkills?: () => boolean | Promise<boolean>;
  isolationProbe?: HostIsolationProbe;
  nonInteractive?: boolean;
  audit?: PolicyAuditSink;
  signal?: AbortSignal;
  approve?: (call: ToolCall, tool: Tool, signal: AbortSignal) => Promise<Approval>;
  onEvent?: (e: AgentEvent) => void;
  id?: string;
  privacy?: PrivacyController;
  getDestinationForModel?: (model: string) => DestinationFingerprint | undefined;
};

const nonEmpty = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s ? s : undefined;
};

const isProfile = (v: unknown): v is SubagentProfile => v === "research" || v === "worker";

// Accept a number, floor it, and clamp it into 1..50 (default 20). Strings and non-finite numbers are rejected clearly.
export function clampMaxTurns(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_SUBAGENT_MAX_TURNS;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error('argument "max_turns" must be a number');
  }
  return Math.min(MAX_SUBAGENT_MAX_TURNS, Math.max(1, Math.floor(raw)));
}

const finalAssistantText = (messages: readonly Message[]): string | undefined => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    const content = m.content;
    if (typeof content === "string" && content.trim()) return content;
  }
  return undefined;
};

// Atomic 0o600 write to <liveDir>/subagents/<id>.json. Best-effort: an unwritable live dir never breaks a subagent run.
async function writeTranscript(liveDir: string | undefined, id: string, payload: SubagentTranscript): Promise<void> {
  if (!liveDir) return;
  let safeId = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!safeId || safeId === "." || safeId === "..") safeId = "_";
  try {
    const liveStat = await lstat(liveDir).catch(() => undefined);
    if (liveStat?.isSymbolicLink()) throw new Error("subagent transcript escapes the live directory");
    const realLive = realTarget(liveDir);
    const realDir = realTarget(join(liveDir, "subagents"));
    if (!isInside(realLive, realDir)) throw new Error("subagent transcript escapes the live directory");
    await ensurePrivateDir(realDir);
    const file = realTarget(join(realDir, `${safeId}.json`));
    if (!isInside(realDir, file)) throw new Error("subagent transcript escapes its directory");
    const data = JSON.stringify(payload, null, 2) + "\n";
    await writePrivateFile(file, data);
  } catch {
    // best-effort transcript
  }
}

// Research children get read-only built-ins: memory and skill mutations are blocked even though those tools are
// auto-approved for the parent (their writes live outside cwd and are not "dangerous" in the approval sense).
const RESEARCH_READONLY_ACTIONS: Record<string, readonly string[]> = {
  memory: ["list", "read", "search", "recall"],
  skill: ["list", "read"],
};
const researchTool = (t: Tool): Tool => {
  const allowed = RESEARCH_READONLY_ACTIONS[t.name];
  if (!allowed) return t;
  return {
    ...t,
    readOnlyAllowed: (args: any) => typeof args?.action === "string" && allowed.includes(args.action),
  };
};

// Run one subagent to completion. Model resolution: opts.modelOverride (args.model) -> opts.subagentModel (SUBAGENT_MODEL)
// -> active opts.model/opts.activeModel. `research` gets only read-only tools, a read-only child gate and auto-approval;
// `worker` gets every active tool except `subagent` (max depth 1) and delegates every approval to opts.approve.
export async function runSubagent(opts: SubagentOpts): Promise<string> {
  const profile = opts.profile ?? "research";
  if (!isProfile(profile)) {
    throw new Error(`invalid subagent profile "${String(profile)}" (must be research or worker)`);
  }
  const task = typeof opts.task === "string" ? opts.task.trim() : "";
  if (!task) throw new Error('argument "task" is required and must be a non-empty string');
  const maxTurns = clampMaxTurns(opts.maxTurns ?? opts.max_turns);
  const activeModel = nonEmpty(opts.model) ?? nonEmpty(opts.activeModel) ?? "";
  const model = nonEmpty(opts.modelOverride) ?? nonEmpty(opts.subagentModel) ?? activeModel;
  if (!model) throw new Error("subagent model is not set");
  if (typeof opts.providerFor !== "function") throw new Error("subagent runner requires providerFor");
  if (!Array.isArray(opts.tools)) throw new Error("subagent runner requires a tools list");

  const childDest = opts.getDestinationForModel?.(model);
  if (opts.privacy && (opts.privacy.isTainted() || opts.privacy.isPrivacyMode())) {
    const gate = opts.privacy.checkBeforeSend(childDest, { purpose: "subagent" });
    if (!gate.allowed) {
      throw new PrivacySafeError("PRIVACY_SUBAGENT_MISMATCH", gate.message);
    }
  }
  const safeErrText = (e: unknown) => (opts.privacy?.isGuarded() ? formatSafeErrorForModel(e) : errText(e));

  const id = opts.id ?? crypto.randomUUID().slice(0, 8);
  const emit = (e: AgentEvent) => {
    try {
      opts.onEvent?.(e);
    } catch {}
  };

  let turns = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let cachedTokens = 0;
  let sawTotal = false;
  let sawCached = false;
  const addUsage = (u: Usage) => {
    promptTokens += u.prompt_tokens ?? 0;
    completionTokens += u.completion_tokens ?? 0;
    if (u.total_tokens !== undefined) {
      sawTotal = true;
      totalTokens += u.total_tokens;
    }
    if (u.cached_tokens !== undefined) {
      sawCached = true;
      cachedTokens += u.cached_tokens;
    }
  };
  const usageSnapshot = (): Usage => ({
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    ...(sawTotal ? { total_tokens: totalTokens } : {}),
    ...(sawCached ? { cached_tokens: cachedTokens } : {}),
  });

  const parentSignal = opts.signal;
  let child: Agent | undefined;
  let listener: (() => void) | undefined;
  let status: SubagentStatus = "done";
  let outcomeError: string | undefined;

  emit({ type: "subagent_start", id, profile, model, task });
  try {
    const baseProvider = opts.providerFor(model);
    const provider: Provider = async function* (messages, schemas, signal) {
      turns++;
      yield* baseProvider(messages, schemas, signal);
    };

    const toolNames = new Set<string>(profile === "research" ? RESEARCH_TOOL_NAMES : []);
    const childTools =
      profile === "research"
        ? opts.tools.filter((t) => toolNames.has(t.name)).map(researchTool)
        : opts.tools.filter((t) => t.name !== "subagent");

    const childEnv = opts.home !== undefined ? { ...(opts.env ?? {}), HOME: opts.env?.HOME ?? opts.home } : opts.env;

    const childErrors: string[] = [];
    child = createAgent({
      provider,
      tools: childTools,
      cwd: opts.cwd,
      system: profile === "research" ? RESEARCH_SYSTEM_PROMPT : WORKER_SYSTEM_PROMPT,
      maxTurns,
      ...(childEnv !== undefined && { env: childEnv }),
      ...(opts.protectedPaths !== undefined && { protectedPaths: opts.protectedPaths }),
      ...(opts.tasks !== undefined && { tasks: opts.tasks }),
      ...(opts.onSkillsChanged !== undefined && { onSkillsChanged: opts.onSkillsChanged }),
      ...(opts.allowProjectSkills !== undefined && { allowProjectSkills: opts.allowProjectSkills }),
      ...(opts.privacy !== undefined && { privacy: opts.privacy }),
      ...(opts.getDestinationForModel !== undefined && { getDestination: () => childDest }),
      ...(opts.isolationProbe !== undefined && { isolationProbe: opts.isolationProbe }),
      ...(opts.nonInteractive !== undefined && { nonInteractive: opts.nonInteractive }),
      ...(opts.audit !== undefined && { audit: opts.audit }),
      readOnlyMode: profile === "research" ? () => true : () => Boolean(opts.readOnlyMode?.()),
      approve:
        profile === "research"
          ? async () => "yes"
          : async (call, tool, signal) => (opts.approve ? opts.approve(call, tool, signal) : "no"),
      onEvent: (ev) => {
        if (ev.type === "tool_start") {
          emit({ type: "subagent_tool", id, call: ev.call, phase: "start" });
        } else if (ev.type === "tool_end") {
          emit({
            type: "subagent_tool",
            id,
            call: ev.call,
            phase: "end",
            ...(ev.error ? { error: true } : {}),
          });
        } else if (ev.type === "usage") {
          addUsage(ev.usage);
        } else if (ev.type === "error") {
          childErrors.push(safeErrText(ev.error));
        }
      },
    });

    const contextText = typeof opts.context === "string" && opts.context.trim() ? opts.context : undefined;
    const prompt = contextText ? `${task}\n\nContext:\n${contextText}` : task;

    if (parentSignal?.aborted) {
      status = "aborted";
      outcomeError = "aborted";
      throw new Error(`subagent ${profile} aborted`);
    }
    listener = () => child?.abort();
    parentSignal?.addEventListener("abort", listener, { once: true });
    const pending = child.prompt(prompt);
    if (parentSignal?.aborted) child.abort();
    await pending;

    if (parentSignal?.aborted) {
      status = "aborted";
      outcomeError = "aborted";
      throw new Error(`subagent ${profile} aborted`);
    }

    const finalText = finalAssistantText(child.messages);
    if (childErrors.length) {
      const lastError = childErrors.at(-1)!;
      const maxTurnsHit = lastError.includes("maxTurns reached") || lastError.includes("stopped after");
      if (maxTurnsHit && finalText === undefined) {
        const message = `subagent ${profile} reached max turns (${turns}) without a final answer`;
        status = "error";
        outcomeError = message;
        throw new Error(message);
      }
      if (!maxTurnsHit) {
        const message = `subagent ${profile} failed: ${lastError}`;
        status = "error";
        outcomeError = message;
        throw new Error(message);
      }
      // Max turns with an already-produced assistant report: return what the child has instead of failing.
    }

    if (finalText === undefined) {
      const message = `subagent ${profile} returned no final answer`;
      status = "error";
      outcomeError = message;
      throw new Error(message);
    }

    const prefix = `[subagent:${profile} · ${turns} turn${turns === 1 ? "" : "s"}]\n`;
    const scrubbed = opts.privacy?.isGuarded() ? opts.privacy.scrubText(finalText) : finalText;
    return clip(prefix + scrubbed, MAX_RESULT);
  } catch (e) {
    const message = safeErrText(e);
    if (parentSignal?.aborted || status === "aborted") {
      status = "aborted";
      outcomeError = "aborted";
      throw new Error(`subagent ${profile} aborted`);
    }
    if (status === "error" && outcomeError) throw new Error(outcomeError);
    const failure = message.startsWith(`subagent ${profile} `) ? message : `subagent ${profile} failed: ${message}`;
    status = "error";
    outcomeError = failure;
    throw new Error(failure);
  } finally {
    if (listener) parentSignal?.removeEventListener("abort", listener);
    const messages = child?.messages ?? [];
    if (!opts.privacy || opts.privacy.canPersist("subagent"))
      await writeTranscript(opts.liveDir, id, {
        id,
        profile,
        model,
        task,
        turns,
        usage: usageSnapshot(),
        status,
        messages,
      });
    emit({
      type: "subagent_end",
      id,
      profile,
      turns,
      ...(outcomeError !== undefined && { error: outcomeError }),
    });
  }
}
