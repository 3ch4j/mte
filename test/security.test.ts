// Behavioral security tests for PR S key isolation (docs/plan-web-access.md §8.2 and §13 item 15).
// Black-box: only exported tools, createAgent and the CLI entry point are exercised; nothing asserts source text.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format → L3 errors → L4 real-world edges.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "../src/agent.ts";
import type { AssistantMessage, Provider, ToolCall } from "../src/provider.ts";
import { childEnv } from "../src/tools/guard.ts";
import { type Tool, tools } from "../src/tools/index.ts";
import { testOn } from "./platform.ts";

const SECRET = "tvly-live-SECRET-should-never-leak";
const protectedMessage = (p: string) => `path is protected (xlr config): ${p}`;

// Every harness a test spawns is killed before its temp directories are removed: registered first, so its
// afterEach runs before the directory cleanup hooks below.
const procs: { kill(): void }[] = [];
afterEach(() => {
  for (const p of procs.splice(0))
    try {
      p.kill();
    } catch {}
});

let cwd: string; // the tools' working directory; the xlr config lives inside it for most unit tests
let outside: string; // a sibling temp dir, for configs deliberately outside cwd
let config: string;
let isoHome: string;
let protectedPaths: string[];
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "sec-cwd-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "sec-out-")));
  isoHome = realpathSync(mkdtempSync(join(tmpdir(), "sec-home-")));
  config = join(cwd, ".env");
  writeFileSync(config, configText(SECRET));
  if (process.platform !== "win32") chmodSync(config, 0o600);
  protectedPaths = [realpathSync.native(config)];
});
afterEach(() => {
  // Windows can keep a dir locked briefly after a killed child exits (EBUSY); a leftover temp dir must not fail a test
  for (const d of [cwd, outside, isoHome])
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {}
});

function configText(tavily?: string, url = "http://localhost:1/v1") {
  return `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=fake-model\n${tavily === undefined ? "" : `TAVILY_API_KEY=${tavily}\n`}`;
}
const tool = (name: string) => {
  const t = tools.find((t) => t.name === name);
  if (!t) throw new Error(`tool ${name} not registered`);
  return t;
};
// The optional fields are the PR S contract: old callers omit them, xlr passes them on every run.
const run = (name: string, args: Record<string, unknown>, extra: { protectedPaths?: string[] } = {}) =>
  tool(name).run(args, { cwd, signal: new AbortController().signal, protectedPaths, ...extra });
const fail = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected rejection");
    },
    (e: Error) => e,
  );
