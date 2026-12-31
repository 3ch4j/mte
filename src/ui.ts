// Helpers for the REPL (input routing, formatting). See docs/architecture.md §7/§7c.
// The legacy line-mode formatters here return PLAIN text; the §7c formatters (header, user card, tool rows, approval
// details) take a `color` flag and only add trusted palette escapes after clean().
// All of it is pure except where a write/edit path is shown (writeTarget, used by the heads, formatAsk and both approval
// formatters): it asks the file system where the write would really land (realTargetIn, which follows links), because that is
// what the user is agreeing to.
import { realpathSync } from "node:fs";
import { relative } from "node:path";
import type { Approval } from "./agent.ts";
import { effortOptionsFor, effortWarningFor, type ModelInfo, nativeMappedEffortLabel } from "./model-info.ts";
import { type Message, sanitizeUrlForError, type ToolCall } from "./provider.ts";
import {
  DEFAULT_PROTOCOL,
  effectiveScheme,
  hostOf,
  maskApiKey,
  PROVIDER_PRESETS,
  type Protocol,
  type ProviderProfile,
  type ProvidersStore,
  protocolOf,
  shownName,
} from "./providers.ts";
import { EFFORTS, isEffort } from "./reasoning.ts";
import type { TreeNode } from "./session.ts";
import * as theme from "./theme.ts";
import { cutAt, realTargetIn } from "./tools/guard.ts";

const W = 160; // max width of one displayed line
export type RouteCommandName =
  | "exit"
  | "help"
  | "status"
  | "diff"
  | "export"
  | "model"
  | "thinking"
  | "reasoning"
  | "resume"
  | "context"
  | "tree"
  | "clear"
  | "undo"
  | "compact"
  | "remember"
  | "memory"
  | "providers"
  | "tasks"
  | "plan"
  | "skills"
  | "skill"
  | "mcp"
  | "plugins";
type Input =
  | { kind: "prompt"; text: string }
  | { kind: "steer"; text: string }
  | { kind: "followUp"; text: string }
  | { kind: "command"; name: RouteCommandName; args: string };

const short = (s: string, n: number) => (s.length > n ? s.slice(0, cutAt(s, n - 1)) + "…" : s);

export function parseApproval(s: string): Approval | null {
  const a = s.trim().toLowerCase();
  if (a === "y" || a === "yes") return "yes";
  if (a === "n" || a === "no" || a === "") return "no"; // an empty answer must never run a tool
  if (a === "a" || a === "always") return "always";
  return null;
}

// A command is the WHOLE line and nothing else: `/exit`, `/clear`, `/undo` (no argument at all), `/model`/`/thinking`/`/resume`/
// `/context` (no token or exactly one whitespace-free token), `/context cap [token]`, `/compact [focus…]`, `/remember [note…]`,
// `/memory [list | read <topic> | search <query…> | recall <query…> | delete <topic> <match…>]`, and the `/providers` forms
// below. Anything else that starts with a slash ("/tmp is full", "/memory is broken", "/memory read a b",
// "/memory delete decisions") is text for the model: a sentence must never change memory or undo a turn.
const PROVIDERS_ARGS = /^(?:list|presets|show(?: \S+)?|use(?: \S+)?|add(?: \S+)?|edit(?: \S+)?|remove(?: \S+)?)$/;

export function routeInput(line: string, running: boolean): Input | null {
  const t = line.trim();
  if (!t) return null;
  if (t === "/exit" || t === "/clear" || t === "/undo" || t === "/help" || t === "/status") {
    return { kind: "command", name: t.slice(1) as "exit" | "clear" | "undo" | "help" | "status", args: "" };
  }
  if (t === "/diff" || t === "/diff --stat" || t === "/diff staged") {
    return { kind: "command", name: "diff", args: t === "/diff" ? "" : t.slice("/diff ".length) };
  }
  // `/context cap <token>`: the one two-token command (the session's anti-context-rot cap, plan-context-resilience §3.4).
  const cap = t.match(/^\/context cap(?:\s+(\S+))?$/);
  if (cap) return { kind: "command", name: "context", args: `cap${cap[1] ? ` ${cap[1]}` : ""}` };
  // Exactly one token: `/thinking about it` is a sentence for the model, not a command.
  const cmd = t.match(/^\/(model|thinking|reasoning|resume|context|tree|export)(?:\s+(\S+))?$/);
  if (cmd)
    return {
      kind: "command",
      name: cmd[1] as "model" | "thinking" | "reasoning" | "resume" | "context" | "tree" | "export",
      args: cmd[2] ?? "",
    };
  // /providers: a bare command, or one of its fixed subcommands. `rm` is the alias of `remove` (also alone); the name is the argument.
  // The alias is rewritten by the SAME single-space rule `remove` obeys (PROVIDERS_ARGS), never a looser `\s+`: `/providers rm\nalpha`
  // or `rm\talpha` must stay text exactly like `/providers remove\nalpha`, or the alias would be a second, laxer command grammar.
  if (t === "/providers") return { kind: "command", name: "providers", args: "" };
  if (t.startsWith("/providers ")) {
    const rest = t.slice("/providers ".length).trim();
    const args = rest === "rm" ? "remove" : rest.startsWith("rm ") ? `remove${rest.slice(2)}` : rest;
    if (PROVIDERS_ARGS.test(args)) return { kind: "command", name: "providers", args };
  }
  const compact = t.match(/^\/compact(?:\s+(.+))?$/);
  if (compact) return { kind: "command", name: "compact", args: (compact[1] ?? "").trim() };
  // Step 6a: /tasks [clear] and /plan [on|off]. A bad /plan argument is still a command so the handler prints usage.
  if (t === "/tasks" || t === "/tasks clear")
    return { kind: "command", name: "tasks", args: t === "/tasks" ? "" : "clear" };
  const plan = t.match(/^\/plan(?:\s+(\S+))?$/);
  if (plan) return { kind: "command", name: "plan", args: plan[1] ?? "" };
  // Step 6b: /skills [list | reload | read <name>] and /skill <name> [args].
  if (t === "/skills" || t === "/skills list" || t === "/skills reload") {
    return { kind: "command", name: "skills", args: t === "/skills" ? "" : t.slice("/skills ".length) };
  }
  const skillsRead = t.match(/^\/skills read (\S+)$/);
  if (skillsRead) return { kind: "command", name: "skills", args: `read ${skillsRead[1]}` };
  const skillCmd = t.match(/^\/skill(?:\s+([\s\S]+))?$/);
  if (skillCmd) return { kind: "command", name: "skill", args: (skillCmd[1] ?? "").trim() };
  // Literal spaces and exact arity: extra words or whitespace must never trigger a server action.
  const mcp = t.match(
    /^\/mcp(?: (list|reload|(?:status|stop|reconnect|doctor)(?: \S+)?|(?:inspect|start|enable|disable) \S+))?$/,
  );
  if (mcp) return { kind: "command", name: "mcp", args: mcp[1] ?? "" };
  if (t === "/plugins" || t === "/plugins list")
    return { kind: "command", name: "plugins", args: t === "/plugins" ? "" : "list" };
  if (t === "/plugins reload") return { kind: "command", name: "plugins", args: "reload" };
  const remember = t.match(/^\/remember(?:\s+(.+))?$/);
  if (remember) return { kind: "command", name: "remember", args: (remember[1] ?? "").trim() };
  if (t === "/memory" || t === "/memory list")
    return { kind: "command", name: "memory", args: t === "/memory" ? "" : "list" };
  const memRead = t.match(/^\/memory read (\S+)$/);
  if (memRead) return { kind: "command", name: "memory", args: `read ${memRead[1]}` };
  // The query forms take the rest of the line; a bare `/memory search` stays text, exactly like the old `/memory read`.
  const memSearch = t.match(/^\/memory search (.+)$/s);
  if (memSearch) return { kind: "command", name: "memory", args: `search ${memSearch[1]!.trim()}` };
  const memRecall = t.match(/^\/memory recall (.+)$/s);
  if (memRecall) return { kind: "command", name: "memory", args: `recall ${memRecall[1]!.trim()}` };
  // delete needs BOTH a topic token and a match: `/memory delete decisions` alone is prose, not a command.
  const memDelete = t.match(/^\/memory delete (\S+) (.+)$/s);
  if (memDelete) return { kind: "command", name: "memory", args: `delete ${memDelete[1]} ${memDelete[2]!.trim()}` };
  if (!running) return { kind: "prompt", text: t };
  if (t.startsWith(">>")) {
    const text = t.slice(2).trim();
    return text ? { kind: "followUp", text } : null;
  }
  return { kind: "steer", text: t };
}

