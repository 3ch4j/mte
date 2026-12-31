// Coordinator black-box tests for docs/plan-system-prompt.md (Roadmap Step 2).
// Written strictly from the plan contract before implementation.
// Levels per CLAUDE.md: L1 contract -> L2 format -> L3 errors -> L4 real-world edges.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSystem, isGitRepo } from "../src/prompt.ts";
import { testOn } from "./platform.ts";

let root: string;
let cwd: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "prompt-")));
  cwd = join(root, "project");
  home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {}
});

const globalMemory = (h: string) => {
  mkdirSync(join(h, ".xlr"), { recursive: true });
  return join(h, ".xlr", "AGENTS.md");
};
const projectMemory = (dir: string) => join(dir, "AGENTS.md");
const NOW = new Date(2026, 11, 4, 10, 30, 0); // 2026-12-04 local time

type Sent = { model?: string; messages: { role: string; content: string | null }[] };

function spawnXlr(opts: { cwd: string; home: string; envFile: string }) {
  const env: Record<string, string> = { NO_COLOR: "1", HOME: opts.home, USERPROFILE: opts.home };
  for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG"]) {
    if (process.env[k]) env[k] = process.env[k]!;
  }
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "index.ts"), "--config", opts.envFile], {
    cwd: opts.cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let out = "";
  let err = "";
  const waiters: { re: RegExp; wake: () => void }[] = [];
  const notify = () => {
    for (const w of [...waiters]) {
      if (w.re.test(out)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.wake();
      }
    }
  };
  const stdoutDone = (async () => {
    const dec = new TextDecoder();
    for await (const c of proc.stdout) {
      out += dec.decode(c, { stream: true });
      notify();
    }
  })();
  const stderrDone = (async () => {
    const dec = new TextDecoder();
    for await (const c of proc.stderr) {
      const s = dec.decode(c, { stream: true });
      err += s;
      out += s;
      notify();
    }
  })();
  const waitFor = (re: RegExp, ms = 8_000) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    if (re.test(out)) {
      resolve();
      return promise;
    }
    const timer = setTimeout(() => {
      const idx = waiters.indexOf(w);
      if (idx >= 0) waiters.splice(idx, 1);
      reject(new Error(`timed out waiting for ${re}; output so far:\n${out}`));
    }, ms);
    const w = {
      re,
      wake: () => {
        clearTimeout(timer);
        resolve();
      },
    };
    waiters.push(w);
    return promise;
  };
  return {
    proc,
    waitFor,
    get out() {
      return out;
    },
    get err() {
      return err;
    },
    done: () => Promise.all([stdoutDone, stderrDone]),
  };
}

describe("L1 contract basics", () => {
  test("fixed system.md comes first byte-for-byte, then # Environment with cwd, OS, date, and git repo", async () => {
    const md = await Bun.file(join(import.meta.dir, "..", "src", "system.md")).text();
    const s = await buildSystem(cwd, { home, now: NOW });
    expect(s.startsWith(md.trimEnd() + "\n\n# Environment\n")).toBe(true);
    expect(s).toContain(`- cwd: ${cwd}`);
    expect(s).toContain(`- os: ${process.platform} ${process.arch}`);
    expect(s).toContain("- date: 2026-12-04");
    expect(s).toContain("- git repo: no");
    expect(s.endsWith("\n")).toBe(true);
    expect(s.endsWith("\n\n")).toBe(false);
  });

  test("isGitRepo returns true and prompt reports yes when .git directory exists", async () => {
    mkdirSync(join(cwd, ".git"));
    expect(isGitRepo(cwd)).toBe(true);
    expect(await buildSystem(cwd, { home, now: NOW })).toContain("- git repo: yes");
  });

  test("both ~/.xlr/AGENTS.md and <cwd>/AGENTS.md are loaded, global before project", async () => {
    writeFileSync(globalMemory(home), "global prefs: be concise\n");
    writeFileSync(projectMemory(cwd), "project rules: bun only\n");
    const s = await buildSystem(cwd, { home, now: NOW });
    expect(s).toContain("# AGENTS.md (global)\n\nglobal prefs: be concise");
    expect(s).toContain("# AGENTS.md (project)\n\nproject rules: bun only");
    expect(s.indexOf("# AGENTS.md (global)")).toBeLessThan(s.indexOf("# AGENTS.md (project)"));
  });

  test("legacy ~/.harness/AGENTS.md is ignored", async () => {
    mkdirSync(join(home, ".harness"), { recursive: true });
    writeFileSync(join(home, ".harness", "AGENTS.md"), "LEGACY-HARNESS-MARK\n");
    const s = await buildSystem(cwd, { home, now: NOW });
    expect(s).not.toContain("LEGACY-HARNESS-MARK");
    expect(s).not.toContain("# AGENTS.md");
  });
});

