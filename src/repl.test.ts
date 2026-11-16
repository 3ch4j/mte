// Coordinator-owned black-box tests for the REPL (index.ts + ui.ts), PR 6 plan, docs/architecture.md §7.
// Implementers: don't edit or delete these on your own; raise disagreements with the coordinator.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format → L3 errors → L4 real-world edges (end to end).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkGit, loadConfig } from "./index.ts";
import { formatToolEnd, formatToolStart, parseApproval, routeInput } from "./ui.ts";

const call = (name: string, args: object) => ({ id: "c1", type: "function" as const, function: { name, arguments: JSON.stringify(args) } });
const baseEnv = { OPENAI_BASE_URL: "http://localhost:1/v1", OPENAI_API_KEY: "sk-test", MODEL: "test-model" };

let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "repl-"))); });
afterEach(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {} });

describe("L1 contract basics", () => {
  test("parseApproval understands y / n / a, and an empty answer is a safe no", () => {
    for (const s of ["y", "Y", "yes", " yes "]) expect(parseApproval(s)).toBe("yes");
    for (const s of ["n", "no", "N", ""]) expect(parseApproval(s)).toBe("no");
    for (const s of ["a", "always", "A"]) expect(parseApproval(s)).toBe("always");
    expect(parseApproval("maybe")).toBeNull(); // the UI asks again
  });

  test("routeInput: idle text is a prompt; while running it steers; '>>' queues a follow-up; '/x' is a command", () => {
    expect(routeInput("fix the bug", false)).toEqual({ kind: "prompt", text: "fix the bug" });
    expect(routeInput("stop, do X", true)).toEqual({ kind: "steer", text: "stop, do X" });
    expect(routeInput(">> then run the tests", true)).toEqual({ kind: "followUp", text: "then run the tests" });
    expect(routeInput("/exit", false)).toEqual({ kind: "command", name: "exit", args: "" });
    expect(routeInput("/model gpt-x", true)).toEqual({ kind: "command", name: "model", args: "gpt-x" });
  });

  test("loadConfig reads the .env variables", () => {
    const c = loadConfig({ ...baseEnv, CONTEXT_WINDOW: "64000" });
    expect(c).toMatchObject({ baseUrl: "http://localhost:1/v1", apiKey: "sk-test", model: "test-model", contextWindow: 64000 });
  });

  test("importing index.ts does not start the REPL (it only runs as the entry point)", async () => {
    // the imports at the top of this file already loaded it; if it had started reading stdin, bun test would hang here
    expect(typeof loadConfig).toBe("function");
  });
});

describe("L2 format", () => {
  test("formatToolStart shows the tool and its key argument on ONE line", () => {
    expect(formatToolStart(call("shell", { command: "bun test" }))).toContain("shell");
    expect(formatToolStart(call("shell", { command: "bun test" }))).toContain("bun test");
    expect(formatToolStart(call("read", { path: "src/a.ts" }))).toContain("src/a.ts");
    expect(formatToolStart(call("search", { pattern: "function chat" }))).toContain("function chat");
    const multi = formatToolStart(call("shell", { command: "echo a\necho b" }));
    expect(multi).not.toContain("\n");
  });

  test("formatToolStart keeps a huge argument short", () => {
    const line = formatToolStart(call("write", { path: "x.ts", content: "z".repeat(5_000) }));
    expect(line.length).toBeLessThanOrEqual(160);
    expect(line).toContain("x.ts");
  });

  test("formatToolEnd shows the first lines and counts the hidden ones exactly", () => {
    const out = formatToolEnd(["l1", "l2", "l3", "l4", "l5", "l6"].join("\n"), false);
    expect(out).toContain("l1");
    expect(out).not.toContain("l6");
    expect(out).toMatch(/\+3 dòng ẩn/); // 6 lines, 3 shown
    expect(formatToolEnd("only one line", false)).not.toMatch(/ẩn/);
  });

  test("loadConfig: API key may be empty (local routers), CONTEXT_WINDOW defaults, timeouts come from the env", () => {
    const c = loadConfig({ ...baseEnv, OPENAI_API_KEY: "", IDLE_TIMEOUT_MS: "5000", CONNECT_TIMEOUT_MS: "600000" });
    expect(c.apiKey).toBe("");
    expect(c.contextWindow).toBe(128000);
    expect(c).toMatchObject({ idleTimeoutMs: 5000, connectTimeoutMs: 600000 });
  });
});

