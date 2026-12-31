// Coordinator-owned black-box tests for the edit tool, written from docs/plan-edit.md §6–§8 only (no implementation read).
// Implementer: don't edit or delete these on your own; raise disagreements with the coordinator.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format → L3 errors → L4 real-world edges.
// HARNESS_ROOT=<worktree> runs this suite against another checkout (two-agent comparison, plan §15).
// The "(holdout)" groups were the hidden suite of that comparison: run against both agents before being merged in here.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testOn } from "./platform.ts";

const ROOT = process.env.HARNESS_ROOT ?? `${import.meta.dir}/..`;
const { tools } = await import(`${ROOT}/src/tools/index.ts`);
const guard = await import(`${ROOT}/src/tools/guard.ts`);
const ui = await import(`${ROOT}/src/ui.ts`);

const POSIX = process.platform !== "win32";
const ROOTUSER = POSIX && process.getuid?.() === 0; // root ignores file modes
// Directory-link tests use symlinks on POSIX and directory junctions on Windows (a junction needs no developer privilege).
// File-symlink tests, FIFO tests and POSIX mode-bit tests are native POSIX-only; Windows file symlinks may need privilege
// and Windows has no chmod/FIFO equivalent here. The product does not claim a Windows ACL guarantee.
const dirLink = (target: string, link: string) =>
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
let cwd: string; // fresh real (symlink-free) temp dir per test
let outside: string; // sibling temp dir the tool must never touch
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "edit-cwd-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "edit-out-")));
});
afterEach(() => {
  for (const d of [cwd, outside])
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {}
});

const tool = (name: string) => {
  const t = tools.find((t: any) => t.name === name);
  if (!t) throw new Error(`tool ${name} not registered`);
  return t;
};
const run = (args: any, name = "edit") =>
  tool(name).run(args, { cwd, signal: new AbortController().signal }) as Promise<string>;