// A pasted block is one message: its lines are joined, and a block of several lines is never a command (only the whole
// line is, see routeInput), so a paste that happens to start with /exit is sent to the model.
export function routeBlock(lines: string[], running: boolean): Input | null {
  const text = lines.join("\n");
  const m = routeInput(text, running);
  return lines.length === 1 || m?.kind !== "command" ? m : { kind: running ? "steer" : "prompt", text: text.trim() };
}

// The /thinking confirmation: what the next request will send, and the levels xlr knows. Two plain lines, so the
// caller's one print call and its tests see the same text (the level allowlist is ui's only dependency on reasoning.ts).
// Under `deepseek`, `default` drops only the level field: outboundMessages still inserts the reasoning_content placeholder
// on tool-call turns (every level but `none`), so the label must not claim nothing is sent (same wording as the 400 hint).
export function formatThinking(
  format: string,
  effort: string,
  opts?: { model?: ModelInfo; protocol?: Protocol },
): string {
  const unset =
    format === "deepseek"
      ? "default (no level field; reasoning_content placeholder still sent on tool-call turns — /thinking none to stop it)"
      : "default (no field sent)";
  const level = effort === "default" ? unset : effort;
  if (!opts?.model) {
    return `thinking: ${format} · ${level}\nlevels: ${EFFORTS.join("|")} (the route may accept fewer)`;
  }
  const proto = opts.protocol ?? DEFAULT_PROTOCOL;
  const caps = effortOptionsFor(opts.model, proto);
  const warn = isEffort(effort) ? effortWarningFor(effort, opts.model) : undefined;
  const first = `thinking: ${format} · ${level}${caps.thinkingDisabled ? " (model does not advertise thinking)" : ""}`;
  let second: string;
  if (caps.thinkingDisabled) {
    second = "levels: default (reset only; model does not advertise thinking)";
  } else if (caps.restricted) {
    const parts = caps.advertised.map((lv) => {
      if (caps.unavailable.includes(lv)) {
        const mapped = nativeMappedEffortLabel(proto, lv);
        return `${lv} (not available with this protocol${mapped ? `: ${mapped}` : ""})`;
      }
      return lv;
    });
    parts.push("default");
    second = `levels: ${parts.join("|")}`;
  } else if (opts.model.thinking === true) {
    second = `levels: ${EFFORTS.join("|")} (thinking supported; effort list unknown — protocol guidance)`;
  } else {
    second = `levels: ${EFFORTS.join("|")} (support unknown; protocol guidance — the route may accept fewer)`;
  }
  return warn ? `${first}\n⚠ ${warn}\n${second}` : `${first}\n${second}`;
}

export function formatTreeLine(node: TreeNode): string {
  return `${node.prefix}${node.isHead ? "● " : node.isActive ? "• " : "○ "}${node.id.slice(0, 8)} ${clean(node.label)}${node.isHead ? " (current)" : ""}`;
}

export type StatusInfo = {
  provider?: string;
  protocol: string;
  model: string;
  thinking: string;
  showReasoning: boolean;
  contextUsed: string;
  contextLimit: string;
  contextPercent: number;
  contextSource: string;
  compactLimit: string;
  softCap?: string;
  cacheHitRate?: number;
  sessionId?: string;
  messageCount: number;
  promptTokens: string;
  completionTokens: string;
  cachedTokens: string;
  usageCalls: number;
  planMode: boolean;
  tasksDone: number;
  tasksTotal: number;
  skillsCount: number;
  pluginsCount: number;
  mcpCount: number;
};

