#!/usr/bin/env -S bun --no-env-file
// Entry point: harness config, setup wizard, REPL. See docs/architecture.md §8 (and §7 for the text it prints).
// --no-env-file: Bun would otherwise load the project's .env (proxy, TLS and other variables) into our own process.
import { accessSync, chmodSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs, parseEnv, styleText } from "node:util";
import { createAgent, errText, type AgentEvent, type Approval } from "./agent.ts";
import { createProvider, type ToolCall } from "./provider.ts";
import { tools } from "./tools/index.ts";
import { childEnv, cutAt, spawnTool, type Tool } from "./tools/guard.ts";
import { clean, formatApproval, formatToolEnd, formatToolStart, parseApproval, routeBlock, routeInput } from "./ui.ts";

type Env = Record<string, string | undefined>;

const isHttpUrl = (s: string) => /^https?:$/.test(URL.parse(s)?.protocol ?? "");

const out = (s: string) => process.stdout.write(s);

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
  return {
    baseUrl,
    apiKey: env.OPENAI_API_KEY?.trim() ?? "", // local routers need none
    model: need("MODEL"),
    contextWindow: int("CONTEXT_WINDOW", 1) ?? 128_000,
    idleTimeoutMs: int("IDLE_TIMEOUT_MS", 0), // 0 = no timer
    connectTimeoutMs: int("CONNECT_TIMEOUT_MS", 0),
  };
}

// "not a repo" gets the `git init` hint; any other failure (safe.directory, git missing, inside .git/) shows what git itself said.
export async function checkGit(cwd: string) {
  let why: string;
  try {
    const p = spawnTool(["git", "rev-parse", "--is-inside-work-tree"], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { LC_ALL: "C" } }); // LC_ALL: the "not a git repository" text below is English
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code === 0 && stdout.trim() === "true") return { ok: true, message: "" };
    if (code === 0) why = "đang đứng trong thư mục .git, không phải working tree";
    else if (/not a git repository/i.test(stderr)) return { ok: false, message: "⚠ Thư mục này không phải git repo (git được dùng cho hoàn tác). Chạy `git init` để bật." };
    else why = stderr.trim().split("\n")[0] || `git thoát với mã ${code}`;
  } catch (e) {
    why = errText(e); // git is not installed
  }
  return { ok: false, message: `⚠ Không kiểm tra được git: ${clean(why)}` };
}

// The wizard (first run, or --setup): ask for the three settings and write the harness env file. Prompts name the variables on purpose.
const WIZARD_KEYS = ["OPENAI_BASE_URL", "OPENAI_API_KEY", "MODEL"];
const WIZARD_LINE = new RegExp(`^\\s*(export\\s+)?(${WIZARD_KEYS.join("|")})\\s*=`); // a line that sets one of the wizard's keys
// The wizard replaces only its own three keys: every other key of the old file must read back unchanged.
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