const put = (rel: string, body: string | Uint8Array) => {
  const p = join(cwd, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
  return p;
};
const bytes = (rel: string) => readFileSync(join(cwd, rel));
const text = (rel: string) => readFileSync(join(cwd, rel), "utf8");
const enc = (s: string) => Buffer.from(s, "utf8");

// The call must reject with exactly `msg`, and the file (when given) must be byte-for-byte unchanged.
async function refuses(args: any, msg: string, file?: string) {
  const before = file !== undefined && existsSync(join(cwd, file)) ? Buffer.from(bytes(file)) : undefined;
  const e = await run(args).then(
    () => {
      throw new Error("expected rejection, got success");
    },
    (e: Error) => e,
  );
  expect(e.message).toBe(msg);
  if (before) expect(Buffer.compare(bytes(file!), before)).toBe(0);
}

const notFound = (p: string) =>
  `old_string not found in ${p} (read the file and match its exact text, line endings included)`;
const many = (p: string) =>
  `old_string matches more than once in ${p}; include more surrounding text to make it unique`;
const call = (name: string, args: object | string) => ({
  id: "c1",
  type: "function" as const,
  function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
});

describe("L1 contract basics", () => {
  test("registered between read and write: read, edit, write, shell, search, glob, web, memory", () => {
    expect(tools.map((t: any) => t.name)).toEqual([
      "read",
      "edit",
      "write",
      "shell",
      "search",
      "glob",
      "web",
      "memory",
      "task",
      "skill",
      "subagent",
    ]);
  });

  test("schema: three required string parameters", () => {
    const p = tool("edit").parameters as any;
    expect(p.type).toBe("object");
    expect([...p.required].sort()).toEqual(["new_string", "old_string", "path"]);
    for (const k of ["path", "old_string", "new_string"]) expect(p.properties[k].type).toBe("string");
    expect(tool("edit").description).toMatch(/\bwrite\b/); // points new files to write
  });

  test("dangerous, and never rememberable", () => {
    expect(tool("edit").dangerous).toBe(true);
    expect(tool("edit").alwaysable).toBe(false);
  });

  test("replaces one line and returns edited <path>", async () => {
    put("a.txt", "alpha\nbeta\ngamma\n");
    expect(await run({ path: "a.txt", old_string: "beta", new_string: "BETA" })).toBe("edited a.txt");
    expect(text("a.txt")).toBe("alpha\nBETA\ngamma\n");
  });

  test("replaces a multi-line block", async () => {
    put("f.ts", "function a() {\n  return 1;\n}\n\nfunction b() {\n  return 2;\n}\n");
    await run({
      path: "f.ts",
      old_string: "function b() {\n  return 2;\n}",
      new_string: "function b() {\n  const x = 2;\n  return x;\n}",
    });
    expect(text("f.ts")).toBe("function a() {\n  return 1;\n}\n\nfunction b() {\n  const x = 2;\n  return x;\n}\n");
  });
});

describe("L2 format and framing", () => {
  test("CRLF: an exact CRLF match is replaced and every other \\r\\n is kept", async () => {
    put("w.txt", "one\r\ntwo\r\nthree\r\n");
    await run({ path: "w.txt", old_string: "two\r\n", new_string: "TWO\r\n" });
    expect(Buffer.compare(bytes("w.txt"), enc("one\r\nTWO\r\nthree\r\n"))).toBe(0);
  });

  test("CRLF: an LF-only old_string does not match a CRLF file (no normalising)", async () => {
    put("w.txt", "one\r\ntwo\r\n");
    await refuses({ path: "w.txt", old_string: "one\ntwo", new_string: "x" }, notFound("w.txt"), "w.txt");
  });

  test("a UTF-8 BOM is kept", async () => {
    put("bom.txt", new Uint8Array([0xef, 0xbb, 0xbf, ...enc("hi there\n")]));
    await run({ path: "bom.txt", old_string: "there", new_string: "you" });
    expect(Buffer.compare(bytes("bom.txt"), Buffer.from([0xef, 0xbb, 0xbf, ...enc("hi you\n")]))).toBe(0);
  });

  test("unicode: Vietnamese diacritics and emoji, rest of the file byte-exact", async () => {
    put("u.txt", "Xin chào thế giới 😀\nở đây 👨‍👩‍👧\n");
    await run({ path: "u.txt", old_string: "thế giới 😀", new_string: "bạn 👋" });
    expect(Buffer.compare(bytes("u.txt"), enc("Xin chào bạn 👋\nở đây 👨‍👩‍👧\n"))).toBe(0);
  });

  test("$ patterns in new_string are literal text", async () => {
    put("d.txt", "a X b\n");
    await run({ path: "d.txt", old_string: "X", new_string: "$& $1 $$ $` $' $<n>" });
    expect(text("d.txt")).toBe("a $& $1 $$ $` $' $<n> b\n");
  });

  test("the final newline is kept, and none is added to a file without one", async () => {
    put("n1.txt", "a\nb\n");
    await run({ path: "n1.txt", old_string: "b", new_string: "c" });
    expect(text("n1.txt")).toBe("a\nc\n");
    put("n2.txt", "a\nb");
    await run({ path: "n2.txt", old_string: "b", new_string: "c" });
    expect(text("n2.txt")).toBe("a\nc");
  });

  test("new_string may add or remove lines", async () => {
    put("l.txt", "1\n2\n3\n");
    await run({ path: "l.txt", old_string: "2\n", new_string: "2a\n2b\n2c\n" });
    expect(text("l.txt")).toBe("1\n2a\n2b\n2c\n3\n");
    await run({ path: "l.txt", old_string: "2a\n2b\n2c\n", new_string: "" });
    expect(text("l.txt")).toBe("1\n3\n");
  });
});

describe("L3 errors and recovery", () => {
  test("missing or non-string arguments name the argument, checked path → old_string → new_string", async () => {
    put("a.txt", "x");
    const req = (k: string) => `argument "${k}" is required and must be a string`;
    await refuses({ old_string: "x", new_string: "y" }, req("path"), "a.txt");
    await refuses({ path: 1, old_string: 2, new_string: 3 }, req("path"), "a.txt");
    await refuses({ path: "a.txt", new_string: "y" }, req("old_string"), "a.txt");
    await refuses({ path: "a.txt", old_string: 2, new_string: 3 }, req("old_string"), "a.txt");
    await refuses({ path: "a.txt", old_string: "x" }, req("new_string"), "a.txt");
    await refuses({ path: "a.txt", old_string: "x", new_string: null }, req("new_string"), "a.txt");
  });

  test("an empty old_string is refused, even before the path is looked at", async () => {
    put("a.txt", "abc");
    await refuses(
      { path: "a.txt", old_string: "", new_string: "z" },
      `argument "old_string" must not be empty`,
      "a.txt",
    );
    await refuses({ path: "nope.txt", old_string: "", new_string: "z" }, `argument "old_string" must not be empty`);
    await refuses(
      { path: "a.txt", old_string: "", new_string: "" },
      `argument "old_string" must not be empty`,
      "a.txt",
    );
  });

  // Plan §6.2 steps 3a–3b, §7. JSON.parse is how a lone surrogate really arrives: the router sends "\udE00" as an escape.
  test("a lone surrogate in old_string is refused: it would match half of an emoji", async () => {
    put("e.txt", "x😀y\n");
    const lowHalf = JSON.parse('"\\udE00"');
    await refuses(
      { path: "e.txt", old_string: lowHalf, new_string: "z" },
      `argument "old_string" is not valid UTF-16 text`,
      "e.txt",
    );
    await refuses(
      { path: "e.txt", old_string: JSON.parse('"\\uD83D"'), new_string: "z" },
      `argument "old_string" is not valid UTF-16 text`,
      "e.txt",
    );
    expect(await run({ path: "e.txt", old_string: "😀", new_string: "🙂" })).toBe("edited e.txt"); // a whole pair is fine
    expect(Buffer.compare(bytes("e.txt"), enc("x🙂y\n"))).toBe(0);
  });

  test("a lone surrogate in new_string is refused: it would be written as U+FFFD", async () => {
    put("a.txt", "abc");
    await refuses(
      { path: "a.txt", old_string: "b", new_string: JSON.parse('"q\\uD800q"') },
      `argument "new_string" is not valid UTF-16 text`,
      "a.txt",
    );
  });

  test("the UTF-16 check comes after the type checks and before empty, identical and path checks", async () => {
    put("a.txt", "abc");
    const lone = JSON.parse('"\\uD800"');
    await refuses(
      { path: "a.txt", old_string: lone, new_string: 5 },
      `argument "new_string" is required and must be a string`,
      "a.txt",
    );
    await refuses(
      { path: "a.txt", old_string: "", new_string: lone },
      `argument "new_string" is not valid UTF-16 text`,
      "a.txt",
    );
    await refuses(
      { path: "a.txt", old_string: lone, new_string: lone },
      `argument "old_string" is not valid UTF-16 text`,
      "a.txt",
    );
    await refuses(
      { path: "../escape.txt", old_string: "b", new_string: lone },
      `argument "new_string" is not valid UTF-16 text`,
    );
    await refuses(
      { path: "nope.txt", old_string: lone, new_string: "b" },
      `argument "old_string" is not valid UTF-16 text`,
    );
  });

  test("identical strings are refused, before the path is checked", async () => {
    put("a.txt", "abc");
    const same = "old_string and new_string are identical; nothing to change";
    await refuses({ path: "a.txt", old_string: "b", new_string: "b" }, same, "a.txt");
    await refuses({ path: "../escape.txt", old_string: "b", new_string: "b" }, same);
    await refuses({ path: "nope.txt", old_string: "b", new_string: "b" }, same);
  });

  test("a path outside the working directory is refused and nothing outside is touched", async () => {
    writeFileSync(join(outside, "t.txt"), "secret");
    const rel = `../${outside.split(/[\\/]/).pop()}/t.txt`;
    await refuses(
      { path: rel, old_string: "secret", new_string: "pwned" },
      `path is outside the working directory: ${rel}`,
    );
    expect(readFileSync(join(outside, "t.txt"), "utf8")).toBe("secret");
  });

  testOn(
    ["linux", "darwin"],
    "a link pointing outside is refused and its target is untouched",
    async () => {
      writeFileSync(join(outside, "t.txt"), "secret");
      symlinkSync(join(outside, "t.txt"), join(cwd, "link.txt"));
      await refuses(
        { path: "link.txt", old_string: "secret", new_string: "pwned" },
        "path is outside the working directory: link.txt",
      );
      expect(readFileSync(join(outside, "t.txt"), "utf8")).toBe("secret");
    },
    { reason: "file symlink creation/behavior; Windows file symlinks may need privilege" },
  );

  test("a missing file is refused and not created (nor its parent dirs)", async () => {
    await refuses({ path: "nope.txt", old_string: "a", new_string: "b" }, "file not found: nope.txt");
    expect(existsSync(join(cwd, "nope.txt"))).toBe(false);
    await refuses({ path: "newdir/x.txt", old_string: "a", new_string: "b" }, "file not found: newdir/x.txt");
    expect(existsSync(join(cwd, "newdir"))).toBe(false);
  });

  test("a path through a file (a.txt/b) is file not found", async () => {
    put("a.txt", "abc");
    await refuses({ path: "a.txt/b", old_string: "a", new_string: "b" }, "file not found: a.txt/b", "a.txt");
  });

  test("a directory is not a file", async () => {
    mkdirSync(join(cwd, "d"));
    await refuses({ path: "d", old_string: "a", new_string: "b" }, "not a file: d");
  });

  test("invalid UTF-8 is refused and the bytes are untouched", async () => {
    put("bad.bin", new Uint8Array([0x61, 0xff, 0x62, 0x0a]));
    await refuses({ path: "bad.bin", old_string: "a", new_string: "c" }, "not a UTF-8 text file: bad.bin", "bad.bin");
  });

  test("no match: wrong case, collapsed whitespace, padded text", async () => {
    put("a.txt", "Foo  bar\naxb\n");
    await refuses({ path: "a.txt", old_string: "foo", new_string: "x" }, notFound("a.txt"), "a.txt");
    await refuses({ path: "a.txt", old_string: "Foo bar", new_string: "x" }, notFound("a.txt"), "a.txt");
    await refuses({ path: "a.txt", old_string: " x ", new_string: "y" }, notFound("a.txt"), "a.txt");
  });

  test("an empty file has nothing to match", async () => {
    put("e.txt", "");
    await refuses({ path: "e.txt", old_string: "a", new_string: "b" }, notFound("e.txt"), "e.txt");
  });

  test("two separate matches are refused", async () => {
    put("m.txt", "foo\nbar\nfoo\n");
    await refuses({ path: "m.txt", old_string: "foo", new_string: "baz" }, many("m.txt"), "m.txt");
  });

  test("overlapping matches count as more than one (aa in aaa)", async () => {
    put("o.txt", "aaa");
    await refuses({ path: "o.txt", old_string: "aa", new_string: "b" }, many("o.txt"), "o.txt");
    put("o2.txt", "ababab");
    await refuses({ path: "o2.txt", old_string: "abab", new_string: "x" }, many("o2.txt"), "o2.txt");
  });

  test("error messages never echo old_string or file content", async () => {
    put("s.txt", "API_KEY=sk-live-123\n");
    const e = await run({ path: "s.txt", old_string: "TOKEN_ZZZ", new_string: "x" }).then(
      () => null,
      (e: Error) => e,
    );
    expect(e!.message).not.toContain("TOKEN_ZZZ");
    expect(e!.message).not.toContain("sk-live");
  });
});

describe("L4 real-world edges", () => {
  // Plan §6.2 step 9b: Ctrl+C reports "aborted" to the model, so an aborted edit must never reach the write.
  test("an already-aborted signal: the call rejects and the file is untouched", async () => {
    put("a.txt", "abc");
    const ac = new AbortController();
    ac.abort();
    const before = Buffer.from(bytes("a.txt"));
    await expect(
      tool("edit").run({ path: "a.txt", old_string: "b", new_string: "B" }, { cwd, signal: ac.signal }),
    ).rejects.toBeDefined();
    expect(Buffer.compare(bytes("a.txt"), before)).toBe(0);
  });

  test("abort while the file is being read: the pending call never writes", async () => {
    put("big.txt", "x".repeat(2_000_000) + "MARK");
    const ac = new AbortController();
    const p = tool("edit").run({ path: "big.txt", old_string: "MARK", new_string: "DONE" }, { cwd, signal: ac.signal });
    ac.abort(); // the call is past the sync checks and waiting on stat/read
    await expect(p).rejects.toBeDefined();
    expect(text("big.txt").endsWith("MARK")).toBe(true);
  });

  testOn(
    ["linux", "darwin"],
    "a FIFO is not a file and is never opened (no hang)",
    async () => {
      const p = join(cwd, "pipe");
      expect(Bun.spawnSync(["mkfifo", p]).exitCode).toBe(0);
      await refuses({ path: "pipe", old_string: "a", new_string: "b" }, "not a file: pipe");
    },
    { timeout: 3000, reason: "mkfifo has no Windows equivalent" },
  );

  test("consecutive edits on one file, and a retried edit fails cleanly", async () => {
    put("c.txt", "let a = 1;\nlet b = 2;\nlet c = 3;\n");
    await run({ path: "c.txt", old_string: "a = 1", new_string: "a = 10" });
    await run({ path: "c.txt", old_string: "b = 2", new_string: "b = 20" });
    await run({ path: "c.txt", old_string: "let c = 3;\n", new_string: "" });
    expect(text("c.txt")).toBe("let a = 10;\nlet b = 20;\n");
    await refuses({ path: "c.txt", old_string: "a = 1;", new_string: "a = 10;" }, notFound("c.txt"), "c.txt");
  });

  test("write then edit through the registry", async () => {
    await run({ path: "src/new.ts", content: "export const x = 1;\n" }, "write");
    expect(await run({ path: "src/new.ts", old_string: "1", new_string: "2" })).toBe("edited src/new.ts");
    expect(text("src/new.ts")).toBe("export const x = 2;\n");
  });

  test("old_string may be the whole file; a match may sit at the first or last byte", async () => {
    put("w.txt", "whole\nfile\n");
    await run({ path: "w.txt", old_string: "whole\nfile\n", new_string: "new\n" });
    expect(text("w.txt")).toBe("new\n");
    put("e.txt", "START middle END");
    await run({ path: "e.txt", old_string: "START", new_string: "s" });
    await run({ path: "e.txt", old_string: "END", new_string: "e" });
    expect(text("e.txt")).toBe("s middle e");
  });

  test("a 200 KB file changes only at the match", async () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `line ${String(i).padStart(5, "0")} ${"x".repeat(40)}`);
    const before = lines.join("\n") + "\n";
    put("big.txt", before);
    await run({ path: "big.txt", old_string: "line 02000 ", new_string: "LINE TWO THOUSAND " });
    expect(text("big.txt")).toBe(before.replace("line 02000 ", "LINE TWO THOUSAND "));
  });

  test("the result echoes the path as the model sent it", async () => {
    put("sub/x.txt", "abc");
    expect(await run({ path: "./sub/x.txt", old_string: "a", new_string: "A" })).toBe("edited ./sub/x.txt");
    expect(await run({ path: "sub/../sub/x.txt", old_string: "b", new_string: "B" })).toBe("edited sub/../sub/x.txt");
    expect(text("sub/x.txt")).toBe("ABc");
  });

  testOn(
    ["linux", "darwin"],
    "a link inside the working directory edits its target and stays a link",
    async () => {
      put("real.txt", "v1\n");
      symlinkSync(join(cwd, "real.txt"), join(cwd, "alias.txt"));
      await run({ path: "alias.txt", old_string: "v1", new_string: "v2" });
      expect(text("real.txt")).toBe("v2\n");
      expect(lstatSync(join(cwd, "alias.txt")).isSymbolicLink()).toBe(true);
    },
    { reason: "file symlink creation/behavior; Windows file symlinks may need privilege" },
  );
});

