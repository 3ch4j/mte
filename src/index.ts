#!/usr/bin/env -S bun --no-env-file
// Entry point: harness config, first-run setup, REPL. See docs/architecture.md §7.
// --no-env-file: Bun would otherwise load the project's .env (proxy, TLS and other variables) into our own process.
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs, parseEnv, styleText } from "node:util";
import { createAgent, errText, type AgentEvent } from "./agent.ts";
import { createProvider, type Provider, type ToolCall } from "./provider.ts";
import { tools } from "./tools/index.ts";
import { clean, formatApproval, formatToolEnd, formatToolStart, parseApproval, routeInput } from "./ui.ts";

type Env = Record<string, string | undefined>;

const isHttpUrl = (s: string) => {
  try {
    return /^https?:$/.test(new URL(s).protocol);
  } catch {
    return false;
  }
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
    const p = Bun.spawn(["git", "rev-parse", "--is-inside-work-tree"], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, LC_ALL: "C" } }); // LC_ALL: the "not a git repository" text below is English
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

// First run: ask for the three settings and write the harness env file. Prompts name the variables on purpose.
async function setup(envFile: string, ask: (q: string) => Promise<string>) {
  process.stdout.write(`Cấu hình sẽ được ghi vào ${envFile}\n`);
  const field = async (q: string, ok: (v: string) => boolean) => {
    for (;;) {
      const v = await ask(q);
      if (ok(v)) return v;
      process.stdout.write("  giá trị không hợp lệ, nhập lại\n");
    }
  };
  // Each value is written in the first quote style (plain, ", ', `) for which the WHOLE file parses back to the answers:
  // one line can change how the next is read (an unclosed quote), so styles are tried together, not line by line.
  const render = (v: string[]) => {
    const q = (s: string) => [s, `"${s}"`, `'${s}'`, `\`${s}\``];
    for (const a of q(v[0]!)) for (const b of q(v[1]!)) for (const c of q(v[2]!)) {
      const text = `OPENAI_BASE_URL=${a}\nOPENAI_API_KEY=${b}\nMODEL=${c}\n`;
      const p = parseEnv(text);
      if (p.OPENAI_BASE_URL === v[0] && p.OPENAI_API_KEY === v[1] && p.MODEL === v[2]) return text;
    }
  };
  for (;;) {
    const vals = [
      await field("OPENAI_BASE_URL (vd http://localhost:20128/v1): ", isHttpUrl),
      await field("OPENAI_API_KEY (để trống nếu router local): ", () => true),
      await field("MODEL (tên model trên router): ", Boolean),
    ];
    const text = render(vals);
    if (text) return void (await Bun.write(envFile, text, { mode: 0o600 }));
    process.stdout.write("  không ghi được tổ hợp giá trị này vào file (có đủ cả 3 loại dấu nháy?), nhập lại từ đầu\n");
  }
}

const ASK = "└ cho phép? [y]es / [n]o / [a]lways ";

