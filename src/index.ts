#!/usr/bin/env -S bun --no-env-file
// Entry point: mte config, setup wizard, REPL. See docs/architecture.md §8 (and §7c for the text it prints).
// --no-env-file: Bun would otherwise load the project's .env (proxy, TLS and other variables) into our own process.
import { accessSync, chmodSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs, parseEnv } from "node:util";
import { createAgent, errText, type AgentEvent, type Approval } from "./agent.ts";
import { createMarkdownStream } from "./md.ts";
import { createProvider, type ToolCall } from "./provider.ts";
import { DEFAULT_FORMAT, EFFORTS, FORMATS, isEffort, isFormat } from "./reasoning.ts";
import { buildSystem } from "./prompt.ts";
import * as theme from "./theme.ts";
import { tools } from "./tools/index.ts";
import { childEnv, spawnTool, type Tool } from "./tools/guard.ts";
import {
  clean, formatApprovalDetails, formatAsk, formatHeader, formatThinking, formatToolActivity, formatToolGroup,
  formatUserCard, parseApproval, routeBlock, routeInput, type ToolRecord,
} from "./ui.ts";
import { createTerm, isTui, type Submission, type Term } from "./term.ts";

type Env = Record<string, string | undefined>;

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
  const int = (name: string, min: number) => {
    const v = env[name]?.trim();
    if (!v) return undefined;
    if (!/^\d+$/.test(v) || +v < min) throw new Error(`${name} must be an integer >= ${min} (got "${v}")`);
    return +v;
  };
  // REASONING_FORMAT picks the SHAPE of the body (env-only: a session cannot switch it by accident).
  const reasoningFormat = env.REASONING_FORMAT?.trim().toLowerCase() || DEFAULT_FORMAT;
  if (!isFormat(reasoningFormat)) throw new Error(`REASONING_FORMAT must be one of ${FORMATS.join(", ")} (got "${reasoningFormat}")`);
  // REASONING_EFFORT is only the STARTING level; /thinking overrides it. Empty or `default` means "send no field".
  const reasoningEffort = env.REASONING_EFFORT?.trim().toLowerCase() || "default";
  if (!isEffort(reasoningEffort)) throw new Error(`REASONING_EFFORT must be one of ${EFFORTS.join(", ")} (got "${reasoningEffort}")`);
  return {
    baseUrl,
    apiKey: env.OPENAI_API_KEY?.trim() ?? "", // local routers need none
    model: need("MODEL"),
    contextWindow: int("CONTEXT_WINDOW", 1) ?? 128_000,
    idleTimeoutMs: int("IDLE_TIMEOUT_MS", 0), // 0 = no timer
    connectTimeoutMs: int("CONNECT_TIMEOUT_MS", 0),
    reasoningFormat,
    reasoningEffort,
    tavilyApiKey: env.TAVILY_API_KEY?.trim() ?? "", // optional: without it only url mode works
  };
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