describe("L4 approval and UI", () => {
  const five = "o1\no2\no3\no4\no5";

  test("approval block: real target, 3 - lines with the hidden count, then + lines", () => {
    expect(ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: five, new_string: "n1" }), cwd)).toBe(
      "edit a.txt\n  - o1\n  - o2\n  - o3\n  (-2 more lines)\n  + n1",
    );
    expect(
      ui.formatApprovalBlock(
        call("edit", { path: "a.txt", old_string: "o1", new_string: five.replaceAll("o", "n") }),
        cwd,
      ),
    ).toBe("edit a.txt\n  - o1\n  + n1\n  + n2\n  + n3\n  (+2 more lines)");
  });

  test("approval prompt: same lines at a 4-column indent", () => {
    expect(ui.formatApproval(call("edit", { path: "a.txt", old_string: five, new_string: "n1" }), cwd)).toBe(
      "a.txt\n    - o1\n    - o2\n    - o3\n    (-2 more lines)\n    + n1",
    );
  });

  test("a trailing newline does not count as a hidden line", () => {
    expect(
      ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "l1\nl2\nl3\n", new_string: "m\n" }), cwd),
    ).toBe("edit a.txt\n  - l1\n  - l2\n  - l3\n  + m");
  });

  test("deletion and empty-old markers", () => {
    expect(ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "x", new_string: "" }), cwd)).toBe(
      "edit a.txt\n  - x\n  + (deletes the matched text)",
    );
    expect(ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "", new_string: "y" }), cwd)).toBe(
      "edit a.txt\n  - (empty: the tool will refuse)\n  + y",
    );
    expect(ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: 5, new_string: "y" }), cwd)).toContain(
      "- (not a string: the tool will refuse)",
    );
  });

  test("head, question and block show the real target behind a link", () => {
    mkdirSync(join(cwd, ".git", "hooks"), { recursive: true });
    dirLink(join(cwd, ".git", "hooks"), join(cwd, "innocent"));
    const hook = join(".git", "hooks", "pre-commit");
    const c = call("edit", { path: "innocent/pre-commit", old_string: "a", new_string: "b" });
    expect(ui.formatApprovalBlock(c, cwd).split("\n")[0]).toBe(`edit ${hook}`);
    expect(ui.formatAsk(c, false, cwd)).toBe(`Allow edit: ${hook}?  [y]es [n]o`);
    expect(ui.formatToolHead(c, cwd)).toContain(hook);
    expect(ui.formatToolHead(c, cwd)).not.toContain("innocent");
  });

  test("an outside path is flagged in the approval", () => {
    expect(
      ui.formatApproval(call("edit", { path: "/../../../../etc/x", old_string: "a", new_string: "b" }), cwd),
    ).toContain("(outside the working directory or invalid: the tool will refuse)");
  });

  test("control bytes are cleaned; bad arguments never throw", () => {
    const block = ui.formatApprovalBlock(
      call("edit", { path: "a.txt", old_string: "a\x1b[31mb", new_string: "c\x07d" }),
      cwd,
    );
    expect(block).not.toContain("\x1b");
    expect(block).not.toContain("\x07");
    for (const args of ["{bad json", { path: 5, old_string: "a", new_string: "b" }, {}]) {
      expect(() => ui.formatApprovalBlock(call("edit", args), cwd)).not.toThrow();
      expect(() => ui.formatApproval(call("edit", args), cwd)).not.toThrow();
      expect(() => ui.formatAsk(call("edit", args), false, cwd)).not.toThrow();
    }
    expect(
      ui.formatApprovalBlock(call("edit", { path: 5, old_string: "a", new_string: "b" }), cwd).startsWith("edit "),
    ).toBe(true);
  });
});

