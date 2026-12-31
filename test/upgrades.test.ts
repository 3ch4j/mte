// Tests for core tool upgrades, CLI session continuation (-c/-r), REPL UX commands (/help, /status, /diff), and KEY_ARG.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliFlags } from "../src/print.ts";
import { createSession, listSessions, resolveSessionTarget } from "../src/session.ts";
import { type Tool, tools } from "../src/tools/index.ts";
import {
  completeSlashCommand,
  formatHelp,
  formatSessionMarkdown,
  formatStatus,
  formatToolStart,
  routeInput,
} from "../src/ui.ts";

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");

let cwd: string;
let outside: string;
let home: string;
let servers: ReturnType<typeof Bun.serve>[] = [];

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "xlr-upg-cwd-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "xlr-upg-out-")));
  home = realpathSync(mkdtempSync(join(tmpdir(), "xlr-upg-home-")));
  servers = [];
});

afterEach(() => {
  for (const s of servers) s.stop(true);
  for (const d of [cwd, outside, home]) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {}
  }
});

const tool = (name: string): Tool => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool: ${name}`);
  return t;
};
const put = (rel: string, body: string | Uint8Array) => {
  const p = join(cwd, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
  return p;
};
const runTool = (
  name: string,
  args: Record<string, unknown>,
  opts: { protectedPaths?: string[]; signal?: AbortSignal } = {},
) =>
  tool(name).run(args, {
    cwd,
    signal: opts.signal ?? new AbortController().signal,
    protectedPaths: opts.protectedPaths,
  });
const fail = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected rejection");
    },
    (e: Error) => e,
  );
const gitInit = () => {
  Bun.spawnSync(["git", "init"], { cwd, stdout: "ignore", stderr: "ignore" });
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd });
};

function fakeRouter(replies: string[]) {
  const reqs: any[] = [];
  let idx = 0;
  const enc = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "m-1" }] });
      const body = (await req.json()) as any;
      reqs.push(body);
      const text = replies[Math.min(idx++, replies.length - 1)] ?? "ok";
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(`data: ${JSON.stringify({ id: "c1", choices: [{ delta: { content: text } }] })}\n\n`));
          c.enqueue(
            enc.encode(`data: ${JSON.stringify({ id: "c1", choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`),
          );
          c.enqueue(
            enc.encode(
              `data: ${JSON.stringify({ id: "c1", choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n`,
            ),
          );
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/v1`, reqs };
}

function writeConfig(url: string) {
  const envFile = join(home, "xlr.env");
  writeFileSync(envFile, `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=sk-test-12345678\nMODEL=m-1\n`, { mode: 0o600 });
  return envFile;
}

async function runReplLines(envFile: string, commands: string[], extraArgs: string[] = []) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1", NO_TUI: "1" };
  const p = Bun.spawn(["bun", "--no-env-file", ENTRY, "--config", envFile, ...extraArgs], {
    cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let stdout = "";
  const reader = p.stdout.getReader();
  const dec = new TextDecoder();
  let waiters: (() => void)[] = [];
  const notify = () => {
    const w = waiters;
    waiters = [];
    for (const f of w) f();
  };
  const reading = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        stdout += dec.decode(value, { stream: true });
        notify();
      }
      stdout += dec.decode();
    } finally {
      notify();
    }
  })();
  const waitForPrompt = async (minPrompts: number) => {
    const deadline = Date.now() + 15_000;
    while (stdout.split("› ").length - 1 < minPrompts && Date.now() < deadline) {
      await Promise.race([new Promise<void>((r) => waiters.push(r)), Bun.sleep(50)]);
    }
  };
  for (let i = 0; i < commands.length; i++) {
    await waitForPrompt(i + 1);
    p.stdin.write(`${commands[i]}\n`);
    p.stdin.flush();
  }
  p.stdin.end();
  const [stderr, code] = await Promise.all([new Response(p.stderr).text(), p.exited, reading]);
  return { stdout, stderr, code };
}

describe("L1 edit.replace_all", () => {
  test("replaces multiple non-overlapping occurrences and reports count", async () => {
    put("a.txt", "foo bar foo baz foo\n");
    expect(await runTool("edit", { path: "a.txt", old_string: "foo", new_string: "QUX", replace_all: true })).toBe(
      "edited a.txt (3 replacements)",
    );
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("QUX bar QUX baz QUX\n");
  });

  test("single match with replace_all returns 'edited <path>' without count", async () => {
    put("a.txt", "alpha beta\n");
    expect(await runTool("edit", { path: "a.txt", old_string: "beta", new_string: "BETA", replace_all: true })).toBe(
      "edited a.txt",
    );
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("alpha BETA\n");
  });

  test("treats $& literally in replace_all and still rejects non-unique when replace_all is false", async () => {
    put("a.txt", "x y x\n");
    expect((await fail(runTool("edit", { path: "a.txt", old_string: "x", new_string: "z" }))).message).toBe(
      "old_string matches more than once in a.txt; include more surrounding text to make it unique",
    );
    await runTool("edit", { path: "a.txt", old_string: "x", new_string: "$&!", replace_all: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("$&! y $&!\n");
  });

  test("errors cleanly when not found or replace_all is not a boolean", async () => {
    put("a.txt", "hello\n");
    expect(
      (await fail(runTool("edit", { path: "a.txt", old_string: "nope", new_string: "y", replace_all: true }))).message,
    ).toBe("old_string not found in a.txt (read the file and match its exact text, line endings included)");
    expect(
      (await fail(runTool("edit", { path: "a.txt", old_string: "hello", new_string: "y", replace_all: "yes" })))
        .message,
    ).toBe('argument "replace_all" must be a boolean');
  });
});

describe("L1 read binary guard", () => {
  test("rejects binary files containing NUL bytes in first 8 KiB", async () => {
    put("bin.dat", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    expect((await fail(runTool("read", { path: "bin.dat" }))).message).toBe(
      "binary file cannot be read as text: bin.dat (7 bytes)",
    );
  });

  test("still reads UTF-8, emoji, and empty files normally", async () => {
    put("empty.txt", "");
    put("utf8.txt", "xin chào 🚀\nline 2\n");
    expect(await runTool("read", { path: "empty.txt" })).toBe("");
    expect(await runTool("read", { path: "utf8.txt" })).toBe("xin chào 🚀\nline 2\n");
  });
});

describe("L2 search ignore_case, glob, and context", () => {
  test("ignore_case matches regardless of case", async () => {
    put("a.txt", "Hello World\n");
    expect(await runTool("search", { pattern: "hello world" })).toBe("No matches");
    expect(await runTool("search", { pattern: "hello world", ignore_case: true })).toBe("a.txt:1:Hello World");
  });

  test("glob filters files at any depth and with subdirectory path", async () => {
    put("root.ts", "TARGET\n");
    put("src/a.ts", "TARGET\n");
    put("src/b.py", "TARGET\n");
    put("other/c.ts", "TARGET\n");
    expect(await runTool("search", { pattern: "TARGET", glob: "*.ts" })).toBe(
      "other/c.ts:1:TARGET\nroot.ts:1:TARGET\nsrc/a.ts:1:TARGET",
    );
    expect(await runTool("search", { pattern: "TARGET", path: "src", glob: "*.ts" })).toBe("src/a.ts:1:TARGET");
  });

  test("context emits surrounding lines and '--' hunk separator, without leaking protected files", async () => {
    put("a.txt", "l1\nMATCH1\nl3\nl4\nl5\nl6\nMATCH2\nl8\n");
    const secret = put("secret.txt", "x\nMATCH_SECRET\ny\n");
    const out = await runTool(
      "search",
      { pattern: "MATCH", context: 1 },
      { protectedPaths: [realpathSync.native(secret)] },
    );
    expect(out).toBe("a.txt:1:l1\na.txt:2:MATCH1\na.txt:3:l3\n--\na.txt:6:l6\na.txt:7:MATCH2\na.txt:8:l8");
    expect(out).not.toContain("secret");
  });

  test("validates ignore_case, context bounds, and glob boundaries", async () => {
    put("a.txt", "hi\n");
    expect((await fail(runTool("search", { pattern: "hi", ignore_case: 1 }))).message).toBe(
      'argument "ignore_case" must be a boolean',
    );
    expect((await fail(runTool("search", { pattern: "hi", context: 11 }))).message).toBe(
      'argument "context" must be an integer between 0 and 10',
    );
    expect((await fail(runTool("search", { pattern: "hi", context: -1 }))).message).toBe(
      'argument "context" must be an integer between 0 and 10',
    );
    expect((await fail(runTool("search", { pattern: "hi", glob: "../**" }))).message).toBe(
      "glob must stay inside the working directory: ../**",
    );
    expect((await fail(runTool("search", { pattern: "hi", glob: "/etc/*" }))).message).toBe(
      "glob must stay inside the working directory: /etc/*",
    );
    expect((await fail(runTool("search", { pattern: "hi", path: "a.txt", glob: "*.txt" }))).message).toBe(
      "glob can only be used with a directory path",
    );
  });
});

describe("L2 glob .gitignore support", () => {
  test("respects .gitignore inside a git repo and allows include_ignored", async () => {
    gitInit();
    put(".gitignore", "node_modules/\n*.log\n");
    put("src/app.ts", "export {};\n");
    put("node_modules/pkg/index.js", "");
    put("debug.log", "");
    expect(await runTool("glob", { pattern: "**/*" })).toBe("src/app.ts");
    expect(await runTool("glob", { pattern: "**/*", include_ignored: true })).toBe(
      "debug.log\nnode_modules/pkg/index.js\nsrc/app.ts",
    );
  });

  test("drops protected files and escaping symlinks inside a git repo", async () => {
    gitInit();
    put("ok.ts", "");
    const secret = put("secret.ts", "");
    writeFileSync(join(outside, "ext.ts"), "");
    symlinkSync(join(outside, "ext.ts"), join(cwd, "escape.ts"));
    expect(await runTool("glob", { pattern: "*.ts" }, { protectedPaths: [realpathSync.native(secret)] })).toBe("ok.ts");
  });

  test("rejects non-boolean include_ignored", async () => {
    expect((await fail(runTool("glob", { pattern: "*", include_ignored: "true" }))).message).toBe(
      'argument "include_ignored" must be a boolean',
    );
  });
});

describe("L3 CLI session continuation (-c / -r)", () => {
  test("parseCliFlags accepts -c/-r in both interactive and print modes and rejects invalid combos", () => {
    expect(parseCliFlags(["-c"]).continue).toBe(true);
    expect(parseCliFlags(["--continue"]).continue).toBe(true);
    expect(parseCliFlags(["-r", "abc123"]).resume).toBe("abc123");
    expect(parseCliFlags(["--resume", "abc123", "-p", "hi"])).toMatchObject({
      resume: "abc123",
      print: true,
      positionals: ["hi"],
    });
    expect(() => parseCliFlags(["-c", "-r", "abc"])).toThrow("--continue cannot be combined with --resume");
    expect(() => parseCliFlags(["-c", "--setup"])).toThrow("--continue/--resume cannot be combined with --setup");
    expect(() => parseCliFlags(["-c", "-p", "--no-session", "hi"])).toThrow(
      "--continue/--resume cannot be combined with --no-session",
    );
    expect(() => parseCliFlags(["-r", "   "])).toThrow("Option '--resume' needs a session id");
  });

  test("resolveSessionTarget picks newest for continue and matches exact/prefix for resume", async () => {
    const s1 = await createSession({ cwd, home, model: "m-1" });
    await s1.appendMessage({ role: "user", content: "first" });
    await Bun.sleep(15);
    const s2 = await createSession({ cwd, home, model: "m-1" });
    await s2.appendMessage({ role: "user", content: "second" });
    const latest = await resolveSessionTarget(cwd, { continue: true }, { home });
    expect(latest.id).toBe(s2.id);
    const exact = await resolveSessionTarget(cwd, { resume: s1.id }, { home });
    expect(exact.id).toBe(s1.id);
    await expect(resolveSessionTarget(cwd, { resume: "nonexistent" }, { home })).rejects.toThrow(
      'no session matches "nonexistent"',
    );
  });

  test("headless -p -c continues previous session history", async () => {
    const router = fakeRouter(["hello from turn 1", "hello from turn 2"]);
    const envFile = writeConfig(router.url);
    const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1", NO_TUI: "1" };
    const p1 = Bun.spawn(["bun", "--no-env-file", ENTRY, "--config", envFile, "-p", "remember alpha"], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out1, err1, code1] = await Promise.all([
      new Response(p1.stdout).text(),
      new Response(p1.stderr).text(),
      p1.exited,
    ]);
    expect(code1).toBe(0);
    expect(err1).toBe("");
    expect(out1.trim()).toBe("hello from turn 1");

    const p2 = Bun.spawn(["bun", "--no-env-file", ENTRY, "--config", envFile, "-p", "-c", "what did I say?"], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out2, err2, code2] = await Promise.all([
      new Response(p2.stdout).text(),
      new Response(p2.stderr).text(),
      p2.exited,
    ]);
    expect(code2).toBe(0);
    expect(err2).toBe("");
    expect(out2.trim()).toBe("hello from turn 2");
    expect(router.reqs.length).toBe(2);
    expect(router.reqs[1].messages.some((m: any) => m.role === "user" && m.content.includes("remember alpha"))).toBe(
      true,
    );
    expect(router.reqs[1].messages.some((m: any) => m.role === "assistant" && m.content === "hello from turn 1")).toBe(
      true,
    );
  });

  test("interactive -r <prefix> resumes session and prints /status and /help", async () => {
    const router = fakeRouter(["first reply"]);
    const envFile = writeConfig(router.url);
    const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1", NO_TUI: "1" };
    const p1 = Bun.spawn(["bun", "--no-env-file", ENTRY, "--config", envFile, "-p", "seed prompt"], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await p1.exited).toBe(0);
    const [saved] = await listSessions(cwd, { home });
    expect(saved).toBeDefined();

    const {
      stdout: out2,
      stderr: err2,
      code: code2,
    } = await runReplLines(envFile, ["/status", "/help", "/exit"], ["-r", saved!.id.slice(0, 8)]);
    expect(code2).toBe(0);
    expect(err2).toBe("");
    expect(out2).toContain(`resumed session ${saved!.id.slice(0, 8)}`);
    expect(out2).toContain("provider:");
    expect(out2).toContain("Commands:");
    expect(out2).toContain("/diff [--stat|staged]");
  });
});

describe("L4 REPL /help, /status, /diff, and KEY_ARG", () => {
  test("routeInput parses /help, /status, /diff variants and leaves prose as prompt", () => {
    expect(routeInput("/help", false)).toEqual({ kind: "command", name: "help", args: "" });
    expect(routeInput("/status", true)).toEqual({ kind: "command", name: "status", args: "" });
    expect(routeInput("/diff", false)).toEqual({ kind: "command", name: "diff", args: "" });
    expect(routeInput("/diff --stat", false)).toEqual({ kind: "command", name: "diff", args: "--stat" });
    expect(routeInput("/diff staged", false)).toEqual({ kind: "command", name: "diff", args: "staged" });
    expect(routeInput("/help me fix this", false)).toEqual({ kind: "prompt", text: "/help me fix this" });
    expect(routeInput("/status is red", false)).toEqual({ kind: "prompt", text: "/status is red" });
    expect(routeInput("/diff a b", false)).toEqual({ kind: "prompt", text: "/diff a b" });
  });

  test("formatHelp and formatStatus render clean expected sections", () => {
    const help = formatHelp();
    expect(help).toContain("/status");
    expect(help).toContain("/diff [--stat|staged]");
    expect(help).toContain("/tree [id]");
    const st = formatStatus({
      provider: "local",
      protocol: "chat-completions",
      model: "m-1",
      thinking: "openai · default",
      showReasoning: false,
      contextUsed: "1.2k",
      contextLimit: "128k",
      contextPercent: 1,
      contextSource: "router",
      compactLimit: "100k",
      cacheHitRate: 0.5,
      sessionId: "abcdef123456",
      messageCount: 4,
      promptTokens: "100",
      completionTokens: "20",
      cachedTokens: "50",
      usageCalls: 1,
      planMode: true,
      tasksDone: 2,
      tasksTotal: 3,
      skillsCount: 1,
      pluginsCount: 0,
      mcpCount: 2,
    });
    expect(st).toContain("provider: local (chat-completions)");
    expect(st).toContain("cache hit 50%");
    expect(st).toContain("session:  abcdef12 · 4 messages");
    expect(st).toContain("plan (read-only) · tasks 2/3");
  });

  test("KEY_ARG shows readable primary arguments for glob, memory, task, skill, and subagent", () => {
    const mk = (name: string, args: Record<string, unknown>) => ({
      id: "c1",
      type: "function" as const,
      function: { name, arguments: JSON.stringify(args) },
    });
    expect(formatToolStart(mk("glob", { pattern: "src/**/*.ts" }))).toContain("src/**/*.ts");
    expect(formatToolStart(mk("memory", { action: "recall" }))).toContain("recall");
    expect(formatToolStart(mk("task", { action: "update" }))).toContain("update");
    expect(formatToolStart(mk("skill", { name: "review" }))).toContain("review");
    expect(formatToolStart(mk("subagent", { profile: "research" }))).toContain("research");
  });

  test("/diff works for non-git dir, clean tree, unstaged diff, --stat, and staged", async () => {
    const router = fakeRouter(["ok"]);
    const envFile = writeConfig(router.url);

    expect((await runReplLines(envFile, ["/diff", "/exit"])).stdout).toContain("diff: not a git repository");

    gitInit();
    put("f.txt", "line1\n");
    Bun.spawnSync(["git", "add", "f.txt"], { cwd });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd, stdout: "ignore", stderr: "ignore" });
    expect((await runReplLines(envFile, ["/diff", "/exit"])).stdout).toContain("working tree clean (no diff)");
    expect((await runReplLines(envFile, ["/diff staged", "/exit"])).stdout).toContain("no staged changes");

    put("f.txt", "line1\nline2\n");
    const unstaged = (await runReplLines(envFile, ["/diff", "/diff --stat", "/exit"])).stdout;
    expect(unstaged).toContain("+line2");
    expect(unstaged).toContain("1 file changed");

    Bun.spawnSync(["git", "add", "f.txt"], { cwd });
    expect((await runReplLines(envFile, ["/diff staged", "/exit"])).stdout).toContain("+line2");
  });
});

describe("L4 /export and slash-command Tab completion", () => {
  test("routeInput parses /export and leaves prose as prompt", () => {
    expect(routeInput("/export", false)).toEqual({ kind: "command", name: "export", args: "" });
    expect(routeInput("/export notes.md", false)).toEqual({ kind: "command", name: "export", args: "notes.md" });
    expect(routeInput("/export this to markdown", false)).toEqual({ kind: "prompt", text: "/export this to markdown" });
  });

  test("formatSessionMarkdown renders user, assistant, tool calls, and safe backtick fences", () => {
    const md = formatSessionMarkdown(
      [
        { role: "user", content: "hello" },
        {
          role: "assistant",
          content: "let me check",
          tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.md"}' } }],
        },
        { role: "tool", tool_call_id: "c1", content: "```js\nconst x = 1;\n```" },
      ],
      { sessionId: "12345678-abcd", model: "m-1", cwd: "/proj", exportedAt: "2026-12-22" },
    );
    expect(md).toContain("# xlr Session");
    expect(md).toContain("- Session: `12345678-abcd`");
    expect(md).toContain("## User\n\nhello");
    expect(md).toContain("### Tool call: `read`");
    expect(md).toContain("````text\n```js\nconst x = 1;\n```\n````");
  });

  test("REPL /export writes default and custom paths, refuses empty or escaping targets", async () => {
    const router = fakeRouter(["exported reply"]);
    const envFile = writeConfig(router.url);

    // Empty conversation refuses cleanly
    expect((await runReplLines(envFile, ["/export", "/exit"])).stdout).toContain(
      "nothing to export (conversation is empty)",
    );

    // Seed a session via -p then resume and export
    const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1", NO_TUI: "1" };
    const p1 = Bun.spawn(["bun", "--no-env-file", ENTRY, "--config", envFile, "-p", "hi export"], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await p1.exited).toBe(0);
    const [saved] = await listSessions(cwd, { home });
    const defaultName = `xlr-session-${saved!.id.slice(0, 8)}.md`;

    const res = await runReplLines(
      envFile,
      ["/export", "/export custom.md", "/export ../escape.md", "/exit"],
      ["-r", saved!.id.slice(0, 8)],
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`exported 2 messages to ${defaultName}`);
    expect(res.stdout).toContain("exported 2 messages to custom.md");
    expect(res.stdout).toContain("export failed:");
    expect(readFileSync(join(cwd, defaultName), "utf8")).toContain("hi export");
    expect(readFileSync(join(cwd, "custom.md"), "utf8")).toContain("exported reply");
  });

  test("completeSlashCommand handles unique, LCP, multi-match no-op, skills, and non-command inputs", () => {
    expect(completeSlashCommand("/st", 3)).toEqual({ text: "/status", cursor: 7 });
    expect(completeSlashCommand("/mo", 3)).toEqual({ text: "/model ", cursor: 7 });
    expect(completeSlashCommand("/ex", 3)).toEqual({ text: "/ex", cursor: 3 });
    expect(completeSlashCommand("/ski", 4)).toEqual({ text: "/skill", cursor: 6 });
    expect(completeSlashCommand("/my-s", 5, ["/my-skill"])).toEqual({ text: "/my-skill", cursor: 9 });
    expect(completeSlashCommand("/my-s", 5, ["my-skill"])).toEqual({ text: "/my-skill", cursor: 9 });
    expect(completeSlashCommand("hello", 5)).toBeUndefined();
    expect(completeSlashCommand("/mod", 2)).toBeUndefined();
    expect(completeSlashCommand("/mo\nx", 5)).toBeUndefined();
    expect(completeSlashCommand("/model a", 8)).toBeUndefined();
    expect(completeSlashCommand("/zzz", 4)).toBeUndefined();
  });
});