// The wizard (first run, or --setup): ask for the four settings and write the mte env file. Prompts name the variables on purpose.
const WIZARD_KEYS = ["OPENAI_BASE_URL", "OPENAI_API_KEY", "MODEL", "TAVILY_API_KEY"];
const WIZARD_LINE = new RegExp(`^\\s*(export\\s+)?(${WIZARD_KEYS.join("|")})\\s*=`); // a line that sets one of the wizard's keys
// The wizard replaces only its own four keys: every other key of the old file must read back unchanged.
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
  const render = (url: string, key: string, model: string, tavily: string) => {
    for (const a of quotes(url)) for (const b of quotes(key)) for (const c of quotes(model)) for (const d of quotes(tavily)) {
      const text = `OPENAI_BASE_URL=${a}\nOPENAI_API_KEY=${b}\nMODEL=${c}\nTAVILY_API_KEY=${d}\n${kept}`;
      const p = parseEnv(text);
      if (p.OPENAI_BASE_URL === url && p.OPENAI_API_KEY === key && p.MODEL === model && p.TAVILY_API_KEY === tavily && sameOthers(before, p)) return text;
    }
  };
  for (;;) {
    const url = await field("OPENAI_BASE_URL (e.g. http://localhost:20128/v1): ", (v) => check(isHttpUrl(v), v));
    const key = await field("OPENAI_API_KEY (leave empty for a local router): ", (v) => check(true, v));
    const model = await field("MODEL (model name on the router): ", (v) => check(Boolean(v), v));
    // Optional, so a piped setup may end before it: EOF here is Enter (keep the old key, or leave it blank).
    const tavily = (await field(tavilyPrompt, (v) => check(true, v || oldTavily), "")) || oldTavily;
    const text = render(url, key, model, tavily);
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

// Strict: an unknown flag or a missing value must stop here, never fall through to the default config or the wizard.
function parseFlags() {
  try {
    const { values } = parseArgs({ options: { config: { type: "string" }, setup: { type: "boolean" } }, strict: true });
    if (values.config === "") throw new Error("Option '--config' needs a file path");
    return values;
  } catch (e) {
    return die(e);
  }
}

// Config belongs to mte: the file comes from `--config <file>` or the mte dir, never from the cwd or the process
// env, because Bun loads a project's .env into process.env and a project must not redirect our config.
async function resolveConfig(flags: ReturnType<typeof parseFlags>, ask: Ask) {
  const envFile = flags.config ?? join(import.meta.dir, "..", ".env");
  try {
    // only ENOENT means "no file yet"; EACCES, ENOTDIR, ELOOP... are the real error and go to die() as they are
    const st = await Bun.file(envFile).stat().catch((e) => { if (e?.code === "ENOENT") return undefined; throw e; });
    if (st && !st.isFile()) throw new Error("config path is not a file"); // not even --setup can write there
    // a typo in an explicit --config must not silently start a wizard (or create a file there); the default path may
    if (!st && flags.config !== undefined && !flags.setup) throw new Error("config file not found; use --setup to create it");
    if (st && flags.setup && parseApproval(await ask(`overwrite ${envFile}? [y/N] `)) !== "yes") process.exit(0); // anything but y keeps the file
    if (flags.setup || !st) {
      ensureWritable(envFile);
      await setup(envFile, ask);
    }
    return { cfg: loadConfig(parseEnv(await Bun.file(envFile).text())), envFile };
  } catch (e) {
    return die(e, ` (${envFile})`);
  }
}

async function main() {
  const flags = parseFlags();
  const cwd = process.cwd(); // the one working directory: the agent's tools, the write approval and the banner all use it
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

  const { cfg, envFile } = await resolveConfig(flags, ask);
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
  if (process.platform !== "win32" && ((await Bun.file(envFile).stat()).mode & 0o044)) out(`config file is readable by other users; chmod 600 ${envFile}\n`);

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
  let batch: ToolRecord[] = []; // completed tools waiting for the next text/approval/end boundary (§7c grouping)
  const color = !process.env.NO_COLOR && Boolean(process.stdout.isTTY); // zero SGR on pipes; NO_COLOR wins everywhere
  // One blank row before a section. In a TTY there is no prompt line to end; in line mode a piped prompt (`› `) may still
  // be open, so that line is ended first and the blank row follows it.
  const lead = () => (term && !crashed ? "\n" : plainCol > 0 ? "\n\n" : "\n");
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
    if (term && !crashed) term.write(s);
    else out(s);
  };
  const section = (s: string) => {
    flushText();
    print(`${lead()}${s}\n`);
  };
  // Consecutive completed tools are one compact block. It is held until the next text segment, approval, steer, error or the
  // end of the turn, so three tools in a row read as one group instead of three blocks.
  const flushTools = () => {
    if (!batch.length) return;
    const records = batch;
    batch = [];
    section(formatToolGroup(records, cwd, color));
  };
  const startText = () => {
    if (md) return;
    print(lead());
    md = createMarkdownStream({ color, cols: Math.max(1, process.stdout.columns || 80) });
  };
  let last: Promise<void> = Promise.resolve();
  let pending: ((a: Approval) => void) | undefined; // line mode: an approval waiting for the next stdin line
  let askText = ""; // the prompt that approval showed, so an unclear answer asks the same question again
  let askAlways = false; // whether `a` is a valid answer to askText

  const approve = (call: ToolCall, tool: Tool, signal: AbortSignal) =>
    new Promise<Approval>((resolve) => {
      flushText(); // a model sentence ends before the approval details, never after them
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

  function onEvent(e: AgentEvent) {
    switch (e.type) {
      case "text": {
        if (!e.delta) break; // an empty delta opens nothing
        flushTools(); // the text segment closes a tool group
        startText();
        out(md!.push(e.delta));
        break;
      }
      case "user": // the prompt was typed by the user; a steer or follow-up is acknowledged when it enters the history
        if (e.via !== "prompt") {
          flushText();
          flushTools();
          section(theme.dim(`↳ ${e.via === "steer" ? "steer" : "follow-up"}: ${clean(e.text)}`, color));
        }
        break;
      case "tool_start":
        flushText(); // the label replaces whatever sentence was streaming
        term?.setActivity(formatToolActivity(e.call, cwd));
        break;
      case "tool_end": // held for the group; the next non-tool event flushes it
        flushText();
        batch.push({ call: e.call, result: e.result, error: e.error });
        term?.setActivity("Thinking");
        break;
      case "error": { // one line, no stack; in the TTY it belongs to the scroll area like everything else
        flushText();
        flushTools();
        const msg = theme.error(`Error: ${clean(errText(e.error).replace(/\s+/g, " "))}`, color);
        if (term && !crashed) section(msg);
        else {
          if (plainCol > 0) out("\n");
          console.error(`\n${msg}`);
        }
        break;
      }
      case "end":
        flushText();
        flushTools();
        busy = false;
        term?.setActivity(undefined);
        if (term) term.setBusy(false);
        else if (!crashed) out("\n› ");
        break;
    }
  }

  const system = await buildSystem(cwd).catch((e) => die(e, " (system prompt)"));
  const agent = createAgent({ provider, tools, cwd, system, env: { TAVILY_API_KEY: cfg.tavilyApiKey }, protectedPaths: [realpathSync.native(envFile)], approve, onEvent });

  // EOF, SIGTERM, SIGHUP, a crash: stop the run first, so the shell tool kills its command instead of orphaning it.
  let closing: Promise<void> | undefined;
  let exitCode = 0;
  const shutdown = (code: number) => {
    exitCode = Math.max(exitCode, code); // a later, milder reason must not turn a failure into a success
    return (closing ??= (async () => {
      agent.abort();
      await Promise.race([last, Bun.sleep(2_000)]); // the agent gives a running tool ~1s to clean up; a wedged run must not hang the exit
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
  process.on("SIGINT", () => (busy ? agent.abort() : void shutdown(0)));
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
      // Ctrl+C is a byte in raw mode, not a signal: same rules as the SIGINT handler (stop the turn, or leave)
      onCtrlC: () => (busy ? agent.abort() : void shutdown(0)),
      onExit: () => void shutdown(0),
      // Ctrl+T cycles reasoning effort live on the status row (fx-style), with no scrollback clutter.
      onCtrlT: () => {
        const next = EFFORTS[(EFFORTS.indexOf(cfg.reasoningEffort) + 1) % EFFORTS.length]!;
        cfg.reasoningEffort = next;
        term?.setEffort(next);
      },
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
  }
  out(`${formatHeader(cfg.model, cwd, { home: homedir(), branch, color, width: process.stdout.isTTY ? Math.max(1, process.stdout.columns || 80) : undefined })}\n`);
  if (git && !git.ok) out(`${theme.warn(git.message, color)}\n`);
  if (!term) out("\n› ");

  // One read in flight; a race that loses must keep it, or the line it holds is dropped and the next read starts after it.
  let inFlight: Promise<IteratorResult<string>> | undefined;
  const read = async (): Promise<IteratorResult<Submission>> => {
    if (term) { // one bar submission is one block: the editor already handled the keys, so there is nothing to gather
      const v = await term.read();
      return v === undefined ? { done: true, value: undefined } : { done: false, value: v };
    }
    const p = (inFlight ??= reader().next());
    try {
      const r = await p;
      // With both streams on the terminal it echoed the line (and wrote its Enter): line mode's column would otherwise still be
      // the prompt's, and the next paragraph or block would add a second blank row. stdout piped (mte | tee) has no echo in
      // the printed stream, so the prompt's column still stands.
      if (!r.done && process.stdin.isTTY && process.stdout.isTTY) plainCol = 0;
      // a line read while an approval question is pending is its answer (the bar tags its own submissions instead)
      return r.done ? r : { done: false, value: { text: r.value, answer: pending !== undefined } };
    } finally {
      if (inFlight === p) inFlight = undefined;
    }
  };
  const PAUSE = Symbol("pause");
  // Lines typed or pasted together arrive before the event loop goes idle (and a pipe delivers them in one chunk): gather
  // them into ONE block, so a paste is one prompt (or one steer) instead of one turn per line.
  const gather = async (first: string) => {
    const block = [first];
    for (;;) {
      const r = await Promise.race([read(), new Promise<typeof PAUSE>((res) => setImmediate(() => res(PAUSE)))]);
      if (r === PAUSE) return { block };
      if (r.done) return { block, eof: true };
      block.push(r.value.text);
    }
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
      busy = true;
      if (term) { // raw mode does not echo: the sent prompt goes back to the scroll area as a ┃ card
        term.setBusy(true);
        section(formatUserCard(m.text, Math.max(1, process.stdout.columns || 80), color));
        term.setActivity("Thinking");
      }
      last = agent.prompt(m.text);
    } else if (m.kind === "steer") agent.steer(m.text);
    else if (m.kind === "followUp") agent.followUp(m.text);
    else {
      switch (m.name) {
        case "exit":
          await shutdown(0);
          break;
        case "model": // this session only: the file is never rewritten
          flushText();
          flushTools();
          if (m.args) cfg.model = m.args;
          print(`model: ${clean(cfg.model)}\n`);
          term?.setModel(cfg.model);
          break;
        case "thinking": {
          // Session-only, like /model: the file is never rewritten and the old level survives a bad argument.
          flushText();
          flushTools();
          const level = m.args.toLowerCase();
          if (level) {
            if (isEffort(level)) cfg.reasoningEffort = level;
            else {
              // The rejected value came from the user's own line: it is cleaned like every other echoed input.
              print(`thinking: unknown level "${clean(m.args)}" (use ${EFFORTS.join("|")})\n`);
              break;
            }
            if (term) term.setEffort(cfg.reasoningEffort);
            else print(formatThinking(cfg.reasoningFormat, cfg.reasoningEffort) + "\n");
            break;
          }
          if (term) {
            const picked = await term.pick({
              title: `Thinking effort (${cfg.reasoningFormat})`,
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
          print(formatThinking(cfg.reasoningFormat, cfg.reasoningEffort) + "\n");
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

if (import.meta.main) await main();