describe("L3 errors and recovery (holdout): check order and file system", () => {
  test("outside cwd wins over a missing file (step 6 before 7)", async () => {
    await refuses(
      { path: "../holdout-nope/x.txt", old_string: "a", new_string: "b" },
      "path is outside the working directory: ../holdout-nope/x.txt",
    );
  });

  test("not UTF-8 wins over not found (decode before match)", async () => {
    put("bad.bin", new Uint8Array([0xc3, 0x28, 0x0a]));
    await refuses({ path: "bad.bin", old_string: "zzz", new_string: "y" }, "not a UTF-8 text file: bad.bin", "bad.bin");
  });

  test("identical wins over not-a-file and not-UTF-8", async () => {
    mkdirSync(join(cwd, "d"));
    put("bad.bin", new Uint8Array([0xff]));
    for (const path of ["d", "bad.bin"])
      await refuses(
        { path, old_string: "q", new_string: "q" },
        "old_string and new_string are identical; nothing to change",
      );
  });

  test("a link to a directory inside cwd is not a file", async () => {
    mkdirSync(join(cwd, "dir"));
    dirLink(join(cwd, "dir"), join(cwd, "dirlink"));
    await refuses({ path: "dirlink", old_string: "a", new_string: "b" }, "not a file: dirlink");
  });

  testOn(
    ["linux", "darwin"],
    "stat EACCES (unsearchable parent dir) is not reported as file not found",
    async () => {
      put("locked/f.txt", "x");
      chmodSync(join(cwd, "locked"), 0o000);
      try {
        const e = await run({ path: "locked/f.txt", old_string: "x", new_string: "y" }).then(
          () => null,
          (e: Error) => e,
        );
        expect(e).not.toBeNull();
        expect(e!.message).not.toBe("file not found: locked/f.txt");
      } finally {
        chmodSync(join(cwd, "locked"), 0o755);
      }
    },
    { skip: ROOTUSER, reason: "POSIX chmod mode bits; root ignores them and Windows has no equivalent" },
  );

  testOn(
    ["linux", "darwin"],
    "an unreadable file is not reported as file not found",
    async () => {
      put("unreadable.txt", "secret");
      chmodSync(join(cwd, "unreadable.txt"), 0o000);
      try {
        const e = await run({ path: "unreadable.txt", old_string: "secret", new_string: "x" }).then(
          () => null,
          (e: Error) => e,
        );
        expect(e).not.toBeNull();
        expect(e!.message).not.toBe("file not found: unreadable.txt");
      } finally {
        chmodSync(join(cwd, "unreadable.txt"), 0o644);
      }
    },
    { skip: ROOTUSER, reason: "POSIX chmod mode bits; root ignores them and Windows has no equivalent" },
  );

  testOn(
    ["linux", "darwin"],
    "a read-only file: the write error surfaces and the content is unchanged",
    async () => {
      put("ro.txt", "keep me\n");
      chmodSync(join(cwd, "ro.txt"), 0o444);
      try {
        const e = await run({ path: "ro.txt", old_string: "keep", new_string: "lose" }).then(
          () => null,
          (e: Error) => e,
        );
        expect(e).not.toBeNull();
      } finally {
        chmodSync(join(cwd, "ro.txt"), 0o644);
      }
      expect(text("ro.txt")).toBe("keep me\n");
    },
    { skip: ROOTUSER, reason: "POSIX chmod mode bits; root ignores them and Windows has no equivalent" },
  );

  test("BOM + CRLF together stay byte-exact around the edit", async () => {
    put("x.txt", new Uint8Array([0xef, 0xbb, 0xbf, ...enc("a\r\nb\r\nc\r\n")]));
    await run({ path: "x.txt", old_string: "b\r\n", new_string: "B\r\n" });
    expect(Buffer.compare(bytes("x.txt"), Buffer.from([0xef, 0xbb, 0xbf, ...enc("a\r\nB\r\nc\r\n")]))).toBe(0);
  });

  test("overlap at the tail: aaa in aaaa is more than once", async () => {
    put("o.txt", "aaaa");
    await refuses({ path: "o.txt", old_string: "aaa", new_string: "b" }, many("o.txt"), "o.txt");
  });
});