export function formatHelp(): string {
  return [
    "Commands:",
    "  Session:",
    "    /help                              Show this command list",
    "    /status                            Show session, provider, context, and capability status",
    "    /resume [id]                       List/pick or resume a saved session",
    "    /tree [id]                         Browse or switch session branches",
    "    /export [path]                     Export the conversation to a Markdown file",
    "    /undo                              Undo last turn (chat + git snapshot)",
    "    /clear                             Start a fresh session",
    "    /exit                              Quit xlr",
    "  Model & Provider:",
    "    /model [name]                      Pick or switch the active model",
    "    /providers [subcommand]            Manage named provider profiles",
    "    /thinking [level]                  Set reasoning effort level",
    "    /reasoning [on|off|show|hide]      Toggle live reasoning display",
    "  Context & Memory:",
    "    /context [limit|auto|cap <n|off>]  Inspect or override context window & soft cap",
    "    /compact [focus]                   Manually compact conversation history",
    "    /remember [global:] [topic:] <note>  Save a durable memory note",
    "    /memory [list|read|search|recall|delete …]  Browse or edit memory notes",
    "  Tools & Capabilities:",
    "    /tasks [clear]                     View or clear the active task list",
    "    /plan [on|off]                     Toggle fail-closed read-only plan mode",
    "    /skills [list|reload|read <name>]  List, reload, or inspect skills",
    "    /skill <name> [args]               Expand and run a skill (or /<skill-name>)",
    "    /plugins [list|reload]             List or reload local plugin tools",
    "    /mcp [list|reload]                 List MCP servers or reload configuration",
    "    /mcp status|doctor [server]        Show status or run offline diagnostics",
    "    /mcp inspect <server>              Inspect a server without starting it",
    "    /mcp start <server>                Start an MCP server",
    "    /mcp stop|reconnect [server]       Stop or reconnect one server or all active servers",
    "    /mcp enable|disable <server>       Enable or disable an MCP server",
    "  Workspace:",
    "    /diff [--stat|staged]              Show working tree or staged git diff",
    "",
    "Input & keys:",
    "  >> <message>   Queue a follow-up prompt while a turn is running (plain text steers mid-turn)",
    "  Ctrl+C         Cancel running turn/command (idle: exit)",
    "  Ctrl+D         Exit when prompt is empty",
    "  Ctrl+T         Cycle reasoning effort",
    "  Alt+Enter      Insert a newline",
  ].join("\n");
}

export function formatStatus(info: StatusInfo): string {
  const providerLine = info.provider
    ? `provider: ${clean(info.provider)} (${clean(info.protocol)})`
    : `provider: env (${clean(info.protocol)})`;
  const modelLine = `model:    ${clean(info.model || "(none)")}`;
  const thinkingLine = `thinking: ${clean(info.thinking)} · reasoning ${info.showReasoning ? "shown" : "hidden"}`;
  const cachePart = info.cacheHitRate !== undefined ? ` · cache hit ${Math.round(info.cacheHitRate * 100)}%` : "";
  const capPart = info.softCap ? ` · cap ${info.softCap}` : "";
  const contextLine = `context:  ${info.contextUsed}/${info.contextLimit} (${info.contextPercent}%) · source ${info.contextSource} · compact at ${info.compactLimit}${capPart}${cachePart}`;
  const sessionPart = info.sessionId ? info.sessionId.slice(0, 8) : "(none)";
  const usagePart =
    info.usageCalls > 0
      ? ` · tokens ${info.promptTokens} in / ${info.completionTokens} out (${info.cachedTokens} cached, ${info.usageCalls} call${info.usageCalls === 1 ? "" : "s"})`
      : "";
  const sessionLine = `session:  ${sessionPart} · ${info.messageCount} messages${usagePart}`;
  const modeLine = `mode:     ${info.planMode ? "plan (read-only)" : "normal"} · tasks ${info.tasksDone}/${info.tasksTotal} · skills ${info.skillsCount} · plugins ${info.pluginsCount} · mcp ${info.mcpCount}`;
  return [providerLine, modelLine, thinkingLine, contextLine, sessionLine, modeLine].join("\n");
}

export const SLASH_COMMANDS = [
  "/clear",
  "/compact",
  "/context",
  "/diff",
  "/exit",
  "/export",
  "/help",
  "/mcp",
  "/memory",
  "/model",
  "/plan",
  "/plugins",
  "/providers",
  "/reasoning",
  "/remember",
  "/resume",
  "/skill",
  "/skills",
  "/status",
  "/tasks",
  "/thinking",
  "/tree",
  "/undo",
] as const;

export const ARG_COMMANDS = new Set<string>([
  "/model",
  "/providers",
  "/thinking",
  "/reasoning",
  "/context",
  "/compact",
  "/plan",
  "/skills",
  "/skill",
  "/plugins",
  "/mcp",
  "/remember",
  "/memory",
  "/resume",
  "/tree",
  "/diff",
  "/export",
]);

export function completeSlashCommand(
  text: string,
  cursor: number,
  extraCommands: readonly string[] = [],
): { text: string; cursor: number } | undefined {
  if (!text.startsWith("/") || text.includes("\n") || cursor !== text.length || /\s/.test(text)) return undefined;
  const set = new Set<string>(SLASH_COMMANDS);
  for (const raw of extraCommands) {
    const cmd = raw.startsWith("/") ? raw : `/${raw}`;
    if (cmd.length > 1 && !/\s/.test(cmd)) set.add(cmd);
  }
  const matches = [...set].sort().filter((cmd) => cmd.startsWith(text));
  if (matches.length === 0) return undefined;
  if (matches.length === 1) {
    const cmd = matches[0]!;
    const next = ARG_COMMANDS.has(cmd) ? `${cmd} ` : cmd;
    return { text: next, cursor: next.length };
  }
  let lcp = matches[0]!;
  for (let i = 1; i < matches.length; i++) {
    const cur = matches[i]!;
    let j = 0;
    while (j < lcp.length && j < cur.length && lcp[j] === cur[j]) j++;
    lcp = lcp.slice(0, j);
  }
  return { text: lcp, cursor: lcp.length };
}

function mdFence(text: string): string {
  let max = 2;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > max) max = m[0].length;
  }
  return "`".repeat(max + 1);
}