async function main() {
  // Config belongs to the harness: the file comes from argv (`--config <file>`) or the harness dir, never from the cwd or the
  // process env, because Bun loads a project's .env into process.env and a project must not redirect our config.
  // Strict: an unknown flag or a missing value must stop here, never fall through to the default config or the wizard.
  let envFile: string;
  let explicit: boolean; // the user named the file: it must exist, unless --setup asks to create it
  let wantSetup: boolean; // --setup: run the wizard now, even if the file exists
  try {
    const { values } = parseArgs({ options: { config: { type: "string" }, setup: { type: "boolean" } }, strict: true });
    explicit = values.config !== undefined;
    wantSetup = values.setup === true;
    envFile = values.config ?? join(import.meta.dir, "..", ".env");
    if (!envFile) throw new Error("Option '--config' needs a file path");
  } catch (e) {
    console.error(`Error: ${errText(e)}`);
    process.exit(1);
  }
  const out = (s: string) => process.stdout.write(s);
  const gitCheck = checkGit(process.cwd()); // runs while config loads; awaited just before the first prompt
  const rl = createInterface({ input: process.stdin });
  const lines = rl[Symbol.asyncIterator](); // created now so lines typed during startup are kept
  const ask = async (q: string) => {
    out(q);
    const r = await lines.next();
    if (r.done) throw new Error("stdin closed during setup");
    return r.value.trim();
  };

  let cfg: ReturnType<typeof loadConfig>;
  try {
    const st = await Bun.file(envFile).stat().catch(() => undefined);
    if (st && !st.isFile()) throw new Error("config path is not a file"); // not even --setup can write there
    if (wantSetup) {
      if (st && parseApproval(await ask(`ghi đè ${envFile}? [y/N] `)) !== "yes") process.exit(0); // anything but y keeps the file
      await setup(envFile, ask);
    } else if (!st) {
      // a typo in an explicit --config must not silently start a wizard (or create a file there); the default path may
      if (explicit) throw new Error("config file not found; dùng --setup để tạo");
      await setup(envFile, ask);
    }
    cfg = loadConfig(parseEnv(await Bun.file(envFile).text()));
  } catch (e) {
    console.error(`Error: ${errText(e)} (${envFile})`);
    process.exit(1);
  }

  // The key must not reach commands the model runs: Bun.spawn gets a copy of process.env (childEnv in guard.ts).
  // shortcut: short placeholder keys (true, ollama) aren't scrubbed, since matching by value would wipe unrelated variables; upgrade if a real short key appears
  if (cfg.apiKey.length >= 8) for (const [k, v] of Object.entries(process.env)) if (v === cfg.apiKey) delete process.env[k];

  let model = cfg.model;
  let current = createProvider(cfg);
  const provider: Provider = (...a) => current(...a); // /model swaps `current`; the agent and its history stay
  let busy = false;
  let last: Promise<void> = Promise.resolve();
  let pending: ((a: "yes" | "no" | "always") => void) | undefined; // an approval waiting for the next line

  const approve = (call: ToolCall, _tool: unknown, signal: AbortSignal) =>
    new Promise<"yes" | "no" | "always">((resolve) => {
      out(`\n┌ ${call.function.name} muốn chạy: ${formatApproval(call)}\n${ASK}`);
      const onAbort = () => done("no");
      const done = (a: "yes" | "no" | "always") => {
        signal.removeEventListener("abort", onAbort);
        pending = undefined;
        resolve(a);
      };
      pending = done;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });

  function onEvent(e: AgentEvent) {
    switch (e.type) {
      case "text":
        out(clean(e.delta.replace(/\r\n/g, "\n")));
        break;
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

  const agent = createAgent({ provider, tools, cwd: process.cwd(), approve, onEvent });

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
    console.error(e instanceof Error ? (e.stack ?? e.message) : String(e)); // a crash is a bug: keep the stack
    void shutdown(1);
  });

  // the model name and the cwd (a folder name can hold escape sequences) are text we did not write: clean them too
  out(`harness · model ${clean(model)} · ${new URL(cfg.baseUrl).host}\ncwd ${clean(process.cwd())} · /model · /exit · ctrl+c dừng lượt\n`);
  const git = await gitCheck;
  if (!git.ok) out(`${styleText("yellow", git.message)}\n`);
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
        if (m.args) {
          model = m.args;
          current = createProvider({ ...cfg, model }); // this session only: the file is never rewritten
        }
        out(`model: ${clean(model)}\n`);
      } else out(`lệnh không có: /${m.name}\n`);
      if (!busy) out("› ");
    }
  }
  // stdin closed: a turn still running is cut short, which is a failure and must say why; an idle EOF is a normal end
  if (busy) console.error("\nstdin closed: the running turn was aborted");
  await shutdown(busy ? 1 : 0);
}

if (import.meta.main) await main();