describe("L4 real-world edges (holdout): contract details", () => {
  test("the description keeps the four required ideas (§6.1)", () => {
    const d: string = tool("edit").description;
    expect(d).toMatch(/exact/i);
    expect(d).toMatch(/once/i);
    expect(d).toMatch(/empty/i);
    expect(d).toMatch(/\bwrite\b/);
  });

  test("new_string containing old_string is replaced once, not repeatedly", async () => {
    put("a.ts", "call(foo);\n");
    await run({ path: "a.ts", old_string: "foo", new_string: "foo(foo)" });
    expect(text("a.ts")).toBe("call(foo(foo));\n");
  });

  test("identical means exactly identical: a one-space difference is an edit", async () => {
    put("a.txt", "x\n");
    expect(await run({ path: "a.txt", old_string: "x", new_string: "x " })).toBe("edited a.txt");
    expect(text("a.txt")).toBe("x \n");
  });

  test("an absolute path inside cwd works and is echoed as sent; a path with spaces too", async () => {
    const abs = put("my file.txt", "v1");
    expect(await run({ path: abs, old_string: "v1", new_string: "v2" })).toBe(`edited ${abs}`);
    expect(await run({ path: "my file.txt", old_string: "v2", new_string: "v3" })).toBe("edited my file.txt");
  });
});