export function formatSessionMarkdown(
  messages: readonly Message[],
  meta: { sessionId?: string; model?: string; cwd?: string; exportedAt?: string } = {},
): string {
  const lines: string[] = ["# xlr Session", ""];
  const info: string[] = [];
  if (meta.sessionId) info.push(`- Session: \`${meta.sessionId}\``);
  if (meta.model) info.push(`- Model: \`${meta.model}\``);
  if (meta.cwd) info.push(`- Directory: \`${meta.cwd}\``);
  if (meta.exportedAt) info.push(`- Exported: ${meta.exportedAt}`);
  if (info.length) lines.push(...info, "");
  for (const msg of messages) {
    if (msg.role === "user") {
      lines.push("## User", "", msg.content, "");
    } else if (msg.role === "assistant") {
      lines.push("## Assistant", "");
      if (msg.content) lines.push(msg.content, "");
      if (msg.tool_calls?.length) {
        for (const tc of msg.tool_calls) {
          const fence = mdFence(tc.function.arguments);
          lines.push(`### Tool call: \`${tc.function.name}\``, "", `${fence}json`, tc.function.arguments, fence, "");
        }
      }
    } else if (msg.role === "tool") {
      const fence = mdFence(msg.content);
      lines.push("### Tool result", "", `${fence}text`, msg.content, fence, "");
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}

const KEY_ARG: Record<string, string> = {
  shell: "command",
  read: "path",
  write: "path",
  edit: "path",
  search: "pattern",
  glob: "pattern",
  web: "url",
  memory: "action",
  task: "action",
  skill: "name",
  subagent: "profile",
};
// Tools that change a file: their path is shown as the real target, and their approval lists the change rows (changeRows).
const PATH_TOOLS = new Set(["write", "edit"]);

const argsOf = (call: ToolCall): any => {
  try {
    return JSON.parse(call.function.arguments);
  } catch {
    return undefined; // the model sent broken JSON: the agent reports it, the UI must not throw
  }
};

// Model and tool output reaches the terminal: a raw ESC or CR in it can rewrite what the user is asked to approve
// (`rm -rf ~ #<ESC>[2K<CR>bun test`), and invisible characters can hide or reorder it. Everything printed that came from
// the model or a tool goes through this. The rule is by Unicode property, not a list: every control (Cc), format (Cf),
// line/paragraph separator (Zl/Zp) and default-ignorable character is shown as a visible escape (`\x1b`, `\u{202e}`), CR as ␍,
// plus U+2800 (braille blank, drawn as nothing but not default-ignorable). Kept as they are: tab, newline, ZWJ/ZWNJ
// (U+200D/U+200C), which join letters and emoji, and VS16 (U+FE0F), which only selects emoji presentation (❤); none of
// them can reorder or hide text. The other variation selectors (U+FE00-FE0E, U+E0100-E01EF) are escaped. Ordinary
// unicode (🚀 日本) is untouched.
const BS = String.fromCharCode(92);
export const clean = (s: string) =>
  s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u{2800}]/gu, (c) => {
    const n = c.codePointAt(0)!;
    if (n === 9 || n === 10 || n === 0x200c || n === 0x200d || n === 0xfe0f) return c;
    if (n === 13) return "␍";
    return n < 0x100 ? `${BS}x${n.toString(16).padStart(2, "0")}` : `${BS}u{${n.toString(16)}}`;
  });

// clean THEN cut to the display width: escaping makes text longer, so the width has to be bounded after it. Only a raw prefix
// is cleaned: clean never shortens text, so n + 2 raw characters already give more than n output characters (enough for `short`
// to cut in the same place), and a huge line costs no more than a short one.
const shorten = (s: string, n: number) => short(clean(s.length > n + 2 ? s.slice(0, cutAt(s, n + 2)) : s), n);
const shortLine = (s: string) => shorten(s, W);

// Does this text already start with a newline, under any SGR the caller wrapped it in? The one blank row a block or a paragraph
// owes is then already in the text, so the writer must not add a second (index.ts line mode, term.ts's block gate).
export const startsWithNl = (s: string) => /^(?:\x1b\[[0-9;:?]*[@-~])*\n/.test(s);

// One line: clean, collapse whitespace, cut to W. Only a head of the argument is processed, because a huge command or path must
// cost no more than a short one. Collapsing can shrink the head, so it is widened until it is long enough on its own (more than
// W characters, so `short` cuts at the same place as on the whole text) or the whole argument has been used: same result as
// processing everything.
// `cwd` is the agent's own working directory (index.ts passes it). The default is the process cwd, which xlr never
// changes, so a caller that omits it still shows the real target instead of the path the model typed.
// The one argument a head shows: the key argument for the five tools; write and edit show the real target, not the string
// the model typed (`innocent/x` where `innocent` links to `.git/hooks` is a hook write); anything else shows its raw arguments.
function argText(call: ToolCall, cwd: string): string {
  const v = argsOf(call)?.[KEY_ARG[call.function.name] ?? ""];
  if (typeof v !== "string") return call.function.arguments;
  return PATH_TOOLS.has(call.function.name) ? writeTarget(v, cwd) : v;
}
function oneLine(label: string, text: string): string {
  for (let n = W + 2; ; n *= 4) {
    const head = text.length > n ? text.slice(0, cutAt(text, n)) : text;
    const line = clean(`${label}${head}`).replace(/\s+/g, " ").trim();
    if (head === text || line.length > W) return short(line, W);
  }
}
// Old line-mode marker (§7 retired it for the block head); kept because the tool tests pin its shape.
export function formatToolStart(call: ToolCall, cwd = process.cwd()): string {
  return oneLine(`● ${call.function.name} `, argText(call, cwd));
}
// §7c block head: `$ command`, `read path`, `write real-target`, `edit real-target`, `search pattern`, `web <url>`,
// `web search "query"` (a query-only web call must not read like the local search tool), else `name arguments`.
export function formatToolHead(call: ToolCall, cwd = process.cwd()): string {
  const name = call.function.name;
  if (name === "web") {
    const a = argsOf(call);
    if (typeof a?.query === "string" && a?.url == null) return oneLine("web search ", JSON.stringify(a.query));
  }
  const label = name === "shell" ? "$ " : `${name} `;
  return oneLine(label, argText(call, cwd));
}

// First 3 lines and the LAST one (clip() keeps the tail because the exit code / failure is there), with the hidden count between.
// An error starts with ✗ instead of └ so it differs even without colour (NO_COLOR, pipes, CI).
export function formatToolEnd(result: string, error: boolean): string {
  const lines = result.trimEnd().split(/\r?\n/);
  const hidden = lines.length - 4;
  // only the lines that are shown get cleaned (the result may be 30 KB); one hidden line costs as much room as its own marker,
  // so the marker appears from two hidden lines on
  const shown =
    hidden >= 2
      ? [...lines.slice(0, 3).map(shortLine), `… (+${hidden} hidden lines)`, shortLine(lines.at(-1)!)]
      : lines.map(shortLine);
  // No block indent here: Term.block (and the line-mode block writer) adds the 2 columns to every row. Continuation lines
  // sit two columns in from the └/✗ so a multi-line result reads as one block.
  return `${error ? "✗" : "└"} ${shown.join("\n  ")}`;
}

// A command is shown whole, wrapped to W columns (cutting it would hide a tail the model chose), up to MAX_CMD_LINES lines;
// past that a marker says how many source lines are not shown (a partly shown one counts as hidden). Only a prefix is cleaned
// and wrapped: whenever s is longer than it, the prefix alone fills more than MAX_CMD_LINES lines, so the marker always fires
// and the rest of s is only scanned for newlines. A line is cut where cutAt allows, so never inside a surrogate pair.
const MAX_CMD_LINES = 20;
const CMD_PREFIX = MAX_CMD_LINES * (W + 1) + 40;
function wrap(s: string): string {
  // A trailing newline ENDS the last line, it does not start an empty one: counting that empty line hid a real line at
  // the cap (a 20-line command ending in \n reported "+1 hidden line" and showed 20 of 20).
  const end = s.endsWith("\n") ? s.length - 1 : s.length;
  const cut = end > CMD_PREFIX ? cutAt(s, CMD_PREFIX) : end;
  const src = clean(s.slice(0, cut)).split("\n");
  let total = src.length; // source lines of the whole text: the prefix may end mid-line, and its remainder only adds newlines
  for (let i = s.indexOf("\n", cut); i >= 0 && i < end; i = s.indexOf("\n", i + 1)) total++;
  const out: string[] = [];
  for (let i = 0; i < src.length; i++) {
    let line = src[i]!;
    do {
      if (out.length >= MAX_CMD_LINES)
        return `${out.join("\n")}\n… (+${total - i} hidden lines: command too long, deny if unsure)`;
      if (line.length <= W) {
        out.push(line);
        break;
      }
      const sp = line.lastIndexOf(" ", W);
      if (sp > 0) {
        out.push(line.slice(0, sp));
        line = line.slice(sp + 1);
      } else {
        const n = cutAt(line, W);
        out.push(line.slice(0, n));
        line = line.slice(n);
      }
    } while (line);
  }
  return out.join("\n");
}

// Where a write really lands, relative to the real cwd. Neither the path the model sent nor its lexical resolution is what the
// user must judge: a long prefix before `/../../.git/hooks/x` would be cut, and a link `innocent -> .git/hooks` makes
// `innocent/x` land in `.git/hooks/x`. realTargetIn is the safety check the tool itself runs, so display and check agree.
// Outside the cwd the tool refuses, so the raw path is shown with a note.
function writeTarget(p: string, cwd: string): string {
  try {
    return relative(realpathSync.native(cwd), realTargetIn(cwd, p)) || ".";
  } catch {
    return `${p}\n(outside the working directory or invalid: the tool will refuse)`;
  }
}

// The first `max` lines of a text and how many lines it has in all (a trailing newline does not start a line), found by
// scanning for newlines: nothing is split or cleaned beyond what is shown.
function firstLines(text: string, max: number) {
  const head: string[] = [];
  let total = 0;
  let from = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
    if (head.length < max) head.push(text.slice(from, i));
    total++;
    from = i + 1;
  }
  if (from < text.length || total === 0) {
    // a last line without a newline, or the only line
    total++;
    if (head.length < max) head.push(text.slice(from));
  }
  return { head, total };
}