const put = (rel: string, body: string) => {
  const p = join(cwd, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
  return p;
};

describe("L1 contract basics", () => {
  test("read refuses the config inside cwd, by relative, dotted and absolute path, and returns none of it", async () => {
    for (const p of [".env", "./.env", join(cwd, ".env")]) {
      const e = await fail(run("read", { path: p }));
      expect(e.message).toBe(protectedMessage(p));
      expect(e.message).not.toContain(SECRET);
    }
  });

  test("write refuses the config inside cwd and leaves the file byte-for-byte untouched", async () => {
    const before = readFileSync(config);
    for (const p of [".env", join(cwd, ".env")]) {
      const e = await fail(run("write", { path: p, content: `overwritten ${SECRET}` }));
      expect(e.message).toBe(protectedMessage(p));
    }
    expect(readFileSync(config)).toEqual(before);
    if (process.platform !== "win32") expect(statSync(config).mode & 0o777).toBe(0o600); // a refused write never chmods
  });

  test("edit refuses the config inside cwd, directly or through a link, and leaves it byte-for-byte untouched", async () => {
    const before = readFileSync(config);
    symlinkSync(cwd, join(cwd, "alias"), process.platform === "win32" ? "junction" : "dir");
    for (const p of [".env", join(cwd, ".env"), "sub/../.env", "alias/.env"]) {
      const e = await fail(run("edit", { path: p, old_string: SECRET, new_string: "stolen" }));
      expect(e.message).toBe(protectedMessage(p));
      expect(e.message).not.toContain(SECRET);
    }
    expect(readFileSync(config)).toEqual(before);
  });

  test("search refuses the config as its path and filters config hits out of a directory scan", async () => {
    put("notes.txt", "TAVILY_API_KEY belongs in the config, not in a result\n");
    const direct = await fail(run("search", { pattern: "TAVILY_API_KEY", path: ".env" }));
    expect(direct.message).toBe(protectedMessage(".env"));
    const all = await run("search", { pattern: "TAVILY_API_KEY" });
    expect(all).toContain("notes.txt:1:TAVILY_API_KEY belongs");
    expect(all).not.toContain(SECRET); // the config's matching line must not be returned
    expect(all).not.toContain("TAVILY_API_KEY="); // and not its content either
  });

  test("normal read, write and search are unchanged when protectedPaths is set", async () => {
    put("notes.txt", "hello\n");
    expect(await run("read", { path: "notes.txt" })).toBe("hello\n");
    await run("write", { path: "new.txt", content: "written\n" });
    expect(readFileSync(join(cwd, "new.txt"), "utf8")).toBe("written\n");
    const hits = await run("search", { pattern: "hello", path: "notes.txt" });
    expect(hits).toContain("notes.txt:1:hello");
  });

  test("a protected path from a different cwd does not block a same-named file here", async () => {
    const otherCfg = join(outside, ".env");
    writeFileSync(otherCfg, "OUTSIDE_ONLY=1\n");
    put(".env", "PROJECT_ONLY=1\n"); // this cwd's .env is a project file, not the xlr config
    const other = { protectedPaths: [realpathSync.native(otherCfg)] };
    expect(await run("read", { path: ".env" }, other)).toBe("PROJECT_ONLY=1\n");
    const hits = await run("search", { pattern: "PROJECT_ONLY", path: ".env" }, other);
    expect(hits).toContain("PROJECT_ONLY=1");
  });

  test("createAgent hands env and protectedPaths to every tool call", async () => {
    const seen: Parameters<Tool["run"]>[1][] = [];
    const mk = (name: string): Tool => ({
      name,
      description: `fake ${name} tool`,
      parameters: { type: "object", properties: {}, required: [] },
      run: async (_args, ctx) => {
        seen.push(ctx);
        return "ok";
      },
    });
    const calls: ToolCall[] = [
      { id: "call_a", type: "function", function: { name: "a", arguments: "{}" } },
      { id: "call_b", type: "function", function: { name: "b", arguments: "{}" } },
    ];
    const provider: Provider = (messages) =>
      (async function* () {
        if (!messages.some((m) => m.role === "tool")) {
          yield {
            type: "done" as const,
            message: { role: "assistant", content: null, tool_calls: calls } satisfies AssistantMessage,
            finishReason: "tool_calls",
          };
        } else {
          yield {
            type: "done" as const,
            message: { role: "assistant", content: "done" } satisfies AssistantMessage,
            finishReason: "stop",
          };
        }
      })();
    const env = { TAVILY_API_KEY: "ctx-only" };
    const agent = createAgent({
      provider,
      tools: [mk("a"), mk("b")],
      cwd,
      env,
      protectedPaths,
      approve: async () => "yes",
      onEvent: () => {},
    });
    await agent.prompt("go");
    expect(seen.length).toBe(2);
    for (const ctx of seen) {
      expect(ctx.cwd).toBe(cwd);
      expect(ctx.env).toEqual(env);
      expect(ctx.protectedPaths).toEqual(protectedPaths);
    }
  });

  test("childEnv never hands TAVILY_API_KEY to a child process, even when the live env has one", () => {
    const prev = process.env.TAVILY_API_KEY;
    process.env.TAVILY_API_KEY = "tvly-childenv-sentinel";
    try {
      expect(Object.hasOwn(childEnv(), "TAVILY_API_KEY")).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.TAVILY_API_KEY;
      else process.env.TAVILY_API_KEY = prev;
    }
  });
});

describe("L2 format and framing", () => {
  test("a symlink that resolves to the config is refused by read, write and search", async () => {
    // A directory alias works on every OS (a junction needs no privilege on Windows).
    symlinkSync(cwd, join(cwd, "alias"), process.platform === "win32" ? "junction" : "dir");
    const p = "alias/.env";
    expect((await fail(run("read", { path: p }))).message).toBe(protectedMessage(p));
    expect((await fail(run("write", { path: p, content: "x" }))).message).toBe(protectedMessage(p));
    expect((await fail(run("search", { pattern: "TAVILY_API_KEY", path: p }))).message).toBe(protectedMessage(p));
    expect(readFileSync(config, "utf8")).toContain(SECRET);
  });

  testOn(
    ["linux", "darwin"],
    "a plain file symlink to the config is refused too",
    async () => {
      symlinkSync(config, join(cwd, "link.env"));
      for (const [name, args] of [
        ["read", { path: "link.env" }],
        ["write", { path: "link.env", content: "x" }],
        ["search", { pattern: "TAVILY_API_KEY", path: "link.env" }],
      ] as const) {
        expect((await fail(run(name, args))).message).toBe(protectedMessage("link.env"));
      }
    },
    {
      reason:
        "file symlink alias; Windows file symlinks may need privilege (directory junctions cover directory aliases)",
    },
  );

  test("dot segments that normalize to the config are refused, not treated as a different path", async () => {
    const p = "sub/../.env";
    expect((await fail(run("read", { path: p }))).message).toBe(protectedMessage(p));
    expect((await fail(run("write", { path: p, content: "x" }))).message).toBe(protectedMessage(p));
  });

  testOn(
    ["linux", "darwin"],
    "config mode 0600 starts without a permission warning and never prints the key",
    async () => {
      const envFile = join(outside, ".env");
      const r = fakeRouter([]);
      writeFileSync(envFile, configText(SECRET, r.url), { mode: 0o600 });
      chmodSync(envFile, 0o600);
      try {
        const s = start(cwd, envFile);
        await s.waitFor(READY);
        expect(strip(s.out)).not.toContain("config file is readable");
        expect(strip(s.out)).not.toContain(SECRET);
        expect(await s.exit()).toBe(0);
      } finally {
        r.stop();
      }
    },
    { timeout: 20_000, reason: "POSIX mode bits drive the config permission warning; Windows ACLs are not asserted" },
  );

  testOn(
    ["linux", "darwin"],
    "config mode 0644 prints exactly the chmod warning at startup, once, and never chmods",
    async () => {
      const envFile = join(outside, ".env");
      const r = fakeRouter([{ text: "after one turn" }]);
      writeFileSync(envFile, configText(SECRET, r.url), { mode: 0o600 });
      chmodSync(envFile, 0o644);
      const warning = `config file is readable by other users; chmod 600 ${envFile}`;
      try {
        const s = start(cwd, envFile);
        await s.waitFor(READY);
        expect(lineCount(s.out, warning)).toBe(1);
        expect(statSync(envFile).mode & 0o777).toBe(0o644); // existing files are warned about, not silently changed
        s.send("hi");
        await s.waitFor(/after one turn/);
        expect(lineCount(s.out, warning)).toBe(1); // a startup check, not a warning on every request
        expect(strip(s.out)).not.toContain(SECRET);
        expect(await s.exit()).toBe(0);
      } finally {
        r.stop();
      }
    },
    { timeout: 20_000, reason: "POSIX mode bits drive the config permission warning; Windows ACLs are not asserted" },
  );

  test("an exported TAVILY_API_KEY is scrubbed before tools run, also by value under another name: the shell child cannot see it", async () => {
    const exported = "tvly-exported-do-not-leak";
    const probe = `bun -e "require('fs').writeFileSync('seen.txt', [process.env.TAVILY_API_KEY, process.env.MY_SEARCH_KEY].map((v) => v === undefined ? 'absent' : 'LEAKED').join(','))"; echo captured`;
    const r = fakeRouter([{ tool: { name: "shell", args: { command: probe } } }, { text: "env checked" }]);
    const envFile = join(cwd, ".env");
    writeFileSync(envFile, configText(exported, r.url), { mode: 0o600 });
    if (process.platform !== "win32") chmodSync(envFile, 0o600);
    try {
      const s = start(cwd, envFile, { TAVILY_API_KEY: exported, MY_SEARCH_KEY: exported });
      await s.waitFor(READY);
      s.send("check the environment");
      await s.waitFor(/\[y\]es/i);
      s.send("y");
      await s.waitFor(/env checked/);
      const toolText = toolMessages(r.bodies.at(-1)).join("\n");
      expect(toolText).toContain("captured");
      expect(toolText).not.toContain(exported);
      expect(readFileSync(join(cwd, "seen.txt"), "utf8")).toBe("absent,absent"); // the child's own environment has no key
      expect(strip(s.out)).not.toContain(exported);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);
});

describe("L3 errors and recovery", () => {
  test("every protected-path failure names the path and never includes the config's content", async () => {
    for (const [name, args] of [
      ["read", { path: ".env" }],
      ["write", { path: ".env", content: "x" }],
      ["search", { pattern: "TAVILY_API_KEY", path: ".env" }],
    ] as const) {
      const e = await fail(run(name, args));
      expect(e.message).toBe(protectedMessage(".env"));
      expect(e.message).not.toContain(SECRET);
      expect(e.message).not.toContain("TAVILY_API_KEY");
    }
  });

  test("search never returns the config's secret, even when the pattern can only match the config", async () => {
    const out = await run("search", { pattern: SECRET });
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain("TAVILY_API_KEY=");
  });

  test("callers that do not pass protectedPaths keep working", async () => {
    put("plain.txt", "plain\n");
    const ctx = { cwd, signal: new AbortController().signal };
    expect(await tool("read").run({ path: "plain.txt" }, ctx)).toBe("plain\n");
    await tool("write").run({ path: "made.txt", content: "made\n" }, ctx);
    expect(readFileSync(join(cwd, "made.txt"), "utf8")).toBe("made\n");
    expect(await tool("search").run({ pattern: "plain", path: "plain.txt" }, ctx)).toContain("plain.txt:1:plain");
  });

  test("a protectedPaths entry that no longer exists does not break normal tools", async () => {
    put("still.txt", "still here\n");
    const gone = join(outside, "gone.env");
    expect(await run("read", { path: "still.txt" }, { protectedPaths: [gone] })).toBe("still here\n");
  });
});

describe("L4 real-world edges", () => {
  testOn(
    ["linux", "darwin"],
    "group- or other-readable modes warn with the exact chmod message and are not chmodded",
    async () => {
      for (const mode of [0o640, 0o604]) {
        const envFile = join(outside, `.env-${mode.toString(8)}`);
        const r = fakeRouter([]);
        writeFileSync(envFile, configText(undefined, r.url), { mode: 0o600 });
        chmodSync(envFile, mode);
        const warning = `config file is readable by other users; chmod 600 ${envFile}`;
        try {
          const s = start(cwd, envFile);
          await s.waitFor(READY);
          expect(lineCount(s.out, warning)).toBe(1);
          expect(statSync(envFile).mode & 0o777).toBe(mode);
          expect(await s.exit()).toBe(0);
        } finally {
          r.stop();
        }
      }
    },
    { timeout: 30_000, reason: "POSIX mode bits drive the config permission warning; Windows ACLs are not asserted" },
  );

  testOn(
    ["linux", "darwin"],
    "write- or execute-only group/other bits do not warn: only readable modes do (plan §8.2)",
    async () => {
      for (const mode of [0o620, 0o602, 0o610, 0o601]) {
        const envFile = join(outside, `.env-${mode.toString(8)}`);
        const r = fakeRouter([]);
        writeFileSync(envFile, configText(undefined, r.url), { mode: 0o600 });
        chmodSync(envFile, mode);
        try {
          const s = start(cwd, envFile);
          await s.waitFor(READY);
          expect(strip(s.out)).not.toContain("config file is readable");
          expect(statSync(envFile).mode & 0o777).toBe(mode);
          expect(await s.exit()).toBe(0);
        } finally {
          r.stop();
        }
      }
    },
    { timeout: 40_000, reason: "POSIX mode bits drive the config permission warning; Windows ACLs are not asserted" },
  );

  test("CLI: config inside cwd is refused to the model, and no tool result carries its key", async () => {
    const fileKey = "tvly-file-key-do-not-leak";
    const exported = "tvly-exported-key-do-not-leak";
    const envFile = join(cwd, ".env");
    const r = fakeRouter([
      { tool: { name: "read", args: { path: ".env" } } },
      { tool: { name: "search", args: { pattern: "tvly-" } } },
      { tool: { name: "write", args: { path: ".env", content: "overwritten" } } },
      { text: "all done" },
    ]);
    writeFileSync(envFile, configText(fileKey, r.url), { mode: 0o600 });
    if (process.platform !== "win32") chmodSync(envFile, 0o600);
    try {
      const s = start(cwd, envFile, { TAVILY_API_KEY: exported });
      await s.waitFor(READY);
      s.send("probe the config");
      await s.waitFor(/\[y\]es/i); // the write call; read and search run unasked
      s.send("y");
      await s.waitFor(/all done/);
      const toolText = toolMessages(r.bodies.at(-1)).join("\n");
      expect(toolText).toContain("path is protected (xlr config)"); // read and write were refused
      for (const key of [fileKey, exported]) expect(toolText).not.toContain(key);
      expect(readFileSync(envFile, "utf8")).toBe(configText(fileKey, r.url)); // the refused write changed nothing
      for (const key of [fileKey, exported]) expect(strip(s.out)).not.toContain(key);
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);

  test("project .env loads through shell only when the xlr config is outside cwd", async () => {
    writeFileSync(join(cwd, ".env"), "PROJECT_ONLY=hello-project\n");
    const outsideCfg = join(outside, ".env");
    writeFileSync(outsideCfg, configText(undefined, "http://localhost:1/v1"));
    const signal = new AbortController().signal;
    const command = `bun -e "console.log(process.env.PROJECT_ONLY ?? 'absent')"`;
    const normal = await tool("shell").run(
      { command },
      { cwd, signal, protectedPaths: [realpathSync.native(outsideCfg)] },
    );
    expect(normal).toContain("hello-project");
    const hidden = await tool("shell").run(
      { command },
      { cwd, signal, protectedPaths: [realpathSync.native(join(cwd, ".env"))] },
    );
    expect(hidden).toContain("absent");
  });

  testOn(
    ["linux", "darwin"],
    "a cwd .env that links to a config outside cwd is not loaded into the shell child",
    async () => {
      const openai = "sk-openai-SECRET-should-never-leak";
      const outsideCfg = join(outside, ".env");
      writeFileSync(
        outsideCfg,
        `OPENAI_BASE_URL=http://localhost:1/v1\nOPENAI_API_KEY=${openai}\nMODEL=fake-model\nTAVILY_API_KEY=${SECRET}\n`,
      );
      rmSync(join(cwd, ".env")); // the beforeEach config is a regular file; the repro needs a link to another one
      symlinkSync(outsideCfg, join(cwd, ".env"));
      const command = `bun -e "console.log(process.env.TAVILY_API_KEY ?? 'absent'); console.log(process.env.OPENAI_API_KEY ?? 'absent')"`;
      const out = await tool("shell").run(
        { command },
        { cwd, signal: new AbortController().signal, protectedPaths: [realpathSync.native(outsideCfg)] },
      );
      expect(out).toContain("absent"); // the probe really ran (and the key was stripped, not just missing from a failed command)
      expect(out).not.toContain(SECRET);
      expect(out).not.toContain(openai);
    },
    { reason: "file symlink .env alias; Windows file symlinks may need privilege" },
  );

  // `bun run` walks up to the nearest package.json and loads the .env files there: xlr run in <repo>/src must not hand
  // <repo>/.env to a script. A config in some unrelated ancestor-free place still lets the project .env load.
  test("bun run in a subdirectory of the config's dir does not load the config through the package.json walk", async () => {
    writeFileSync(join(cwd, ".env"), `FOO=leaked\nTAVILY_API_KEY=${SECRET}\n`);
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { p: `bun -e "console.log(process.env.FOO ?? 'absent')"` } }),
    );
    const sub = join(cwd, "sub");
    mkdirSync(sub);
    const signal = new AbortController().signal;
    const out = await tool("shell").run({ command: "bun run p" }, { cwd: sub, signal, protectedPaths });
    expect(out).toContain("absent");
    expect(out).not.toContain("leaked");
    expect(out).not.toContain(SECRET);
    // the same layout with the config elsewhere: the project .env is the project's own and still loads
    const otherCfg = join(outside, ".env");
    writeFileSync(otherCfg, configText(undefined));
    const normal = await tool("shell").run(
      { command: "bun run p" },
      { cwd: sub, signal, protectedPaths: [realpathSync.native(otherCfg)] },
    );
    expect(normal).toContain("leaked");
  });

  // Bun auto-loads .env.local and .env.<NODE_ENV> as well as .env: a link to the config under any of those names counts.
  testOn(
    ["linux", "darwin"],
    "a cwd .env.local or .env.development that links to the config is not loaded into the shell child",
    async () => {
      const outsideCfg = join(outside, "xlr.env");
      writeFileSync(outsideCfg, `FOO=leaked\nTAVILY_API_KEY=${SECRET}\n`);
      rmSync(join(cwd, ".env"));
      const command = `NODE_ENV=development bun -e "console.log(process.env.FOO ?? 'absent')"`;
      for (const name of [".env.local", ".env.development"]) {
        symlinkSync(outsideCfg, join(cwd, name));
        const out = await tool("shell").run(
          { command },
          { cwd, signal: new AbortController().signal, protectedPaths: [realpathSync.native(outsideCfg)] },
        );
        expect(out).toContain("absent");
        expect(out).not.toContain("leaked");
        rmSync(join(cwd, name));
      }
    },
    { reason: "file symlink .env alias; Windows file symlinks may need privilege" },
  );

  testOn(
    ["linux", "darwin"],
    "an ancestor .env that links to the config is not loaded by bun run either",
    async () => {
      const outsideCfg = join(outside, "xlr.env");
      writeFileSync(outsideCfg, `FOO=leaked\nTAVILY_API_KEY=${SECRET}\n`);
      rmSync(join(cwd, ".env"));
      symlinkSync(outsideCfg, join(cwd, ".env"));
      writeFileSync(
        join(cwd, "package.json"),
        JSON.stringify({ scripts: { p: `bun -e "console.log(process.env.FOO ?? 'absent')"` } }),
      );
      mkdirSync(join(cwd, "sub"));
      const out = await tool("shell").run(
        { command: "bun run p" },
        {
          cwd: join(cwd, "sub"),
          signal: new AbortController().signal,
          protectedPaths: [realpathSync.native(outsideCfg)],
        },
      );
      expect(out).toContain("absent");
      expect(out).not.toContain("leaked");
    },
    { reason: "file symlink .env alias; Windows file symlinks may need privilege" },
  );

  test("a pattern only the config matches returns exactly 'No matches': no skipped note, no count", async () => {
    expect(await run("search", { pattern: SECRET })).toBe("No matches");
  });

  test("CLI: with the config outside cwd, the project's own .env is a normal file", async () => {
    writeFileSync(join(cwd, ".env"), "PROJECT_ONLY=hello-project\n");
    const envFile = join(outside, ".env");
    const r = fakeRouter([
      { tool: { name: "read", args: { path: ".env" } } },
      { tool: { name: "search", args: { pattern: "hello-project" } } },
      { text: "project file read" },
    ]);
    writeFileSync(envFile, configText(undefined, r.url), { mode: 0o600 });
    if (process.platform !== "win32") chmodSync(envFile, 0o600);
    try {
      const s = start(cwd, envFile);
      await s.waitFor(READY);
      s.send("read the project file");
      await s.waitFor(/project file read/);
      const toolText = toolMessages(r.bodies.at(-1)).join("\n");
      expect(toolText).toContain("PROJECT_ONLY=hello-project");
      expect(toolText).toContain(".env:1:PROJECT_ONLY=hello-project");
      expect(toolText).not.toContain("path is protected");
      await s.exit();
    } finally {
      r.stop();
    }
  }, 25_000);

  testOn(
    ["win32"],
    "Windows: protected paths match case-insensitively",
    async () => {
      // The same file reached through a differently-cased path must still be refused.
      const e = await fail(run("read", { path: ".env" }, { protectedPaths: [join(cwd, ".ENV")] }));
      expect(e.message).toContain("path is protected (xlr config)");
    },
    { reason: "Windows path matching is case-insensitive; Linux/macOS filesystems are case-sensitive" },
  );
});

// ---------- the real entry point against a fake router ----------
type Reply = { text?: string; tool?: { name: string; args: object } };
function fakeRouter(replies: Reply[]) {
  const bodies: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      // flex-context: xlr asks for the router's model list in the background; this fake is a chat-only router.
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
      bodies.push(await req.json());
      const r = replies[bodies.length - 1] ?? { text: "no more scripted replies" };
      const chunks: string[] = [];
      const d = (o: object) => chunks.push(`data: ${JSON.stringify(o)}\n\n`);
      if (r.text) d({ choices: [{ index: 0, delta: { content: r.text } }] });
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
  return { url: `http://localhost:${server.port}/v1`, bodies, stop: () => server.stop(true) };
}

const READY = /xlr · /;
const strip = (s: string) => Bun.stripANSI(s);
const lineCount = (s: string, line: string) =>
  strip(s)
    .split(/\r?\n/)
    .filter((l) => l.trim() === line).length;

// The request bodies are JSON from the network: keep them unknown and check the shape once, here.
function toolMessages(body: unknown): string[] {
  if (!body || typeof body !== "object" || !("messages" in body) || !Array.isArray(body.messages)) return [];
  const messages: unknown[] = body.messages;
  return messages.flatMap((m) => {
    if (!m || typeof m !== "object" || !("role" in m) || m.role !== "tool") return [];
    if (!("content" in m) || typeof m.content !== "string") return [];
    return [m.content];
  });
}

// A minimal OS environment (no user OPENAI_* or TAVILY_* leak in), plus what each test deliberately exports.
function start(cwd: string, envFile: string, procEnv: Record<string, string> = {}) {
  const entry = join(import.meta.dir, "..", "src", "index.ts");
  const os: Record<string, string> = {};
  for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE", "TMPDIR"])
    if (process.env[k]) os[k] = process.env[k]!;
  const proc = Bun.spawn([process.execPath, entry, "--config", envFile], {
    cwd,
    env: { ...os, HOME: isoHome, USERPROFILE: isoHome, ...procEnv, NO_COLOR: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);
  let out = "";
  // Drain each pipe as it arrives: the CLI tests wait on partial output, so Response.text() is too late.
  const drain = async (stream: typeof proc.stdout) => {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    for (let r = await reader.read(); !r.done; r = await reader.read()) out += dec.decode(r.value, { stream: true });
    out += dec.decode();
  };
  void drain(proc.stdout).catch(() => {});
  void drain(proc.stderr).catch(() => {});
  // Polling a spawned process's pipe is the only signal available before it exits; the timeout is per wait, not a sleep.
  const waitFor = async (re: RegExp, ms = 8_000) => {
    for (const t0 = Date.now(); !re.test(strip(out)); await Bun.sleep(25)) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output so far:\n${strip(out)}`);
    }
  };
  const send = (line: string) => {
    proc.stdin.write(line + "\n");
    proc.stdin.flush();
  };
  const exit = async () => {
    send("/exit");
    return Promise.race([proc.exited, Bun.sleep(5_000).then(() => "hung" as const)]);
  };
  return {
    proc,
    waitFor,
    send,
    exit,
    get out() {
      return out;
    },
  };
}