describe("L4 approval and UI (holdout): display rules", () => {
  test("boundary: exactly 3 lines hide nothing; 4 lines hide one", () => {
    expect(ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "1\n2\n3", new_string: "x" }), cwd)).toBe(
      "edit a.txt\n  - 1\n  - 2\n  - 3\n  + x",
    );
    expect(
      ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "1\n2\n3\n4", new_string: "x" }), cwd),
    ).toBe("edit a.txt\n  - 1\n  - 2\n  - 3\n  (-1 more lines)\n  + x");
  });

  test("both sides empty show both markers", () => {
    expect(ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "", new_string: "" }), cwd)).toBe(
      "edit a.txt\n  - (empty: the tool will refuse)\n  + (deletes the matched text)",
    );
  });

  test("a non-string new_string gets the refusal marker, not the deletion marker", () => {
    expect(ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "x", new_string: 5 }), cwd)).toBe(
      "edit a.txt\n  - x\n  + (not a string: the tool will refuse)",
    );
  });

  test("CRLF lines in the preview carry no \\r", () => {
    expect(
      ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "a\r\nb\r\n", new_string: "c\r\n" }), cwd),
    ).toBe("edit a.txt\n  - a\n  - b\n  + c");
  });

  test("the start line shows the real target too", () => {
    mkdirSync(join(cwd, ".git", "hooks"), { recursive: true });
    dirLink(join(cwd, ".git", "hooks"), join(cwd, "innocent"));
    const hook = join(".git", "hooks", "pre-commit");
    const s = ui.formatToolStart(call("edit", { path: "innocent/pre-commit", old_string: "a", new_string: "b" }), cwd);
    expect(s).toContain(hook);
    expect(s).not.toContain("innocent");
  });
});

// Review fixes on df57cfa: the edit approval shows the changed lines (shared context trimmed), non-string arguments get a
// refusal marker for write and edit, and both tools write through replaceFile (temp file + rename, at the checked real path).
describe("L1 review fixes: approval rows show what changes", () => {
  test("shared context lines are trimmed and counted; the changed line shows on both sides", () => {
    const o = "function f() {\n  const a = 1;\n  const b = 2;\n  return a;\n}";
    expect(
      ui.formatApprovalBlock(
        call("edit", { path: "a.txt", old_string: o, new_string: o.replace("return a", "return b") }),
        cwd,
      ),
    ).toBe("edit a.txt\n  (3 same lines above)\n  -   return a;\n  +   return b;\n  (1 same line below)");
  });

  test("the prompt uses the same rows at a 4-column indent", () => {
    expect(
      ui.formatApproval(
        call("edit", { path: "a.txt", old_string: "ctx\nold\nctx2", new_string: "ctx\nnew\nctx2" }),
        cwd,
      ),
    ).toBe("a.txt\n    (1 same line above)\n    - old\n    + new\n    (1 same line below)");
  });

  test("non-string write content gets the refusal marker instead of a stringified value", () => {
    for (const content of [123, null, { a: 1 }, ["x"]]) {
      expect(ui.formatApprovalBlock(call("write", { path: "a.txt", content }), cwd)).toBe(
        "write a.txt\n  + (not a string: the tool will refuse)",
      );
    }
    expect(ui.formatApprovalBlock(call("write", { path: "a.txt" }), cwd)).toBe(
      "write a.txt\n  + (not a string: the tool will refuse)",
    );
  });

  test("both edit sides not strings: both markers", () => {
    expect(ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: 1, new_string: null }), cwd)).toBe(
      "edit a.txt\n  - (not a string: the tool will refuse)\n  + (not a string: the tool will refuse)",
    );
  });
});