// The `-`/`+` rows of one side of a change: the first `max` of its lines (shown without a trailing \r), then how many were left out.
function lineRows(head: string[], total: number, sign: "-" | "+", max: number): string[] {
  const rows = head.slice(0, max).map((l) => `${sign} ${shortLine(l.replace(/\r$/, ""))}`);
  if (total > max) rows.push(`(${sign}${total - max} more lines)`);
  return rows;
}

// One whole side of a change. A value that is not a string is refused by the tool (str()), so it gets its own marker rather
// than passing for empty text; with `empty`, an empty side says what the tool will do instead (edit: refuse, or delete).
const NOT_STRING = "(not a string: the tool will refuse)";
function sideRows(v: unknown, sign: "-" | "+", max: number, empty?: string): string[] {
  if (typeof v !== "string") return [`${sign} ${NOT_STRING}`];
  if (!v && empty) return [`${sign} ${empty}`];
  const { head, total } = firstLines(v, max);
  return lineRows(head, total, sign, max);
}

// Lines as firstLines counts them: a trailing newline ends the last line, it does not start an empty one.
const splitLines = (t: string) => {
  const l = t.split("\n");
  if (l.length > 1 && l.at(-1) === "") l.pop();
  return l;
};
const same = (n: number, where: string) => `(${n} same line${n === 1 ? "" : "s"} ${where})`;

// edit's rows. Models pad old_string and new_string with the same context lines, so the lines both sides share at the top and
// bottom are left out (counted in a `same lines` row) before 3 lines a side are picked: the rows show what really changes.
// Lines compare raw (a CRLF line differs from its LF twin). When nothing is left after trimming (only a final newline
// differs), or a side is empty or not a string, both sides are shown whole.
function editRows(a: any): string[] {
  const o = a.old_string;
  const n = a.new_string;
  const whole = () => [
    ...sideRows(o, "-", 3, "(empty: the tool will refuse)"),
    ...sideRows(n, "+", 3, "(deletes the matched text)"),
  ];
  if (typeof o !== "string" || typeof n !== "string" || !o || !n) return whole();
  const ol = splitLines(o);
  const nl = splitLines(n);
  let top = 0;
  while (top < ol.length && top < nl.length && ol[top] === nl[top]) top++;
  let end = 0;
  while (end < ol.length - top && end < nl.length - top && ol[ol.length - 1 - end] === nl[nl.length - 1 - end]) end++;
  const om = ol.slice(top, ol.length - end);
  const nm = nl.slice(top, nl.length - end);
  if (!om.length && !nm.length) return whole();
  return [
    ...(top ? [same(top, "above")] : []),
    ...(om.length ? lineRows(om, om.length, "-", 3) : ["- (no lines removed)"]),
    ...(nm.length ? lineRows(nm, nm.length, "+", 3) : ["+ (no lines added)"]),
    ...(end ? [same(end, "below")] : []),
  ];
}

// The rows under a PATH_TOOLS approval head: write's first 5 `+` lines; edit's changed lines (editRows).
const changeRows = (name: string, a: any): string[] => (name === "write" ? sideRows(a.content, "+", 5) : editRows(a));

// Rows for a tool block (§7c): every source line wrapped to `width` display columns, with no indent (the block writer adds the
// 2-column indent). A trailing newline ends the last row; it does not start an empty one.
const BLOCK_SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function blockRows(text: string, width: number): string[] {
  const w = Math.max(1, width);
  const lines = text.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  const rows: string[] = [];
  for (const line of lines) {
    let row: string[] = [];
    let rowWidths: number[] = [];
    let used = 0;
    let lastSpace = -1;
    for (const g of BLOCK_SEG.segment(line)) {
      const s = g.segment === "\t" ? " " : g.segment; // a raw tab jumps to the next tab stop past the row; clean() keeps it
      const gw = Bun.stringWidth(s);
      if (used > 0 && used + gw > w) {
        if (s === " ") {
          rows.push(row.join(""));
          row = [];
          rowWidths = [];
          used = 0;
          lastSpace = -1;
          continue;
        }
        if (lastSpace > 0 && row.slice(0, lastSpace).some((ch) => ch !== " ")) {
          rows.push(row.slice(0, lastSpace).join(""));
          row = row.slice(lastSpace + 1);
          rowWidths = rowWidths.slice(lastSpace + 1);
          used = rowWidths.reduce((a, b) => a + b, 0);
          lastSpace = -1;
          if (used > 0 && used + gw > w) {
            rows.push(row.join(""));
            row = [s];
            rowWidths = [gw];
            used = gw;
            continue;
          }
          row.push(s);
          rowWidths.push(gw);
          used += gw;
          continue;
        }
        rows.push(row.join(""));
        row = [s];
        rowWidths = [gw];
        used = gw;
        lastSpace = -1;
        continue;
      }
      if (s === " ") lastSpace = row.length;
      row.push(s);
      rowWidths.push(gw);
      used += gw;
    }
    rows.push(row.join(""));
  }
  return rows;
}

