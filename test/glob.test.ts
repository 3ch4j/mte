// Implementer tests for the read-only `glob` tool (docs/plan-glob-and-delete-guard.md §3.1, §4).
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format → L3 errors → L4 real-world edges.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tools, type Tool } from "../src/tools/index.ts";

let cwd: string; // fresh real (symlink-free) temp dir per test, not inside any git repo
let outside: string; // sibling temp dir no match may expose through a link
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "glob-cwd-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "glob-out-")));
});
afterEach(() => {
  for (const d of [cwd, outside]) try { rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
});

const globTool = (): Tool => {
  const t = tools.find((t) => t.name === "glob");
  if (!t) throw new Error("glob tool not registered");
  return t;
};
const run = (args: Record<string, unknown>, protectedPaths?: string[], signal = new AbortController().signal) =>
  globTool().run(args, { cwd, signal, protectedPaths });
const fail = (p: Promise<unknown>) => p.then(() => { throw new Error("expected rejection"); }, (e: Error) => e);
const put = (rel: string, body = "") => {
  const p = join(cwd, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
  return p;
};

describe("L1 contract basics", () => {
  test("lists matching files sorted lexicographically, wherever the scan found them", async () => {
    put("b.txt");
    put("a.txt");
    put("sub/c.txt");
    expect(await run({ pattern: "**/*" })).toBe("a.txt\nb.txt\nsub/c.txt");
  });

  test("searches the requested path subdirectory and reports paths relative to the working directory", async () => {
    put("src/a.ts");
    put("src/b.ts");
    put("other/c.ts");
    expect(await run({ pattern: "*.ts", path: "src" })).toBe("src/a.ts\nsrc/b.ts");
  });

  test("returns 'No files matched' when nothing matches", async () => {
    put("a.txt");
    expect(await run({ pattern: "*.nope" })).toBe("No files matched");
  });

  test("is registered and read-only, so it never asks for approval", () => {
    expect(globTool().dangerous).toBeFalsy();
  });
});

describe("L2 format and framing", () => {
  test("limit truncates the sorted result and says how many were left out", async () => {
    put("a1.txt");
    put("a2.txt");
    put("a3.txt");
    expect(await run({ pattern: "*.txt", limit: 2 })).toBe(
      "a1.txt\na2.txt\n[showing first 2 of 3 files; narrow pattern or path to see more]",
    );
  });

  test("null for optional path and limit uses the defaults", async () => {
    put("a.txt");
    put("sub/b.txt");
    expect(await run({ pattern: "**/*", path: null, limit: null })).toBe("a.txt\nsub/b.txt");
  });

  test("skips .git internals even when the pattern names them", async () => {
    put(".git/config");
    put("a.txt");
    expect(await run({ pattern: "**/.git/**" })).toBe("No files matched");
  });

  test("normalizes directory separators to '/'", async () => {
    put("sub/deep/x.txt");
    const out = await run({ pattern: "**/*" });
    expect(out).toBe("sub/deep/x.txt");
    expect(out).not.toContain("\\");
  });
});

describe("L3 errors and boundaries", () => {
  test("rejects an empty pattern", async () => {
    expect((await fail(run({ pattern: "   " }))).message).toBe("pattern is empty");
  });

  test("rejects an absolute pattern", async () => {
    expect((await fail(run({ pattern: "/etc/*" }))).message).toBe("pattern must stay inside the working directory: /etc/*");
  });

  test("rejects a traversal pattern", async () => {
    expect((await fail(run({ pattern: "../**" }))).message).toBe("pattern must stay inside the working directory: ../**");
  });

  test("rejects a path outside the working directory", async () => {
    expect((await fail(run({ pattern: "*", path: outside }))).message).toBe(`path is outside the working directory: ${outside}`);
  });

  test("reports a missing directory instead of an empty result", async () => {
    expect((await fail(run({ pattern: "*", path: "nope" }))).message).toBe("directory not found: nope");
  });

  test("reports a file given as path instead of scanning it", async () => {
    put("file.txt");
    expect((await fail(run({ pattern: "*", path: "file.txt" }))).message).toBe("not a directory: file.txt");
  });

  test("a pre-aborted signal never starts the scan", async () => {
    put("a.txt");
    expect((await fail(run({ pattern: "*" }, undefined, AbortSignal.abort()))).name).toBe("AbortError");
  });
});

describe("L4 real-world edges", () => {
  test("drops protected paths silently: never listed, never counted", async () => {
    put("a.txt");
    const secret = put("secret.txt");
    expect(await run({ pattern: "*.txt" }, [realpathSync.native(secret)])).toBe("a.txt");
  });

  test("drops a symlink that escapes the working directory, however it is matched", async () => {
    put("inside.txt");
    writeFileSync(join(outside, "escape.txt"), "outside");
    let fileLink = false;
    try {
      symlinkSync(join(outside, "escape.txt"), join(cwd, "escape.txt"), process.platform === "win32" ? "file" : undefined);
      fileLink = true;
    } catch (e) {
      if (process.platform !== "win32") throw e; // Windows without symlink rights cannot create the file link; the junction covers it
    }
    if (fileLink) expect(await run({ pattern: "escape.txt" })).toBe("No files matched");
    symlinkSync(outside, join(cwd, "linkdir"), "junction"); // junction: no admin rights needed on Windows
    expect(await run({ pattern: "linkdir/**/*" })).toBe("No files matched");
    expect(await run({ pattern: "**/*" })).toBe("inside.txt");
  });
});
