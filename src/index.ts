#!/usr/bin/env bun
// Entry point: harness config, first-run setup, REPL. See docs/architecture.md §7.
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseEnv, styleText } from "node:util";
import { createAgent, errText, type AgentEvent } from "./agent.ts";
import { createProvider, type Provider, type ToolCall } from "./provider.ts";
import { tools } from "./tools/index.ts";
import { formatApproval, formatToolEnd, formatToolStart, parseApproval, routeInput } from "./ui.ts";

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env) {
  const need = (name: string) => {
    const v = env[name]?.trim();
    if (!v) throw new Error(`${name} is not set`);
    return v;
  };
  const int = (name: string, min: number) => {
    const v = env[name]?.trim();
    if (!v) return undefined;
    if (!/^\d+$/.test(v) || +v < min) throw new Error(`${name} must be an integer >= ${min} (got "${v}")`);
    return +v;
  };
  return {
    baseUrl: need("OPENAI_BASE_URL"),
    apiKey: env.OPENAI_API_KEY?.trim() ?? "", // local routers need none
    model: need("MODEL"),
    contextWindow: int("CONTEXT_WINDOW", 1) ?? 128_000,
    idleTimeoutMs: int("IDLE_TIMEOUT_MS", 0), // 0 = no timer
    connectTimeoutMs: int("CONNECT_TIMEOUT_MS", 0),
  };
}

export async function checkGit(cwd: string) {
  try {
    const p = Bun.spawn(["git", "rev-parse", "--is-inside-work-tree"], { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    if ((await p.exited) === 0) return { ok: true, message: "" };
  } catch {} // git not installed: same warning
  return { ok: false, message: "⚠ Thư mục này không phải git repo (git được dùng cho hoàn tác). Chạy `git init` để bật." };
}

// First run: ask for the three settings and write the harness env file. Prompts name the variables on purpose.
async function setup(envFile: string, ask: (q: string) => Promise<string>) {
  process.stdout.write(`Chưa có cấu hình, tạo ${envFile}\n`);
  const need = async (q: string) => {
    for (;;) {
      const v = await ask(q);
      if (v) return v;
    }
  };
  const url = await need("OPENAI_BASE_URL (vd http://localhost:20128/v1): ");
  const key = await ask("OPENAI_API_KEY (để trống nếu router local): ");
  const model = await need("MODEL (tên model trên router): ");
  // shortcut: a value containing a double quote is not escaped; none of URL, key or model normally has one
  const q = (v: string) => (/[\s#"'`]/.test(v) ? `"${v}"` : v);
  await Bun.write(envFile, `OPENAI_BASE_URL=${q(url)}\nOPENAI_API_KEY=${q(key)}\nMODEL=${q(model)}\n`, { mode: 0o600 });
}

const ASK = "└ cho phép? [y]es / [n]o / [a]lways ";

async function main() {
  // Config belongs to the harness, never to the cwd or the process env (Bun loads the cwd .env into process.env).
  const envFile = process.env.HARNESS_ENV_FILE || join(import.meta.dir, "..", ".env");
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
    if (!(await Bun.file(envFile).exists())) await setup(envFile, ask);
    cfg = loadConfig(parseEnv(await Bun.file(envFile).text()));
  } catch (e) {
    console.error(`Error: ${errText(e)} (${envFile})`);
    process.exit(1);
  }

  // The key must not reach commands the model runs: Bun.spawn gets a copy of process.env (shell.ts, search.ts).
  if (cfg.apiKey) for (const [k, v] of Object.entries(process.env)) if (v === cfg.apiKey) delete process.env[k];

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
        out(e.delta);
        break;
      case "tool_start":
        out(`\n${styleText("cyan", formatToolStart(e.call))}\n`);
        break;
      case "tool_end":
        out(`${styleText(e.error ? "red" : "dim", formatToolEnd(e.result, e.error))}\n`);
        break;
      case "error": // one line, no stack
        console.error(styleText("red", `\nError: ${errText(e.error).replace(/\s+/g, " ")}`));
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
  const shutdown = (code: number) =>
    (closing ??= (async () => {
      agent.abort();
      await last; // the agent gives a running tool ~1s to clean up
      process.exit(code);
    })());
  process.on("SIGINT", () => (busy ? agent.abort() : void shutdown(0)));
  for (const s of ["SIGTERM", "SIGHUP"] as const) process.on(s, () => void shutdown(0));
  process.on("uncaughtException", (e) => {
    console.error(`Error: ${errText(e)}`);
    void shutdown(1);
  });

  let host = cfg.baseUrl;
  try { host = new URL(cfg.baseUrl).host; } catch {}
  out(`harness · model ${model} · ${host}\ncwd ${process.cwd()} · /model · /exit · ctrl+c dừng lượt\n`);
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
    else if (m.name === "exit") await shutdown(0);
    else if (m.name === "model") {
      if (m.args) {
        model = m.args;
        current = createProvider({ ...cfg, model }); // this session only: the file is never rewritten
      }
      out(`model: ${model}\n`);
    } else out(`lệnh không có: /${m.name}\n`);
  }
  await shutdown(0); // stdin closed
}

if (import.meta.main) await main();
