// Agent loop. See docs/architecture.md §2–3. Never prints: everything goes through onEvent.

import type { ContextStatus } from "./context.ts";
import {
  evaluateToolPolicy,
  type HostIsolationProbe,
  type PolicyAuditSink,
  type PolicyDecisionCode,
} from "./policy.ts";
import {
  type DestinationFingerprint,
  formatSafeErrorForModel,
  isPrivacySafeError,
  type PrivacyController,
  PrivacySafeError,
} from "./privacy.ts";
import type { AssistantMessage, Message, Provider, ToolCall, Usage } from "./provider.ts";
import type { TaskBridge, TaskItem } from "./tasks.ts";
import {
  exactRealPath,
  foldPath,
  formatToolOutputForModel,
  isStructuredToolResult,
  realTargetIn,
  type Tool,
  type ToolCtx,
} from "./tools/guard.ts";
import { BUILTIN_TOOL_NAMES, clip, MAX_RESULT } from "./tools/index.ts";

export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_end"; call: ToolCall; result: string; error: boolean; structured?: unknown }
  | { type: "user"; text: string; via: "prompt" | "steer" | "follow_up" }
  | { type: "usage"; usage: Usage; context?: ContextStatus }
  | {
      type: "context";
      action:
        | "prune"
        | "compact"
        | "fallback"
        | "overflow_retry"
        | "reasoning_strip"
        | "transcript_sync"
        | "transcript_rollback";
      before: number;
      after: number;
      chunks?: number;
      warning?: string;
    }
  | { type: "retry"; attempt: number; maxRetries: number; delayMs: number; status?: number; reason: string }
  | { type: "tasks"; tasks: TaskItem[] }
  | { type: "subagent_start"; id: string; profile: "research" | "worker"; model: string; task: string }
  | { type: "subagent_tool"; id: string; call: ToolCall; phase: "start" | "end"; error?: boolean }
  | { type: "subagent_end"; id: string; profile: "research" | "worker"; turns: number; error?: string }
  | { type: "error"; error: unknown }
  | { type: "end" };

export type Approval = "yes" | "no" | "always";

export type Agent = {
  messages: Message[];
  emit(e: AgentEvent): void;
  replaceMessages(next: readonly Message[]): void;
  clearApprovals(): void;
  prompt(text: string): Promise<void>;
  steer(text: string): void;
  followUp(text: string): void;
  abort(): void;
};