// §7c compact approval question: the tool and its main argument (write, edit: the real target), one row, arg cut to 40 columns.
// `[a]lways` is offered only for a tool that may be remembered.
// Cut to n display columns (not code units: a CJK argument is two columns a glyph), with … as the last column.
const shortWidth = (s: string, n: number) => {
  const c = clean(s);
  if (Bun.stringWidth(c) <= n) return c;
  let out = "";
  let w = 0;
  for (const g of BLOCK_SEG.segment(c)) {
    const gw = Bun.stringWidth(g.segment);
    if (w + gw > n - 1) break;
    out += g.segment;
    w += gw;
  }
  return `${out}…`;
};
export function formatAsk(call: ToolCall, alwaysable: boolean, cwd = process.cwd()): string {
  const arg = shortWidth(argText(call, cwd).replace(/\s+/g, " ").trim(), 40);
  return `Allow ${call.function.name}: ${arg}?  [y]es [n]o${alwaysable ? " [a]lways" : ""}`;
}

// §7c approval block text: the argument appears ONCE. shell: `$ ` + the whole wrapped command (no short repeat); write/edit:
// `<name> <real target>` (wrapped by the block writer, never cut) then changeRows; other tools: the head alone, args cut 500.
// `cwd` must be the agent's own working directory: the approval and the tool resolve the path against the same one.
export function formatApprovalBlock(call: ToolCall, cwd = process.cwd()): string {
  const name = call.function.name;
  const a = argsOf(call);
  if (name === "shell" && typeof a?.command === "string") return `$ ${wrap(a.command)}`;
  if (PATH_TOOLS.has(name) && typeof a?.path === "string") {
    return (
      `${name} ${clean(writeTarget(a.path, cwd))}` +
      changeRows(name, a)
        .map((l) => `\n  ${l}`)
        .join("")
    );
  }
  return short(
    clean(`${name} ${argText(call, cwd)}`)
      .replace(/\s+/g, " ")
      .trim(),
    500,
  );
}

// What the user is agreeing to, shown in the approval prompt: the whole command, or the real target and changeRows of a
// write/edit. `cwd` must be the agent's own working directory: the approval and the tool resolve the path against the same one.
export function formatApproval(call: ToolCall, cwd: string): string {
  const name = call.function.name;
  const a = argsOf(call);
  if (name === "shell" && typeof a?.command === "string") return wrap(a.command);
  if (PATH_TOOLS.has(name) && typeof a?.path === "string") {
    return (
      wrap(writeTarget(a.path, cwd)) +
      changeRows(name, a)
        .map((l) => `\n    ${l}`)
        .join("")
    );
  }
  return shorten(call.function.arguments, 500);
}

// ---------------------------------------------------------------------------------------------------------------------
// Simple categorized UI formatters (colour-aware; every untrusted string is cleaned before a palette escape is added).

// Path with the home directory shortened to ~, only at a path boundary. Exported so term.ts's status row and the header
// agree on exactly one rule.
export function displayPath(p: string, home?: string): string {
  if (!home) return p;
  const stripped = home.replace(/[\\/]+$/, "") || home.slice(0, 1); // "/" is home, not ""
  if (p === stripped) return "~";
  if (p.startsWith(stripped + "/") || p.startsWith(stripped + "\\")) return "~" + p.slice(stripped.length);
  return p;
}

// `xlr · <model> · <cwd> (<branch>)`: clean single-line startup header.
// Plain text when color is off; truncated to `width` display columns with `…`.
export function formatHeader(
  model: string,
  cwd: string,
  o: { home?: string; branch?: string; color?: boolean; width?: number } = {},
): string {
  const color = o.color ?? true;
  const safeModel = clean(model).replace(/\s+/g, " ").trim() || "(no model)";
  const safeCwd = displayPath(clean(cwd).replace(/\s+/g, " ").trim(), o.home);
  const safeBranch = o.branch ? clean(o.branch).replace(/\s+/g, " ").trim() : "";
  const cwdPart = safeBranch ? `${safeCwd} (${safeBranch})` : safeCwd;
  const rest = ` · ${safeModel} · ${cwdPart}`;
  const plain = `xlr${rest}`;
  const w = o.width && o.width > 0 ? Math.floor(o.width) : Infinity;
  if (Bun.stringWidth(plain) > w) {
    let out = "";
    let used = 0;
    for (const g of BLOCK_SEG.segment(plain)) {
      const gw = Bun.stringWidth(g.segment);
      if (used + gw > w - 1) break;
      out += g.segment;
      used += gw;
    }
    return theme.dim(`${out}…`, color);
  }
  if (theme.noColor(color)) return plain;
  const brand = theme.paint(`${theme.palette.bold}${theme.palette.bright}`, "xlr", color);
  return `${brand}${theme.dim(rest, color)}`;
}

// A submitted prompt echoed into scrollback: `YOU` badge line + body rows wrapped to width - 2 with cyan `│ ` rail.
export function formatUserCard(text: string, width: number, color = true): string {
  const w = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1) - 2);
  const header = theme.badge(theme.palette.user, "YOU", color);
  const rail = theme.user("│ ", color);
  return `${header}\n${blockRows(clean(text), w)
    .map((row) => rail + row)
    .join("\n")}`;
}

// The LLM response category badge emitted once before a streamed assistant reply.
export function formatAssistantHeader(color = true): string {
  return theme.badge(theme.palette.assistant, "LLM", color);
}

