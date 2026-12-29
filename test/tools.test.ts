// Coordinator-owned black-box tests for the tools contract (docs/architecture.md §3, PR 2 plan).
// Implementer: don't edit or delete these on your own; raise disagreements with the coordinator.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format → L3 errors → L4 real-world edges.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clip, resolveIn, tools } from "../src/tools/index.ts";
import { testOn } from "./platform.ts";

let cwd: string; // fresh real (symlink-free) temp dir per test, not inside any git repo
let outside: string; // sibling temp dir the tools must never touch
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "tools-cwd-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "tools-out-")));
});
afterEach(() => {
  // Windows can keep a dir locked briefly after a killed child exits (EBUSY); a leftover temp dir must not fail a test
  for (const d of [cwd, outside]) try { rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
});

const tool = (name: string) => {
  const t = tools.find((t) => t.name === name);
  if (!t) throw new Error(`tool ${name} not registered`);
  return t;
};
const required = (name: string): string[] | undefined => {
  const p: unknown = tool(name).parameters;
  if (p === null || typeof p !== "object" || !("required" in p)) return undefined;
  const r = p.required;
  if (!Array.isArray(r)) return undefined;
  const out: string[] = [];
  for (const x of r) { if (typeof x !== "string") return undefined; out.push(x); }
  return out;
};
const run = (name: string, args: any, signal = new AbortController().signal) => tool(name).run(args, { cwd, signal });
const fail = (p: Promise<unknown>) => p.then(() => { throw new Error("expected rejection"); }, (e: Error) => e);
const put = (rel: string, body: string | Uint8Array) => {
  const p = join(cwd, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
  return p;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("L1 contract basics", () => {
  test("registers exactly read, edit, write, shell, search, glob, web, memory with OpenAI-ready schemas", () => {
    expect(tools.map((t) => t.name).sort()).toEqual(["edit", "glob", "memory", "read", "search", "shell", "skill", "subagent", "task", "web", "write"]);
    for (const t of tools) {
      expect(t.description.length).toBeGreaterThan(10);
      expect((t.parameters as any).type).toBe("object");
      expect(Array.isArray((t.parameters as any).required)).toBe(true);
      expect(typeof t.run).toBe("function");
    }
    expect(required("read")).toEqual(["path"]);
    expect(required("write")?.sort()).toEqual(["content", "path"]);
    expect(required("edit")?.sort()).toEqual(["new_string", "old_string", "path"]);
    expect(required("shell")).toEqual(["command"]);
    expect(required("search")).toEqual(["pattern"]);
    expect(required("web")).toEqual([]);
  });

  test("write, edit and shell are dangerous; read, search and web are not", () => {
    expect(tool("write").dangerous).toBe(true);
    expect(tool("edit").dangerous).toBe(true);
    expect(tool("edit").alwaysable).toBe(false);
    expect(tool("shell").dangerous).toBe(true);
    expect(tool("read").dangerous).toBeFalsy();
    expect(tool("search").dangerous).toBeFalsy();
    expect(tool("web").dangerous).toBeFalsy();
  });

  test("read returns the file's text", async () => {
    put("a.txt", "hello\nworld\n");
    expect(await run("read", { path: "a.txt" })).toBe("hello\nworld\n");
  });

  test("write creates the file with the exact content and mentions the path", async () => {
    const out = await run("write", { path: "b.txt", content: "x = 1\n" });
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("x = 1\n");
    expect(out).toContain("b.txt");
  });

  test("shell runs a command in cwd and returns its stdout", async () => {
    const out = await run("shell", { command: "echo hello-shell" });
    expect(out).toContain("hello-shell");
  });

  test("search finds a pattern and reports file:line:text", async () => {
    put("src/a.ts", "const a = 1;\nconst needle = 2;\n");
    const out = await run("search", { pattern: "needle" });
    expect(out).toMatch(/src\/a\.ts:2:const needle = 2;/);
  });

  test("resolveIn returns the absolute path for paths inside cwd", () => {
    expect(resolveIn(cwd, "a/b.txt")).toBe(join(cwd, "a", "b.txt"));
    expect(resolveIn(cwd, join(cwd, "x.txt"))).toBe(join(cwd, "x.txt"));
    expect(resolveIn(cwd, ".")).toBe(cwd);
  });

  test("clip leaves short output alone and cuts long output with a marker", () => {
    expect(clip("short")).toBe("short");
    // head + tail: the end of an output (exit code, the error, where it hung) matters as much as the start
    const long = "H".repeat(20_000) + "m".repeat(20_000) + "T".repeat(10_000);
    const c = clip(long);
    expect(c.length).toBeLessThanOrEqual(30_000); // the marker counts toward the limit
    expect(c.startsWith("H".repeat(15_000))).toBe(true);
    expect(c.endsWith("T".repeat(5_000))).toBe(true);
    expect(c).toMatch(/clipped/i);
    expect(c.indexOf("clipped")).toBeGreaterThan(15_000); // the marker sits between head and tail
  });
});

describe("L2 format and encoding", () => {
  test("write then read round-trips Vietnamese, emoji, CRLF and no trailing newline", async () => {
    const body = "Tiếng Việt: lệnh ệ 🙂\r\nline2\r\nno-newline-end";
    await run("write", { path: "vi.txt", content: body });
    expect(readFileSync(join(cwd, "vi.txt"), "utf8")).toBe(body);
    expect(await run("read", { path: "vi.txt" })).toBe(body);
  });

  test("write creates missing parent directories", async () => {
    await run("write", { path: "deep/er/new.txt", content: "ok" });
    expect(readFileSync(join(cwd, "deep", "er", "new.txt"), "utf8")).toBe("ok");
  });

  test("write overwrites an existing file completely", async () => {
    put("o.txt", "a much longer original body");
    await run("write", { path: "o.txt", content: "short" });
    expect(readFileSync(join(cwd, "o.txt"), "utf8")).toBe("short");
  });

  test("read of an empty file returns an empty string", async () => {
    put("empty.txt", "");
    expect(await run("read", { path: "empty.txt" })).toBe("");
  });

  test("shell captures stderr as well as stdout", async () => {
    const out = await run("shell", { command: `bun -e "console.log('to-out'); console.error('to-err')"` });
    expect(out).toContain("to-out");
    expect(out).toContain("to-err");
  });

  test("shell runs in ctx.cwd, not the process cwd", async () => {
    const out = await run("shell", { command: `bun -e "console.log(process.cwd())"` });
    expect(out.toLowerCase()).toContain(cwd.toLowerCase());
  });

  test("shell supports bash syntax (pipes, &&, env vars) on every OS", async () => {
    const out = await run("shell", { command: "export V=vee; echo one && echo two-$V | bun -e \"process.stdin.pipe(process.stdout)\"" });
    expect(out).toContain("one");
    expect(out).toContain("two-vee");
  });

  test("search respects .gitignore even outside a git repo", async () => {
    put(".gitignore", "ignored.txt\nbuild/\n");
    put("kept.txt", "needle here\n");
    put("ignored.txt", "needle here\n");
    put("build/out.txt", "needle here\n");
    const out = await run("search", { pattern: "needle" });
    expect(out).toContain("kept.txt");
    expect(out).not.toContain("ignored.txt");
    expect(out).not.toContain("build/");
  });

  test("search skips binary files", async () => {
    put("text.txt", "needle\n");
    put("blob.bin", new Uint8Array([0, 1, 2, ...new TextEncoder().encode("needle"), 0, 0]));
    const out = await run("search", { pattern: "needle" });
    expect(out).toContain("text.txt");
    expect(out).not.toContain("blob.bin"); // also no "Binary file blob.bin matches"
  });

  test("search treats the pattern as an extended regex", async () => {
    put("r.txt", "foo123\nfoo\nbar456\n");
    const out = await run("search", { pattern: "(foo|bar)[0-9]+" });
    expect(out).toContain("r.txt:1:foo123");
    expect(out).toContain("r.txt:3:bar456");
    expect(out).not.toContain("r.txt:2:");
  });

  test("search finds Vietnamese text", async () => {
    put("vi.md", "xin chào\nlệnh đặc biệt\n");
    expect(await run("search", { pattern: "lệnh" })).toContain("vi.md:2:lệnh đặc biệt");
  });

  test("search can be limited to a sub-path", async () => {
    put("a/x.txt", "needle\n");
    put("b/y.txt", "needle\n");
    const out = await run("search", { pattern: "needle", path: "a" });
    expect(out).toContain("x.txt");
    expect(out).not.toContain("y.txt");
  });

  test("clip keeps output of exactly the limit untouched", () => {
    const s = "y".repeat(30_000);
    expect(clip(s)).toBe(s);
    expect(clip("z".repeat(30_001))).not.toBe("z".repeat(30_001));
  });
});

describe("L3 errors and boundaries", () => {
  test("resolveIn rejects paths that escape cwd", () => {
    for (const p of ["../x", "a/../../x", "..", join(outside, "x.txt")]) {
      expect(() => resolveIn(cwd, p)).toThrow(/outside/i);
    }
  });

  test("resolveIn allows names that merely start with dots", () => {
    expect(resolveIn(cwd, "..foo")).toBe(join(cwd, "..foo"));
    expect(resolveIn(cwd, "a/../b")).toBe(join(cwd, "b"));
    expect(resolveIn(cwd, ".env")).toBe(join(cwd, ".env"));
  });

  test("read of a missing file rejects and names the path", async () => {
    const e = await fail(run("read", { path: "nope.txt" }));
    expect(e.message).toContain("nope.txt");
  });

  test("read outside cwd is rejected", async () => {
    writeFileSync(join(outside, "secret.txt"), "s3cret");
    const e = await fail(run("read", { path: join(outside, "secret.txt") }));
    expect(e.message).toMatch(/outside/i);
    expect(e.message).not.toContain("s3cret");
  });

  test("write outside cwd is rejected and creates nothing", async () => {
    const e = await fail(run("write", { path: "../x.txt", content: "x" }));
    expect(e.message).toMatch(/outside/i);
    const e2 = await fail(run("write", { path: join(outside, "y.txt"), content: "y" }));
    expect(e2.message).toMatch(/outside/i);
    expect(existsSync(join(outside, "y.txt"))).toBe(false);
  });

  test("shell reports a non-zero exit code without throwing, keeping the output", async () => {
    const out = await run("shell", { command: `bun -e "console.log('before-fail'); process.exit(3)"` });
    expect(out).toContain("before-fail");
    expect(out).toMatch(/exit code:? 3/i);
  });

  test("shell with an unknown command reports failure instead of hanging", async () => {
    const out = await Promise.race([
      run("shell", { command: "definitely-not-a-command-xyz" }).catch((e: Error) => "rejected: " + e.message),
      sleep(10_000).then(() => "hung"),
    ]);
    expect(out).not.toBe("hung");
    expect(out).toMatch(/not found|exit code|rejected/i);
  });

  test("search with no matches returns a no-match message, not an error", async () => {
    put("a.txt", "nothing\n");
    expect(await run("search", { pattern: "zzz-not-here" })).toMatch(/no match/i);
  });

  test("search with an invalid regex rejects", async () => {
    put("a.txt", "x\n");
    await expect(run("search", { pattern: "(unclosed" })).rejects.toThrow();
  });

  test("search with a path outside cwd is rejected", async () => {
    writeFileSync(join(outside, "s.txt"), "needle\n");
    const e = await fail(run("search", { pattern: "needle", path: outside }));
    expect(e.message).toMatch(/outside/i);
  });
});

describe("L4 real-world edges", () => {
  test("a symlink/junction inside cwd that points outside cannot be used to read or write", async () => {
    writeFileSync(join(outside, "secret.txt"), "s3cret");
    symlinkSync(outside, join(cwd, "link"), "junction"); // junction: no admin rights needed on Windows; plain dir symlink elsewhere
    const r = await fail(run("read", { path: "link/secret.txt" }));
    expect(r.message).toMatch(/outside/i);
    const w = await fail(run("write", { path: "link/new.txt", content: "x" }));
    expect(w.message).toMatch(/outside/i);
    expect(existsSync(join(outside, "new.txt"))).toBe(false);
  });

  test("search never returns content from outside cwd through a symlink/junction", async () => {
    // git grep --no-index walks into Windows junctions; search needs no approval, so this would leak files outside cwd
    writeFileSync(join(outside, "secret.txt"), "s3cret-value\n");
    put("inside.txt", "s3cret-value\n");
    symlinkSync(outside, join(cwd, "link"), "junction");
    const all = await run("search", { pattern: "s3cret" });
    expect(all).toContain("inside.txt");
    expect(all).not.toContain("link/secret.txt");
    const viaLink = await run("search", { pattern: "s3cret", path: "link" }).then((o) => o, (e: Error) => e.message);
    expect(viaLink).not.toContain("link/secret.txt");
  });

  test("write refuses non-string content and leaves the existing file intact", async () => {
    put("keep.txt", "precious");
    for (const content of [123, { a: 1 }, ["x"], null, undefined]) {
      await expect(run("write", { path: "keep.txt", content })).rejects.toThrow();
    }
    expect(readFileSync(join(cwd, "keep.txt"), "utf8")).toBe("precious");
  });

  test("tools reject missing or non-string required arguments with a clear message", async () => {
    // the message must name the argument as a word: Node's own TypeError says "paths[1]", which must not count
    const cases = [["read", {}, "path"], ["read", { path: 5 }, "path"], ["shell", { command: 5 }, "command"], ["search", { pattern: {} }, "pattern"], ["write", { content: "x" }, "path"], ["write", { path: "a.txt", content: 1 }, "content"]] as const;
    for (const [name, args, key] of cases) {
      const e = await fail(run(name, args));
      expect(e.message).toMatch(new RegExp(`\\b${key}\\b(?!s\\[)`));
      expect(e.message).not.toMatch(/paths\[\d\]/);
    }
  });

  test("shell refuses an empty or blank command instead of reporting bun's usage text as success", async () => {
    for (const command of ["", "   "]) {
      const r = await run("shell", { command }).then((o) => o, (e: Error) => "rejected: " + e.message);
      expect(r).not.toMatch(/usage: bun exec/i);
      expect(r).toMatch(/^rejected: /);
    }
  });

  test("shell runs a dash-leading command as a command, never as a bun exec flag", async () => {
    const r = await run("shell", { command: "--version" }).then((o) => o, (e: Error) => "rejected: " + e.message);
    expect(r).not.toMatch(/usage: bun exec/i);
    expect(r).not.toMatch(/^\d+\.\d+\.\d+\s*$/); // bun's own version string
  });

  test("a dangling link inside cwd is refused for write (writing would follow it outside)", async () => {
    symlinkSync(join(outside, "not-yet"), join(cwd, "dangling"), "junction");
    const e = await fail(run("write", { path: "dangling/x.txt", content: "x" }));
    expect(e.message).toMatch(/outside|link|resolve/i);
    expect(existsSync(join(outside, "not-yet"))).toBe(false);
  });

  test("search through a junction that points back inside cwd reports each file once (no duplicates, no loop blow-up)", async () => {
    put("real/b.txt", "needle-b\n");
    put("a.txt", "needle-a\n");
    symlinkSync(join(cwd, "real"), join(cwd, "alias"), "junction"); // pnpm/yarn-style link
    symlinkSync(cwd, join(cwd, "loop"), "junction"); // loop back to cwd
    const out = await run("search", { pattern: "needle" });
    const lines = out.split("\n").filter(Boolean);
    expect(lines.filter((l) => l.endsWith("needle-b"))).toHaveLength(1);
    expect(lines.filter((l) => l.endsWith("needle-a"))).toHaveLength(1);
    // only Windows git walks into links (junctions); POSIX git never crosses a symlink, so nothing is skipped there
    if (process.platform === "win32") expect(out).toMatch(/skipped.*link|link.*skipped/i);
    else expect(out).not.toMatch(/skipped/i); // a note there would be a false statement to the model
  }, 15_000);

  test("when every hit was reached through a link, search says so instead of a bare 'No matches'", async () => {
    writeFileSync(join(outside, "only-there.txt"), "needle-out\n");
    symlinkSync(outside, join(cwd, "ext"), "junction");
    const out = await run("search", { pattern: "needle-out" });
    expect(out).not.toContain("only-there.txt"); // still no leak
    expect(out).not.toContain("needle-out");
    // Windows git walks the junction, so hits exist and are skipped with a note; POSIX git never crosses it: plain no-match
    expect(out).toMatch(process.platform === "win32" ? /link/i : /no match/i);
  });

  testOn(["darwin", "win32"], "search path is matched case-insensitively where the filesystem is", async () => {
    put("src/a.ts", "needle\n");
    expect(await run("search", { pattern: "needle", path: "SRC" })).toContain("a.ts:1:needle");
  }, { reason: "macOS/Windows default filesystems are case-insensitive; Linux is case-sensitive" });

  // A detached child that inherits stdout/stderr and ticks forever (like `server &`, `start /b`, `setsid`, daemons).
  const spawnEscaped = (parentTail: string) => {
    writeFileSync(join(cwd, "tick.js"), "setInterval(() => require('fs').appendFileSync('orphan.txt', 'x'), 50)");
    writeFileSync(join(cwd, "parent.js"),
      "const c = require('child_process').spawn(process.execPath, ['tick.js'], { detached: true, stdio: 'inherit' }); require('fs').writeFileSync('orphan.pid', String(c.pid)); c.unref(); console.log('parent-' + 'output'); " + parentTail);
  };
  // out of the tool's reach by design; wait until it is really gone so afterEach can delete its cwd (Windows EBUSY)
  const killEscaped = async () => {
    let pid = 0;
    try { pid = Number(readFileSync(join(cwd, "orphan.pid"), "utf8")); } catch { return; }
    if (!Number.isInteger(pid) || pid <= 0) return; // never process.kill(0): on POSIX that signals the test runner's own group
    try { process.kill(pid); } catch { return; }
    for (let i = 0; i < 60; i++) { try { process.kill(pid, 0); } catch { return; } await sleep(50); }
  };

  test("a command that exits normally but leaves a background child holding the pipes returns promptly as a success", async () => {
    spawnEscaped(""); // parent exits 0 right away, like `node server.js &`
    try {
      const t0 = Date.now();
      const r = await Promise.race([
        run("shell", { command: "bun parent.js", timeout: 30 }).then((o) => "resolved: " + o, (e: Error) => "rejected: " + e.message),
        sleep(15_000).then(() => "hung"),
      ]);
      expect(r).toMatch(/^resolved: /); // not "timed out": the command itself finished fine
      expect(r).toContain("parent-output");
      expect(r).not.toMatch(/exit code/i);
      expect(Date.now() - t0).toBeLessThan(6_000); // a short grace after exit, never the full timeout
    } finally {
      await killEscaped();
    }
  }, 25_000);

  test("shell timeout is a hard stop even when an escaped descendant keeps the pipes open", async () => {
    spawnEscaped("setInterval(() => {}, 1000);"); // parent itself also hangs, so the timeout must fire
    try {
      const t0 = Date.now();
      const r = await Promise.race([
        run("shell", { command: "bun parent.js", timeout: 2 }).then((o) => "resolved: " + o, (e: Error) => "rejected: " + e.message),
        sleep(10_000).then(() => "hung"),
      ]);
      expect(r).not.toBe("hung");
      expect(Date.now() - t0).toBeLessThan(7_000);
      expect(r).toMatch(/timed out/i);
      expect(r).toContain("parent-output"); // output printed before the stop is kept
    } finally {
      await killEscaped();
    }
  }, 20_000);

  test("search finds Vietnamese file names whatever Unicode form the filesystem stores (NFD on macOS)", async () => {
    put("tiếng-việt.txt".normalize("NFD"), "needle-vi\n");
    const out = await run("search", { pattern: "needle-vi" });
    expect(out.normalize("NFC")).toContain("tiếng-việt.txt:1:needle-vi");
  });

  test("an already-aborted search says 'search aborted', the same as a mid-flight abort", async () => {
    put("a.txt", "x\n");
    const ac = new AbortController();
    ac.abort();
    const e = await fail(run("search", { pattern: "x" }, ac.signal));
    expect(e.message).toMatch(/search aborted/i);
  });

  test("shell with a huge timeout still runs the command (no setTimeout overflow)", async () => {
    for (const timeout of [1e10, 3_000_000, Number.MAX_SAFE_INTEGER]) {
      expect(await run("shell", { command: "echo big-timeout", timeout })).toContain("big-timeout");
    }
  });

  test("shell with an already-aborted signal never starts the command", async () => {
    const ac = new AbortController();
    ac.abort();
    await run("shell", { command: `bun -e "require('fs').writeFileSync('ran.txt', 'x')"` }, ac.signal).catch(() => {});
    await sleep(1_000);
    expect(existsSync(join(cwd, "ran.txt"))).toBe(false);
  });

  test("clip never splits a surrogate pair (no lone half-emoji for routers to choke on)", () => {
    // emojis everywhere, so whatever the head/tail split points are, each one lands inside a pair
    // pad moves the head cut, the trailing "y" moves the tail cut: together every cut lands on both halves of a pair
    for (const pad of [0, 1, 2, 3]) for (const end of ["", "y"]) {
      const c = clip("x".repeat(pad) + "🙂".repeat(25_000) + end);
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(c)).toBe(false); // no high half without its low half, and no orphan low half
      expect(c).toMatch(/clipped/i);
      expect(c.endsWith("🙂" + end)).toBe(true);
    }
  });

  test("clip cuts on line boundaries, so no fragment after the marker passes for a real line", () => {
    const lines = Array.from({ length: 3_000 }, (_, i) => `src/file${i}.ts:${i}:const match = ${i};`);
    const c = clip(lines.join("\n"));
    expect(c.length).toBeLessThanOrEqual(30_000);
    const out = c.split("\n");
    const marker = out.findIndex((l) => /clipped/i.test(l));
    expect(marker).toBeGreaterThan(0);
    const known = new Set(lines);
    for (const [i, l] of out.entries()) if (i !== marker) expect(known.has(l)).toBe(true); // whole lines only
    expect(out[0]).toBe(lines[0]!);
    expect(out.at(-1)).toBe(lines.at(-1)!);
  });

  test("clip's tail never drops a whole line it had room for (e.g. the error line right before the end)", () => {
    // sweep the tail length so the tail window starts at every position around the error line, including exactly at it
    const tails: { s: string; t: string }[] = [];
    for (let L = 9_500; L <= 10_500; L++) {
      const s = "p".repeat(25_000) + "\nFATAL: build failed\n" + "x".repeat(L);
      const c = clip(s);
      const m = c.search(/\[clipped/);
      tails.push({ s, t: c.slice(c.indexOf("\n", m) + 1) });
    }
    const budget = Math.max(...tails.map((x) => x.t.length)); // the longest tail clip ever kept
    for (const { s, t } of tails) {
      const pos = s.length - t.length;
      expect(s.endsWith(t)).toBe(true);
      if (s[pos - 1] !== "\n") continue; // a char cut (no usable newline): nothing to compare
      const prev = pos - (s.lastIndexOf("\n", pos - 2) + 1); // the whole line just before the kept tail
      expect(t.length + prev).toBeGreaterThan(budget); // it was dropped only because it did not fit
    }
  });

  test("a stray newline right at the start of a cut window does not shrink that end to a few chars", () => {
    // a line cut is only worth it if it keeps most of its window; otherwise cut on characters and use the budget
    const early = clip("a\n" + "y".repeat(50_000) + "\nEND");
    expect(early.length).toBeGreaterThan(27_000);
    expect(early.startsWith("a\n" + "y".repeat(10_000))).toBe(true); // the head was not cut back to "a"
    const late = clip("START" + "y".repeat(50_000) + "\nx\n");
    expect(late.length).toBeGreaterThan(27_000);
    expect(late.endsWith("y".repeat(5_000) + "\nx\n")).toBe(true); // the tail was not cut down to "x"
  });

  test("clip still keeps the end when the tail has no newline to cut at", () => {
    const c = clip("first\n" + "y".repeat(40_000) + "exit code: 3");
    expect(c.length).toBeLessThanOrEqual(30_000);
    expect(c.endsWith("exit code: 3")).toBe(true);
    expect(c.startsWith("first")).toBe(true);
  });

  test("clip never returns more than max chars, even just over the limit", () => {
    for (const n of [30_001, 30_010, 30_050, 40_000, 1_000_000]) {
      const c = clip("z".repeat(n));
      expect(c.length).toBeLessThanOrEqual(30_000);
      expect(c).toMatch(/clipped/i);
    }
    expect(clip("ab\n".repeat(1_000), 100).length).toBeLessThanOrEqual(100); // a custom max too
    for (const max of [1, 10, 40, 41, 64, 79, 80, 81]) {
      const c = clip("abc\n".repeat(100), max);
      expect(c.length).toBeLessThanOrEqual(max); // even when the marker itself barely fits, or doesn't
      expect("abc\n".repeat(100).startsWith(c.slice(0, Math.min(c.length, 1)))).toBe(true);
    }
  });

  test("search path is literal: glob characters in a file name only match that file", async () => {
    put("[id].txt", "needle\n");
    put("i.txt", "needle\n");
    const out = await run("search", { pattern: "needle", path: "[id].txt" });
    expect(out).toContain("[id].txt:1:needle");
    expect(out).not.toContain("i.txt:1");
  });

  test("search pattern starting with a dash is a pattern, not a git option", async () => {
    put("f.txt", "use -v for verbose\n");
    expect(await run("search", { pattern: "-v" })).toContain("f.txt:1:");
  });

  test("shell timeout kills the process tree (no more side effects after it fires)", async () => {
    const t0 = Date.now();
    const res = await run("shell", {
      command: `bun -e "setInterval(() => require('fs').appendFileSync('tick.txt', 'x'), 50)"`,
      timeout: 3, // generous: a slow CI runner must get the first tick in before the kill
    }).then((o) => "resolved: " + o, (e: Error) => "rejected: " + e.message);
    expect(Date.now() - t0).toBeLessThan(7_000);
    expect(res).toMatch(/timed out/i);
    await sleep(300);
    const size = existsSync(join(cwd, "tick.txt")) ? statSync(join(cwd, "tick.txt")).size : 0;
    expect(size).toBeGreaterThan(0); // the command really ran; otherwise "no growth" proves nothing
    await sleep(700);
    const after = existsSync(join(cwd, "tick.txt")) ? statSync(join(cwd, "tick.txt")).size : 0;
    expect(after).toBe(size); // a surviving grandchild would keep appending
  }, 15_000); // floor is ~4s (3s timeout + sleeps); bun's 5s default leaves no slack on slow CI

  test("shell timeout also kills a nested tree (child spawns its own ticking child)", async () => {
    // depth 2 below `bun exec` through a native shell: covers `cmd /c ...`, `npm test`, scripts that spawn workers
    writeFileSync(join(cwd, "tick.js"), "setInterval(() => require('fs').appendFileSync('deep.txt', 'x'), 50)");
    const nested = process.platform === "win32" ? "cmd /c bun tick.js" : "sh -c \"bun tick.js\"";
    const t0 = Date.now();
    const res = await run("shell", { command: nested, timeout: 3 }).then(() => "resolved", (e: Error) => e.message);
    expect(res).toMatch(/timed out/i);
    expect(Date.now() - t0).toBeLessThan(7_000); // must not wait for the grandchild to exit on its own
    await sleep(300);
    const size = existsSync(join(cwd, "deep.txt")) ? statSync(join(cwd, "deep.txt")).size : 0;
    expect(size).toBeGreaterThan(0); // the grandchild really ran
    await sleep(700);
    const after = existsSync(join(cwd, "deep.txt")) ? statSync(join(cwd, "deep.txt")).size : 0;
    expect(after).toBe(size);
  }, 15_000);

  test("aborting the signal stops a running shell and kills its children", async () => {
    const ac = new AbortController();
    const t0 = Date.now();
    const p = run("shell", { command: `bun -e "setInterval(() => require('fs').appendFileSync('tick.txt', 'x'), 50)"` }, ac.signal)
      .then(() => "settled", () => "settled");
    for (let i = 0; i < 100 && !existsSync(join(cwd, "tick.txt")); i++) await sleep(50); // abort only once it really runs
    ac.abort();
    const t1 = Date.now();
    expect(await Promise.race([p, sleep(5_000).then(() => "hung")])).toBe("settled");
    expect(Date.now() - t1).toBeLessThan(3_000);
    expect(Date.now() - t0).toBeLessThan(10_000);
    await sleep(300);
    const size = existsSync(join(cwd, "tick.txt")) ? statSync(join(cwd, "tick.txt")).size : 0;
    expect(size).toBeGreaterThan(0); // the command really ran; otherwise "no growth" proves nothing
    await sleep(700);
    const after = existsSync(join(cwd, "tick.txt")) ? statSync(join(cwd, "tick.txt")).size : 0;
    expect(after).toBe(size);
  }, 15_000);

  test("shell does not deadlock on large stdout and stderr together", async () => {
    const out = await Promise.race([
      run("shell", { command: `bun -e "process.stdout.write('o'.repeat(300000)); process.stderr.write('e'.repeat(300000))"` }),
      sleep(15_000).then(() => "hung"),
    ]);
    expect(out).not.toBe("hung");
    expect(out).toContain("o".repeat(1000));
    expect(out).toContain("e".repeat(1000));
  }, 20_000);

  test("shell timeout keeps the output printed before the kill (the model needs to see where it hung)", async () => {
    // built at runtime so the text can't come from echoing the command itself
    const msg = await run("shell", { command: `bun -e "console.log('progress-' + 6 * 7); setInterval(() => {}, 1000)"`, timeout: 1 })
      .then((o) => o, (e: Error) => e.message);
    expect(msg).toMatch(/timed out/i);
    expect(msg).toContain("progress-42");
  });

  test("shell treats a missing, zero or negative timeout as the default, not as kill-now", async () => {
    for (const timeout of [0, -5, undefined]) {
      expect(await run("shell", { command: "echo still-runs", timeout })).toContain("still-runs");
    }
  });

  test("an aborted search says it was aborted, not that git failed", async () => {
    put("a.txt", "x\n");
    const ac = new AbortController();
    const p = run("search", { pattern: "x" }, ac.signal);
    ac.abort();
    const msg = await p.then((o) => "resolved: " + o, (e: Error) => e.message);
    expect(msg).toMatch(/abort/i);
  });

  test("search output from CRLF files carries no stray carriage returns", async () => {
    put("crlf.txt", "needle one\r\nneedle two\r\n");
    const out = await run("search", { pattern: "needle" });
    expect(out).toContain("crlf.txt:1:needle one");
    expect(out).not.toContain("\r");
  });

  test("search output paths are relative to cwd with forward slashes", async () => {
    put("deep/dir/file.ts", "needle\n");
    const out = await run("search", { pattern: "needle" });
    expect(out).toContain("deep/dir/file.ts:1:needle");
    expect(out).not.toContain(cwd);
  });
});

// ---------- PR 3b: tools hardening (read ranges, output caps) ----------
const lines = (n: number, eol = "\n") => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join(eol) + eol;

describe("L1 contract basics (3b)", () => {
  test("read accepts optional integer offset and limit; path stays the only required argument", () => {
    const p = tool("read").parameters as any;
    expect(p.required).toEqual(["path"]);
    expect(p.properties.offset.type).toBe("integer");
    expect(p.properties.limit.type).toBe("integer");
    expect(p.properties.offset.minimum).toBe(1); // tell the model up front: positive integers only
    expect(p.properties.limit.minimum).toBe(1);
  });

  test("read with offset and limit returns exactly that slice of lines", async () => {
    put("f.txt", lines(10));
    const out = await run("read", { path: "f.txt", offset: 3, limit: 2 });
    expect(out.startsWith("line 3\nline 4\n")).toBe(true);
    expect(out).not.toContain("line 5");
    expect(out).not.toContain("line 2\n");
  });
});

describe("L2 format and encoding (3b)", () => {
  test("a small file read without offset/limit is still returned exactly, with no trailer", async () => {
    const body = "a\r\nb\nno-newline-end";
    put("s.txt", body);
    expect(await run("read", { path: "s.txt" })).toBe(body);
  });

  test("a long file is cut at 2000 lines by default, with a trailer that says how to continue", async () => {
    put("long.txt", lines(2500));
    const out = await run("read", { path: "long.txt" });
    expect(out).toContain("line 2000\n");
    expect(out).not.toContain("line 2001\n");
    expect(out).toMatch(/1\D+2000\D+2500/); // e.g. "lines 1-2000 of 2500"
    expect(out).toMatch(/offset\D{0,3}2001/);
  });

  test("continuing with offset reads the rest and reports the real line numbers", async () => {
    put("long.txt", lines(2500));
    const out = await run("read", { path: "long.txt", offset: 2001 });
    expect(out.startsWith("line 2001\n")).toBe(true);
    expect(out).toContain("line 2500\n");
    expect(out).not.toMatch(/offset\D{0,3}2501/); // nothing left to continue
  });

  test("a slice that is not the whole file says which lines it shows", async () => {
    put("f.txt", lines(50));
    const out = await run("read", { path: "f.txt", offset: 10, limit: 5 });
    expect(out).toMatch(/10\D+14\D+50/);
    expect(out).toMatch(/offset\D{0,3}15/);
    expect(out.endsWith("\n[showing lines 10-14 of 50. Use offset=15 to read more.]")).toBe(true); // the documented sentence
  });

  test("CRLF files are sliced by line and keep their line endings", async () => {
    put("crlf.txt", lines(5, "\r\n"));
    const out = await run("read", { path: "crlf.txt", offset: 2, limit: 2 });
    expect(out.startsWith("line 2\r\nline 3\r\n")).toBe(true);
  });

  test("a file with very long lines is cut by size too, on a line boundary, never past ~30K chars", async () => {
    put("wide.txt", Array.from({ length: 100 }, (_, i) => `${i + 1}:` + "w".repeat(1_000)).join("\n") + "\n");
    const out = await run("read", { path: "wide.txt" });
    const body = out.split("\n[showing ")[0]!;
    expect(body.length).toBeLessThanOrEqual(30_000);
    expect(body.length).toBeGreaterThan(29_000); // as close to the cap as whole lines allow: pins 30000, not just "under 31k"
    const shown = out.split("\n").filter((l) => /^\d+:w+$/.test(l));
    expect(shown.length).toBeGreaterThan(20);
    expect(shown.every((l) => l.length === `${l.split(":")[0]}:`.length + 1_000)).toBe(true); // no half lines
    expect(out).toMatch(new RegExp(`offset\\D{0,3}${shown.length + 1}`));
  });
});

describe("L3 errors and boundaries (3b)", () => {
  test("offset or limit that is not a positive integer is rejected, naming the argument", async () => {
    put("f.txt", lines(5));
    for (const [args, key] of [[{ offset: 0 }, "offset"], [{ offset: -1 }, "offset"], [{ offset: 1.5 }, "offset"], [{ offset: "2" }, "offset"], [{ limit: 0 }, "limit"], [{ limit: "x" }, "limit"]] as const) {
      const e = await fail(run("read", { path: "f.txt", ...args }));
      expect(e.message).toMatch(new RegExp(`\\b${key}\\b`));
    }
  });

  test("an offset past the end is an error that says how many lines the file has", async () => {
    put("f.txt", lines(5));
    const e = await fail(run("read", { path: "f.txt", offset: 99 }));
    expect(e.message).toMatch(/\b5\b/);
  });

  test("an empty file: a plain read is empty, any later offset is past the end and says 0 lines", async () => {
    put("empty.txt", "");
    expect(await run("read", { path: "empty.txt" })).toBe("");
    for (const offset of [2, 10]) {
      const e = await fail(run("read", { path: "empty.txt", offset }));
      expect(e.message).toMatch(/\b0\b/);
    }
  });

  test("the smallest legal values work: offset 1, limit 1, and offset = the last line", async () => {
    put("f.txt", lines(5));
    expect((await run("read", { path: "f.txt", offset: 1, limit: 1 })).startsWith("line 1\n")).toBe(true);
    expect(await run("read", { path: "f.txt", offset: 5 })).toBe("line 5\n"); // last line, nothing left: no trailer
    for (const limit of [-1, 1.5, "2"]) expect((await fail(run("read", { path: "f.txt", limit }))).message).toMatch(/\blimit\b/);
  });

  test("a file of exactly 30000 chars comes back verbatim", async () => {
    put("exact.txt", "a".repeat(29_999) + "\n");
    expect(await run("read", { path: "exact.txt" })).toBe("a".repeat(29_999) + "\n");
  });

  test("cutting a long line never splits an emoji (no lone surrogate half)", async () => {
    // emojis all along the line, so wherever the cut lands (the note's length moves it) one of the two pads hits mid-pair
    for (const pad of [0, 1]) {
      put("emoji.txt", "x".repeat(pad) + "🙂".repeat(20_000) + "\nnext\n");
      const out = await run("read", { path: "emoji.txt" });
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out)).toBe(false);
      expect(out).toMatch(/truncat/i);
      expect(out.length).toBeLessThanOrEqual(30_000);
    }
  });

  test("a line just over the body budget is never reported as truncated when it was returned whole", async () => {
    for (const len of [29_881, 29_900, 29_929, 29_950]) {
      put("near.txt", "first\n" + "q".repeat(len) + "\n" + "t".repeat(500) + "\n"); // the rest does NOT fit, so line 2 is paged alone
      const out = await run("read", { path: "near.txt", offset: 2 });
      expect(out.length).toBeLessThanOrEqual(30_000);
      const m = out.match(/truncated at (\d+) of (\d+)/);
      if (m) {
        expect(Number(m[1])).toBeLessThan(Number(m[2])); // a note that says "truncated" must mean something was cut
        expect(out.startsWith("q".repeat(Number(m[1])) + "\n")).toBe(true);
      } else expect(out).toContain("q".repeat(len));
      expect(out).toMatch(/offset\D{0,3}3\b/); // line 3 follows: say how to get there
    }
  });

  test("output that crosses the cap only after the command exited is still reported as cut, never silently", async () => {
    // the pipe hands over everything only after exit, so the cap is crossed when there is nothing left to kill
    const real = Bun.spawn;
    (Bun as any).spawn = (...a: any[]) => {
      const p = (real as any)(...a);
      const late = new ReadableStream<Uint8Array>({
        async start(c) {
          const all = new Uint8Array(await new Response(p.stdout).arrayBuffer());
          await p.exited;
          c.enqueue(all);
          c.close();
        },
      });
      return new Proxy(p, { get: (t, k) => (k === "stdout" ? late : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
    };
    let text = "";
    try {
      text = await run("shell", { command: `bun -e "process.stdout.write('a'.repeat(1500000))"` });
    } catch (e) {
      text = (e as Error).message;
    } finally {
      (Bun as any).spawn = real;
    }
    expect(text).toMatch(/limit/i);
  }, 30_000);

  test("a timeout followed at once by an abort still reports the timeout (the first reason wins)", async () => {
    const ctl = new AbortController();
    // run() arms its 1 s timer before its first await, so this abort fires right after it in the same timer phase
    const p = run("shell", { command: `bun -e "setTimeout(() => {}, 60000)"`, timeout: 1 }, ctl.signal);
    setTimeout(() => ctl.abort(), 1_000);
    const msg = await p.then(() => "resolved", (e) => (e as Error).message);
    expect(msg).toMatch(/timed out/i);
    expect(msg).not.toMatch(/aborted/i);
  }, 30_000);

  test("shell's output cap never leaves half an emoji (the agent's clip keeps the end now)", async () => {
    let text = "";
    try {
      text = await run("shell", { command: `bun -e "process.stdout.write('a' + String.fromCodePoint(0x1F642).repeat(700000))"` });
    } catch (e) {
      text = (e as Error).message;
    }
    expect(text).toMatch(/limit/i);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)).toBe(false);
  }, 30_000);

  test("at the search cap every row is a whole real hit, never a fragment of one (any line width)", async () => {
    for (const w of [1, 7, 13, 29, 61, 97, 131]) {
      const lines = Array.from({ length: Math.ceil(1_300_000 / (w + 14)) }, (_, i) => `needle ${i} ${"y".repeat(w)}`);
      put("many.txt", lines.join("\n") + "\n");
      const out = await run("search", { pattern: "needle", path: "many.txt" });
      expect(out).toMatch(/truncat/i);
      for (const row of out.split("\n")) {
        const m = row.match(/^many\.txt:(\d+):(.*)$/);
        if (!m) continue; // the notes
        expect(m[2]).toBe(lines[Number(m[1]) - 1]!); // a cut-off row would read as a real match
      }
    }
  }, 60_000);

  test("search stops git itself when it hits the cap (does not rely on a closed pipe)", async () => {
    const real = Bun.spawn;
    let killed = false;
    (Bun as any).spawn = (...a: any[]) => {
      const p = (real as any)(...a);
      const kill = p.kill.bind(p);
      p.kill = (...k: any[]) => { killed = true; return kill(...k); };
      return p;
    };
    try {
      put("flood.txt", ("needle " + "z".repeat(90) + "\n").repeat(20_000));
      const out = await run("search", { pattern: "needle" });
      expect(out).toMatch(/truncat/i);
      expect(killed).toBe(true);
    } finally {
      (Bun as any).spawn = real;
    }
  }, 30_000);

  test("a read from offset > 1 whose rest fits in 30000 chars comes back whole, no trailer", async () => {
    const rest = "a".repeat(15_000) + "\n" + "b".repeat(14_949) + "\n"; // 29,951 chars
    put("rest.txt", "first\n" + rest);
    expect(await run("read", { path: "rest.txt", offset: 2 })).toBe(rest);
  });

  test("one huge matching line (a minified bundle) is cut fast and still gives a hit with its path", async () => {
    put("bundle.min.js", "needle" + "x".repeat(40_000_000) + "\n");
    const t0 = Date.now();
    const out = await run("search", { pattern: "needle" });
    const ms = Date.now() - t0;
    expect(out).toMatch(/^bundle\.min\.js:1:needle/); // the model learns where it is, not just "narrow the pattern"
    expect(out.length).toBeLessThanOrEqual(1_000_200);
    expect(out).toMatch(/truncat/i);
    expect(ms).toBeLessThan(4_000); // whole-record buffering took ~6 s at 40 MB and grows ~5x per doubling
  }, 30_000);

  test("the whole read result, trailer included, fits in 30000 chars (the agent clips anything longer)", async () => {
    put("big.txt", Array.from({ length: 1_000 }, (_, i) => String(i + 1).padStart(4, "0") + ":" + "b".repeat(95)).join("\n") + "\n");
    const out = await run("read", { path: "big.txt" });
    expect(out.length).toBeLessThanOrEqual(30_000);
    expect(out).toMatch(/\[showing lines 1-\d+ of 1000\. Use offset=\d+ to read more\.\]$/);
    put("min.js", "x".repeat(100_000));
    expect((await run("read", { path: "min.js" })).length).toBeLessThanOrEqual(30_000); // note included
  });

  test("offset: null and limit: null mean 'not given' (models send null for optional params)", async () => {
    put("f.txt", lines(5));
    expect(await run("read", { path: "f.txt", offset: null, limit: null })).toBe(lines(5));
  });

  test("a long FIRST line followed by more lines still says how to continue", async () => {
    put("mixed.txt", "x".repeat(50_000) + "\nsecond line\nthird line\n");
    const out = await run("read", { path: "mixed.txt" });
    expect(out.length).toBeLessThanOrEqual(30_000);
    expect(out).toMatch(/truncat/i);
    expect(out).toMatch(/offset\D{0,3}2\b/); // the model can go on to line 2
    expect(await run("read", { path: "mixed.txt", offset: 2 })).toBe("second line\nthird line\n");
  });

  test("a single line longer than the size cap is still returned in part, with a note, not an error", async () => {
    put("min.js", "x".repeat(100_000));
    const out = await run("read", { path: "min.js" });
    const shown = out.match(/^x+/)![0].length;
    expect(shown).toBeGreaterThan(29_000); // as much of the line as fits, with the note, in 30000 chars
    expect(out.length).toBeLessThanOrEqual(30_000);
    expect(out).toMatch(/truncat|cut|clipped/i);
  });
});

describe("L4 real-world edges (3b)", () => {
  test("a command that floods output is stopped at the output limit instead of eating memory until the timeout", async () => {
    writeFileSync(join(cwd, "flood.js"), "const b = 'y'.repeat(65536); for (;;) process.stdout.write(b);");
    const t0 = Date.now();
    const r = await Promise.race([
      run("shell", { command: "bun flood.js", timeout: 60 }).then((o) => "resolved: " + o, (e: Error) => "rejected: " + e.message),
      sleep(20_000).then(() => "hung"),
    ]);
    expect(r).not.toBe("hung");
    expect(Date.now() - t0).toBeLessThan(15_000); // far below the 60s timeout
    expect(r).toMatch(/^rejected: .*output limit reached/i); // a stop like a timeout, not a quiet success
    expect(r.length).toBeLessThan(1_200_000);
    expect(r).toContain("y".repeat(1_000)); // the start of the output is kept
  }, 30_000);

  test("the shell cap is ~1M chars, shared by stdout and stderr", async () => {
    const under = await run("shell", { command: `bun -e "process.stdout.write('o'.repeat(900000))"` });
    expect(under).toContain("o".repeat(900_000)); // 900K is under the cap: whole
    expect(under).not.toMatch(/output limit/i);
    const both = await run("shell", { command: `bun -e "process.stdout.write('o'.repeat(600000)); process.stderr.write('e'.repeat(600000))"` })
      .then((o) => "resolved: " + o, (e: Error) => "rejected: " + e.message);
    expect(both).toMatch(/^rejected: .*output limit reached/i); // 600K + 600K: neither pipe alone is over, together they are
    expect(both.length).toBeLessThan(1_100_000);
  }, 30_000);

  test("large but finite output below the limit is returned whole", async () => {
    const out = await run("shell", { command: `bun -e "process.stdout.write('o'.repeat(500000))"` });
    expect(out).toContain("o".repeat(500_000));
    expect(out).not.toMatch(/output limit|truncated/i);
  });

  test("search output is capped too, with a note, so one broad pattern can't return megabytes", async () => {
    put("many.txt", Array.from({ length: 100_000 }, (_, i) => `needle row ${i}`).join("\n") + "\n");
    const out = await run("search", { pattern: "needle" });
    expect(out.length).toBeLessThan(1_200_000);
    expect(out).toContain("many.txt:1:needle row 0");
    expect(out).toMatch(/truncat|limit|more/i);
    const outLines = out.split("\n");
    const hitLines = outLines.filter((l) => l.startsWith("many.txt:"));
    for (const l of hitLines) expect(l).toMatch(/^many\.txt:\d+:needle row \d+$/); // cut on a whole hit line
    expect(hitLines.join("\n").length).toBeGreaterThan(950_000); // pins ~1M, not some much smaller cap
    expect(hitLines.join("\n").length).toBeLessThanOrEqual(1_000_000);
  }, 30_000);

  test("search output just under the cap is returned whole, with no truncation note", async () => {
    put("small.txt", Array.from({ length: 30_000 }, (_, i) => `needle ${i}`).join("\n") + "\n"); // ~720K of hits
    const out = await run("search", { pattern: "needle" });
    expect(out).not.toMatch(/truncat/i);
    expect(out).toContain("small.txt:30000:needle 29999");
  }, 30_000);
});
