#!/usr/bin/env -S bun --no-env-file
// Entry point: mte config, setup wizard, REPL. See docs/architecture.md §8 (and §7 for the text it prints).
// --no-env-file: Bun would otherwise load the project's .env (proxy, TLS and other variables) into our own process.
import { accessSync, chmodSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs, parseEnv, styleText } from "node:util";
import { createAgent, errText, type AgentEvent, type Approval } from "./agent.ts";
import { createProvider, type ToolCall } from "./provider.ts";
import { DEFAULT_FORMAT, EFFORTS, FORMATS, isEffort, isFormat } from "./reasoning.ts";
import { buildSystem } from "./prompt.ts";
import { tools } from "./tools/index.ts";
import { childEnv, cutAt, spawnTool, type Tool } from "./tools/guard.ts";
import { blockRows, clean, formatApprovalBlock, formatAsk, formatThinking, formatToolEnd, formatToolHead, parseApproval, routeBlock, routeInput, startsWithNl } from "./ui.ts";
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
  try {
    const p = spawnTool(["git", "rev-parse", "--is-inside-work-tree"], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { LC_ALL: "C" } }); // LC_ALL: the "not a git repository" text below is English
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code === 0 && stdout.trim() === "true") return { ok: true, message: "" };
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
  let held = ""; // the tail of a text delta that its pair may complete in the next one: a CR (its LF may follow) or a lone high surrogate
  let plainOpen = false; // line mode: a block's rows are on screen and its one blank row after it is not written yet
  let lastWasBlock = false; // the last output was a tool block: the next ◆ paragraph uses the block's trailing blank
  let openParagraph = false; // the next non-empty model text starts a paragraph (turn start, or after a tool block)
  // The one writer for everything except streamed text: a held tail is written first, so it can never land after other output.
  const flush = () => { if (held) { out(clean(held)); held = ""; } };
  // Command output starts on a line of its own: a streamed answer may have ended mid-line ("Hello from the modelmodel: x").
  const print = (s: string) => {
    flush();
    if (term && !crashed) term.writeLine(s);
    else {
      if (plainOpen) { plainOpen = false; if (!startsWithNl(s)) out("\n"); }
      out(s);
    }
    lastWasBlock = false; // any non-block output closes the block (its blank row is written above)
  };
  // One tool block, in the scroll area (or the same text with no background in line mode, §7c). `cont` appends to the block
  // whose head is already shown.
  const printBlock = (text: string, cont = false) => {
    if (term && !crashed) { term.block(text, cont); return; }
    if (cont && !plainOpen) cont = false;
    if (!cont) { // one blank row before the block, on its own line
      if (plainCol > 0) out("\n"); // end the partial line first
      out("\n");
    }
    const rows = blockRows(text, Math.max(1, (process.stdout.columns || 80) - 2));
    out(rows.map((r) => `  ${r}`).join("\n") + "\n");
    plainOpen = true;
  };
  const shown = new Set<string>(); // call.ids whose block head was already printed: never print one twice
  let last: Promise<void> = Promise.resolve();
  let pending: ((a: Approval) => void) | undefined; // an approval waiting for the next line
  let askText = ""; // the prompt that approval showed, so an unclear answer asks the same question again
  let askAlways = false; // whether `a` is a valid answer to askText

  const approve = (call: ToolCall, tool: Tool, signal: AbortSignal) =>
    new Promise<Approval>((resolve) => {
      flush(); // a held text tail is written before the approval block, never after it
      askAlways = tool.alwaysable !== false;
      askText = formatAsk(call, askAlways, cwd);
      // The head and details are one tool block in the scroll area, printed once: the approved call's tool_start must not print
      // the head again (§7c). The question itself only ever lives in the bar, so it cannot land under or inside it; it is cut
      // to cols - 4, so it never fills the row and leaves a pending wrap row that would grow the bar after this block.
      shown.add(call.id);
      const always = askAlways ? `\n[a]lways = every ${call.function.name} call, for the rest of the session` : "";
      printBlock(`${formatApprovalBlock(call, cwd)}${always}`);
      lastWasBlock = true;
      openParagraph = true;
      term?.ask(askText);
      if (!term) print(`${askText} `); // line mode: the question on its own row, the answer typed after the space
      const onAbort = () => done("no");
      const done = (a: Approval) => {
        signal.removeEventListener("abort", onAbort);
        pending = undefined;
        term?.ask(undefined);
        resolve(a);
      };
      // A submission typed before this question was asked is tagged as text for the agent (Term.submit), so it is never read as
      // the answer here, whatever order the loop's read and this call resume in (docs §7b).
      pending = done;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });

  function onEvent(e: AgentEvent) {
    if (e.type !== "text") flush(); // a held tail that never got its pair is written before any other output
    switch (e.type) {
      case "text": {
        if (!e.delta) break; // an empty delta does not open a paragraph
        if (openParagraph) {
          openParagraph = false;
          // A pipe does not echo the line it read, so the prompt bar's `› ` is still open: end it, then the blank row. In the
          // TTY the echo already ended the line, and one newline is the blank; after a block its trailing blank is the one.
          print(lastWasBlock ? "◆ " : !term && plainCol > 0 ? "\n\n◆ " : "\n◆ ");
          lastWasBlock = false;
        }
        const s = held + e.delta;
        const keep = s.endsWith("\r") ? s.length - 1 : cutAt(s, s.length); // cutAt backs off one unit when s ends in a lone high surrogate
        held = s.slice(keep);
        out(clean(s.slice(0, keep).replace(/\r\n/g, "\n")));
        break;
      }
      case "user": // the prompt was typed by the user; a steer or follow-up is acknowledged when it enters the history
        if (e.via !== "prompt") {
          print(`\n${styleText("dim", `↳ ${e.via === "steer" ? "steer" : "follow-up"}: ${clean(e.text)}`)}\n`);
          lastWasBlock = false;
        }
        break;
      case "tool_start":
        if (!shown.has(e.call.id)) { // an approved call already had its head printed with the question (§7c)
          shown.add(e.call.id);
          printBlock(formatToolHead(e.call, cwd));
          lastWasBlock = true;
        }
        openParagraph = true;
        break;
      case "tool_end": {
        const body = formatToolEnd(e.result, e.error);
        if (shown.has(e.call.id)) {
          printBlock(body, true); // the head is already on screen: same block, no gap
        } else {
          shown.add(e.call.id);
          printBlock(`${formatToolHead(e.call, cwd)}\n${body}`); // skipped/aborted/denied before any start head
        }
        shown.delete(e.call.id);
        lastWasBlock = true;
        openParagraph = true;
        break;
      }
      case "error": { // one line, no stack; in the TTY it belongs to the scroll area like everything else
        const msg = styleText("red", `\nError: ${clean(errText(e.error).replace(/\s+/g, " "))}`);
        if (term) print(`${msg}\n`);
        else {
          if (plainOpen) { plainOpen = false; if (!startsWithNl(msg)) out("\n"); }
          console.error(msg);
        }
        lastWasBlock = false;
        break;
      }
      case "end":
        busy = false;
        openParagraph = false;
        if (term) term.setBusy(false);
        else if (!crashed) { out("\n› "); plainOpen = false; lastWasBlock = false; }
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
    }));
    out = (s) => t.write(s);
    process.stdin.resume(); // raw mode reads its own bytes; say so instead of relying on the listener alone
    // a wizard's leftover whole lines are taken in as submissions, not dropped
    if (lines) {
      const it = lines;
      for (let r = await it.next(); !r.done; r = await it.next()) t.send(r.value);
    }
  }

  out("hello guys !\n"); // §7c: the one startup line; the blank row after it comes from the cursor's row (bar) or the prompt's leading newline
  const git = await Promise.race([gitCheck, Bun.sleep(2_000).then(() => undefined)]); // a slow git must not hold up the prompt
  if (git && !git.ok) out(`${styleText("yellow", git.message)}\n`);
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
      const reask = () => (term ? term.ask(askText) : print(`${askText} `)); // line mode: the answer follows the space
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
      openParagraph = true; // §7c: the turn's first model text opens with ◆ on a new line, a blank row above
      lastWasBlock = false;
      if (term) { // raw mode does not echo: the sent line goes back to the scroll area
        term.setBusy(true);
        print(`\n› ${clean(m.text)}\n`);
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
          if (m.args) cfg.model = m.args;
          print(`model: ${clean(cfg.model)}\n`);
          term?.setModel(cfg.model);
          break;
        case "thinking": {
          // Session-only, like /model: the file is never rewritten and the old level survives a bad argument.
          const level = m.args.toLowerCase();
          if (isEffort(level)) cfg.reasoningEffort = level;
          else if (level) {
            // The rejected value came from the user's own line: it is cleaned like every other echoed input.
            print(`thinking: unknown level "${clean(m.args)}" (use ${EFFORTS.join("|")})\n`);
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