const SKIPPED = "skipped: user sent a new message";
const SKIPPED_CANCELLED = "skipped: the run was cancelled"; // the steer that caused a skip was retracted
const ABORTED = Symbol("aborted");
const TEARDOWN_MS = 1_000; // after an abort, how long a tool gets to finish its own cleanup before the run ends
export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Settles with p, or with `fallback` as soon as the signal aborts. p keeps running detached: some work (a tool on a FIFO,
// a UI prompt) never looks at the signal, and the run must still end.
function orAbort<T, F>(signal: AbortSignal, p: Promise<T> | T, fallback: F): Promise<T | F> {
  return new Promise((resolve, reject) => {
    const abort = () => resolve(fallback);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(p)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

export function createAgent(o: {
  provider: Provider;
  tools: Tool[] | (() => Tool[]);
  cwd: string;
  system?: string | (() => string);
  maxTurns?: number;
  env?: Record<string, string | undefined>; // handed to every tool run (never process.env; the xlr config supplies the secrets)
  protectedPaths?: string[]; // real paths no tool may read or write (the xlr config)
  // Getters, not values: /clear and /resume rotate the active session's .live/ while the agent object lives on.
  allowedReadDirs?: () => string[] | undefined; // extra directories read() may read (the session's .live/)
  allowedWritePaths?: () => string[] | undefined; // exact files edit()/write() may modify (its transcript.json)
  autoApproveWritePaths?: () => string[] | undefined; // exact files where edit()/write() skip approve() (same transcript.json)
  // The ephemeral in-context meter (plan-editable-transcript §3.3): appended to a shallow copy of the last sent message,
  // never stored in the history or any session/transcript file.
  formatContextMeter?: (
    messages: readonly Message[],
    meta?: { turn: number; maxTurns: number; elapsedMs: number },
  ) => string | undefined;
  now?: () => number; // clock source for elapsed time in formatContextMeter (default Date.now)
  beforeModelCall?: (messages: Message[], signal: AbortSignal) => Promise<Message[] | void>; // prune/compact hook, each turn
  // Reactive recovery (plan-context-resilience §3.3): the router rejected the request. `retry` replaces the history and calls
  // the provider once more; each kind can be retried at most once per model call, whatever the hook returns.
  onModelError?: (
    err: unknown,
    messages: Message[],
    signal: AbortSignal,
    attempt: { overflowRetried: boolean; reasoningRetried: boolean },
  ) => Promise<{ action: "retry"; messages: Message[]; kind: "overflow" | "reasoning" } | { action: "fail" }>;
  // Tool spillover (plan-context-resilience §3.3): the full text of a result over MAX_RESULT, and the path the clip marker
  // must name. Best-effort: a throw or `undefined` leaves the clipped result exactly as it was.
  spillOutput?: (toolName: string, callIndex: number, turn: number, fullOutput: string) => Promise<string | undefined>;
  onUsage?: (usage: Usage, messageCount: number) => ContextStatus | undefined;
  onMessage?: (message: Message, usage?: Usage) => void | Promise<void>; // persistence hook (session JSONL)
  readOnlyMode?: () => boolean; // step 6a: /plan fail-closed gate checked before approve() and every bypass
  isolationProbe?: HostIsolationProbe;
  nonInteractive?: boolean;
  audit?: PolicyAuditSink;
  tasks?: TaskBridge; // step 6a: shared by the task tool and the session
  onSkillsChanged?: (change?: { action: "save" | "delete"; scope: "project" | "global" }) => void | Promise<void>; // step 6b: live skill registry refreshed after save/delete
  allowProjectSkills?: () => boolean | Promise<boolean>; // trusted project skills allowed for skill list/read
  runSubagent?: (args: any, ctx: ToolCtx) => Promise<string>; // step 6d: synchronous subagent runner
  privacy?: PrivacyController;
  getDestination?: () => DestinationFingerprint | undefined;
  approve(call: ToolCall, tool: Tool, signal: AbortSignal): Promise<Approval>;
  onEvent(e: AgentEvent): void;
}): Agent {
  const messages: Message[] = [];
  const maxTurns = o.maxTurns ?? 50;
  const now = o.now ?? Date.now;
  let byName = new Map<string, Tool>();
  let schemas: { type: "function"; function: { name: string; description: string; parameters: object } }[] = [];
  // Scoped session approvals: keyed by (tool, capability, operation, normalized target, fingerprint).
  const scopedApprovals = new Map<string, { toolName: string; toolRef: Tool; fingerprint: Tool["fingerprint"] }>();
  // Dynamic registry (step 6c): /mcp reconnect and /plugins reload replace active tools without recreating the agent.
  // A removed or replaced tool (same name, new implementation) loses its session-wide "always" approvals: reloading a
  // trusted plugin/MCP server must not carry an old approval over to new code.
  const builtinNames = new Set(BUILTIN_TOOL_NAMES);
  const mcpServerOf = (name: string): string | undefined => {
    if (!name.startsWith("mcp__")) return undefined;
    const rest = name.slice("mcp__".length);
    const at = rest.indexOf("__");
    return at > 0 ? rest.slice(0, at) : undefined;
  };
  const schemaBlocked = (name: string): boolean => {
    const p = o.privacy;
    if (!p) return false;
    if (name === "shell") return !p.canUseShell().allowed;
    if (name === "web") return !p.canUseWeb().allowed;
    if (name === "mcp") return false;
    const server = mcpServerOf(name);
    if (server !== undefined) return !p.canExposeMcpServer(server, o.getDestination?.());
    if (name.startsWith("mcp__")) return true;
    if (builtinNames.has(name)) return false;
    return !p.canUsePlugin(name).allowed;
  };
  const refreshTools = () => {
    const list = typeof o.tools === "function" ? o.tools() : o.tools;
    const next = new Map(list.map((t) => [t.name, t]));
    for (const [scopeKey, entry] of scopedApprovals) {
      if (
        !next.get(entry.toolName) ||
        next.get(entry.toolName) !== byName.get(entry.toolName) ||
        next.get(entry.toolName)!.fingerprint !== entry.fingerprint
      ) {
        scopedApprovals.delete(scopeKey);
      }
    }
    byName = next;
    schemas = list
      .filter((t) => !schemaBlocked(t.name))
      .map((t) => ({
        type: "function" as const,
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
  };
  refreshTools();
  const steers: string[] = [];
  const followUps: string[] = [];
  let running: AbortController | undefined;

  // A throw mid-round (a UI bug in onEvent, a tool misbehaving) must not leave tool_calls without results:
  // every router rejects such a history, and the session would be dead for good.
  const backfill = () => {
    const i = messages.findLastIndex((m) => m.role === "assistant");
    if (i < 0) return;
    const calls = (messages[i] as AssistantMessage).tool_calls ?? [];
    if (!calls.length) return;
    let end = i + 1;
    const answered = new Set<string>();
    while (end < messages.length && messages[end]!.role === "tool") {
      answered.add((messages[end] as Extract<Message, { role: "tool" }>).tool_call_id);
      end++;
    }
    const missing = calls.filter((c) => !answered.has(c.id));
    if (!missing.length) return;
    const added: Message[] = missing.map((c) => ({
      role: "tool",
      tool_call_id: c.id,
      content: "Error: the run failed before this call finished",
    }));
    messages.splice(end, 0, ...added);
    for (const message of added) notify(message); // the session keeps the result: an assistant(tool_calls) without one is unsendable after a resume
  };

  // A UI bug in onEvent must never break the loop or the history.
  const emit = (e: AgentEvent) => {
    try {
      o.onEvent(e);
    } catch {}
  };
  const error = (e: unknown) => emit({ type: "error", error: e });
  // Persistence hook: enqueued immediately (order is preserved by the chain) but never awaited in the hot path. The
  // prompt flushes it before `end`, so a slow disk cannot delay the approval question or the next tool.
  let pendingWrites: Promise<void> = Promise.resolve();
  const notify = (m: Message, usage?: Usage) => {
    pendingWrites = pendingWrites.then(async () => {
      try {
        await o.onMessage?.(m, usage);
      } catch {}
    });
  };
  // The one place user turns are created. Strict chat templates (Mistral/Gemma on vLLM, llama.cpp) reject two user
  // turns in a row, so text that follows an unanswered user turn joins it; the UI still gets one event per text.
  // A user turn is persisted only once the model answers it: a prompt that is aborted or fails before any reply is
  // retracted from `messages`, and the session must not keep a user turn the history no longer has.
  // `pendingUserText` is only the unanswered text this run submitted, joined with `\n\n` in the order the provider
  // received it, so a steer that joined the turn is stored once. It stays separate from the merged `Message` on
  // purpose: a compaction may fuse that text into the `[Context summary…]` message that opens the kept tail, and both
  // the retraction and the persistence must touch the submitted text alone — never the summary block, and never an
  // older user turn the merge absorbed.
  let pendingUserText: string | undefined;
  // Tool results this run skipped because a steer was queued, since the last user turn the model ANSWERED. Each one cites
  // that steer ("user sent a new message"); once the steer is retracted, they must stop claiming it exists.
  let skippedForUser: Message[] = [];
  const flushUser = () => {
    const text = pendingUserText;
    pendingUserText = undefined;
    skippedForUser = []; // the turn they cited was answered: its skips stay truthful
    if (text !== undefined) {
      const tail = messages.at(-1);
      notify(tail?.role === "user" && tail.content === text ? tail : { role: "user", content: text });
    }
  };
  const sanitizeUserText = (text: string): string => {
    if (!o.privacy) return text;
    const res = o.privacy.sanitizeUserPrompt(text, o.cwd);
    if (!res.ok) throw new PrivacySafeError(res.code, res.message);
    if (res.touchedRestricted) o.privacy.freezePersistenceBeforeRestricted();
    return res.text;
  };
  const addUser = (rawText: string, via: "prompt" | "steer" | "follow_up") => {
    const text = sanitizeUserText(rawText);
    const last = messages.at(-1);
    // replace, never mutate: arrays already handed to the provider alias the old object
    const message: { role: "user"; content: string } =
      last?.role === "user" ? { role: "user", content: `${last.content}\n\n${text}` } : { role: "user", content: text };
    if (last?.role === "user") messages[messages.length - 1] = message;
    else messages.push(message);
    pendingUserText = pendingUserText === undefined ? text : `${pendingUserText}\n\n${text}`;
    emit({ type: "user", text, via });
  };

  // The unanswered user text leaves the history, wherever a run left it (`prompt`'s finally). A compaction hook may have
  // replaced the whole history with a shorter one since the text was appended, so the index it was appended at — or any
  // index — cannot locate it; the text the provider really received can. A split-turn compaction fuses that text into the
  // summary message that opens the kept tail (`[Context summary…]\n\n<text>`), so only the trailing copy is stripped: the
  // summary block itself stays. Returns whether the text was found and removed.
  const retractUser = (text: string): boolean => {
    const suffix = `\n\n${text}`;
    const at = messages.length - 1;
    const m = messages[at];
    if (m?.role !== "user" || (m.content !== text && !m.content.endsWith(suffix))) return false;
    const rest = m.content === text ? "" : m.content.slice(0, -(text.length + 2));
    if (rest.trim()) messages[at] = { role: "user", content: rest };
    else messages.splice(at, 1);
    return true;
  };

  // Only the formatted text enters history. The optional payload belongs to the tool_end event.
  async function execute(
    c: ToolCall,
    signal: AbortSignal,
  ): Promise<[result: string, error: boolean, structured?: unknown]> {
    const tool = byName.get(c.function.name);
    if (!tool) return [`Error: unknown tool "${c.function.name}"`, true];
    let args: unknown;
    try {
      args = c.function.arguments.trim() ? JSON.parse(c.function.arguments) : {};
    } catch (e) {
      return [`Error: arguments are not valid JSON (${errText(e)}). Send the call again with valid JSON.`, true];
    }
    if (typeof args !== "object" || args === null || Array.isArray(args))
      return ["Error: arguments must be a JSON object", true];
    // Privacy tool gates run before policy/approval/execution (never bypassed by `always` or auto-approve).
    if (o.privacy) {
      let gate: { allowed: true } | { allowed: false; code: any; message: string } = { allowed: true };
      if (tool.name === "shell") gate = o.privacy.canUseShell();
      else if (tool.name === "web") gate = o.privacy.canUseWeb();
      else if (!builtinNames.has(tool.name) && tool.name !== "mcp" && !tool.name.startsWith("mcp__"))
        gate = o.privacy.canUsePlugin(tool.name);
      if (!gate.allowed) {
        return [formatSafeErrorForModel(new PrivacySafeError(gate.code, gate.message)), true];
      }
    }
    // The live transcript is the only write that skips the prompt: only when the REAL target is exactly an auto-approve file.
    // Every failure (a bad path, a link pointing elsewhere) falls through to the normal approve(), so a broken check can only
    // ask one more question, never write more.
    const auto = o.autoApproveWritePaths?.();
    const path = "path" in args ? args.path : undefined;
    const bypass =
      (tool.name === "edit" || tool.name === "write") && auto?.length && typeof path === "string"
        ? (() => {
            try {
              const real = realTargetIn(o.cwd, path, o.protectedPaths, { allowedPaths: auto });
              return auto.some((p) => foldPath(real) === foldPath(exactRealPath(p)));
            } catch {
              return false;
            }
          })()
        : false;
    const planModeNow = Boolean(o.readOnlyMode?.());
    // Entering /plan mode invalidates any previously stored session scoped approvals immediately.
    if (planModeNow && scopedApprovals.size > 0) scopedApprovals.clear();
    const evalDecision = evaluateToolPolicy({
      tool,
      args: args as Record<string, unknown>,
      cwd: o.cwd,
      readOnlyMode: planModeNow,
      nonInteractive: o.nonInteractive,
      bypass,
      isolationProbe: o.isolationProbe,
      scopedApprovals: new Set(scopedApprovals.keys()),
      protectedPaths: o.protectedPaths,
      allowedWritePaths: o.allowedWritePaths?.(),
    });
    const recordAudit = (decision: "allow" | "deny", code: PolicyDecisionCode, reason: string) => {
      o.audit?.record({
        phase: "call",
        tool: tool.name,
        capability: evalDecision.capability,
        operation: evalDecision.operation,
        target: evalDecision.target,
        decision,
        code,
        reason,
        ...(evalDecision.scopeKey !== undefined ? { scopeKey: evalDecision.scopeKey } : {}),
        ...(o.nonInteractive !== undefined ? { nonInteractive: o.nonInteractive } : {}),
        ...(o.readOnlyMode?.() ? { planMode: true } : {}),
      });
    };
    if (evalDecision.decision === "deny") {
      recordAudit("deny", evalDecision.code, evalDecision.reason);
      if (evalDecision.code === "plan_mode") {
        return [
          `Error: tool "${tool.name}" is blocked in plan (read-only) mode. Tell the user when ready to exit /plan mode.`,
          true,
        ];
      }
      if (evalDecision.code === "shell_delete_guard") {
        return [
          `Error: blocked: file deletion is forbidden in xlr (${evalDecision.reason}). Ask the user to delete files manually.`,
          true,
        ];
      }
      if (evalDecision.code === "shell_device_guard") {
        return [
          `Error: blocked by policy: hardware/device/flashing access is disabled in xlr (${evalDecision.reason}). Pending separate safety review.`,
          true,
        ];
      }
      return [`Error: denied by policy: ${evalDecision.reason}`, true];
    }
    if (evalDecision.decision === "allow") {
      recordAudit("allow", evalDecision.code, evalDecision.reason);
    } else {
      let answer: Approval;
      try {
        // Ctrl+C at the prompt: the UI gets the signal to tear it down, and the wait ends with the run even if it never answers.
        answer = await orAbort(signal, o.approve(c, tool, signal), "no" as const);
      } catch (e) {
        // a UI that cancels its prompt because of Ctrl+C is not an approval failure
        return signal.aborted ? ["aborted", true] : [`Error: could not ask for approval: ${errText(e)}`, true]; // UI closed, stdin EOF...
      }
      if (signal.aborted) return ["aborted", true];
      // Fail-closed: only "yes" runs the tool, and "always" runs it too once when the tool cannot be remembered. Anything
      // else (a UI bug returning undefined, an unknown answer) denies: a dangerous tool must never run on a broken approval.
      if (answer === "always") {
        if (evalDecision.alwaysable && evalDecision.scopeKey) {
          scopedApprovals.set(evalDecision.scopeKey, {
            toolName: tool.name,
            toolRef: tool,
            fingerprint: tool.fingerprint,
          });
        }
        recordAudit("allow", "ok", evalDecision.alwaysable ? "approved (scoped always)" : "approved once");
      } else if (answer === "yes") {
        recordAudit("allow", "ok", "approved once");
      } else {
        recordAudit("deny", "user_denied", "the user declined to run this tool");
        return ["Error: denied: the user declined to run this tool", true];
      }
    }
    let allowProjectSkills = false;
    if (tool.name === "skill" && o.allowProjectSkills) {
      try {
        allowProjectSkills = Boolean(await o.allowProjectSkills());
      } catch {
        allowProjectSkills = false;
      }
    }
    emit({ type: "tool_start", call: c });
    try {
      const pending = Promise.resolve(
        tool.run(args, {
          cwd: o.cwd,
          signal,
          env: o.env,
          protectedPaths: o.protectedPaths,
          allowedReadDirs: o.allowedReadDirs?.(),
          allowedWritePaths: o.allowedWritePaths?.(),
          tasks: o.tasks,
          onSkillsChanged: o.onSkillsChanged,
          allowProjectSkills,
          runSubagent: o.runSubagent,
          ...(o.privacy !== undefined && { privacy: o.privacy }),
        }),
      );
      const out = await orAbort<unknown, typeof ABORTED>(signal, pending, ABORTED);
      if (out !== ABORTED) {
        const scrub = (s: string) => (o.privacy?.isGuarded() ? o.privacy.scrubText(s) : s);
        if (isStructuredToolResult(out)) {
          const formatted = scrub(formatToolOutputForModel(out));
          return [formatted, false, out.structured];
        }
        return [scrub(String(out ?? "")), false]; // tolerate legacy non-string results without breaking clip()
      }
      // Aborted: give the tool a moment to finish its own cleanup (e.g. killing a process tree) so the next run cannot overlap it.
      let t: Timer | undefined;
      await Promise.race([pending.catch(() => {}), new Promise((r) => (t = setTimeout(r, TEARDOWN_MS)))]);
      clearTimeout(t);
      return ["aborted", true];
    } catch (e) {
      if (signal.aborted) return ["aborted", true];
      const safe =
        isPrivacySafeError(e) ||
        o.privacy?.isGuarded() ||
        c.function.name.startsWith("mcp__") ||
        c.function.name === "mcp";
      const text = safe ? formatSafeErrorForModel(e) : `Error: ${errText(e)}`;
      const scrubbed = o.privacy?.isGuarded() ? o.privacy.scrubText(text) : text;
      return [scrubbed, true];
    }
  }

  async function loop(signal: AbortSignal) {
    const runStart = now();
    for (let turn = 0; ; turn++) {
      if (turn >= maxTurns) return error(new Error(`stopped after ${maxTurns} turns (maxTurns reached)`));
      refreshTools(); // tools may have changed since the last request (/mcp reconnect, /plugins reload)

      // Context hook: prune first, compact if still heavy. Returning a new array replaces the live history in place.
      if (o.beforeModelCall) {
        const next = await o.beforeModelCall(messages, signal);
        if (next) messages.splice(0, messages.length, ...next);
      }
      if (signal.aborted) return;

      let reply: AssistantMessage | undefined;
      let finishReason: string | null = null;
      let usage: Usage | undefined;
      // One retry per recovery kind (plan-context-resilience §3.3): an overflow can be fixed by compacting and a rejected
      // reasoning block by stripping it, but each only once — a router that keeps refusing must fail the turn, never loop.
      let overflowRetried = false;
      let reasoningRetried = false;
      let retrying = false;
      for (;;) {
        reply = undefined;
        finishReason = null;
        usage = undefined;
        const sys = typeof o.system === "function" ? o.system() : o.system;
        const sent: Message[] = sys ? [{ role: "system", content: sys }, ...messages] : [...messages];
        // The meter rides on a shallow copy of the last message only, right before the request: `messages` (and therefore
        // session.jsonl and transcript.json) never sees it, and every earlier element stays the stored object.
        if (o.formatContextMeter) {
          try {
            const meter = o.formatContextMeter(messages, { turn: turn + 1, maxTurns, elapsedMs: now() - runStart });
            const last = sent.at(-1);
            if (typeof meter === "string" && meter.trim() && last && (last.role === "user" || last.role === "tool")) {
              sent[sent.length - 1] = { ...last, content: `${last.content}\n\n${meter}` };
            }
          } catch {}
        }
        if (o.privacy) {
          const gate = o.privacy.checkBeforeSend(o.getDestination?.(), { purpose: retrying ? "retry" : "turn" });
          if (!gate.allowed) throw new PrivacySafeError(gate.code, gate.message);
        }
        try {
          for await (const ev of o.provider(sent, schemas, signal)) {
            if (ev.type === "text") emit(ev);
            else if (ev.type === "reasoning") {
              if (ev.delta) emit(ev);
            } else ({ message: reply, finishReason, usage } = ev);
          }
          break; // the stream ended normally
        } catch (e) {
          if (signal.aborted || !o.onModelError) throw e;
          const next = await o.onModelError(e, messages, signal, { overflowRetried, reasoningRetried });
          if (signal.aborted) return; // aborted while the hook ran: nothing is retried and nothing partial is kept
          if (next.action !== "retry") throw e;
          if (next.kind === "overflow" ? overflowRetried : reasoningRetried) throw e; // already recovered once
          if (next.kind === "overflow") overflowRetried = true;
          else reasoningRetried = true;
          retrying = true;
          messages.splice(0, messages.length, ...next.messages);
        }
      }
      if (signal.aborted) return; // nothing partial is kept
      if (!reply) throw new Error("provider ended without a reply");

      const calls = reply.tool_calls ?? [];
      const cutOff = finishReason === "length" || finishReason === "content_filter";
      if (cutOff)
        error(new Error(`reply ended early: finish_reason "${finishReason}" (length limit or content filter)`));
      const blank = !reply.content?.trim(); // whitespace-only text counts as no text
      const empty = blank && !calls.length;
      if (empty && !cutOff) error(new Error("empty reply from the model"));
      if (!empty) {
        const message = blank ? { ...reply, content: null } : reply;
        flushUser(); // the model answered: the user turn it answered is now part of the settled history
        messages.push(message); // never store an empty assistant message
        notify(message, usage);
      }
      if (usage) {
        let context: ContextStatus | undefined;
        try {
          context = o.onUsage?.(usage, messages.length);
        } catch {}
        emit({ type: "usage", usage, ...(context && { context }) });
      }

      // Exactly one result per call, in order, before anything else is appended.
      for (const [callIdx, c] of calls.entries()) {
        let result = "";
        let structured: unknown;
        let isError = true;
        let wasSkipped = false;
        // A cut-off reply may carry truncated or filtered arguments, so no call in its batch is ever executed or
        // approved: even syntactically valid JSON can have real side effects the model never finished asking for.
        // Each call still gets an explicit error result so the 1 call = 1 result invariant holds.
        if (signal.aborted) result = "aborted";
        else if (cutOff)
          result = `Error: tool call "${c.function.name}" was not executed because the reply ended early (finish_reason "${finishReason}"); arguments may be truncated JSON — re-issue with complete arguments.`;
        else if (steers.length) {
          result = SKIPPED;
          wasSkipped = true;
        } else [result, isError, structured] = await execute(c, signal);
        // A result over the clip limit is written out in full first, so the model can read the whole thing instead of a marker.
        let spillPath: string | undefined;
        if (result.length > MAX_RESULT && o.spillOutput && !(o.privacy && !o.privacy.canPersist("spill"))) {
          try {
            spillPath = await o.spillOutput(c.function.name, callIdx, turn, result);
          } catch {
            spillPath = undefined; // best-effort: a failed spill never breaks the tool call
          }
        }
        const content = clip(result, MAX_RESULT, spillPath) || "(no output)";
        const message: Message = { role: "tool", tool_call_id: c.id, content };
        messages.push(message);
        if (wasSkipped) skippedForUser.push(message);
        emit({
          type: "tool_end",
          call: c,
          result: content,
          error: isError,
          ...(structured !== undefined && { structured }),
        });
        notify(message);
      }
      if (signal.aborted) return;
      // Never send another model request after a content-filter cutoff, even with queued steers/follow-ups: the
      // filtered turn is settled above (history stays valid), but re-entering risks a retry loop on unsafe output.
      if (finishReason === "content_filter") return;

      if (steers.length) {
        for (const q of steers.splice(0)) addUser(q, "steer"); // all queued steers at once, in order (they merge into one turn)
      } else if (!calls.length) {
        const next = followUps.shift(); // only when the agent would stop, one at a time
        if (next === undefined) return;
        addUser(next, "follow_up");
      }
    }
  }

  return {
    messages,
    emit, // context actions from index.ts travel through the one UI event path
    replaceMessages(next: readonly Message[]) {
      if (running) throw new Error("agent is busy: cannot modify history while running");
      messages.splice(0, messages.length, ...next);
    },
    clearApprovals() {
      scopedApprovals.clear();
    },
    async prompt(text: string) {
      if (running) throw new Error("agent is busy: a run is already in progress");
      const ctl = (running = new AbortController());
      try {
        addUser(text, "prompt");
        await loop(ctl.signal);
      } catch (e) {
        backfill();
        if (!ctl.signal.aborted) error(e); // a user abort is not an error
      } finally {
        // The model never answered this turn: it was never persisted either, and a failed run leaves no trace of it.
        const unanswered = pendingUserText;
        pendingUserText = undefined;
        await pendingWrites; // the session file is complete before the UI is told the run ended
        // Whatever the run ends on, user text the model never answered is retracted (a cancelled prompt, a steer or
        // follow-up whose call failed): a retry is not sent twice and no run ends on a user turn. This holds after a
        // compaction too, when the history is shorter than the prompt's append index (see `retractUser`). The `user`
        // events were already emitted, so the UI still shows it.
        if (unanswered !== undefined && retractUser(unanswered)) {
          // A retracted steer must not stay cited by the results it caused: "user sent a new message" now points at nothing.
          for (const m of skippedForUser) {
            const at = messages.indexOf(m);
            if (at >= 0) messages[at] = { ...m, content: SKIPPED_CANCELLED };
          }
        }
        skippedForUser = [];
        steers.length = followUps.length = 0;
        running = undefined;
        emit({ type: "end" });
      }
    },
    steer(text: string) {
      if (running) steers.push(sanitizeUserText(text));
    },
    followUp(text: string) {
      if (running) followUps.push(sanitizeUserText(text));
    },
    abort() {
      running?.abort(); // the run's finally drops the queued steers and follow-ups
    },
  };
}