// The live activity label: a present participle plus the tool's main argument. One cleaned, collapsed line.
const PARTICIPLE: Record<string, string> = {
  shell: "Running",
  read: "Reading",
  write: "Writing",
  edit: "Editing",
  search: "Searching",
};
export function formatToolActivity(call: ToolCall, cwd = process.cwd()): string {
  const name = call.function.name;
  if (name === "web") {
    const a = argsOf(call);
    if (typeof a?.query === "string" && a?.url == null) return oneLine("Searching web ", JSON.stringify(a.query));
    return oneLine("Fetching ", typeof a?.url === "string" ? a.url : argText(call, cwd));
  }
  const verb = PARTICIPLE[name] ?? name.slice(0, 1).toUpperCase() + name.slice(1);
  return oneLine(`${verb} `, argText(call, cwd));
}

// The changed-line counts of an edit, with the shared context at both ends left out exactly as editRows does.
function changeCounts(v: any): { add: number; del: number } {
  const o = v?.old_string;
  const n = v?.new_string;
  const count = (s: unknown) => (typeof s === "string" && s ? firstLines(s, 0).total : 0);
  if (typeof o !== "string" || !o || typeof n !== "string" || !n) return { add: count(n), del: count(o) };
  const ol = splitLines(o);
  const nl = splitLines(n);
  let top = 0;
  while (top < ol.length && top < nl.length && ol[top] === nl[top]) top++;
  let end = 0;
  while (end < ol.length - top && end < nl.length - top && ol[ol.length - 1 - end] === nl[nl.length - 1 - end]) end++;
  return { add: nl.length - top - end, del: ol.length - top - end };
}

// One compact completed-tool line: `Read …`, `Edited … +A/-R`, `Wrote … +N`, `Ran …`, `Searched …`, `Fetched …`.
export function formatToolSummary(call: ToolCall, result: string, error: boolean, cwd = process.cwd()): string {
  const name = call.function.name;
  const a = argsOf(call);
  if (name === "edit") {
    const { add, del } = changeCounts(a);
    const target = typeof a?.path === "string" ? writeTarget(a.path, cwd) : argText(call, cwd);
    return oneLine("Edited ", `${target} +${add}/-${del}`);
  }
  if (name === "write") {
    const n = typeof a?.content === "string" && a.content ? firstLines(a.content, 0).total : 0;
    const target = typeof a?.path === "string" ? writeTarget(a.path, cwd) : argText(call, cwd);
    return oneLine("Wrote ", `${target} +${n}`);
  }
  if (name === "web") {
    if (typeof a?.query === "string" && a?.url == null) return oneLine("Searched web ", JSON.stringify(a.query));
    return oneLine("Fetched ", typeof a?.url === "string" ? a.url : argText(call, cwd));
  }
  const verb: Record<string, string> = { shell: "Ran", read: "Read", search: "Searched" };
  const label = verb[name];
  return oneLine(label ? `${label} ` : `${name} `, argText(call, cwd));
}

// Render a shell command and its bounded output preview as its own unmistakable `SHELL` block.
export function formatShellBlock(command: string, result: string, error: boolean, color = true): string {
  const badge = theme.badge(theme.palette.shell, "SHELL", color);
  const cmdLine = oneLine("$ ", command);
  const head = error
    ? `${badge} ${theme.error("✗", color)} ${theme.shell(cmdLine, color)}`
    : `${badge}  ${theme.shell(cmdLine, color)}`;
  const lines = result.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  while (lines.length && !lines[0]!.trim()) lines.shift();
  if (!lines.length) return head;
  const shown =
    lines.length > 5
      ? [...lines.slice(0, 3).map(shortLine), `… (+${lines.length - 4} hidden lines)`, shortLine(lines.at(-1)!)]
      : lines.map(shortLine);
  const rail = error ? theme.error("│", color) : theme.shell("│", color);
  const body = shown.map((l) => `  ${rail} ${error ? theme.error(l, color) : theme.dim(l, color)}`);
  return `${head}\n${body.join("\n")}`;
}

// The error detail row under a single non-shell tool.
function toolErrorDetail(result: string): string {
  const lines = clean(result)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return "failed";
  const first = shortLine(lines[0]!);
  return lines.length > 1 ? `${first} … ${shortLine(lines.at(-1)!)}` : first;
}

export type ToolRecord = { call: ToolCall; result: string; error: boolean };

// Completed tool calls as categorized scrollback blocks:
// - `shell` calls ALWAYS emit their own `SHELL` block (never hidden inside `TOOLS (N)`).
// - Consecutive non-shell calls group into `TOOL` (single) or `TOOLS (N)` (2+) preserving execution order.
export function formatToolGroup(records: ToolRecord[], cwd = process.cwd(), color = true): string {
  if (!records.length) return "";
  const summary = (r: ToolRecord) => formatToolSummary(r.call, r.result, r.error, cwd);
  const segments: string[] = [];
  let pending: ToolRecord[] = [];
  const flushPending = () => {
    if (!pending.length) return;
    if (pending.length === 1) {
      const r = pending[0]!;
      const badge = theme.badge(theme.palette.tool, "TOOL", color);
      let out = r.error ? `${badge} ${theme.error("✗", color)} ${summary(r)}` : `${badge}   ${summary(r)}`;
      if (r.error) out += `\n  ${theme.dim("└", color)} ${theme.error(toolErrorDetail(r.result), color)}`;
      segments.push(out);
    } else {
      const badge = theme.badge(theme.palette.tool, `TOOLS (${pending.length})`, color);
      const rows = pending.map((r, i) => {
        const tree = theme.dim(i === pending.length - 1 ? "└" : "├", color);
        const fail = r.error ? `${theme.error("✗", color)} ` : "";
        return `  ${tree} ${fail}${summary(r)}`;
      });
      segments.push(`${badge}\n${rows.join("\n")}`);
    }
    pending = [];
  };
  for (const r of records) {
    if (r.call.function.name === "shell") {
      flushPending();
      const a = argsOf(r.call);
      const cmd = typeof a?.command === "string" ? a.command : r.call.function.arguments;
      segments.push(formatShellBlock(cmd, r.result, r.error, color));
    } else {
      pending.push(r);
    }
  }
  flushPending();
  return segments.join("\n\n");
}

