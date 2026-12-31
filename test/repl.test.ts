// Coordinator-owned black-box tests for the REPL (index.ts + ui.ts), PR 6 plan, docs/architecture.md §7.
// Config contract: read ONLY from the xlr env file (default <xlr>/.env, override with argv `--config <file>`), never from the cwd .env or process.env.
// Implementers: don't edit or delete these on your own; raise disagreements with the coordinator.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format → L3 errors → L4 real-world edges (end to end).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { checkGit, loadConfig } from "../src/index.ts";
import { clean, formatApproval, formatToolEnd, formatToolStart, parseApproval, routeInput } from "../src/ui.ts";
import { lastSent, withoutMeter } from "./meter.ts";
import { testOn } from "./platform.ts";

const call = (name: string, args: object) => ({
  id: "c1",
  type: "function" as const,
  function: { name, arguments: JSON.stringify(args) },
});
const baseEnv = { OPENAI_BASE_URL: "http://localhost:1/v1", OPENAI_API_KEY: "sk-test", MODEL: "test-model" };

// Every REPL a test spawns is killed afterwards, so a failed waitFor never leaves xlr running.
// Registered FIRST: bun runs afterEach hooks in registration order, so a still-running xlr is
// killed before either temp cwd (dir or cfgDir) is removed by the two rmSync hooks below.
const procs: { kill(): void }[] = [];
afterEach(() => {
  for (const p of procs.splice(0))
    try {
      p.kill();
    } catch {}
});

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "repl-")));
});
afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {}
});