describe("L1 end to end: index.ts sends dynamic system prompt", () => {
  test("first request carries exactly one system message with system.md, cwd, and both AGENTS.md files", async () => {
    const bodies: Sent[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        // flex-context: xlr asks for the router's model list in the background; this fake is a chat-only router.
        if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
        bodies.push((await req.json()) as Sent);
        const sse = [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok from fake" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      },
    });
    writeFileSync(globalMemory(home), "GLOBAL-MEMORY-MARK");
    writeFileSync(projectMemory(cwd), "PROJECT-MEMORY-MARK");
    const envFile = join(root, ".env");
    writeFileSync(envFile, `OPENAI_BASE_URL=http://localhost:${server.port}/v1\nOPENAI_API_KEY=\nMODEL=fake\n`);
    const child = spawnXlr({ cwd, home, envFile });
    try {
      await child.waitFor(/xlr · /);
      child.proc.stdin.write("hi\n");
      child.proc.stdin.flush();
      await child.waitFor(/ok from fake/);
      child.proc.stdin.write("/exit\n");
      child.proc.stdin.flush();
      expect(await child.proc.exited).toBe(0);
      expect(bodies).toHaveLength(1);
      const messages = bodies[0]!.messages;
      expect(messages.filter((m) => m.role === "system")).toHaveLength(1);
      const sys = messages[0]!.content ?? "";
      expect(sys).toContain("You are `xlr`");
      expect(sys).toContain(`- cwd: ${cwd}`);
      expect(sys).toContain("GLOBAL-MEMORY-MARK");
      expect(sys).toContain("PROJECT-MEMORY-MARK");
    } finally {
      child.proc.kill();
      server.stop(true);
    }
  }, 20_000);
});