// The approval details in the scroll region with clear category badges and zero background fill.
// shell: `APPROVE SHELL` + wrapped command; write/edit: `APPROVE WRITE|EDIT` + target + colored diff;
// other tools: `APPROVE TOOL` + cleaned summary.
export function formatApprovalDetails(call: ToolCall, cwd = process.cwd(), color = true): string {
  const name = call.function.name;
  const a = argsOf(call);
  if (name === "shell" && typeof a?.command === "string") {
    const header = theme.badge(theme.palette.shell, "APPROVE SHELL", color);
    const lines = wrap(a.command)
      .split("\n")
      .map((l, i) => (i === 0 ? `  ${theme.shell("$", color)} ${l}` : `  ${l}`));
    return [header, ...lines].join("\n");
  }
  if (PATH_TOOLS.has(name) && typeof a?.path === "string") {
    const header = theme.badge(theme.palette.warn, `APPROVE ${name.toUpperCase()}`, color);
    const target = clean(writeTarget(a.path, cwd)).split("\n");
    const head = [`${header}  ${target[0]}`, ...target.slice(1).map((l) => `  ${l}`)];
    const rows = changeRows(name, a).map((line) => {
      const styled = line.startsWith("+ ")
        ? theme.diffAdd(line, color)
        : line.startsWith("- ")
          ? theme.diffDel(line, color)
          : theme.dim(line, color);
      return `  ${styled}`;
    });
    return [...head, ...rows].join("\n");
  }
  const header = theme.badge(theme.palette.tool, "APPROVE TOOL", color);
  return `${header}  ${short(
    clean(`${name} ${argText(call, cwd)}`)
      .replace(/\s+/g, " ")
      .trim(),
    500,
  )}`;
}

// `/providers list`: one row per saved profile, the active one marked, the key always masked (maskApiKey never returns the whole
// key). Every name, host and model is config text, so it goes through clean() and then the palette. `fallback` is the
// `--config`/`.env` router when no profile drives the session, so the list says which one is really in use.
export function formatProviderList(store: ProvidersStore, fallback?: string, color = true): string {
  const rows: string[] = [];
  const active = store.providers.find((p) => p.name === store.active);
  if (!store.providers.length) rows.push(theme.dim("no saved providers", color));
  for (const p of store.providers) {
    const mark = p.name === store.active ? theme.accent("▸", color) : " ";
    const name = clean(p.name);
    const protocol = protocolOf(p);
    // Native protocols have no reasoning format on the wire: show the protocol instead (the default stays implicit).
    const shape = protocol === DEFAULT_PROTOCOL ? clean(p.reasoningFormat) : clean(protocol);
    const detail = theme.dim(
      ` · ${clean(hostOf(p.baseUrl))} · key ${maskApiKey(p.apiKey)} · ${shape}${p.model ? ` · ${clean(p.model)}` : ""}`,
      color,
    );
    rows.push(`${mark} ${name}${detail}`);
  }
  if (!active) {
    rows.push(
      theme.dim(
        fallback
          ? `no active provider: using the .env config (${clean(hostOf(fallback))})`
          : "no active provider: using the .env config",
        color,
      ),
    );
  }
  return rows.join("\n");
}

// `/providers presets`: the routers xlr knows by name, with whether they need a key.
export function formatPresetList(color = true): string {
  return PROVIDER_PRESETS.map((p) => {
    const shape = p.protocol && p.protocol !== DEFAULT_PROTOCOL ? p.protocol : p.reasoningFormat;
    return `  ${clean(p.name)}${theme.dim(` · ${clean(p.baseUrl)} · ${clean(shape)}${p.requiresKey ? "" : " · no key needed"}`, color)}`;
  }).join("\n");
}

// `/providers show`: every field of one profile. The key is masked here too: no code path prints a full key.
export function formatProviderDetail(p: ProviderProfile, color = true): string {
  const protocol = protocolOf(p);
  const rows = [
    `name: ${clean(p.name)}`,
    `baseUrl: ${clean(sanitizeUrlForError(p.baseUrl))}`,
    `apiKey: ${maskApiKey(p.apiKey)}`,
    `authHeader: ${clean(p.authHeader ?? "Authorization")}`,
    `authScheme: ${clean(effectiveScheme(p.authHeader ?? "Authorization", p.authScheme)) || "(none)"}`,
    `protocol: ${clean(protocol)}`,
    // A native protocol never sends reasoningFormat: show the fields it really uses instead of a dead setting.
    ...(protocol === DEFAULT_PROTOCOL ? [`reasoningFormat: ${clean(p.reasoningFormat)}`] : []),
    `model: ${p.model ? clean(p.model) : "(none)"}`,
    ...(p.autoDiscover !== undefined ? [`autoDiscover: ${String(p.autoDiscover)}`] : []),
  ];
  const headers = Object.entries(p.headers ?? {});
  if (headers.length) rows.push(`headers: ${headers.map(([k, v]) => `${clean(k)}: ${maskApiKey(v)}`).join(", ")}`);
  // Keys only: an extra body value may carry a key or a prompt fragment and is never printed. The name goes through
  // `shownName` first, so a newline in a hand-edited key cannot forge an extra row.
  const extraBody = Object.keys(p.extraBody ?? {});
  if (extraBody.length) rows.push(`extraBody: ${extraBody.map((k) => clean(shownName(k))).join(", ")}`);
  return rows.map((r) => (color ? theme.dim(r, color) : r)).join("\n");
}

// Parse SHOW_REASONING from xlr's .env. Empty/unset defaults to off.
export function parseShowReasoning(raw: string | undefined, opts?: { safeErrors?: boolean }): boolean {
  const v = raw?.trim().toLowerCase() ?? "";
  if (v === "" || v === "0" || v === "false" || v === "off" || v === "no") return false;
  if (v === "1" || v === "true" || v === "on" || v === "yes") return true;
  const rule = "SHOW_REASONING must be on/off (or true/false/1/0)";
  throw new Error(opts?.safeErrors ? rule : `${rule} (got "${raw!.trim()}")`);
}

export type ReasoningStream = {
  push(delta: string): string;
  flush(): string;
  active(): boolean;
};

// Strip ANSI escape sequences (OSC, CSI, 2-byte ESC), normalize CR/CRLF to LF, and drop C0/C1 controls except \n and \t.
const sanitizeReasoning = (s: string) =>
  s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");

// Streaming renderer for opt-in model reasoning: header line + 2-space-indented dim lines, zero ANSI when color is off.
export function createReasoningStream(opts: { color: boolean }): ReasoningStream {
  const { color } = opts;
  let isActive = false;
  let buf = "";

  const formatLine = (line: string) => (line ? `  ${theme.dim(line, color)}\n` : "  \n");

  return {
    push(delta: string): string {
      const cleaned = sanitizeReasoning(delta);
      if (!cleaned) return "";
      let out = "";
      if (!isActive) {
        isActive = true;
        out += `${theme.noColor(color) ? "thinking:" : theme.dim(theme.italic("thinking:", color), color)}\n`;
      }
      buf += cleaned;
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        out += formatLine(line);
      }
      return out;
    },
    flush(): string {
      if (!isActive) return "";
      const out = buf ? formatLine(buf) : "";
      isActive = false;
      buf = "";
      return out;
    },
    active(): boolean {
      return isActive;
    },
  };
}