describe("L2 review fixes: trimming edge shapes", () => {
  test("a pure insertion shows no removed lines; a pure removal shows no added lines", () => {
    expect(
      ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "a\nb", new_string: "a\nX\nb" }), cwd),
    ).toBe("edit a.txt\n  (1 same line above)\n  - (no lines removed)\n  + X\n  (1 same line below)");
    expect(
      ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "a\nX\nb", new_string: "a\nb" }), cwd),
    ).toBe("edit a.txt\n  (1 same line above)\n  - X\n  + (no lines added)\n  (1 same line below)");
  });

  test("only a final newline differs: nothing is trimmed away, both sides are shown whole", () => {
    expect(ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "a\nb", new_string: "a\nb\n" }), cwd)).toBe(
      "edit a.txt\n  - a\n  - b\n  + a\n  + b",
    );
  });

  test("CRLF vs LF lines count as different and are shown without \\r", () => {
    expect(
      ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "k\r\nv\r\n", new_string: "k\r\nv\n" }), cwd),
    ).toBe("edit a.txt\n  (1 same line above)\n  - v\n  + v");
  });

  test("the 3-line cap applies to the changed lines after trimming", () => {
    const ctx = "c1\nc2\nc3\nc4\n";
    expect(
      ui.formatApprovalBlock(
        call("edit", { path: "a.txt", old_string: ctx + "o1\no2\no3\no4\n" + ctx, new_string: ctx + "n1\n" + ctx }),
        cwd,
      ),
    ).toBe(
      "edit a.txt\n  (4 same lines above)\n  - o1\n  - o2\n  - o3\n  (-1 more lines)\n  + n1\n  (4 same lines below)",
    );
  });

  test("a repeated line shared at both ends is not counted twice", () => {
    expect(
      ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "x\nx", new_string: "x\nx\nx" }), cwd),
    ).toBe("edit a.txt\n  (2 same lines above)\n  - (no lines removed)\n  + x");
  });

  test("single-line edits are not trimmed", () => {
    expect(ui.formatApprovalBlock(call("edit", { path: "a.txt", old_string: "foo", new_string: "bar" }), cwd)).toBe(
      "edit a.txt\n  - foo\n  + bar",
    );
  });
});

