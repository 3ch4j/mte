// The system prompt (docs/architecture.md §4/§5): the fixed system.md first, then ONE dynamic block built when the
// session opens (cwd, OS, date, git, the two AGENTS.md files). No per-turn data, so the fixed head stays cacheable.
// Levels per CLAUDE.md: L1 contract → L2 format → L3 errors → L4 real-world edges.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSystem, isGitRepo } from "../src/prompt.ts";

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
  try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
});

// ~/.harness/AGENTS.md, creating the directory; returns the path.
const globalMemory = (home: string) => {
  mkdirSync(join(home, ".harness"), { recursive: true });
  return join(home, ".harness", "AGENTS.md");
};
const projectMemory = (cwd: string) => join(cwd, "AGENTS.md");
const NOW = new Date(2026, 10, 22); // 2026-11-22, local time

describe("L1 contract basics", () => {
  test("system.md comes first, then the environment block with cwd, OS, date and git state", async () => {
    const s = await buildSystem(cwd, { home, now: NOW });
    expect(s.startsWith("You are a coding assistant")).toBe(true);
    expect(s).toContain("`read`: read a file"); // the fixed text is really in there
    expect(s.indexOf("# Environment")).toBeGreaterThan(s.indexOf("# Safety")); // fixed head first, dynamic tail after
    expect(s).toContain(`- cwd: ${cwd}`);
    expect(s).toContain(`- os: ${process.platform} ${process.arch}`);
    expect(s).toContain("- date: 2026-11-22");
    expect(s).toContain("- git repo: no");
    expect(s.endsWith("\n")).toBe(true);
  });

  test("a repo (a .git entry at or above cwd) is reported as yes", async () => {
    mkdirSync(join(cwd, ".git"));
    expect(isGitRepo(cwd)).toBe(true);
    expect(await buildSystem(cwd, { home, now: NOW })).toContain("- git repo: yes");
  });

  test("both memory files are loaded, global before project", async () => {
    writeFileSync(globalMemory(home), "global prefs: be brief\n");
    writeFileSync(projectMemory(cwd), "project rules: bun only\n");
    const s = await buildSystem(cwd, { home, now: NOW });
    expect(s).toContain("# AGENTS.md (global)\n\nglobal prefs: be brief");
    expect(s).toContain("# AGENTS.md (project)\n\nproject rules: bun only");
    expect(s.indexOf("global prefs")).toBeLessThan(s.indexOf("project rules"));
  });
});

describe("L2 format and framing", () => {
  test("the date is local and zero-padded", async () => {
    const s = await buildSystem(cwd, { home, now: new Date(2026, 0, 5) });
    expect(s).toContain("- date: 2026-01-05");
  });

  test("missing or all-blank memory files add no section at all", async () => {
    let s = await buildSystem(cwd, { home, now: NOW });
    expect(s).not.toContain("# AGENTS.md");
    writeFileSync(globalMemory(home), "\n \t\n");
    s = await buildSystem(cwd, { home, now: NOW });
    expect(s).not.toContain("# AGENTS.md");
  });

  test("memory edges are trimmed; internal formatting is kept verbatim", async () => {
    writeFileSync(projectMemory(cwd), "\n\n# Rules\n\n- use tabs\n- no deps\n\n");
    const s = await buildSystem(cwd, { home, now: NOW });
    expect(s).toContain("# AGENTS.md (project)\n\n# Rules\n\n- use tabs\n- no deps");
    expect(s).not.toContain("\n\n\n# Rules");
  });

  test("a worktree's .git file and a subdirectory of a repo both count as a repo", async () => {
    writeFileSync(join(cwd, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
    expect(isGitRepo(cwd)).toBe(true);
    const sub = join(cwd, "src", "deep");
    mkdirSync(sub, { recursive: true });
    expect(isGitRepo(sub)).toBe(true);
  });
});

describe("L3 errors and recovery", () => {
  test("an unreadable memory file is an error naming that file, not a silent skip", async () => {
    mkdirSync(globalMemory(home), { recursive: true }); // reading a directory fails
    expect(buildSystem(cwd, { home, now: NOW })).rejects.toThrow(/cannot read .*AGENTS\.md/);
  });

  test("the same inputs build the same prompt (nothing depends on the clock at call time)", async () => {
    const a = await buildSystem(cwd, { home, now: NOW });
    const b = await buildSystem(cwd, { home, now: NOW });
    expect(a).toBe(b);
  });
});

describe("L4 real-world edges", () => {
  test("a large memory file is sent whole, not clipped", async () => {
    const big = "x".repeat(200_000);
    writeFileSync(projectMemory(cwd), big);
    const s = await buildSystem(cwd, { home, now: NOW });
    expect(s).toContain(big);
  });

  test("a cwd with spaces and non-ASCII survives into the prompt", async () => {
    const odd = join(root, "dự án có dấu cách");
    mkdirSync(odd);
    expect(await buildSystem(odd, { home, now: NOW })).toContain(`- cwd: ${odd}`);
  });
});

// Only the fields this test reads; the wire is untrusted, so the cast is a test seam, not a model of the whole body.
type Sent = { messages: { role: string; content: string | null }[] };

describe("L1 end to end: index.ts sends it", () => {
  test("the first request carries exactly one system message built by buildSystem, with both AGENTS.md files", async () => {
    const bodies: Sent[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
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
    const env: Record<string, string> = { NO_COLOR: "1", HOME: home, USERPROFILE: home };
    // The child needs the OS variables Bun itself relies on (Windows: SystemRoot/TEMP/Path, case-sensitive).
    for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG"]) if (process.env[k]) env[k] = process.env[k]!;
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "index.ts"), "--config", envFile], {
      cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    // Waits on output, never polls; the deadline is a real timer only because the child is a real process.
    let out = "";
    const waiters: { re: RegExp; wake: () => void }[] = [];
    const feed = (c: Uint8Array) => {
      out += new TextDecoder().decode(c, { stream: true });
      for (const w of [...waiters]) if (w.re.test(out)) { waiters.splice(waiters.indexOf(w), 1); w.wake(); }
    };
    (async () => { for await (const c of proc.stdout) feed(c); })();
    (async () => { for await (const c of proc.stderr) feed(c); })();
    const waitFor = (re: RegExp, ms = 8_000) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      if (re.test(out)) { resolve(); return promise; }
      let timer: ReturnType<typeof setTimeout>;
      const w = { re, wake: () => { clearTimeout(timer); resolve(); } };
      timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(w), 1);
        reject(new Error(`timed out waiting for ${re}; output so far:\n${out}`));
      }, ms);
      waiters.push(w);
      return promise;
    };
    try {
      await waitFor(/hello guys !/);
      proc.stdin.write("hi\n"); proc.stdin.flush();
      await waitFor(/ok from fake/);
      proc.stdin.write("/exit\n"); proc.stdin.flush();
      expect(await proc.exited).toBe(0);
      expect(bodies).toHaveLength(1);
      const messages = bodies[0]!.messages;
      expect(messages.filter((m) => m.role === "system")).toHaveLength(1);
      expect(messages[0]!.content).toContain("You are a coding assistant");
      expect(messages[0]!.content).toContain(`- cwd: ${cwd}`);
      expect(messages[0]!.content).toContain("GLOBAL-MEMORY-MARK");
      expect(messages[0]!.content).toContain("PROJECT-MEMORY-MARK");
    } finally {
      proc.kill();
      server.stop(true);
    }
  }, 20_000);
});