async function setup(envFile: string, ask: (q: string) => Promise<string>) {
  out(`Cấu hình sẽ được ghi vào ${envFile}\n`);
  // An existing file keeps its other lines verbatim (blank lines, CRLF, a multi-line quoted value); only the wizard's own lines go.
  const old = await Bun.file(envFile).text().catch((e) => { if (e?.code === "ENOENT") return ""; throw e; });
  const before = parseEnv(old);
  const kept = old.match(/[^\n]*\n|[^\n]+$/g)?.filter((l) => !WIZARD_LINE.test(l)).join("") ?? "";
  if (!sameOthers(before, parseEnv(kept))) throw new Error("file cũ có một giá trị nhiều dòng chứa tên biến của wizard; sửa tay hoặc xoá file rồi chạy lại --setup");
  // Each value is written in the first quote style (plain, ", ', `) that reads back as the same value.
  const quotes = (s: string) => [s, `"${s}"`, `'${s}'`, `\`${s}\``];
  const fits = (v: string) => quotes(v).some((x) => parseEnv(`K=${x}\n`).K === v);
  const check = (ok: boolean, v: string) => (!ok ? "giá trị không hợp lệ, nhập lại" : fits(v) ? undefined : "giá trị này không thể lưu đúng trong file .env, hãy đổi giá trị và nhập lại");
  const field = async (q: string, validate: (v: string) => string | undefined) => {
    for (;;) {
      const v = await ask(q);
      const err = validate(v);
      if (err === undefined) return v;
      out(`  ${err}\n`);
    }
  };
  // The WHOLE file must parse back to the answers and keep the other keys: one line can change how the next is read (an unclosed quote).
  const render = (url: string, key: string, model: string) => {
    for (const a of quotes(url)) for (const b of quotes(key)) for (const c of quotes(model)) {
      const text = `OPENAI_BASE_URL=${a}\nOPENAI_API_KEY=${b}\nMODEL=${c}\n${kept}`;
      const p = parseEnv(text);
      if (p.OPENAI_BASE_URL === url && p.OPENAI_API_KEY === key && p.MODEL === model && sameOthers(before, p)) return text;
    }
  };
  for (;;) {
    const url = await field("OPENAI_BASE_URL (vd http://localhost:20128/v1): ", (v) => check(isHttpUrl(v), v));
    const key = await field("OPENAI_API_KEY (để trống nếu router local): ", (v) => check(true, v));
    const model = await field("MODEL (tên model trên router): ", (v) => check(Boolean(v), v));
    const text = render(url, key, model);
    if (text) {
      // Atomic: the complete new file is written beside the old one and renamed over it, so a failed write never leaves an empty config.
      // (A rename replaces a symlinked config with a regular file: accepted, the config is the harness's own.)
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
    out("  các giá trị này không ghi được cùng nhau vào file .env (ảnh hưởng qua dấu nháy của nhau), nhập lại từ đầu\n");
  }
}

// `always` is offered only for a tool that may be remembered, and it names what it covers: on every later call of THIS tool
// (by name), for the rest of the session. `write` is never offered it (a link can move the next write somewhere else).
const askFor = (tool: Tool) =>
  `└ cho phép? [y]es / [n]o ${tool.alwaysable === false ? "" : `[a]lways: mọi lần gọi ${tool.name} từ giờ, cả phiên `}`;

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

// Config belongs to the harness: the file comes from `--config <file>` or the harness dir, never from the cwd or the process
// env, because Bun loads a project's .env into process.env and a project must not redirect our config.
async function resolveConfig(flags: ReturnType<typeof parseFlags>, ask: (q: string) => Promise<string>) {
  const envFile = flags.config ?? join(import.meta.dir, "..", ".env");
  try {
    // only ENOENT means "no file yet"; EACCES, ENOTDIR, ELOOP... are the real error and go to die() as they are
    const st = await Bun.file(envFile).stat().catch((e) => { if (e?.code === "ENOENT") return undefined; throw e; });
    if (st && !st.isFile()) throw new Error("config path is not a file"); // not even --setup can write there
    // a typo in an explicit --config must not silently start a wizard (or create a file there); the default path may
    if (!st && flags.config !== undefined && !flags.setup) throw new Error("config file not found; dùng --setup để tạo");
    if (st && flags.setup && parseApproval(await ask(`ghi đè ${envFile}? [y/N] `)) !== "yes") process.exit(0); // anything but y keeps the file
    if (flags.setup || !st) {
      ensureWritable(envFile);
      await setup(envFile, ask);
    }
    return loadConfig(parseEnv(await Bun.file(envFile).text()));
  } catch (e) {
    return die(e, ` (${envFile})`);
  }
}

async function main() {
  const flags = parseFlags();
  const cwd = process.cwd(); // the one working directory: the agent's tools, the write approval and the banner all use it
  const gitCheck = checkGit(cwd); // runs while config loads; raced against 2 s before the first prompt (a slow git must not hold it up)
  const rl = createInterface({ input: process.stdin });
  const lines = rl[Symbol.asyncIterator](); // created now so lines typed during startup are kept
  const ask = async (q: string) => {
    out(q);
    const r = await lines.next();
    if (r.done) throw new Error("stdin closed during setup");
    return r.value.trim();
  };

  const cfg = await resolveConfig(flags, ask);

  // The key must not reach commands the model runs: Bun.spawn gets a copy of process.env (childEnv in guard.ts).
  // shortcut: short placeholder keys (true, ollama) aren't scrubbed, since matching by value would wipe unrelated variables; upgrade if a real short key appears
  if (cfg.apiKey.length >= 8) for (const [k, v] of Object.entries(process.env)) if (v === cfg.apiKey) delete process.env[k];

  const provider = createProvider(cfg); // reads cfg.model on every request, so /model only changes cfg
  let busy = false;
  let held = ""; // the tail of a text delta that its pair may complete in the next one: a CR (its LF may follow) or a lone high surrogate
  // The one writer for everything except streamed text: a held tail is written first, so it can never land after other output.
  const flush = () => { if (held) { out(clean(held)); held = ""; } };
  const print = (s: string) => { flush(); out(s); };
  let last: Promise<void> = Promise.resolve();
  let pending: ((a: Approval) => void) | undefined; // an approval waiting for the next line
  let askText = ""; // the prompt that approval showed, so an unclear answer asks the same question again
  let askAlways = false; // whether `a` is a valid answer to askText

  const approve = (call: ToolCall, tool: Tool, signal: AbortSignal) =>
    new Promise<Approval>((resolve) => {
      askAlways = tool.alwaysable !== false;
      askText = askFor(tool);
      print(`\n┌ ${call.function.name} muốn chạy: ${formatApproval(call, cwd)}\n${askText}`);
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

  function onEvent(e: AgentEvent) {
    if (e.type !== "text") flush(); // a held tail that never got its pair is written before any other output
    switch (e.type) {
      case "text": {
        const s = held + e.delta;
        const keep = s.endsWith("\r") ? s.length - 1 : cutAt(s, s.length); // cutAt backs off one unit when s ends in a lone high surrogate
        held = s.slice(keep);
        out(clean(s.slice(0, keep).replace(/\r\n/g, "\n")));
        break;
      }
      case "user": // the prompt was typed by the user; a steer or follow-up is acknowledged when it enters the history
        if (e.via !== "prompt") out(`\n${styleText("dim", `↳ ${e.via === "steer" ? "steer" : "follow-up"}: ${clean(e.text)}`)}\n`);
        break;
      case "tool_start":
        out(`\n${styleText("cyan", formatToolStart(e.call, cwd))}\n`);
        break;
      case "tool_end":
        out(`${styleText(e.error ? "red" : "dim", formatToolEnd(e.result, e.error))}\n`);
        break;
      case "error": // one line, no stack
        console.error(styleText("red", `\nError: ${clean(errText(e.error).replace(/\s+/g, " "))}`));
        break;
      case "end":
        busy = false;
        out("\n› ");
        break;
    }
  }

  const agent = createAgent({ provider, tools, cwd, approve, onEvent });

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
  // a run still going when stdin closes or a signal arrives is cut short: a failure, and it says why; idle, it is a normal end
  const stop = (why: string) => {
    if (busy && !closing) console.error(`\n${why}: the running turn was aborted`);
    return shutdown(busy ? 1 : 0);
  };
  process.on("SIGINT", () => (busy ? agent.abort() : void shutdown(0)));
  for (const s of ["SIGTERM", "SIGHUP"] as const) process.on(s, () => void stop(s));
  // a crash is a bug: keep the stack, but cleaned (a router's text may be in it). Bun does not route a rejection to uncaughtException.
  const crash = (e: unknown) => {
    console.error(clean(e instanceof Error ? (e.stack ?? e.message) : String(e)));
    void shutdown(1);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);

  // the model name and the cwd (a folder name can hold escape sequences) are text we did not write: clean them too
  out(`harness · model ${clean(cfg.model)} · ${new URL(cfg.baseUrl).host}\ncwd ${clean(cwd)} · /model · /exit · ctrl+c dừng lượt\n`);
  const git = await Promise.race([gitCheck, Bun.sleep(2_000).then(() => undefined)]); // a slow git must not hold up the prompt
  if (git && !git.ok) out(`${styleText("yellow", git.message)}\n`);
  out("\n› ");

  // One read in flight; a race that loses must keep it, or the line it holds is dropped and the next read starts after it.
  let inFlight: Promise<IteratorResult<string>> | undefined;
  const read = async () => {
    const p = (inFlight ??= lines.next());
    try {
      return await p;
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
      block.push(r.value);
    }
  };

  let eof = false; // stdin ended inside a gathered block: the block is still handled, then the loop ends
  while (!eof) {
    const r = await read();
    if (r.done) break;
    if (pending) { // the next line answers the approval; it is never a steer
      const a = parseApproval(r.value);
      // `a` where it is not offered is not an answer (it means "this once" for a write, never a silent denial): ask again
      if (a && a === "always" && !askAlways) print(askText);
      else if (a) pending(a);
      else print(askText);
      continue;
    }
    const g = await gather(r.value);
    eof = Boolean(g.eof);
    const m = routeBlock(g.block, busy);
    if (!m) { if (!busy) print("› "); continue; } // a blank block: the prompt is shown again
    if (m.kind === "prompt") {
      busy = true;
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
          break;
        default: {
          const _: never = m.name; // a new command in routeInput needs its own branch here, or this fails to compile
        }
      }
      if (!busy) print("› ");
    }
  }
  await stop("stdin closed"); // EOF during a turn is a failure; EOF while idle is a normal end
}

if (import.meta.main) await main();
