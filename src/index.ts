#!/usr/bin/env -S bun --no-env-file
// Entry point: harness config, setup wizard, REPL. See docs/architecture.md §7.
// --no-env-file: Bun would otherwise load the project's .env (proxy, TLS and other variables) into our own process.
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs, parseEnv, styleText } from "node:util";
import { createAgent, errText, type AgentEvent, type Approval } from "./agent.ts";
import { createProvider, type ToolCall } from "./provider.ts";
import { tools } from "./tools/index.ts";
import { childEnv } from "./tools/guard.ts";
import { clean, formatApproval, formatToolEnd, formatToolStart, parseApproval, routeInput } from "./ui.ts";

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
    const p = Bun.spawn(["git", "rev-parse", "--is-inside-work-tree"], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...childEnv(), LC_ALL: "C" } }); // LC_ALL: the "not a git repository" text below is English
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
async function setup(envFile: string, ask: (q: string) => Promise<string>) {
  out(`Cấu hình sẽ được ghi vào ${envFile}\n`);
  const field = async (q: string, ok: (v: string) => boolean) => {
    for (;;) {
      const v = await ask(q);
      if (ok(v)) return v;
      out("  giá trị không hợp lệ, nhập lại\n");
    }
  };
  // Each value is written in the first quote style (plain, ", ', `) for which the WHOLE file parses back to the answers:
  // one line can change how the next is read (an unclosed quote), so styles are tried together, not line by line.
  const render = (url: string, key: string, model: string) => {
    const q = (s: string) => [s, `"${s}"`, `'${s}'`, `\`${s}\``];
    for (const a of q(url)) for (const b of q(key)) for (const c of q(model)) {
      const text = `OPENAI_BASE_URL=${a}\nOPENAI_API_KEY=${b}\nMODEL=${c}\n`;
      const p = parseEnv(text);
      if (p.OPENAI_BASE_URL === url && p.OPENAI_API_KEY === key && p.MODEL === model) return text;
    }
  };
  for (;;) {
    const url = await field("OPENAI_BASE_URL (vd http://localhost:20128/v1): ", isHttpUrl);
    const key = await field("OPENAI_API_KEY (để trống nếu router local): ", () => true);
    const model = await field("MODEL (tên model trên router): ", Boolean);
    const text = render(url, key, model);
    if (text) {
      await Bun.write(envFile, text, { mode: 0o600 }); // the mode applies only on create: an overwritten file keeps its old one
      if (process.platform !== "win32") chmodSync(envFile, 0o600);
      return;
    }
    out("  không ghi được tổ hợp giá trị này vào file (có đủ cả 3 loại dấu nháy?), nhập lại từ đầu\n");
  }
}

const ASK = "└ cho phép? [y]es / [n]o / [a]lways ";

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
    const st = await Bun.file(envFile).stat().catch(() => undefined);
    if (st && !st.isFile()) throw new Error("config path is not a file"); // not even --setup can write there
    // a typo in an explicit --config must not silently start a wizard (or create a file there); the default path may
    if (!st && flags.config !== undefined && !flags.setup) throw new Error("config file not found; dùng --setup để tạo");
    if (st && flags.setup && parseApproval(await ask(`ghi đè ${envFile}? [y/N] `)) !== "yes") process.exit(0); // anything but y keeps the file
    if (flags.setup || !st) await setup(envFile, ask);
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
  let heldCR = ""; // a CR at the end of a text delta: its LF may come in the next one (CRLF split across deltas)
  let last: Promise<void> = Promise.resolve();
  let pending: ((a: Approval) => void) | undefined; // an approval waiting for the next line

  const approve = (call: ToolCall, _tool: unknown, signal: AbortSignal) =>
    new Promise<Approval>((resolve) => {
      out(`\n┌ ${call.function.name} muốn chạy: ${formatApproval(call, cwd)}\n${ASK}`);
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
    if (e.type !== "text" && heldCR) { out(clean(heldCR)); heldCR = ""; } // a CR that never got its LF is flushed before any other output
    switch (e.type) {
      case "text": {
        const s = heldCR + e.delta;
        heldCR = s.endsWith("\r") ? "\r" : "";
        out(clean((heldCR ? s.slice(0, -1) : s).replace(/\r\n/g, "\n")));
        break;
      }
      case "user": // the prompt was typed by the user; a steer or follow-up is acknowledged when it enters the history
        if (e.via !== "prompt") out(`\n${styleText("dim", `↳ ${e.via === "steer" ? "steer" : "follow-up"}: ${clean(e.text)}`)}\n`);
        break;
      case "tool_start":
        out(`\n${styleText("cyan", formatToolStart(e.call))}\n`);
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
  process.on("SIGINT", () => (busy ? agent.abort() : void shutdown(0)));
  for (const s of ["SIGTERM", "SIGHUP"] as const) process.on(s, () => void shutdown(0));
  process.on("uncaughtException", (e) => {
    console.error(clean(e instanceof Error ? (e.stack ?? e.message) : String(e))); // a crash is a bug: keep the stack, but cleaned (a router's text may be in it)
    void shutdown(1);
  });

  // the model name and the cwd (a folder name can hold escape sequences) are text we did not write: clean them too
  out(`harness · model ${clean(cfg.model)} · ${new URL(cfg.baseUrl).host}\ncwd ${clean(cwd)} · /model · /exit · ctrl+c dừng lượt\n`);
  const git = await Promise.race([gitCheck, Bun.sleep(2_000).then(() => undefined)]); // a slow git must not hold up the prompt
  if (git && !git.ok) out(`${styleText("yellow", git.message)}\n`);
  out("\n› ");

  for (let r; !(r = await lines.next()).done; ) {
    if (pending) { // the next line answers the approval; it is never a steer
      const a = parseApproval(r.value);
      if (a) pending(a);
      else out(ASK);
      continue;
    }
    const m = routeInput(r.value, busy);
    if (!m) continue;
    if (m.kind === "prompt") {
      busy = true;
      last = agent.prompt(m.text);
    } else if (m.kind === "steer") agent.steer(m.text);
    else if (m.kind === "followUp") agent.followUp(m.text);
    else {
      if (m.name === "exit") await shutdown(0);
      else if (m.name === "model") {
        if (m.args) cfg.model = m.args; // this session only: the file is never rewritten
        out(`model: ${clean(cfg.model)}\n`);
      } else out(`lệnh không có: /${m.name}\n`);
      if (!busy) out("› ");
    }
  }
  // stdin closed: a turn still running is cut short, which is a failure and must say why; an idle EOF is a normal end
  if (busy) console.error("\nstdin closed: the running turn was aborted");
  await shutdown(busy ? 1 : 0);
}

if (import.meta.main) await main();