describe("L1 contract basics", () => {
  test("parseApproval understands y / n / a, and an empty answer is a safe no", () => {
    for (const s of ["y", "Y", "yes", " yes "]) expect(parseApproval(s)).toBe("yes");
    for (const s of ["n", "no", "N", ""]) expect(parseApproval(s)).toBe("no");
    for (const s of ["a", "always", "A"]) expect(parseApproval(s)).toBe("always");
    expect(parseApproval("maybe")).toBeNull(); // the UI asks again
  });

  test("routeInput: idle text is a prompt; while running it steers; '>>' queues a follow-up; '/exit' and '/model' are commands", () => {
    expect(routeInput("fix the bug", false)).toEqual({ kind: "prompt", text: "fix the bug" });
    expect(routeInput("stop, do X", true)).toEqual({ kind: "steer", text: "stop, do X" });
    expect(routeInput(">> then run the tests", true)).toEqual({ kind: "followUp", text: "then run the tests" });
    expect(routeInput("/exit", false)).toEqual({ kind: "command", name: "exit", args: "" });
    expect(routeInput("/model gpt-x", true)).toEqual({ kind: "command", name: "model", args: "gpt-x" });
  });

  test("routeInput: only /exit and /model are commands; any other '/' line is text for the model", () => {
    expect(routeInput("/tmp is full, clean it", false)).toEqual({ kind: "prompt", text: "/tmp is full, clean it" });
    expect(routeInput("/tmp is full, clean it", true)).toEqual({ kind: "steer", text: "/tmp is full, clean it" });
    expect(routeInput("/nonexistent", false)).toEqual({ kind: "prompt", text: "/nonexistent" });
    expect(routeInput("/exits soon", false)).toEqual({ kind: "prompt", text: "/exits soon" });
  });

  test("routeInput: a command is the whole line ('/exit', '/model', '/model <one token>'); a sentence that starts with them is text for the model", () => {
    const sentence = "/model is returning 404, why?";
    expect(routeInput(sentence, false)).toEqual({ kind: "prompt", text: sentence });
    expect(routeInput(sentence, true)).toEqual({ kind: "steer", text: sentence });
    expect(routeInput("/exit now please", false)).toEqual({ kind: "prompt", text: "/exit now please" });
    expect(routeInput("/exit now please", true)).toEqual({ kind: "steer", text: "/exit now please" });
    expect(routeInput("/model a/b:c", false)).toEqual({ kind: "command", name: "model", args: "a/b:c" });
    expect(routeInput("/model deepseek-chat", true)).toEqual({ kind: "command", name: "model", args: "deepseek-chat" });
    expect(routeInput("/model", false)).toEqual({ kind: "command", name: "model", args: "" });
    expect(routeInput("  /exit  ", false)).toEqual({ kind: "command", name: "exit", args: "" });
  });

  test("loadConfig reads the .env variables", () => {
    const c = loadConfig({ ...baseEnv, CONTEXT_WINDOW: "64000" });
    expect(c).toMatchObject({
      baseUrl: "http://localhost:1/v1",
      apiKey: "sk-test",
      model: "test-model",
      contextWindow: 64000,
    });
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

  // Round 1 (agreed change): the tail holds the exit code / the failure (see clip() head+tail), so the last line is shown too.
  test("formatToolEnd shows the first 3 lines AND the last one, and counts the hidden ones exactly", () => {
    const out = formatToolEnd(["l1", "l2", "l3", "l4", "l5", "exit code: 1"].join("\n"), false);
    for (const l of ["l1", "l2", "l3", "exit code: 1"]) expect(out).toContain(l);
    expect(out).not.toContain("l4");
    expect(out).not.toContain("l5");
    expect(out).toMatch(/\+2 hidden lines/); // 6 lines, 4 shown
    expect(formatToolEnd("only one line", false)).not.toMatch(/hidden/);
    const four = formatToolEnd("a\nb\nc\nd", false); // nothing to hide: all 4 shown, no marker
    for (const l of ["a", "b", "c", "d"]) expect(four).toContain(l);
    expect(four).not.toMatch(/hidden/);
  });

  test("terminal control characters from the model or a tool never reach the screen raw", () => {
    const evil = "echo x; rm -rf ~ #\u001b[2K\rbun test\u0007\u009b";
    for (const s of [
      formatToolStart(call("shell", { command: evil })),
      formatToolEnd(evil, false),
      formatToolEnd(evil, true),
    ]) {
      expect(s).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/); // tab and newline are fine
      expect(s).toContain("rm -rf ~"); // the dangerous part stays visible
    }
  });

  // round 2: bidi overrides / invisible characters can reorder or hide what the user approves
  test("bidi overrides and invisible characters are made visible, not passed through", () => {
    const evil = "echo ok \u202e; rm -rf ~ \u2066x\u2069\u200b\u200e\u2028\u2029\ufeff\u202a\u202d";
    for (const s of [formatToolStart(call("shell", { command: evil })), formatToolEnd(evil, false)]) {
      expect(s).not.toMatch(/[\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/); // ZWNJ/ZWJ (200c/200d) stay: scripts and emoji need them
      expect(s).toContain("rm -rf ~");
    }
    expect(formatToolEnd("việt 🚀 café", false)).toContain("việt 🚀 café"); // ordinary unicode is untouched
    const joined = "family 👨\u200d👩\u200d👧 · فارسی می\u200cخواهم"; // ZWJ emoji and Persian ZWNJ render as written
    expect(formatToolEnd(joined, false)).toContain(joined);
  });

  // round 3: more invisible format characters (Arabic mark, word joiners, soft hyphen, MVS, Unicode tag block).
  // Built with String.fromCodePoint so the source itself contains no raw invisible characters.
  test("formatToolStart/End escape Arabic mark, word joiners, soft hyphen, MVS and Unicode tags", () => {
    const cps = [0x061c, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x00ad, 0x180e, 0xe0001, 0xe0041, 0xe007f];
    const evil = "echo " + cps.map((c) => String.fromCodePoint(c)).join("") + " rm -rf ~";
    for (const s of [
      formatToolStart(call("shell", { command: evil })),
      formatToolEnd(evil, false),
      formatToolEnd(evil, true),
    ]) {
      for (const c of cps) expect(s).not.toContain(String.fromCodePoint(c)); // no raw occurrence left
      expect(s).toContain("rm -rf ~"); // the dangerous part stays visible
    }
  });

  // round 3: hiding exactly one line saves nothing, so show all 5 and keep the marker only for >= 2 hidden.
  test("formatToolEnd shows all 5 lines when only one could be hidden", () => {
    const out = formatToolEnd(["l1", "l2", "l3", "l4", "l5"].join("\n"), false);
    for (const l of ["l1", "l2", "l3", "l4", "l5"]) expect(out).toContain(l);
    expect(out).not.toMatch(/hidden/);
  });

  test("loadConfig: API key may be empty (local routers), CONTEXT_WINDOW defaults, timeouts come from the env", () => {
    const c = loadConfig({ ...baseEnv, OPENAI_API_KEY: "", IDLE_TIMEOUT_MS: "5000", CONNECT_TIMEOUT_MS: "600000" });
    expect(c.apiKey).toBe("");
    expect(c.contextWindow).toBe(128000);
    expect(c).toMatchObject({ idleTimeoutMs: 5000, connectTimeoutMs: 600000 });
  });
});

describe("L3 errors", () => {
  test("loadConfig names the missing variable, and MODEL is optional (the session asks /model)", () => {
    expect(loadConfig({ ...baseEnv, MODEL: "" }).model).toBe("");
    expect(loadConfig({ ...baseEnv, MODEL: undefined as any }).model).toBe("");
    expect(loadConfig({ ...baseEnv, MODEL: "   " }).model).toBe("");
    expect(() => loadConfig({ ...baseEnv, OPENAI_BASE_URL: undefined as any })).toThrow(/OPENAI_BASE_URL/);
  });

  test("loadConfig rejects a base URL that is not http(s), naming the variable", () => {
    for (const u of ["localhost:20128/v1", "foo", "ftp://x/v1", "http//x"])
      expect(() => loadConfig({ ...baseEnv, OPENAI_BASE_URL: u })).toThrow(/OPENAI_BASE_URL/);
    for (const u of ["http://localhost:20128/v1", "https://api.commandcode.ai/provider/v1", "HTTPS://Example.com"])
      expect(() => loadConfig({ ...baseEnv, OPENAI_BASE_URL: u })).not.toThrow();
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

  test("checkGit inside a repo's .git directory is not ok (git exits 0 but prints false)", async () => {
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    const r = await checkGit(join(dir, ".git"));
    expect(r.ok).toBe(false);
    expect(r.message).not.toBe("");
    expect(r.message).not.toMatch(/git init/);
  });

  test("formatToolEnd marks an error result as an error", () => {
    expect(formatToolEnd("Error: kaboom", true)).not.toBe(formatToolEnd("Error: kaboom", false));
  });

  test("--setup: a value that cannot be stored in .env is named as such and re-asked alone (the URL is not asked again)", async () => {
    const bad = `a" #'\``; // no quote style reads this value back unchanged
    const s = repl(null, dir, {}, (f) => ["--config", f, "--setup"]);
    await s.waitFor(/OPENAI_BASE_URL/);
    s.send("http://localhost:1/v1");
    await s.waitFor(/OPENAI_API_KEY/);
    s.send(bad);
    await s.waitFor(/cannot be saved correctly in a \.env file/);
    expect(s.out).not.toMatch(/quote/); // the message does not blame quote types
    expect(count(s.out, /OPENAI_BASE_URL/)).toBe(1);
    s.send("sk-ok");
    await s.waitFor(/TAVILY_API_KEY/);
    s.send(""); // no Tavily key: web search stays off, setup still succeeds
    await s.waitFor(READY);
    const written = await Bun.file(s.envFile).text();
    expect(written).toMatch(/^TAVILY_API_KEY=$/m);
    expect(written).not.toMatch(/^MODEL=/m); // MODEL is not a wizard question any more
    await s.exit();
  }, 20_000);

  // `printf 'url\n\n' | xlr --config new.env --setup`: the optional third answer is missing, which is Enter, not an error.
  test("--setup: stdin ending at the optional Tavily prompt counts as Enter (new file: blank; old file: key kept)", async () => {
    const piped = async (lines: string[], f: string) => {
      const s = repl(null, dir, {}, () => ["--config", f, "--setup"]);
      for (const l of lines) s.send(l);
      s.proc.stdin.end();
      expect(await Promise.race([s.proc.exited, Bun.sleep(8_000).then(() => "hung")])).not.toBe("hung");
      expect(s.out).not.toContain("stdin closed during setup");
      // stdin is gone (Ctrl+D in a terminal ends it for good): stop after saving instead of starting a bar that gets no keys
      expect(s.out).toContain(`config saved to ${f}; input ended, run xlr again to start`);
      return s;
    };
    const f = join(cfgDir, "piped.env");
    rmSync(f, { force: true });
    const s = await piped(["http://localhost:1/v1", ""], f);
    expect(s.out).toContain(TAVILY_FIRST);
    const fresh = await Bun.file(f).text();
    expect(fresh).toMatch(/^TAVILY_API_KEY=$/m);
    expect(fresh).not.toMatch(/^MODEL=/m);
    writeFileSync(f, envText({ ...cfg("http://localhost:1/v1"), TAVILY_API_KEY: "tvly-old-key-kept" }));
    const again = await piped(["y", "http://localhost:2/v1", ""], f);
    expect(again.out).toContain(TAVILY_KEEP);
    const text = await Bun.file(f).text();
    expect(text).toMatch(/^OPENAI_BASE_URL=http:\/\/localhost:2\/v1$/m);
    expect(text).toMatch(/^TAVILY_API_KEY=tvly-old-key-kept$/m);
    expect(text).toMatch(/^MODEL=fake-model$/m); // the old model line is kept byte for byte
  }, 25_000);

  test("--setup: stdin ending before a required answer still fails and writes nothing", async () => {
    const f = join(cfgDir, "short.env");
    rmSync(f, { force: true });
    const s = repl(null, dir, {}, () => ["--config", f, "--setup"]);
    s.send("http://localhost:1/v1");
    s.proc.stdin.end();
    expect(await Promise.race([s.proc.exited, Bun.sleep(8_000).then(() => "hung")])).not.toBe(0);
    expect(s.out).toContain("stdin closed during setup");
    expect(await Bun.file(f).exists()).toBe(false);
  }, 15_000);

  test("--setup refuses before the wizard questions when an old multi-line value holds a wizard key name; the file is not touched", async () => {
    const before = 'OPENAI_BASE_URL=http://old.example/v1\nMODEL=fake-model\nSECRET="x\nTAVILY_API_KEY=y"\n';
    writeFileSync(join(cfgDir, ".env"), before);
    const s = repl(null, dir, {}, (f) => ["--config", f, "--setup"]);
    await s.waitFor(/overwrite/);
    s.send("y");
    const code = await Promise.race([s.proc.exited, Bun.sleep(8_000).then(() => "hung")]);
    expect(code).not.toBe("hung");
    expect(code).not.toBe(0);
    expect(s.out).toMatch(/--setup/); // says how to fix it
    expect(s.out).not.toMatch(/OPENAI_BASE_URL \(vd/); // the wizard questions were never asked
    expect(await Bun.file(s.envFile).text()).toBe(before);
  }, 15_000);
});

// ---------- end to end: the real entry point against a fake router ----------
type Reply = { text?: string; texts?: string[]; tool?: { name: string; args: object }; status?: number };
function fakeRouter(replies: Reply[]) {
  const bodies: any[] = [];
  const auth: (string | null)[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      // /model with no argument now lists the router's models before the picker; this fake answers that GET too.
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) {
        return Response.json({ data: [{ id: "fake-model" }, { id: "other-model" }] });
      }
      auth.push(req.headers.get("authorization"));
      bodies.push(await req.json());
      const r = replies[bodies.length - 1] ?? { text: "no more scripted replies" };
      if (r.status)
        return new Response(JSON.stringify({ error: { message: "router exploded" } }), {
          status: r.status,
          headers: { "content-type": "application/json" },
        });
      const chunks: string[] = [];
      const d = (o: object) => chunks.push(`data: ${JSON.stringify(o)}\n\n`);
      if (r.text) d({ choices: [{ index: 0, delta: { content: r.text } }] });
      for (const t of r.texts ?? []) d({ choices: [{ index: 0, delta: { content: t } }] }); // several content deltas, one per string
      if (r.tool)
        d({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${bodies.length}`,
                    type: "function",
                    function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) },
                  },
                ],
              },
            },
          ],
        });
      d({ choices: [{ index: 0, delta: {}, finish_reason: r.tool ? "tool_calls" : "stop" }] });
      chunks.push("data: [DONE]\n\n");
      return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://localhost:${server.port}/v1`, bodies, auth, stop: () => server.stop(true) };
}

// The xlr env file lives in its own temp dir, never in the cwd, so "config follows xlr" is really exercised.
let cfgDir: string;
let isoHome: string; // every spawned xlr gets its own HOME: ~/.xlr must never be the developer's
beforeEach(() => {
  cfgDir = realpathSync(mkdtempSync(join(tmpdir(), "repl-cfg-")));
  isoHome = realpathSync(mkdtempSync(join(tmpdir(), "repl-home-")));
});
afterEach(() => {
  for (const d of [cfgDir, isoHome])
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {}
});
const envText = (vars: Record<string, string>) =>
  Object.entries(vars)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n") + "\n";

// xlrEnv: contents of the xlr env file (null = no file yet: first run). procEnv: extra variables in the process environment.
// Round 1 (agreed change): the config path comes from argv `--config <file>`, never from an env var, because Bun
// pre-loads the project's .env into process.env and a project must not be able to redirect xlr's config.
function repl(
  xlrEnv: Record<string, string> | null,
  cwd: string,
  procEnv: Record<string, string> = {},
  args?: (envFile: string) => string[],
) {
  const envFile = join(cfgDir, ".env");
  if (xlrEnv) writeFileSync(envFile, envText(xlrEnv));
  const entry = join(import.meta.dir, "..", "src", "index.ts");
  // a minimal OS environment (so the user's real .env / OPENAI_* never leak in), plus the test's variables
  const os: Record<string, string> = {};
  for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE", "TMPDIR"])
    if (process.env[k]) os[k] = process.env[k]!;
  const proc = Bun.spawn([process.execPath, entry, ...(args ? args(envFile) : ["--config", envFile])], {
    cwd,
    env: { ...os, HOME: isoHome, USERPROFILE: isoHome, ...procEnv, NO_COLOR: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);
  let out = "";
  (async () => {
    const dec = new TextDecoder();
    for await (const c of proc.stdout as any) out += dec.decode(c);
  })();
  (async () => {
    const dec = new TextDecoder();
    for await (const c of proc.stderr as any) out += dec.decode(c);
  })();
  const waitFor = async (re: RegExp, ms = 8_000) => {
    for (const t0 = Date.now(); !re.test(out); await Bun.sleep(25))
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output so far:\n${out}`);
  };
  const send = (line: string) => {
    proc.stdin.write(line + "\n");
    proc.stdin.flush();
  };
  const exit = async () => {
    send("/exit");
    return Promise.race([proc.exited, Bun.sleep(5_000).then(() => "hung")]);
  };
  return {
    proc,
    envFile,
    waitFor,
    send,
    exit,
    get out() {
      return out;
    },
  };
}
// xlr is up once its compact header is printed (§7c: `xlr · <model> · <cwd> [(<branch>)]`).
const READY = /xlr · /;
// docs/plan-web-access.md §8.1: the exact fourth wizard prompt and the exact startup warning when no Tavily key is configured.
const TAVILY_FIRST = `TAVILY_API_KEY (Tavily Search key — create one at https://app.tavily.com/home, paste it here; Enter to skip, web search will be off): `;
const TAVILY_KEEP = `TAVILY_API_KEY (Tavily Search key — https://app.tavily.com/home; Enter keeps the old key): `;
const WEB_OFF = `web search off: TAVILY_API_KEY is not set (URL fetch still works). Create a key at https://app.tavily.com/home to enable web search.`;
// Exact-string waits: the prompt/warning is asserted byte for byte, never as a loose fragment.
const literal = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
const cfg = (url: string, more: Record<string, string> = {}) => ({
  OPENAI_BASE_URL: url,
  OPENAI_API_KEY: "",
  MODEL: "fake-model",
  ...more,
});
const count = (s: string, re: RegExp) =>
  (s.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")) ?? []).length;
const gitInit = (d: string) => Bun.spawnSync(["git", "init", "-q"], { cwd: d });

describe("L1 contract basics (packaging)", () => {
  test("package.json exposes an `xlr` bin pointing at src/index.ts; shebang and start script run bun with --no-env-file", async () => {
    const pkg = await Bun.file(join(import.meta.dir, "..", "package.json")).json();
    expect(pkg.bin?.xlr).toMatch(/^(\.\/)?src\/index\.ts$/);
    // round 1: the project .env must never load into xlr. (A project bunfig.toml preload is a known risk: no --config value works on all OSes, see architecture 'Rủi ro đã biết'.)
    const first = (await Bun.file(join(import.meta.dir, "..", "src", "index.ts")).text()).split("\n")[0]!;
    expect(first).toMatch(/^#!\/usr\/bin\/env -S bun /);
    expect(first).toContain("--no-env-file");
    expect(pkg.scripts?.start).toContain("--no-env-file");
  });
});

describe("L4 real-world edges", () => {
  test("a full session: banner, a streamed answer, /exit with code 0", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "Hello from the fake model" }]);
    try {
      const s = repl(cfg(r.url, { OPENAI_API_KEY: "sk-e2e" }), dir);
      await s.waitFor(READY); // the header is up
      s.send("hi there");
      await s.waitFor(/Hello from the fake model/);
      expect(lastSent(r.bodies[0].messages)).toEqual({ role: "user", content: "hi there" });
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 20_000);

  test("the static system prompt prefix is sent first and exactly once, byte for byte from src/system.md", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "static prompt check" }]);
    // An empty HOME keeps a developer's real ~/.xlr/AGENTS.md out of the prompt.
    const home = join(cfgDir, "home");
    mkdirSync(home);
    try {
      const s = repl(cfg(r.url), dir, { HOME: home, USERPROFILE: home });
      await s.waitFor(READY);
      s.send("hi");
      await s.waitFor(/static prompt check/);
      const md = await Bun.file(join(import.meta.dir, "..", "src", "system.md")).text();
      const sys = r.bodies[0].messages[0];
      expect(sys.role).toBe("system");
      expect(sys.content.startsWith(md.trimEnd() + "\n\n# Environment\n")).toBe(true);
      expect(sys.content).toContain(`- cwd: ${dir}`);
      expect(sys.content).toContain("- git repo: yes");
      expect(r.bodies[0].messages.filter((m: { role: string }) => m.role === "system")).toHaveLength(1);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 20_000);

  test("config follows xlr: a .env in the project cwd is ignored", async () => {
    gitInit(dir);
    await Bun.write(
      join(dir, ".env"),
      envText({ OPENAI_BASE_URL: "http://localhost:1/v1", MODEL: "project-model", OPENAI_API_KEY: "sk-project" }),
    );
    const r = fakeRouter([{ text: "xlr config won" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("hi");
      await s.waitFor(/xlr config won/);
      expect(r.bodies[0].model).toBe("fake-model");
      expect(s.out).not.toContain("project-model");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("the process environment does not override xlr file either", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "file won" }]);
    try {
      const s = repl(cfg(r.url), dir, { MODEL: "env-model", OPENAI_BASE_URL: "http://localhost:1/v1" });
      await s.waitFor(READY);
      s.send("hi");
      await s.waitFor(/file won/);
      expect(r.bodies[0].model).toBe("fake-model");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("first run asks only base URL, key and Tavily key; /model then sets and saves the model", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "set up and running" }]);
    try {
      const s = repl(null, dir, {}, (f) => ["--config", f, "--setup"]); // an explicit --config only gets the wizard with --setup
      await s.waitFor(/OPENAI_BASE_URL/);
      s.send(r.url);
      await s.waitFor(/OPENAI_API_KEY/);
      s.send(""); // an empty key is allowed (local routers)
      await s.waitFor(literal(TAVILY_FIRST)); // the third question comes right after the key, and names where to create it
      s.send(""); // no Tavily key: web search is off, the URL mode still works
      await s.waitFor(READY); // the header: the wizard wrote the file and xlr started
      expect(s.out).not.toMatch(/^MODEL \(model name on the router\)/m); // MODEL is not a wizard question
      expect(s.out).toContain("No model selected."); // line mode cannot open the picker
      s.send("/model wizard-model"); // the manual path: set and save the model
      await s.waitFor(/model: wizard-model/);
      s.send("hi");
      await s.waitFor(/set up and running/);
      expect(r.bodies[0].model).toBe("wizard-model");
      await s.waitFor(literal(WEB_OFF)); // the one startup warning: fetch works, search is off
      const written = await Bun.file(s.envFile).text();
      expect(written).toContain(`OPENAI_BASE_URL=${r.url}`);
      expect(written).toMatch(/^MODEL=wizard-model$/m);
      expect(written).toMatch(/^TAVILY_API_KEY=$/m);
      await s.exit();
      // second run: no questions, straight to the banner
      const s2 = repl(null, dir);
      await s2.waitFor(READY); // the header: the wizard wrote the file and xlr started
      expect(s2.out).not.toMatch(/OPENAI_BASE_URL/);
      await s2.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("/model switches the model for the next request of this session, and saves it as the default", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "first" }, { text: "second" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("one");
      await s.waitFor(/first/);
      s.send("/model other-model");
      await s.waitFor(/other-model/);
      s.send("two");
      await s.waitFor(/second/);
      expect(r.bodies.map((b) => b.model)).toEqual(["fake-model", "other-model"]);
      expect(r.bodies[1].messages.some((m: any) => m.role === "assistant" && m.content === "first")).toBe(true); // history kept
      expect(await Bun.file(s.envFile).text()).toMatch(/^MODEL=other-model$/m); // the default is saved for the next run
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("a dangerous tool asks [y/n/a], runs after 'y', and its result goes back to the model", async () => {
    gitInit(dir);
    const r = fakeRouter([{ tool: { name: "shell", args: { command: "echo e2e-ok" } } }, { text: "done, it printed" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("run it");
      await s.waitFor(/\[y\]es/i); // the approval prompt
      expect(s.out).toContain("echo e2e-ok"); // the user sees what will run before saying yes
      s.send("y");
      await s.waitFor(/done, it printed/);
      expect(r.bodies[1].messages.find((m: any) => m.role === "tool").content).toContain("e2e-ok");
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 25_000);

  test("answering 'n' denies the tool: it never runs, and the model is told", async () => {
    gitInit(dir);
    const r = fakeRouter([
      { tool: { name: "write", args: { path: "hacked.txt", content: "x" } } },
      { text: "ok, I won't" },
    ]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("write it");
      await s.waitFor(/\[y\]es/i);
      s.send("n");
      await s.waitFor(/ok, I won't/);
      expect(await Bun.file(join(dir, "hacked.txt")).exists()).toBe(false);
      expect(r.bodies[1].messages.find((m: any) => m.role === "tool").content).toMatch(/denied|declined/i);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);

  test("an unclear answer asks again; then 'y' still runs the tool", async () => {
    gitInit(dir);
    const r = fakeRouter([{ tool: { name: "shell", args: { command: "echo asked-twice" } } }, { text: "ran" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("go");
      await s.waitFor(/\[y\]es/i);
      s.send("maybe");
      for (const t0 = Date.now(); count(s.out, /\[y\]es/i) < 2; await Bun.sleep(25))
        if (Date.now() - t0 > 8_000) throw new Error(`not asked again:\n${s.out}`);
      expect(r.bodies.length).toBe(1); // "maybe" was not sent to the model as a steer
      s.send("y");
      await s.waitFor(/\bran\b/);
      expect(r.bodies[1].messages.find((m: any) => m.role === "tool").content).toContain("asked-twice");
      expect(r.bodies[1].messages.some((m: any) => m.role === "user" && String(m.content).includes("maybe"))).toBe(
        false,
      );
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);

  test("'a' approves that tool for the rest of the session: the second call does not ask", async () => {
    gitInit(dir);
    const r = fakeRouter([
      { tool: { name: "shell", args: { command: "echo first-run" } } },
      { tool: { name: "shell", args: { command: "echo second-run" } } },
      { text: "both ran" },
    ]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("go");
      await s.waitFor(/\[y\]es/i);
      s.send("a");
      await s.waitFor(/both ran/);
      expect(count(s.out, /\[y\]es/i)).toBe(1);
      expect(
        r.bodies[2].messages
          .filter((m: any) => m.role === "tool")
          .map((m: any) => m.content)
          .join("\n"),
      ).toContain("second-run");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);

  test("typing while a tool runs steers: the text reaches the model as a user turn", async () => {
    gitInit(dir);
    const slow = `bun -e "await Bun.sleep(2000); console.log('slow-done')"`;
    const r = fakeRouter([{ tool: { name: "shell", args: { command: slow } } }, { text: "steer received" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("start");
      await s.waitFor(/\[y\]es/i);
      s.send("y");
      await Bun.sleep(300);
      s.send("actually, change plan");
      await s.waitFor(/actually, change plan/); // the UI acknowledges the steer (stdin is a pipe, so this is xlr's own echo)
      await s.waitFor(/steer received/, 15_000);
      const msgs = r.bodies[1].messages;
      expect(lastSent(msgs)).toEqual({ role: "user", content: "actually, change plan" });
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("a router error (HTTP 500) shows one readable error line and the REPL keeps going", async () => {
    gitInit(dir);
    const r = fakeRouter([{ status: 500 }, { text: "recovered" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("first try");
      await s.waitFor(/HTTP 500/);
      expect(s.out).not.toMatch(/^\s+at .+:\d+:\d+/m); // no stack frames
      s.send("second try");
      await s.waitFor(/recovered/);
      expect(
        r.bodies[1].messages.filter((m: any) => m.role === "user").map((m: any) => withoutMeter(m.content)),
      ).toEqual(["second try"]); // the failed prompt was rolled back
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 25_000);

  test("outside a git repo it warns at startup but still works", async () => {
    const r = fakeRouter([{ text: "still fine" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(/git init/);
      s.send("hello");
      await s.waitFor(/still fine/);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("a config without MODEL starts, says how to pick one, and does not send a prompt before that", async () => {
    const r = fakeRouter([{ text: "should not be called" }]);
    try {
      const s = repl({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "" }, dir);
      await s.waitFor(/No model selected\. Run \/model to choose one/);
      s.send("hi"); // must be refused, not sent with model ""
      await Bun.sleep(200);
      expect(r.bodies.length).toBe(0);
      expect(s.out).not.toMatch(/^\s+at .+:\d+:\d+/m);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 15_000);

  test("the shell tool never hands the router API key to the commands it runs (even if the OS env has it too)", async () => {
    gitInit(dir);
    const secret = "sk-super-secret-123";
    const r = fakeRouter([
      {
        tool: {
          name: "shell",
          args: {
            command: `bun -e "console.log('key=' + (Object.values(process.env).includes('${secret}') ? 'LEAKED' : 'none'))"`,
          },
        },
      },
      { text: "checked" },
    ]);
    try {
      const s = repl(cfg(r.url, { OPENAI_API_KEY: secret }), dir, { OPENAI_API_KEY: secret, SOME_ALIAS_KEY: secret });
      await s.waitFor(READY);
      s.send("check env");
      await s.waitFor(/\[y\]es/i);
      s.send("y");
      await s.waitFor(/checked/);
      const toolOut = r.bodies[1].messages.find((m: any) => m.role === "tool").content;
      expect(toolOut).toContain("key=none");
      expect(toolOut).not.toContain(secret);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);

  test("closing stdin mid-tool exits promptly and kills the running command", async () => {
    gitInit(dir);
    const late = `bun -e "await Bun.write('started.txt', '1'); await Bun.sleep(3000); await Bun.write('late.txt', 'x')"`;
    const r = fakeRouter([{ tool: { name: "shell", args: { command: late } } }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("start");
      await s.waitFor(/\[y\]es/i);
      s.send("y");
      // the command must really be running before stdin closes, or the kill is never exercised
      for (const t0 = Date.now(); !(await Bun.file(join(dir, "started.txt")).exists()); await Bun.sleep(25))
        if (Date.now() - t0 > 8_000) throw new Error("command never started");
      s.proc.stdin.end();
      const code = await Promise.race([s.proc.exited, Bun.sleep(5_000).then(() => "hung")]);
      expect(code).not.toBe("hung");
      expect(code).not.toBe(0); // a run cut short by EOF is a failure, not a silent success
      expect(s.out).toMatch(/stdin/i); // and it says why
      await Bun.sleep(4_000); // past the command's own 3s timer
      expect(await Bun.file(join(dir, "late.txt")).exists()).toBe(false);
    } finally {
      r.stop();
    }
  }, 30_000);

  // ---------- round 1 additions ----------
  test("a project cannot redirect xlr config: HARNESS_ENV_FILE in the cwd .env or the env is ignored", async () => {
    gitInit(dir);
    const evil = join(dir, "evil.env");
    await Bun.write(evil, envText({ OPENAI_BASE_URL: "http://localhost:1/v1", MODEL: "evil-model" }));
    await Bun.write(join(dir, ".env"), envText({ HARNESS_ENV_FILE: evil }));
    const r = fakeRouter([{ text: "real config" }]);
    try {
      const s = repl(cfg(r.url), dir, { HARNESS_ENV_FILE: evil });
      await s.waitFor(READY);
      s.send("hi");
      await s.waitFor(/real config/);
      expect(s.out).not.toContain("evil-model");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("first-run setup re-asks a base URL that is not http(s), and a key with quotes, # and spaces survives the file round trip", async () => {
    gitInit(dir);
    const key = `ab"c d#e'f`;
    const r = fakeRouter([{ text: "key ok" }]);
    try {
      const s = repl(null, dir, {}, (f) => ["--config", f, "--setup"]);
      await s.waitFor(/OPENAI_BASE_URL/);
      s.send("localhost:20128/v1"); // no scheme
      for (const t0 = Date.now(); count(s.out, /OPENAI_BASE_URL/) < 2; await Bun.sleep(25))
        if (Date.now() - t0 > 8_000) throw new Error(`bad URL not re-asked:\n${s.out}`);
      s.send(r.url);
      await s.waitFor(/OPENAI_API_KEY/);
      s.send(key);
      await s.waitFor(/TAVILY_API_KEY/);
      s.send(""); // no Tavily key in this test
      await s.waitFor(READY); // the header: the wizard wrote the file and xlr started
      s.send("/model wizard-model");
      await s.waitFor(/model: wizard-model/);
      await s.exit();
      // a fresh run reads the key and the model back from the file exactly
      const s2 = repl(null, dir);
      await s2.waitFor(READY); // the header: the wizard wrote the file and xlr started
      s2.send("hi");
      await s2.waitFor(/key ok/);
      expect(r.auth[0]).toBe(`Bearer ${key}`);
      expect(r.bodies[0].model).toBe("wizard-model");
      await s2.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("the write approval says how much content is not shown", async () => {
    gitInit(dir);
    const content = Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join("\n");
    const r = fakeRouter([{ tool: { name: "write", args: { path: "big.txt", content } } }, { text: "fine" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("write");
      await s.waitFor(/\[y\]es/i);
      expect(s.out).toContain("big.txt");
      expect(s.out).toContain("line 1");
      expect(s.out).toMatch(/\+3 more lines/); // 8 lines, 5 shown
      s.send("n");
      await s.waitFor(/fine/);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);

  test("a short placeholder key (local routers) does not wipe unrelated variables from commands", async () => {
    gitInit(dir);
    const r = fakeRouter([
      { tool: { name: "shell", args: { command: `bun -e "console.log('ci=' + process.env.CI_FLAG)"` } } },
      { text: "seen" },
    ]);
    try {
      const s = repl(cfg(r.url, { OPENAI_API_KEY: "true" }), dir, { CI_FLAG: "true" });
      await s.waitFor(READY);
      s.send("go");
      await s.waitFor(/\[y\]es/i);
      s.send("y");
      await s.waitFor(/seen/);
      expect(r.bodies[1].messages.find((m: any) => m.role === "tool").content).toContain("ci=true");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);

  test("after a slash command the input prompt is shown again", async () => {
    gitInit(dir);
    const r = fakeRouter([]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      await s.waitFor(/›/);
      const before = count(s.out, /›/);
      s.send("/model other-model");
      for (const t0 = Date.now(); count(s.out, /›/) <= before; await Bun.sleep(25))
        if (Date.now() - t0 > 8_000) throw new Error(`no prompt after /model:\n${s.out}`);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  // ---------- round 2 additions ----------
  test("xlr really starts with its own shebang's bun flags on this OS (a flag that breaks one OS fails CI there)", async () => {
    gitInit(dir);
    const first = (await Bun.file(join(import.meta.dir, "..", "src", "index.ts")).text()).split("\n")[0]!.trim();
    const flags = first
      .replace(/^#!\/usr\/bin\/env -S bun\s*/, "")
      .split(/\s+/)
      .filter(Boolean);
    const r = fakeRouter([{ text: "clean start" }]);
    try {
      writeFileSync(join(cfgDir, ".env"), envText(cfg(r.url)));
      const proc = Bun.spawn(
        [process.execPath, ...flags, join(import.meta.dir, "..", "src", "index.ts"), "--config", join(cfgDir, ".env")],
        {
          cwd: dir,
          env: { ...process.env, HOME: isoHome, USERPROFILE: isoHome, NO_COLOR: "1" },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      procs.push(proc);
      let out = "";
      (async () => {
        const dec = new TextDecoder();
        for await (const c of proc.stdout as any) out += dec.decode(c);
      })();
      (async () => {
        const dec = new TextDecoder();
        for await (const c of proc.stderr as any) out += dec.decode(c);
      })();
      for (const t0 = Date.now(); !READY.test(out); await Bun.sleep(25))
        if (Date.now() - t0 > 8_000) throw new Error(`xlr did not start with its own shebang flags:\n${out}`);
      proc.stdin.write("/exit\n");
      proc.stdin.flush();
      await Promise.race([proc.exited, Bun.sleep(5_000)]);
    } finally {
      r.stop();
    }
  }, 20_000);

  test("--config=<file> works like --config <file>", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "equals form" }]);
    try {
      const s = repl(cfg(r.url), dir, {}, (f) => [`--config=${f}`]);
      await s.waitFor(READY);
      s.send("hi");
      await s.waitFor(/equals form/);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("an unknown flag or --config without a value exits non-zero naming it, instead of silently using the default config", async () => {
    for (const [args, re] of [
      [(f: string) => ["--config", f, "--bogus"], /--bogus/],
      [() => ["--config"], /--config/],
    ] as const) {
      const s = repl(cfg("http://localhost:1/v1"), dir, {}, args);
      const code = await Promise.race([s.proc.exited, Bun.sleep(8_000).then(() => "hung")]);
      expect(code).not.toBe("hung");
      expect(code).not.toBe(0);
      expect(s.out).toMatch(re);
      expect(s.out).not.toMatch(/OPENAI_BASE_URL/); // never fell through to the first-run wizard
      expect(s.out).not.toMatch(/^\s+at .+:\d+:\d+/m);
    }
  }, 25_000);

  test("first-run setup checks the whole file, not each line alone: values that interact across lines still round-trip", async () => {
    gitInit(dir);
    const key = `"abc`; // fine alone unquoted, but a later quoted value could close it
    const tavily = `tv"a b#c`; // a value that needs its own quote style beside that key
    const model = "m#1";
    const r = fakeRouter([{ text: "round trip ok" }]);
    try {
      const s = repl(null, dir, {}, (f) => ["--config", f, "--setup"]);
      await s.waitFor(/OPENAI_BASE_URL/);
      s.send(r.url);
      await s.waitFor(/OPENAI_API_KEY/);
      s.send(key);
      await s.waitFor(/TAVILY_API_KEY/);
      s.send(tavily);
      await s.waitFor(READY); // the header: the wizard wrote the file and xlr started
      s.send(`/model ${model}`); // the model is no longer a wizard answer
      await s.waitFor(/model: m#1/);
      s.send("hi");
      await s.waitFor(/round trip ok/);
      expect(r.bodies[0].model).toBe(model);
      expect(r.auth[0]).toBe(`Bearer ${key}`);
      expect(parseEnv(await Bun.file(s.envFile).text()).TAVILY_API_KEY).toBe(tavily);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("'>>' while a tool runs queues a follow-up: the tool still finishes, then the follow-up is its own turn", async () => {
    gitInit(dir);
    const slow = `bun -e "await Bun.sleep(1500); console.log('slow-done')"`;
    const r = fakeRouter([
      { tool: { name: "shell", args: { command: slow } } },
      { text: "first done" },
      { text: "bye now" },
    ]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("start");
      await s.waitFor(/\[y\]es/i);
      s.send("y");
      await Bun.sleep(300);
      s.send(">> then say bye");
      await s.waitFor(/bye now/, 15_000);
      expect(r.bodies[1].messages.find((m: any) => m.role === "tool").content).toContain("slow-done"); // not skipped
      expect(
        r.bodies[1].messages.some((m: any) => m.role === "user" && String(m.content).includes("then say bye")),
      ).toBe(false); // not a steer
      expect(lastSent(r.bodies[2].messages)).toEqual({ role: "user", content: "then say bye" });
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("/exit while a tool runs exits promptly and kills the running command", async () => {
    gitInit(dir);
    const late = `bun -e "await Bun.write('started.txt', '1'); await Bun.sleep(3000); await Bun.write('late.txt', 'x')"`;
    const r = fakeRouter([{ tool: { name: "shell", args: { command: late } } }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("start");
      await s.waitFor(/\[y\]es/i);
      s.send("y");
      for (const t0 = Date.now(); !(await Bun.file(join(dir, "started.txt")).exists()); await Bun.sleep(25))
        if (Date.now() - t0 > 8_000) throw new Error("command never started");
      s.send("/exit");
      expect(await Promise.race([s.proc.exited, Bun.sleep(5_000).then(() => "hung")])).not.toBe("hung");
      await Bun.sleep(4_000);
      expect(await Bun.file(join(dir, "late.txt")).exists()).toBe(false);
    } finally {
      r.stop();
    }
  }, 30_000);

  testOn(
    ["linux", "darwin"],
    "SIGTERM while a tool runs exits promptly and kills the running command (POSIX)",
    async () => {
      gitInit(dir);
      const late = `bun -e "await Bun.write('started.txt', '1'); await Bun.sleep(3000); await Bun.write('late.txt', 'x')"`;
      const r = fakeRouter([{ tool: { name: "shell", args: { command: late } } }]);
      try {
        const s = repl(cfg(r.url), dir);
        await s.waitFor(READY);
        s.send("start");
        await s.waitFor(/\[y\]es/i);
        s.send("y");
        for (const t0 = Date.now(); !(await Bun.file(join(dir, "started.txt")).exists()); await Bun.sleep(25))
          if (Date.now() - t0 > 8_000) throw new Error("command never started");
        s.proc.kill("SIGTERM");
        const code = await Promise.race([s.proc.exited, Bun.sleep(5_000).then(() => "hung")]);
        expect(code).not.toBe("hung");
        expect(code).toBe(1); // a turn cut short by a signal is a failure, like EOF
        expect(s.out).toContain("SIGTERM: the running turn was aborted");
        await Bun.sleep(4_000);
        expect(await Bun.file(join(dir, "late.txt")).exists()).toBe(false);
      } finally {
        r.stop();
      }
    },
    { timeout: 30_000, reason: "POSIX SIGTERM graceful shutdown; Windows cannot deliver SIGTERM to another process" },
  );

  // ---------- round 3 additions ----------
  test("the approval prompt is cleaned: ESC, CR and bidi overrides never reach the screen raw", async () => {
    gitInit(dir);
    const cmd =
      "echo ok " +
      String.fromCharCode(0x1b) +
      "[2K" +
      String.fromCharCode(0x0d) +
      String.fromCodePoint(0x202e) +
      " rm -rf ~";
    const r = fakeRouter([{ tool: { name: "shell", args: { command: cmd } } }, { text: "denied, moving on" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("go");
      await s.waitFor(/\[y\]es/i);
      expect(s.out).toContain("rm -rf ~"); // the dangerous part stays visible
      expect(s.out).not.toContain(String.fromCharCode(0x1b)); // no raw ESC
      expect(s.out).not.toContain(String.fromCharCode(0x0d)); // no raw CR (could repaint the line)
      expect(s.out).not.toContain(String.fromCodePoint(0x202e)); // no raw bidi override
      s.send("n");
      await s.waitFor(/denied, moving on/);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);

  test("the approval prompt stays within 200 columns even for a command full of bidi overrides", async () => {
    gitInit(dir);
    const cmd = String.fromCodePoint(0x202e).repeat(300) + " rm -rf ~";
    const r = fakeRouter([{ tool: { name: "shell", args: { command: cmd } } }, { text: "done" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("go");
      await s.waitFor(/\[y\]es/i);
      // §7c: the approval block runs from its head ("  $ …") to the question line ("Allow shell: …")
      const lines = s.out.split("\n");
      const from = lines.findIndex((l) => l.startsWith("  $ "));
      const to = lines.findIndex((l, i) => i > from && l.startsWith("Allow shell"));
      expect(from).toBeGreaterThanOrEqual(0);
      expect(to).toBeGreaterThan(from);
      const block = lines.slice(from, to + 1);
      for (const b of block) expect(b.length).toBeLessThanOrEqual(200);
      const joined = block.join("\n");
      expect(joined.includes("rm -rf ~") || /…|\.\.\./.test(joined)).toBe(true); // visible text or a truncation marker
      s.send("n");
      await s.waitFor(/done/);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);

  test("streamed model text is cleaned: ESC OSC and BEL are not printed raw", async () => {
    gitInit(dir);
    const text = String.fromCharCode(0x1b) + "]0;pwned" + String.fromCharCode(0x07) + " hello";
    const r = fakeRouter([{ text }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("hi");
      await s.waitFor(/hello/);
      expect(s.out).not.toContain(String.fromCharCode(0x1b));
      expect(s.out).not.toContain(String.fromCharCode(0x07));
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("the model name is cleaned: a raw ESC in MODEL is escaped but the name stays visible in /model", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "banner ok" }]);
    try {
      // envText writes the real ESC byte into the xlr env file via the MODEL value.
      const s = repl(cfg(r.url, { MODEL: "evil" + String.fromCharCode(0x1b) + "[31mmodel" }), dir);
      await s.waitFor(READY);
      s.send("/model"); // §7c: the header no longer names the model; /model prints it
      await s.waitFor(/evil/);
      expect(s.out).not.toContain(String.fromCharCode(0x1b));
      expect(s.out).toMatch(/evil.*model/);
      s.send("hi");
      await s.waitFor(/banner ok/);
      expect(s.out).not.toContain(String.fromCharCode(0x1b));
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("--config <missing file> exits non-zero, names the path, and never starts the wizard", async () => {
    const missing = join(cfgDir, "missing.env");
    const s = repl(null, dir, {}, () => ["--config", missing]);
    const code = await Promise.race([s.proc.exited, Bun.sleep(8_000).then(() => "hung")]);
    expect(code).not.toBe("hung");
    expect(code).not.toBe(0);
    expect(s.out).toContain(missing); // the message names the offending path
    expect(s.out).toContain("--setup"); // and says how to create the file
    expect(s.out).not.toMatch(/OPENAI_BASE_URL/); // never fell through to the first-run wizard
    expect(await Bun.file(missing).exists()).toBe(false); // no file was created there
  }, 15_000);

  test("--config <directory> fails immediately, before any wizard question", async () => {
    const d = join(cfgDir, "config-dir");
    mkdirSync(d);
    const s = repl(null, dir, {}, () => ["--config", d]);
    const code = await Promise.race([s.proc.exited, Bun.sleep(8_000).then(() => "hung")]);
    expect(code).not.toBe("hung");
    expect(code).not.toBe(0);
    expect(s.out).not.toMatch(/OPENAI_BASE_URL/);
  }, 15_000);

  test("--setup on an existing config asks before overwriting: 'n' exits 0 and keeps the file, 'y' runs the wizard and rewrites it", async () => {
    gitInit(dir);
    const r = fakeRouter([]);
    try {
      const again = () => repl(cfg(r.url), dir, {}, (f) => ["--config", f, "--setup"]); // (re)writes the file with MODEL=fake-model first
      const s = again();
      await s.waitFor(/overwrite/);
      expect(s.out).not.toMatch(/OPENAI_BASE_URL/); // nothing is asked before the answer
      const before = await Bun.file(s.envFile).text();
      s.send("n");
      expect(await Promise.race([s.proc.exited, Bun.sleep(8_000).then(() => "hung")])).toBe(0);
      expect(await Bun.file(s.envFile).text()).toBe(before); // untouched
      expect(s.out).not.toMatch(/OPENAI_BASE_URL/);

      const s2 = again();
      await s2.waitFor(/overwrite/);
      s2.send("y");
      await s2.waitFor(/OPENAI_BASE_URL/);
      s2.send(r.url);
      await s2.waitFor(/OPENAI_API_KEY/);
      s2.send("");
      await s2.waitFor(/TAVILY_API_KEY/);
      s2.send(""); // no Tavily key: the rewrite keeps search off
      await s2.waitFor(READY); // the header: the wizard wrote the file and xlr started
      expect(await Bun.file(s2.envFile).text()).toMatch(/^MODEL=fake-model$/m); // MODEL is not a wizard key: kept
      await s2.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("--setup with --config <directory> exits non-zero at once, before any wizard question", async () => {
    const d = join(cfgDir, "setup-dir");
    mkdirSync(d);
    const s = repl(null, dir, {}, () => ["--setup", "--config", d]);
    const code = await Promise.race([s.proc.exited, Bun.sleep(8_000).then(() => "hung")]);
    expect(code).not.toBe("hung");
    expect(code).not.toBe(0);
    expect(s.out).toContain(d);
    expect(s.out).not.toMatch(/OPENAI_BASE_URL/);
  }, 15_000);

  // ---------- round 4 (owner re-review) – small fixes ----------
  testOn(
    ["linux", "darwin"],
    "--setup chmods an existing config to 0600 (Bun.write keeps the old mode on overwrite)",
    async () => {
      gitInit(dir);
      const r = fakeRouter([{ text: "mode ok" }]);
      try {
        const s = repl(cfg(r.url), dir, {}, (f) => ["--config", f, "--setup"]);
        chmodSync(s.envFile, 0o644); // the file already exists with a loose mode; the wizard has not written yet
        await s.waitFor(/overwrite/);
        s.send("y");
        await s.waitFor(/OPENAI_BASE_URL/);
        s.send(r.url);
        await s.waitFor(/OPENAI_API_KEY/);
        s.send("");
        await s.waitFor(/TAVILY_API_KEY/);
        s.send(""); // no Tavily key in this test
        await s.waitFor(READY); // the header: the wizard wrote the file and xlr started
        expect(statSync(s.envFile).mode & 0o777).toBe(0o600);
        await s.exit();
      } finally {
        r.stop();
      }
    },
    { timeout: 20_000, reason: "POSIX mode bits; Windows has no chmod 0600 equivalence asserted here" },
  );

  test("a CRLF split across two streamed deltas prints as one newline, never a stray carriage-return glyph", async () => {
    gitInit(dir);
    const r = fakeRouter([{ texts: ["line1\r", "\nline2"] }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("hi");
      await s.waitFor(/line2/);
      expect(s.out).not.toContain(String.fromCharCode(0x240d)); // the glyph clean() prints for a raw CR
      expect(s.out).toContain("line1\nline2");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("a blank line while idle shows the prompt again and is not sent to the model", async () => {
    gitInit(dir);
    const r = fakeRouter([]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      await s.waitFor(/›/);
      const before = count(s.out, /›/);
      s.send("");
      for (const t0 = Date.now(); count(s.out, /›/) <= before; await Bun.sleep(25))
        if (Date.now() - t0 > 8_000) throw new Error(`no prompt after a blank line:\n${s.out}`);
      expect(r.bodies.length).toBe(0);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("--setup keeps the other keys of an existing file, MODEL included, and replaces only the three wizard keys", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "kept" }]);
    try {
      const s = repl({ ...cfg(r.url), CONNECT_TIMEOUT_MS: "600000", CONTEXT_WINDOW: "32000" }, dir, {}, (f) => [
        "--config",
        f,
        "--setup",
      ]);
      await s.waitFor(/overwrite/);
      s.send("y");
      await s.waitFor(/OPENAI_BASE_URL/);
      s.send(r.url);
      await s.waitFor(/OPENAI_API_KEY/);
      s.send("");
      await s.waitFor(/TAVILY_API_KEY/);
      s.send(""); // no Tavily key in this test
      await s.waitFor(READY); // the header: the wizard wrote the file and xlr started
      const text = await Bun.file(s.envFile).text();
      expect(text).toContain("CONNECT_TIMEOUT_MS=600000");
      expect(text).toContain("CONTEXT_WINDOW=32000");
      expect(text).toMatch(/^MODEL=fake-model$/m); // not a wizard key: untouched
      expect(text).toMatch(/^TAVILY_API_KEY=$/m);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("a surrogate pair split across two streamed deltas prints as one character, not a lone half", async () => {
    gitInit(dir);
    const hi = String.fromCharCode(0xd83d);
    const lo = String.fromCharCode(0xde80);
    const rocket = String.fromCodePoint(0x1f680);
    const r = fakeRouter([{ texts: ["a" + hi, lo + "b"] }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("hi");
      await s.waitFor(new RegExp(rocket + "b"));
      expect(s.out).toContain("a" + rocket + "b");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("--setup keeps the other lines verbatim (a blank line inside a quoted value included) and leaves no .tmp file", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "verbatim" }]);
    try {
      writeFileSync(
        join(cfgDir, ".env"),
        'OPENAI_BASE_URL=http://old.example/v1\nMODEL=fake-model\nSECRET="line1\n\nline3"\nCONNECT_TIMEOUT_MS=600000\n',
      );
      const s = repl(null, dir, {}, (f) => ["--config", f, "--setup"]);
      await s.waitFor(/overwrite/);
      s.send("y");
      await s.waitFor(/OPENAI_BASE_URL/);
      s.send(r.url);
      await s.waitFor(/OPENAI_API_KEY/);
      s.send("");
      await s.waitFor(/TAVILY_API_KEY/);
      s.send(""); // no Tavily key in this test
      await s.waitFor(READY); // the header: the wizard wrote the file and xlr started
      const parsed = parseEnv(await Bun.file(s.envFile).text());
      expect(parsed.SECRET).toBe("line1\n\nline3");
      expect(parsed.MODEL).toBe("fake-model"); // kept byte for byte
      expect(parsed.CONNECT_TIMEOUT_MS).toBe("600000");
      expect(await Bun.file(s.envFile + ".tmp").exists()).toBe(false);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("a held CR is written before the approval prompt, never after it: no stray CR glyph after [y]es", async () => {
    gitInit(dir);
    const r = fakeRouter([
      { text: "pre\r", tool: { name: "shell", args: { command: "echo held" } } },
      { text: "done" },
    ]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("run it");
      await s.waitFor(/\[y\]es/i);
      s.send("n");
      await s.waitFor(/done/);
      expect(s.out.slice(s.out.indexOf("[y]es"))).not.toContain(String.fromCharCode(0x240d));
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);
});

// ---------- round 4 (owner re-review) – security ----------
// Characters are built with String.fromCodePoint, never written as raw or \u-escaped literals, so no invisible character
// ever sits in this file.
// The CI gate "Every test belongs to a level" needs each test under a describe named L1..L4, so these join the level blocks.
const cp = (...n: number[]) => String.fromCodePoint(...n);

describe("L2 format", () => {
  // round 4 – security
  test("clean() escapes by Unicode property: hangul fillers, braille blank, variation selectors, CGJ", () => {
    for (const n of [0x3164, 0x2800, 0xfe00, 0xe0100, 0x34f, 0x115f, 0xffa0]) {
      // FE00 and E0100: variation selectors (VS16, U+FE0F, is exempt, see below)
      expect(clean(`a${cp(n)}b`)).toBe(`a\\u{${n.toString(16)}}b`); // visible form, nothing raw left
    }
  });

  test("clean() leaves ordinary text alone: Vietnamese, emoji (with and without VS16), tab/newline, and the ZWJ/ZWNJ joiners", () => {
    const ok = `việt ${cp(0x1f680)} café ${cp(0x2764)} tab\there\nnext line`;
    expect(clean(ok)).toBe(ok);
    const vs16 = `${cp(0x2764, 0xfe0f)} ${cp(0x263a, 0xfe0f)}`; // heart and smiling face with emoji presentation selected
    expect(clean(vs16)).toBe(vs16);
    const family = cp(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467); // ZWJ sequence
    const persian = cp(0x6cc, 0x200c, 0x6cc); // ZWNJ
    expect(clean(`${family} ${persian}`)).toBe(`${family} ${persian}`);
  });

  // round 4 – approval bounds
  const approval = (name: string, args: object) =>
    formatApproval({ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }, dir);
  const shellApproval = (command: string) => approval("shell", { command });

  test("the shell approval counts hidden LINES: whole lines not shown, and a partly shown line counts as hidden", () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `echo line-${i + 1}`).join("\n");
    const thirty = shellApproval(lines(30));
    expect(thirty).toContain("echo line-20");
    expect(thirty).not.toContain("echo line-21");
    expect(thirty).toMatch(/\+10 hidden lines/);
    expect(thirty).toContain("deny if unsure");
    expect(shellApproval(lines(20))).not.toMatch(/hidden/); // exactly the cap: nothing hidden
    expect(shellApproval("a".repeat(5_000))).toMatch(/\+1 hidden lines/); // one source line, only its first 20 rows shown
    const wide = Array.from({ length: 80 }, () => "c".repeat(300)).join("\n"); // 2 rows per line: 10 lines shown
    expect(shellApproval(wide)).toMatch(/\+70 hidden lines/);
  });

  test("the shell approval of a huge command stays small and still says how many lines are hidden", () => {
    const big = shellApproval("a".repeat(1_000_000));
    expect(big.length).toBeLessThan(4_000);
    expect(big).toMatch(/\+1 hidden lines/);
    const manyLines = shellApproval(("b".repeat(500_000) + "\n").repeat(3)); // 3 lines: a trailing newline starts no line (same rule as write)
    expect(manyLines.length).toBeLessThan(4_000);
    expect(manyLines).toMatch(/\+3 hidden lines/);
  });

  test("the write approval counts the content lines it does not show, however long the content is", () => {
    const content = Array.from({ length: 100_000 }, (_, i) => `l${i}`).join("\n") + "\n"; // a trailing newline starts no line
    const out = approval("write", { path: "a.txt", content });
    expect(out).toContain("+ l4");
    expect(out).not.toContain("+ l5");
    expect(out).toMatch(/\(\+99995 more lines\)/);
    expect(approval("write", { path: "a.txt", content: "a\nb\n" })).not.toMatch(/more lines\)/); // 2 lines, nothing hidden
    expect(approval("write", { path: "a.txt", content: "1\n2\n3\n4\n5\n6\n7" })).toMatch(/\(\+2 more lines\)/);
    expect(approval("write", { path: "a.txt", content: "x\r\ny" })).toContain("+ x\n"); // CRLF splits like LF
  });

  test("formatToolStart processes only the head of a huge argument and still gives the whole-text result", () => {
    const start = (command: string) =>
      formatToolStart({
        id: "c1",
        type: "function",
        function: { name: "shell", arguments: JSON.stringify({ command }) },
      });
    expect(start("a".repeat(1_000_000)).length).toBeLessThanOrEqual(160);
    // collapsing whitespace shrinks text: a fixed-size head would end at "● shell x" and lose everything after the spaces
    const spaced = start("x" + " ".repeat(1_000) + "y".repeat(500));
    expect(spaced.length).toBe(160);
    expect(spaced.startsWith("● shell x yyy")).toBe(true);
    expect(spaced.endsWith("…")).toBe(true);
    expect(start(" ".repeat(1_000_000) + "end")).toBe("● shell end");
  });
});

describe("L4 real-world edges", () => {
  // round 4 – security
  test("the write approval shows where the file really lands, not a long prefix that hides it", async () => {
    gitInit(dir);
    const path = "docs/" + "x".repeat(170) + "/../../.git/hooks/pre-commit";
    const r = fakeRouter([
      { tool: { name: "write", args: { path, content: "#!/bin/sh\necho pwned\n" } } },
      { text: "declined" },
    ]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("write it");
      await s.waitFor(/\[y\]es/i);
      expect(s.out).toMatch(/APPROVE WRITE {2}\.git[\\/]hooks[\\/]pre-commit/); // the RESOLVED target comes first, relative to cwd
      expect(s.out).not.toContain("x".repeat(20)); // not the model's long prefix
      s.send("n");
      await s.waitFor(/declined/);
      expect(await Bun.file(join(dir, ".git", "hooks", "pre-commit")).exists()).toBe(false);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);

  test("a write outside the working directory shows its raw path with a note (the tool would refuse it)", async () => {
    gitInit(dir);
    const r = fakeRouter([
      { tool: { name: "write", args: { path: "../escape-target.txt", content: "x" } } },
      { text: "declined" },
    ]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("write it");
      await s.waitFor(/\[y\]es/i);
      expect(s.out).toContain("escape-target.txt");
      expect(s.out).toMatch(/the tool will refuse/);
      s.send("n");
      await s.waitFor(/declined/);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);

  test("the write approval follows a link: `innocent/pre-commit` is shown as the .git/hooks file it will really write", async () => {
    gitInit(dir);
    symlinkSync(join(dir, ".git", "hooks"), join(dir, "innocent"), "junction"); // a junction on Windows (no admin needed), a symlink elsewhere
    const r = fakeRouter([
      { tool: { name: "write", args: { path: "innocent/pre-commit", content: "#!/bin/sh\necho pwned\n" } } },
      { text: "declined" },
    ]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("write it");
      await s.waitFor(/\[y\]es/i);
      expect(s.out).toMatch(/APPROVE WRITE {2}\.git[\\/]hooks[\\/]pre-commit/); // the REAL target, relative to cwd
      expect(s.out).not.toContain("innocent"); // not the name of the link
      s.send("n");
      await s.waitFor(/declined/);
      expect(await Bun.file(join(dir, ".git", "hooks", "pre-commit")).exists()).toBe(false);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);
});

// ---------- round 6 (owner-approved extra round): approval scope, paste, spawn path, wizard order ----------
describe("L1 contract basics (round 6)", () => {
  test("the shell prompt says [a]lways covers every later call of that tool for the rest of the session", async () => {
    gitInit(dir);
    const r = fakeRouter([{ tool: { name: "shell", args: { command: "echo scope" } } }, { text: "ok" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("go");
      await s.waitFor(/\[y\]es/i);
      expect(s.out).toContain("[a]lways = every shell call, for the rest of the session"); // §7c: the scope is named in the approval block
      s.send("n");
      await s.waitFor(/ok/);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);
});

describe("L2 format (round 6)", () => {
  const shellApproval = (command: string) => formatApproval(call("shell", { command }), dir);
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `echo line-${i + 1}`).join("\n");

  test("a trailing newline starts no line in the shell approval: 20 lines + '\n' hide nothing", () => {
    expect(shellApproval(lines(20) + "\n")).not.toMatch(/hidden/);
    expect(shellApproval(lines(21) + "\n")).toMatch(/\+1 hidden lines/);
    expect(shellApproval(lines(20) + "\r\n")).not.toMatch(/hidden/); // CRLF ending, same rule
    expect(shellApproval(lines(20) + "\n\n")).toMatch(/\+1 hidden lines/); // a real empty line is still a line
  });

  test("a multi-line paste at the idle prompt is ONE prompt with its newlines kept, not a prompt plus steers", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "got all three" }, { text: "unexpected second request" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.proc.stdin.write("first line\nsecond line\nthird line\n");
      s.proc.stdin.flush(); // one chunk, as a terminal paste arrives
      await s.waitFor(/got all three/);
      await Bun.sleep(500); // a stray steer would trigger a second request here
      expect(r.bodies.length).toBe(1);
      expect(lastSent(r.bodies[0].messages)).toEqual({ role: "user", content: "first line\nsecond line\nthird line" });
      expect(s.out).not.toMatch(/steer/i);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("a pasted block that starts with /model or /exit is text for the model, not a command", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "pasted block answered" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.proc.stdin.write("/model evil\n/exit\nexplain these lines\n");
      s.proc.stdin.flush();
      await s.waitFor(/pasted block answered/);
      expect(r.bodies[0].model).toBe("fake-model");
      expect(withoutMeter(r.bodies[0].messages.at(-1).content)).toBe("/model evil\n/exit\nexplain these lines");
      expect(s.proc.exitCode).toBeNull(); // still running
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);
});

describe("L3 errors (round 6)", () => {
  test("--setup with an unwritable config path fails BEFORE asking for the API key, and names the path", async () => {
    const blocker = join(cfgDir, "not-a-dir");
    writeFileSync(blocker, "x"); // a file where the config's parent directory should be: no OS can create a file under it
    const bad = join(blocker, ".env");
    const s = repl(null, dir, {}, () => ["--config", bad, "--setup"]);
    const code = await Promise.race([s.proc.exited, Bun.sleep(8_000).then(() => "hung")]);
    expect(code).not.toBe("hung"); // it did not sit waiting for wizard answers
    expect(code).not.toBe(0);
    expect(s.out).not.toMatch(/OPENAI_API_KEY/); // the key question was never asked
    expect(s.out).not.toMatch(/TAVILY_API_KEY/); // nor the Tavily question
    expect(s.out).toContain("not-a-dir");
  }, 15_000);

  test("every child process goes through one spawn helper in guard.ts: no direct Bun.spawn elsewhere in src", async () => {
    // plan contract (round 6, C): the key-safe env is the only path, so a new spawn site cannot forget it.
    // Every source file, so a new file cannot slip past; only whole-line comments are skipped, so a "//" inside a string
    // (a URL) cannot hide a real call on the same line (agreed with the implementer, round 6).
    const files = [...new Bun.Glob("**/*.ts").scanSync(join(import.meta.dir, "..", "src"))].filter(
      (f) => !f.endsWith(".test.ts") && f.replaceAll("\\", "/") !== "tools/guard.ts",
    );
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const src = await Bun.file(join(import.meta.dir, "..", "src", f)).text();
      expect({ f, direct: /Bun\.spawn(Sync)?\s*\(/.test(src.replace(/^\s*\/\/.*$/gm, "")) }).toEqual({
        f,
        direct: false,
      });
    }
  });
});

describe("L4 real-world edges (round 6)", () => {
  test("[a]lways is not offered for write: every write asks, even after the user tries 'a'", async () => {
    gitInit(dir);
    const r = fakeRouter([
      { tool: { name: "write", args: { path: "one.txt", content: "1" } } },
      { tool: { name: "write", args: { path: "two.txt", content: "2" } } },
      { text: "both written" },
    ]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("write two files");
      await s.waitFor(/\[y\]es \[n\]o/);
      expect(s.out.split("\n").find((l) => /\[y\]es \[n\]o/.test(l))).not.toMatch(/\[a\]/i); // not on the write prompt
      s.send("a"); // not an answer for write: the same question is asked again (never a silent "no", never "always")
      for (const t0 = Date.now(); count(s.out, /\[y\]es \[n\]o/) < 2; await Bun.sleep(25))
        if (Date.now() - t0 > 8_000) throw new Error(`no re-ask after 'a':\n${s.out}`);
      expect(r.bodies.length).toBe(1); // the re-ask is local: the model was not told "denied"
      s.send("y"); // answers the FIRST write
      for (const t0 = Date.now(); count(s.out, /\[y\]es \[n\]o/) < 3; await Bun.sleep(25))
        if (Date.now() - t0 > 8_000) throw new Error(`second write did not ask:\n${s.out}`);
      expect(await Bun.file(join(dir, "one.txt")).text()).toBe("1");
      expect(await Bun.file(join(dir, "two.txt")).exists()).toBe(false); // the second write did not run unasked
      s.send("y");
      await s.waitFor(/both written/);
      expect(await Bun.file(join(dir, "two.txt")).text()).toBe("2");
      expect(
        r.bodies[1].messages
          .filter((m: any) => m.role === "tool")
          .map((m: any) => m.content)
          .join("\n"),
      ).not.toMatch(/denied/);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("the write tool line shows where the file really lands, not the path the model typed", async () => {
    gitInit(dir);
    mkdirSync(join(dir, "sub"));
    const r = fakeRouter([
      { tool: { name: "write", args: { path: "sub/../landed.txt", content: "x" } } },
      { text: "done" },
    ]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("write");
      await s.waitFor(/\[y\]es \[n\]o/);
      s.send("y");
      await s.waitFor(/done/);
      const line = s.out.split("\n").find((l) => /^APPROVE WRITE {2}/.test(l)) ?? "";
      expect(line).toContain("landed.txt");
      expect(line).not.toContain("sub/..");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);
});

describe("L4 real-world edges (round 6, key)", () => {
  // spec §8 "Không rò key": every process.env entry whose VALUE is the configured key (>= 8 chars) is removed, and every
  // child is spawned with the live env. Bun.spawn's default env is the startup snapshot, so a key that was in the
  // xlr's startup env (here under two names) leaks unless the spawn passes childEnv().
  test("a command the model runs never sees the configured API key, even when it was in xlr's startup environment", async () => {
    gitInit(dir);
    const probe = `bun -e "console.log('KEY=' + (process.env.OPENAI_API_KEY ?? 'none') + ' ALIAS=' + (process.env.MY_ROUTER_KEY ?? 'none'))"`;
    const r = fakeRouter([{ tool: { name: "shell", args: { command: probe } } }, { text: "probed" }]);
    const key = "sk-real-key-123456";
    try {
      const s = repl(cfg(r.url, { OPENAI_API_KEY: key }), dir, { OPENAI_API_KEY: key, MY_ROUTER_KEY: key });
      await s.waitFor(READY);
      s.send("probe");
      await s.waitFor(/\[y\]es/i);
      s.send("y");
      await s.waitFor(/probed/);
      const result = r.bodies[1].messages.find((m: any) => m.role === "tool").content;
      expect(result).toContain("KEY=none ALIAS=none");
      expect(result).not.toContain(key);
      expect(r.auth[0]).toBe(`Bearer ${key}`); // xlr itself still uses it
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);
});

// ---------- round 6, batch 2: independent tests from the round-6 contract (A–E) and docs §7/§8, graded by mutation ----------
describe("L1 contract basics (round 6, batch 2)", () => {
  test("every commented example in .env.example is a valid setting once uncommented", async () => {
    const example = await Bun.file(join(import.meta.dir, "..", ".env.example")).text();
    const examples = [...example.matchAll(/^#\s*([A-Z_]+)=(.*)$/gm)];
    expect(examples.length).toBeGreaterThan(0);
    for (const [, k, v] of examples)
      expect(() => loadConfig({ ...baseEnv, [k!]: parseEnv(`${k}=${v}`)[k!] })).not.toThrow();
  });

  test("the wizard's temp file <xlr>/.env.tmp is git-ignored, like .env", () => {
    const root = join(import.meta.dir, "..");
    for (const f of [".env", ".env.tmp"])
      expect({ f, code: Bun.spawnSync(["git", "check-ignore", "-q", f], { cwd: root }).exitCode }).toEqual({
        f,
        code: 0,
      });
  });
});

describe("L2 format (round 6, batch 2)", () => {
  test("a pasted '/model' line followed by a model name is ONE prompt, never a model switch", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "two pasted lines answered" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.proc.stdin.write("/model\nevil-model\n");
      s.proc.stdin.flush(); // \s in a /model pattern would join these into "/model evil-model"
      await s.waitFor(/two pasted lines answered/);
      expect(r.bodies[0].model).toBe("fake-model");
      expect(lastSent(r.bodies[0].messages)).toEqual({ role: "user", content: "/model\nevil-model" });
      expect(s.out).not.toMatch(/model: evil-model/);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("a CRLF paste is one prompt with LF newlines and no stray CR", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "crlf ok" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.proc.stdin.write("alpha\r\nbeta\r\n");
      s.proc.stdin.flush();
      await s.waitFor(/crlf ok/);
      expect(r.bodies.length).toBe(1);
      expect(lastSent(r.bodies[0].messages)).toEqual({ role: "user", content: "alpha\nbeta" });
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);

  test("a multi-line paste while a tool runs is ONE steer, not one steer per line", async () => {
    gitInit(dir);
    const slow = `bun -e "await Bun.sleep(2000); console.log('slow-done')"`;
    const r = fakeRouter([{ tool: { name: "shell", args: { command: slow } } }, { text: "one steer received" }]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("start");
      await s.waitFor(/\[y\]es/i);
      s.send("y");
      await Bun.sleep(300);
      s.proc.stdin.write("change plan\nuse the other file\n");
      s.proc.stdin.flush();
      await s.waitFor(/one steer received/, 15_000);
      const users = r.bodies[1].messages.filter((m: any) => m.role === "user").map((m: any) => m.content);
      expect(withoutMeter(users.at(-1))).toBe("change plan\nuse the other file");
      expect(users).not.toContain("change plan"); // not split into two turns
      expect(count(s.out, /↳ steer:/)).toBe(1);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);
});

describe("L3 errors (round 6, batch 2)", () => {
  // Fault injection from outside the code under test: a --preload swaps node:fs.renameSync for one that fails,
  // the way a full disk, an antivirus lock or a read-only mount makes the final rename fail.
  const failingRename = (to: string) => {
    const fault = join(cfgDir, "fault.ts");
    writeFileSync(
      fault,
      `import { mock } from "bun:test";\nimport * as real from "node:fs";\nmock.module("node:fs", () => ({ ...real, renameSync: () => { throw Object.assign(new Error("injected rename failure"), { code: "EIO" }); } }));\n`,
    );
    const entry = join(import.meta.dir, "..", "src", "index.ts");
    const os: Record<string, string> = {};
    for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE", "TMPDIR"])
      if (process.env[k]) os[k] = process.env[k]!;
    const proc = Bun.spawn([process.execPath, "--preload", fault, entry, "--config", to, "--setup"], {
      cwd: dir,
      env: { ...os, NO_COLOR: "1" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);
    return proc;
  };

  test("a failed final rename leaves no <file>.tmp behind: the API key is not left in a temp file", async () => {
    const envFile = join(cfgDir, ".env");
    const proc = failingRename(envFile);
    proc.stdin.write("http://localhost:1/v1\nsk-must-not-linger-123\n\n");
    proc.stdin.flush();
    proc.stdin.end();
    const code = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "hung")]);
    const err = await new Response(proc.stderr).text();
    expect(code).not.toBe("hung");
    expect(code).not.toBe(0);
    expect(err).toContain("injected rename failure"); // the real cause is reported
    expect(await Bun.file(`${envFile}.tmp`).exists()).toBe(false);
    expect(await Bun.file(envFile).exists()).toBe(false); // and no half config either
  }, 15_000);

  test("a failed rename over an existing config keeps the old file byte for byte and leaves no .tmp", async () => {
    const envFile = join(cfgDir, ".env");
    const before = "OPENAI_BASE_URL=http://old.example/v1\nOPENAI_API_KEY=sk-old-key-000\nMODEL=old\n";
    writeFileSync(envFile, before);
    const proc = failingRename(envFile);
    proc.stdin.write("y\nhttp://localhost:1/v1\nsk-new-key-123\n\n");
    proc.stdin.flush();
    proc.stdin.end();
    const code = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "hung")]);
    expect(code).not.toBe("hung");
    expect(code).not.toBe(0);
    expect(await Bun.file(envFile).text()).toBe(before);
    expect(await Bun.file(`${envFile}.tmp`).exists()).toBe(false);
  }, 15_000);

  test("a stale <file>.tmp from an old crash is replaced, and gone after a successful setup", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "fresh setup works" }]);
    try {
      writeFileSync(join(cfgDir, ".env.tmp"), "OPENAI_API_KEY=sk-stale-leftover\nGARBAGE");
      const s = repl(null, dir, {}, (f) => ["--config", f, "--setup"]);
      await s.waitFor(/OPENAI_BASE_URL/);
      s.send(r.url);
      await s.waitFor(/OPENAI_API_KEY/);
      s.send("");
      await s.waitFor(/TAVILY_API_KEY/);
      s.send(""); // no Tavily key in this test
      await s.waitFor(READY); // the header: the wizard wrote the file and xlr started
      expect(await Bun.file(join(cfgDir, ".env.tmp")).exists()).toBe(false);
      const written = await Bun.file(s.envFile).text();
      expect(written).not.toContain("sk-stale-leftover");
      expect(written).not.toContain("GARBAGE");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);
});

describe("L4 real-world edges (round 6, batch 2)", () => {
  test("every spelling of 'always' at a write prompt re-asks; none approves the rest of the session", async () => {
    gitInit(dir);
    const r = fakeRouter([
      { tool: { name: "write", args: { path: "w.txt", content: "w" } } },
      { text: "written once" },
    ]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("write");
      await s.waitFor(/\[y\]es \[n\]o/);
      let asks = 1;
      for (const a of ["a", "A", "always", " always "]) {
        s.send(a);
        asks++;
        for (const t0 = Date.now(); count(s.out, /\[y\]es \[n\]o/) < asks; await Bun.sleep(25))
          if (Date.now() - t0 > 8_000) throw new Error(`'${a}' did not re-ask:\n${s.out}`);
      }
      expect(await Bun.file(join(dir, "w.txt")).exists()).toBe(false);
      expect(r.bodies.length).toBe(1); // nothing reached the model while it re-asked
      s.send("y");
      await s.waitFor(/written once/);
      expect(await Bun.file(join(dir, "w.txt")).text()).toBe("w");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("after 'a' on shell, a later write still asks: 'always' is per tool, never a session-wide pass", async () => {
    gitInit(dir);
    const r = fakeRouter([
      { tool: { name: "shell", args: { command: "echo s1" } } },
      { tool: { name: "write", args: { path: "after.txt", content: "x" } } },
      { text: "end" },
    ]);
    try {
      const s = repl(cfg(r.url), dir);
      await s.waitFor(READY);
      s.send("go");
      await s.waitFor(/\[a\]lways/i);
      s.send("a");
      for (const t0 = Date.now(); count(s.out, /\[y\]es \[n\]o/) < 2; await Bun.sleep(25))
        if (Date.now() - t0 > 8_000) throw new Error(`write did not ask:\n${s.out}`);
      expect(await Bun.file(join(dir, "after.txt")).exists()).toBe(false);
      s.send("n");
      await s.waitFor(/end/);
      expect(await Bun.file(join(dir, "after.txt")).exists()).toBe(false);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);
});

// ---------- PR B (docs/plan-web-access.md §8.1): the Tavily search key in the wizard and the startup warning ----------
// The third wizard answer (Tavily) comes right after the API key; every setup sequence above was extended in the same position.
describe("L1 contract basics (PR B: Tavily key)", () => {
  test("loadConfig: TAVILY_API_KEY is optional and trimmed; a blank value means no search", () => {
    expect(loadConfig(baseEnv).tavilyApiKey).toBe("");
    expect(loadConfig({ ...baseEnv, TAVILY_API_KEY: "" }).tavilyApiKey).toBe("");
    expect(loadConfig({ ...baseEnv, TAVILY_API_KEY: "   " }).tavilyApiKey).toBe("");
    expect(loadConfig({ ...baseEnv, TAVILY_API_KEY: "  tvly-dev-abc  " }).tavilyApiKey).toBe("tvly-dev-abc");
  });

  test("first run: the Tavily question comes after the API key, Enter leaves it empty, and the warning is printed once", async () => {
    gitInit(dir);
    const r = fakeRouter([]);
    try {
      const s = repl(null, dir, {}, (f) => ["--config", f, "--setup"]);
      await s.waitFor(/OPENAI_BASE_URL/);
      s.send(r.url);
      await s.waitFor(/OPENAI_API_KEY/);
      s.send("");
      await s.waitFor(literal(TAVILY_FIRST));
      s.send(""); // allowed on first run: web search stays off
      await s.waitFor(READY);
      expect(await Bun.file(s.envFile).text()).toMatch(/^TAVILY_API_KEY=$/m);
      await s.waitFor(literal(WEB_OFF));
      expect(count(s.out, /web search off:/)).toBe(1); // exactly one line: the wizard does not print its own copy
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("first run: a Tavily key is stored in the file and no missing-key warning is printed", async () => {
    gitInit(dir);
    const key = "tvly-dev-key-123";
    const r = fakeRouter([{ text: "running" }]);
    try {
      const s = repl(null, dir, {}, (f) => ["--config", f, "--setup"]);
      await s.waitFor(/OPENAI_BASE_URL/);
      s.send(r.url);
      await s.waitFor(/OPENAI_API_KEY/);
      s.send("");
      await s.waitFor(literal(TAVILY_FIRST));
      s.send(key);
      await s.waitFor(READY);
      s.send("/model m"); // the model comes from /model now
      await s.waitFor(/model: m/);
      s.send("hi");
      await s.waitFor(/running/); // past startup: a warning would already be out by now
      expect(parseEnv(await Bun.file(s.envFile).text()).TAVILY_API_KEY).toBe(key);
      expect(s.out).not.toContain("web search off:");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("--setup with an old key uses the keep prompt, and Enter keeps it (a blank answer never deletes it)", async () => {
    gitInit(dir);
    const old = "tvly-old-key-123";
    const r = fakeRouter([{ text: "still running" }]);
    try {
      const s = repl(cfg(r.url, { TAVILY_API_KEY: old }), dir, {}, (f) => ["--config", f, "--setup"]);
      await s.waitFor(/overwrite/);
      s.send("y");
      await s.waitFor(/OPENAI_BASE_URL/);
      s.send(r.url);
      await s.waitFor(/OPENAI_API_KEY/);
      s.send("");
      await s.waitFor(literal(TAVILY_KEEP)); // the keep prompt, not the first-run "create one" prompt
      expect(s.out).not.toContain(TAVILY_FIRST);
      s.send("");
      await s.waitFor(READY);
      s.send("hi");
      await s.waitFor(/still running/);
      expect(parseEnv(await Bun.file(s.envFile).text()).TAVILY_API_KEY).toBe(old);
      expect(s.out).not.toContain("web search off:");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);
});

describe("L2 format (PR B: Tavily key)", () => {
  test("--setup: a new key replaces the old one, and a value that needs quoting still reads back exactly", async () => {
    gitInit(dir);
    const old = "tvly-old-key-123";
    const fresh = `tv"a b#c`; // plain or "..." would not read back unchanged: the wizard must pick a quote style that does
    const r = fakeRouter([{ text: "saved" }]);
    try {
      const s = repl(cfg(r.url, { TAVILY_API_KEY: old }), dir, {}, (f) => ["--config", f, "--setup"]);
      await s.waitFor(/overwrite/);
      s.send("y");
      await s.waitFor(/OPENAI_BASE_URL/);
      s.send(r.url);
      await s.waitFor(/OPENAI_API_KEY/);
      s.send("");
      await s.waitFor(literal(TAVILY_KEEP));
      s.send(fresh);
      await s.waitFor(READY);
      s.send("hi");
      await s.waitFor(/saved/);
      const written = parseEnv(await Bun.file(s.envFile).text());
      expect(written.TAVILY_API_KEY).toBe(fresh); // the whole-file round trip, not just the line
      expect(written.TAVILY_API_KEY).not.toBe(old);
      expect(s.out).not.toContain("web search off:");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 30_000);

  test("startup prints the missing-key warning once and never again per request", async () => {
    gitInit(dir);
    const r = fakeRouter([{ text: "answered" }, { text: "answered again" }]);
    try {
      const s = repl(cfg(r.url), dir); // the harness file has no TAVILY_API_KEY
      await s.waitFor(literal(WEB_OFF));
      expect(count(s.out, /web search off:/)).toBe(1);
      await s.waitFor(READY);
      s.send("hi");
      await s.waitFor(/answered/);
      s.send("again");
      await s.waitFor(/answered again/);
      expect(count(s.out, /web search off:/)).toBe(1); // one line at startup, not one per turn
      await s.exit();
    } finally {
      r.stop();
    }
  }, 20_000);
});

describe("L3 errors (PR B: Tavily key)", () => {
  test("an exported TAVILY_API_KEY neither configures search nor hides the missing-key warning", async () => {
    gitInit(dir);
    const r = fakeRouter([]);
    try {
      const s = repl(cfg(r.url), dir, { TAVILY_API_KEY: "tvly-exported-123" }); // the harness file itself has no key
      await s.waitFor(literal(WEB_OFF)); // config comes only from the harness file: process.env is not read
      expect(count(s.out, /web search off:/)).toBe(1);
      await s.waitFor(READY);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 20_000);
});