describe("L3 errors", () => {
  test("loadConfig names the missing variable", () => {
    expect(() => loadConfig({ ...baseEnv, MODEL: "" })).toThrow(/\bMODEL\b/);
    expect(() => loadConfig({ ...baseEnv, OPENAI_BASE_URL: undefined as any })).toThrow(/OPENAI_BASE_URL/);
  });

  test("loadConfig rejects numbers that are not numbers, naming the variable", () => {
    expect(() => loadConfig({ ...baseEnv, CONTEXT_WINDOW: "lots" })).toThrow(/CONTEXT_WINDOW/);
    expect(() => loadConfig({ ...baseEnv, IDLE_TIMEOUT_MS: "-1" })).toThrow(/IDLE_TIMEOUT_MS/);
  });

  test("routeInput ignores blank lines and an empty follow-up", () => {
    expect(routeInput("   ", false)).toBeNull();
    expect(routeInput(">>   ", true)).toBeNull();
  });

  test("checkGit warns outside a git repo (undo needs git) and is quiet inside one", async () => {
    const outside = await checkGit(dir);
    expect(outside.ok).toBe(false);
    expect(outside.message).toMatch(/git init/);
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    expect((await checkGit(dir)).ok).toBe(true);
  });

  test("formatToolEnd marks an error result as an error", () => {
    expect(formatToolEnd("Error: kaboom", true)).not.toBe(formatToolEnd("Error: kaboom", false));
  });
});