describe("L2 format and framing", () => {
  test("date is zero-padded and uses local calendar getters, not UTC toISOString()", async () => {
    class LocalOnlyDate extends Date {
      override toISOString(): string {
        return "1999-12-31T23:59:59.000Z";
      }
    }
    const d = new LocalOnlyDate(2026, 0, 5, 0, 30, 0);
    const s = await buildSystem(cwd, { home, now: d });
    expect(s).toContain("- date: 2026-01-05");
    expect(s).not.toContain("1999-12-31");
  });

  test("missing or whitespace-only memory files add no # AGENTS.md heading", async () => {
    let s = await buildSystem(cwd, { home, now: NOW });
    expect(s).not.toContain("# AGENTS.md");
    writeFileSync(globalMemory(home), "  \t\r\n\n ");
    writeFileSync(projectMemory(cwd), "");
    s = await buildSystem(cwd, { home, now: NOW });
    expect(s).not.toContain("# AGENTS.md");
  });

  test("global-only and project-only memory files each emit only their own section", async () => {
    writeFileSync(globalMemory(home), "only global");
    let s = await buildSystem(cwd, { home, now: NOW });
    expect(s).toContain("# AGENTS.md (global)\n\nonly global");
    expect(s).not.toContain("# AGENTS.md (project)");

    rmSync(globalMemory(home));
    writeFileSync(projectMemory(cwd), "only project");
    s = await buildSystem(cwd, { home, now: NOW });
    expect(s).not.toContain("# AGENTS.md (global)");
    expect(s).toContain("# AGENTS.md (project)\n\nonly project");
  });

  test("memory outer edges are trimmed while internal formatting is kept verbatim", async () => {
    writeFileSync(projectMemory(cwd), "\n\n  # Rules\n\n  - keep indent\n- no deps\n\n");
    const s = await buildSystem(cwd, { home, now: NOW });
    expect(s).toContain("# AGENTS.md (project)\n\n# Rules\n\n  - keep indent\n- no deps");
    expect(s).not.toContain("\n\n\n# Rules");
  });

  test("worktree .git file and nested subdirectory both count as a git repo", () => {
    writeFileSync(join(cwd, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
    expect(isGitRepo(cwd)).toBe(true);
    const sub = join(cwd, "src", "deep", "nested");
    mkdirSync(sub, { recursive: true });
    expect(isGitRepo(sub)).toBe(true);
  });
});

describe("L3 errors and recovery", () => {
  test("unreadable global AGENTS.md (directory -> EISDIR) throws naming the file", async () => {
    mkdirSync(globalMemory(home), { recursive: true });
    await expect(buildSystem(cwd, { home, now: NOW })).rejects.toThrow(/cannot read .*AGENTS\.md/);
  });

  test("unreadable project AGENTS.md (directory -> EISDIR) throws naming the file", async () => {
    mkdirSync(projectMemory(cwd), { recursive: true });
    await expect(buildSystem(cwd, { home, now: NOW })).rejects.toThrow(/cannot read .*AGENTS\.md/);
  });

  testOn(
    ["linux", "darwin"],
    "~/.xlr as a regular file (ENOTDIR) throws rather than silently skipping",
    async () => {
      writeFileSync(join(home, ".xlr"), "not a directory");
      await expect(buildSystem(cwd, { home, now: NOW })).rejects.toThrow(/cannot read .*AGENTS\.md/);
    },
    {
      reason:
        "ENOTDIR for a path through a regular file; Windows maps this to ENOENT and src readMemory treats ENOENT as absent",
    },
  );

  test("real index.ts exits 1 with a single Error line when project AGENTS.md is unreadable", async () => {
    mkdirSync(projectMemory(cwd), { recursive: true });
    const envFile = join(root, ".env");
    writeFileSync(envFile, "OPENAI_BASE_URL=http://localhost:1/v1\nOPENAI_API_KEY=\nMODEL=fake\n");
    const child = spawnXlr({ cwd, home, envFile });
    try {
      const code = await child.proc.exited;
      await child.done();
      expect(code).toBe(1);
      const lines = child.err.trim().split(/\r?\n/).filter(Boolean);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^Error: cannot read .*AGENTS\.md.*\(system prompt\)$/);
    } finally {
      child.proc.kill();
    }
  }, 15_000);

  test("same inputs produce byte-identical output (deterministic)", async () => {
    const a = await buildSystem(cwd, { home, now: NOW });
    const b = await buildSystem(cwd, { home, now: NOW });
    expect(a).toBe(b);
  });
});

describe("L4 real-world edges", () => {
  test("large memory file (200 KB) is sent whole, not clipped", async () => {
    const big = "x".repeat(200_000);
    writeFileSync(projectMemory(cwd), big);
    const s = await buildSystem(cwd, { home, now: NOW });
    expect(s).toContain(big);
  });

  test("cwd with spaces and non-ASCII Unicode survives verbatim", async () => {
    const odd = join(root, "dự án có dấu cách");
    mkdirSync(odd);
    const s = await buildSystem(odd, { home, now: NOW });
    expect(s).toContain(`- cwd: ${odd}`);
  });

  test("relative cwd '.' inside a repo subdirectory still detects parent .git repository", () => {
    mkdirSync(join(cwd, ".git"));
    const sub = join(cwd, "nested", "dir");
    mkdirSync(sub, { recursive: true });
    const promptMod = join(import.meta.dir, "..", "src", "prompt.ts");
    const res = Bun.spawnSync(
      [process.execPath, "-e", `import { isGitRepo } from ${JSON.stringify(promptMod)}; console.log(isGitRepo("."));`],
      { cwd: sub, stdout: "pipe", stderr: "pipe" },
    );
    expect(res.exitCode).toBe(0);
    expect(new TextDecoder().decode(res.stdout).trim()).toBe("true");
  });

  test("deduplicates AGENTS.md when cwd is ~/.xlr", async () => {
    const xlrDir = join(home, ".xlr");
    mkdirSync(xlrDir, { recursive: true });
    writeFileSync(join(xlrDir, "AGENTS.md"), "SHARED-PREF-ONCE\n");
    const s = await buildSystem(xlrDir, { home, now: NOW });
    expect(s).toContain("# AGENTS.md (global)\n\nSHARED-PREF-ONCE");
    expect(s).not.toContain("# AGENTS.md (project)");
    expect(s.split("SHARED-PREF-ONCE").length - 1).toBe(1);
  });

  test("multi-turn E2E keeps the exact same system prompt across turns and /model switches", async () => {
    const bodies: Sent[] = [];
    let turn = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        // flex-context: xlr asks for the router's model list in the background; this fake is a chat-only router.
        if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
        bodies.push((await req.json()) as Sent);
        turn++;
        const sse = [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `reply-${turn}` } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      },
    });
    writeFileSync(projectMemory(cwd), "KEEP-ME-STABLE");
    const envFile = join(root, ".env");
    writeFileSync(envFile, `OPENAI_BASE_URL=http://localhost:${server.port}/v1\nOPENAI_API_KEY=\nMODEL=fake-1\n`);
    const child = spawnXlr({ cwd, home, envFile });
    try {
      await child.waitFor(/xlr · /);
      child.proc.stdin.write("first\n");
      child.proc.stdin.flush();
      await child.waitFor(/reply-1/);
      child.proc.stdin.write("/model fake-2\n");
      child.proc.stdin.flush();
      await child.waitFor(/fake-2/);
      child.proc.stdin.write("second\n");
      child.proc.stdin.flush();
      await child.waitFor(/reply-2/);
      child.proc.stdin.write("/exit\n");
      child.proc.stdin.flush();
      expect(await child.proc.exited).toBe(0);
      expect(bodies).toHaveLength(2);
      expect(bodies[0]!.messages[0]).toEqual(bodies[1]!.messages[0]);
      expect(bodies[1]!.model).toBe("fake-2");
      expect(bodies[1]!.messages.filter((m) => m.role === "system")).toHaveLength(1);
    } finally {
      child.proc.kill();
      server.stop(true);
    }
  }, 20_000);
});