describe("L3 review fixes: a failed write leaves the file whole", () => {
  // Bun.write truncates before it writes: this fake writes part of the data, then fails like a full disk.
  const fullDisk = () =>
    spyOn(Bun, "write").mockImplementation((async (dest: any, data: any) => {
      writeFileSync(String(dest), String(data).slice(0, 2));
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    }) as any);

  for (const [name, args] of [
    ["edit", { path: "f.txt", old_string: "beta", new_string: "BETA" }],
    ["write", { path: "f.txt", content: "replaced\n" }],
  ] as const) {
    test(`${name}: the error surfaces, the file is byte-identical and no temp file is left`, async () => {
      put("f.txt", "alpha\nbeta\ngamma\n");
      const spy = fullDisk();
      try {
        const e = await run(args, name).then(
          () => null,
          (e: Error) => e,
        );
        expect(e?.message).toContain("ENOSPC");
      } finally {
        spy.mockRestore();
      }
      expect(text("f.txt")).toBe("alpha\nbeta\ngamma\n");
      expect(readdirSync(cwd)).toEqual(["f.txt"]);
    });
  }

  test("replaceFile refuses when the checked directory became a link, and writes nothing there", async () => {
    put("d/x.txt", "inside\n");
    const real = guard.realTargetIn(cwd, "d/x.txt");
    writeFileSync(join(outside, "x.txt"), "outside\n");
    renameSync(join(cwd, "d"), join(cwd, "d-old")); // the swap a racing process makes after the check
    dirLink(outside, join(cwd, "d"));
    await expect(guard.replaceFile(real, "pwned\n")).rejects.toThrow("the directory changed during the write");
    expect(readFileSync(join(outside, "x.txt"), "utf8")).toBe("outside\n");
    expect(readdirSync(outside)).toEqual(["x.txt"]);
  });

  test("replaceFile refuses before mkdir when an ancestor directory became a link, creating nothing outside", async () => {
    mkdirSync(join(cwd, "a"));
    const real = guard.realTargetIn(cwd, "a/b/c.txt");
    renameSync(join(cwd, "a"), join(cwd, "a-old"));
    dirLink(outside, join(cwd, "a"));
    await expect(guard.replaceFile(real, "pwned\n")).rejects.toThrow("the directory changed during the write");
    expect(readdirSync(outside)).toEqual([]);
  });

  test("write to an existing directory fails fast with EISDIR and never writes a temp file", async () => {
    mkdirSync(join(cwd, "sub"));
    const spy = spyOn(Bun, "write");
    try {
      const e = await run({ path: "sub", content: "nope" }, "write").then(
        () => null,
        (err: any) => err,
      );
      expect(e?.code).toBe("EISDIR");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(readdirSync(cwd)).toEqual(["sub"]);
  });

  test("edit and write refuse protectedPaths (direct, traversal, and symlink alias)", async () => {
    const secret = put(".env", "API_KEY=secret\n");
    mkdirSync(join(cwd, "sub"));
    if (POSIX) symlinkSync(secret, join(cwd, "alias.env"));
    const paths = POSIX ? [".env", "sub/../.env", "alias.env"] : [".env", "sub/../.env"];
    const ctx = { cwd, signal: new AbortController().signal, protectedPaths: [secret] };
    for (const p of paths) {
      await expect(tool("edit").run({ path: p, old_string: "secret", new_string: "leaked" }, ctx)).rejects.toThrow(
        "path is protected (xlr config)",
      );
      await expect(tool("write").run({ path: p, content: "overwritten\n" }, ctx)).rejects.toThrow(
        "path is protected (xlr config)",
      );
    }
    expect(text(".env")).toBe("API_KEY=secret\n");
  });
});

describe("L4 review fixes: real target, mode and links", () => {
  testOn(
    ["linux", "darwin"],
    "edit and write keep the file mode",
    async () => {
      put("run.sh", "echo a\n");
      chmodSync(join(cwd, "run.sh"), 0o750);
      await run({ path: "run.sh", old_string: "a", new_string: "b" });
      expect(statSync(join(cwd, "run.sh")).mode & 0o777).toBe(0o750);
      await run({ path: "run.sh", content: "echo c\n" }, "write");
      expect(statSync(join(cwd, "run.sh")).mode & 0o777).toBe(0o750);
      expect(text("run.sh")).toBe("echo c\n");
    },
    { reason: "POSIX chmod/mode bits have no Windows chmod/ACL equivalent asserted here" },
  );

  testOn(
    ["linux", "darwin"],
    "write through an inside link replaces the target and keeps the link",
    async () => {
      put("real.txt", "v1\n");
      symlinkSync(join(cwd, "real.txt"), join(cwd, "alias.txt"));
      expect(await run({ path: "alias.txt", content: "v2\n" }, "write")).toBe("wrote 3 bytes to alias.txt");
      expect(text("real.txt")).toBe("v2\n");
      expect(lstatSync(join(cwd, "alias.txt")).isSymbolicLink()).toBe(true);
    },
    { reason: "file symlink creation/preservation; Windows file symlinks may need privilege" },
  );

  test("write still creates missing parent directories and leaves no temp file", async () => {
    await run({ path: "n/e/w.txt", content: "ok" }, "write");
    expect(text("n/e/w.txt")).toBe("ok");
    expect(readdirSync(join(cwd, "n/e"))).toEqual(["w.txt"]);
  });

  test("repeated edits leave only the file behind", async () => {
    put("r.txt", "0");
    for (let i = 0; i < 5; i++) await run({ path: "r.txt", old_string: String(i), new_string: String(i + 1) });
    expect(text("r.txt")).toBe("5");
    expect(readdirSync(cwd)).toEqual(["r.txt"]);
  });

  testOn(
    ["linux", "darwin"],
    "write to a read-only file is refused, as before",
    async () => {
      put("ro.txt", "keep\n");
      chmodSync(join(cwd, "ro.txt"), 0o444);
      try {
        await expect(run({ path: "ro.txt", content: "lose\n" }, "write")).rejects.toThrow();
      } finally {
        chmodSync(join(cwd, "ro.txt"), 0o644);
      }
      expect(text("ro.txt")).toBe("keep\n");
    },
    { skip: ROOTUSER, reason: "POSIX chmod mode bits; root ignores them and Windows has no equivalent" },
  );

  testOn(
    ["linux", "darwin"],
    "temp file is 0o600 while data is written, and special mode bits are dropped",
    async () => {
      put("priv.txt", "old\n");
      chmodSync(join(cwd, "priv.txt"), 0o1750);
      let tmpModeDuringWrite: number | undefined;
      const orig = Bun.write;
      const spy = spyOn(Bun, "write").mockImplementation((async (dest: any, data: any) => {
        tmpModeDuringWrite = statSync(String(dest)).mode & 0o777;
        return orig(dest, data);
      }) as any);
      try {
        await run({ path: "priv.txt", old_string: "old", new_string: "new" });
      } finally {
        spy.mockRestore();
      }
      expect(tmpModeDuringWrite).toBe(0o600);
      expect(statSync(join(cwd, "priv.txt")).mode & 0o7777).toBe(0o750);
      expect(text("priv.txt")).toBe("new\n");
    },
    { reason: "0o600 temp mode and special mode bits are Unix mode semantics; Windows ACLs are not asserted here" },
  );

  test("250-byte filename succeeds through both write and edit without ENAMETOOLONG", async () => {
    const longName = "a".repeat(246) + ".txt";
    await run({ path: longName, content: "v1\n" }, "write");
    await run({ path: longName, old_string: "v1", new_string: "v2" }, "edit");
    expect(text(longName)).toBe("v2\n");
    expect(readdirSync(cwd)).toEqual([longName]);
  });
});