// ---------- end to end: the real entry point against a fake router ----------
type Reply = { text?: string; tool?: { name: string; args: object } };
function fakeRouter(replies: Reply[]) {
  const bodies: any[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      bodies.push(await req.json());
      const r = replies[bodies.length - 1] ?? { text: "no more scripted replies" };
      const chunks: string[] = [];
      const d = (o: object) => chunks.push(`data: ${JSON.stringify(o)}\n\n`);
      if (r.text) d({ choices: [{ index: 0, delta: { content: r.text } }] });
      if (r.tool) d({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_e2e", type: "function", function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } }] } }] });
      d({ choices: [{ index: 0, delta: {}, finish_reason: r.tool ? "tool_calls" : "stop" }] });
      chunks.push("data: [DONE]\n\n");
      return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://localhost:${server.port}/v1`, bodies, stop: () => server.stop(true) };
}

function repl(env: Record<string, string>, cwd: string) {
  const entry = join(import.meta.dir, "index.ts");
  // a minimal OS environment (so the user's real .env / OPENAI_* never leak in), plus the test's variables
  const os: Record<string, string> = {};
  for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE", "TMPDIR"]) if (process.env[k]) os[k] = process.env[k]!;
  const proc = Bun.spawn([process.execPath, entry], { cwd, env: { ...os, ...env, NO_COLOR: "1" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  let out = "";
  (async () => { const dec = new TextDecoder(); for await (const c of proc.stdout as any) out += dec.decode(c); })();
  (async () => { const dec = new TextDecoder(); for await (const c of proc.stderr as any) out += dec.decode(c); })();
  const waitFor = async (re: RegExp, ms = 8_000) => {
    for (const t0 = Date.now(); !re.test(out); await Bun.sleep(25)) if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output so far:\n${out}`);
  };
  const send = (line: string) => { proc.stdin.write(line + "\n"); proc.stdin.flush(); };
  return { proc, waitFor, send, get out() { return out; } };
}

describe("L4 real-world edges", () => {
  test("a full session: banner, a streamed answer, /exit with code 0", async () => {
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    const r = fakeRouter([{ text: "Hello from the fake model" }]);
    try {
      const s = repl({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "sk-e2e", MODEL: "fake-model" }, dir);
      await s.waitFor(/fake-model/); // the banner names the model
      s.send("hi there");
      await s.waitFor(/Hello from the fake model/);
      expect(r.bodies[0].messages.at(-1)).toEqual({ role: "user", content: "hi there" });
      s.send("/exit");
      expect(await Promise.race([s.proc.exited, Bun.sleep(5_000).then(() => "hung")])).toBe(0);
    } finally { r.stop(); }
  }, 20_000);

  test("a dangerous tool asks [y/n/a], runs after 'y', and its result goes back to the model", async () => {
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    const r = fakeRouter([{ tool: { name: "shell", args: { command: "echo e2e-ok" } } }, { text: "done, it printed" }]);
    try {
      const s = repl({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "", MODEL: "fake-model" }, dir);
      await s.waitFor(/fake-model/);
      s.send("run it");
      await s.waitFor(/\[y\]es/i); // the approval prompt
      expect(s.out).toContain("echo e2e-ok"); // the user sees what will run before saying yes
      s.send("y");
      await s.waitFor(/done, it printed/);
      const toolMsg = r.bodies[1].messages.find((m: any) => m.role === "tool");
      expect(toolMsg.content).toContain("e2e-ok");
      s.send("/exit");
      expect(await Promise.race([s.proc.exited, Bun.sleep(5_000).then(() => "hung")])).toBe(0);
    } finally { r.stop(); }
  }, 25_000);

  test("answering 'n' denies the tool: it never runs, and the model is told", async () => {
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    const r = fakeRouter([{ tool: { name: "write", args: { path: "hacked.txt", content: "x" } } }, { text: "ok, I won't" }]);
    try {
      const s = repl({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "", MODEL: "fake-model" }, dir);
      await s.waitFor(/fake-model/);
      s.send("write it");
      await s.waitFor(/\[y\]es/i);
      s.send("n");
      await s.waitFor(/ok, I won't/);
      expect(await Bun.file(join(dir, "hacked.txt")).exists()).toBe(false);
      expect(r.bodies[1].messages.find((m: any) => m.role === "tool").content).toMatch(/denied|declined/i);
      s.send("/exit");
      await Promise.race([s.proc.exited, Bun.sleep(5_000)]);
    } finally { r.stop(); }
  }, 25_000);

  test("outside a git repo it warns at startup but still works", async () => {
    const r = fakeRouter([{ text: "still fine" }]);
    try {
      const s = repl({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "", MODEL: "fake-model" }, dir);
      await s.waitFor(/git init/);
      s.send("hello");
      await s.waitFor(/still fine/);
      s.send("/exit");
      await Promise.race([s.proc.exited, Bun.sleep(5_000)]);
    } finally { r.stop(); }
  }, 20_000);

  test("a missing MODEL exits non-zero with a clear message, not a stack trace", async () => {
    const s = repl({ OPENAI_BASE_URL: "http://localhost:1/v1", OPENAI_API_KEY: "" }, dir);
    const code = await Promise.race([s.proc.exited, Bun.sleep(8_000).then(() => "hung")]);
    expect(code).not.toBe(0);
    expect(code).not.toBe("hung");
    expect(s.out).toMatch(/\bMODEL\b/);
    expect(s.out).not.toMatch(/^\s+at .+:\d+:\d+/m); // no stack frames
  }, 15_000);

  test("the shell tool never hands the router API key to the commands it runs", async () => {
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    const r = fakeRouter([{ tool: { name: "shell", args: { command: `bun -e "console.log('key=' + (process.env.OPENAI_API_KEY ?? 'none'))"` } } }, { text: "checked" }]);
    try {
      const s = repl({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "sk-super-secret-123", MODEL: "fake-model" }, dir);
      await s.waitFor(/fake-model/);
      s.send("check env");
      await s.waitFor(/\[y\]es/i);
      s.send("y");
      await s.waitFor(/checked/);
      const toolOut = r.bodies[1].messages.find((m: any) => m.role === "tool").content;
      expect(toolOut).toContain("key=none");
      expect(toolOut).not.toContain("sk-super-secret-123");
      s.send("/exit");
      await Promise.race([s.proc.exited, Bun.sleep(5_000)]);
    } finally { r.stop(); }
  }, 25_000);
});
