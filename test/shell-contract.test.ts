import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shell } from "../src/tools/shell.ts";
import { testOn } from "./platform.ts";

const POSIX = process.platform !== "win32";
const HAS_BASH = POSIX && Boolean(Bun.which("bash"));
// POSIX bash-specific contracts are allocated linux+darwin; Windows runs the supported Bun Shell subset below.
const dirs: string[] = [];

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "xlr-shell-contract-"));
  dirs.push(d);
  return d;
}

const ctx = (cwd: string, extra?: { signal?: AbortSignal; protectedPaths?: string[] }) => ({
  cwd,
  signal: extra?.signal ?? new AbortController().signal,
  env: {},
  protectedPaths: extra?.protectedPaths,
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("L1 contract basics (shell contract #17)", () => {
  test("description matches the runtime shell (bash on POSIX, Bun Shell otherwise)", () => {
    if (HAS_BASH) {
      expect(shell.description).toContain("(bash)");
      expect(shell.description).not.toContain("also on Windows");
    } else {
      expect(shell.description).toContain("Bun Shell");
      expect(shell.description).toContain("subset");
    }
  });

  test("basic echo, pipe, &&, and non-zero exit code work", async () => {
    const cwd = makeDir();
    const out = await shell.run({ command: "echo alpha && echo beta" }, ctx(cwd));
    expect(out).toContain("alpha");
    expect(out).toContain("beta");
    const piped = await shell.run(
      { command: `echo beta | bun -e "console.log((await Bun.stdin.text()).trim().toUpperCase())"` },
      ctx(cwd),
    );
    expect(piped).toContain("BETA");
    const failOut = await shell.run({ command: "echo before; exit 7" }, ctx(cwd));
    expect(failOut).toContain("before");
    expect(failOut).toContain("exit code: 7");
  });
});

describe("L2 format (shell contract #17)", () => {
  test("Bun Shell subset: substitution, if/then, 2>&1, and expected stdout/stderr with an error", async () => {
    const cwd = makeDir();
    const substituted = await shell.run({ command: "echo $(echo nested)" }, ctx(cwd));
    expect(substituted.trim()).toBe("nested");

    const conditional = await shell.run({ command: "if true; then echo yes; fi" }, ctx(cwd));
    expect(conditional.trim()).toBe("yes");

    const redirected = await shell.run({ command: "echo hidden 2>&1 && echo visible" }, ctx(cwd));
    expect(redirected.trim().split(/\r?\n/)).toEqual(["hidden", "visible"]);

    const out = await shell.run({ command: `bun -e "console.log('out-line'); console.error('err-line')"` }, ctx(cwd));
    expect(out).toContain("out-line");
    expect(out).toContain("err-line");

    const failed = await shell.run(
      { command: `bun -e "console.log('out-line'); console.error('err-line'); process.exit(3)"` },
      ctx(cwd),
    );
    expect(failed).toContain("out-line");
    expect(failed).toContain("err-line");
    expect(failed).toContain("exit code: 3");
  });

  testOn(
    ["linux", "darwin"],
    "POSIX bash supports for loops, heredocs, arithmetic, >&2, > /dev/null 2>&1, and set -e",
    async () => {
      expect(Bun.which("bash")).toBeTruthy(); // a missing prerequisite on a required OS must fail, never skip
      const cwd = makeDir();
      const loop = await shell.run({ command: "for i in 1 2 3; do echo item-$i; done" }, ctx(cwd));
      expect(loop.trim().split("\n")).toEqual(["item-1", "item-2", "item-3"]);

      const heredoc = await shell.run({ command: "cat <<'EOF'\nline1\nline2\nEOF" }, ctx(cwd));
      expect(heredoc.trim()).toBe("line1\nline2");

      const arith = await shell.run({ command: "echo $((6 * 7))" }, ctx(cwd));
      expect(arith.trim()).toBe("42");

      const stderr = await shell.run({ command: "echo err-msg >&2" }, ctx(cwd));
      expect(stderr.trim()).toBe("err-msg");

      const redirect = await shell.run({ command: "echo hidden > /dev/null 2>&1 && echo visible" }, ctx(cwd));
      expect(redirect.trim()).toBe("visible");

      const setE = await shell.run({ command: "set -e; false; echo should-not-run" }, ctx(cwd));
      expect(setE).not.toContain("should-not-run");
      expect(setE).toContain("exit code: 1");
    },
    { reason: "Bash-only syntax and redirections; Windows runs the supported Bun Shell subset above" },
  );
});

describe("L3 errors (shell contract #17)", () => {
  test("empty command and delete guard are rejected before spawning", async () => {
    const cwd = makeDir();
    await expect(shell.run({ command: "   " }, ctx(cwd))).rejects.toThrow(/empty/i);
    await expect(shell.run({ command: "rm somefile.txt" }, ctx(cwd))).rejects.toThrow(/forbidden/i);
  });

  test("dash-leading command runs as a command under bash, not as a bash flag", async () => {
    const cwd = makeDir();
    const out = await shell.run({ command: "--not-a-real-cmd" }, ctx(cwd));
    expect(out).toMatch(/exit code: /);
  });
});

describe("L4 real-world edges (shell contract #17)", () => {
  testOn(
    ["linux", "darwin"],
    "timeout kills bash process group and protected .env is not loaded by bun inside bash",
    async () => {
      expect(Bun.which("bash")).toBeTruthy(); // a missing prerequisite on a required OS must fail, never skip
      const cwd = makeDir();
      const secretFile = join(makeDir(), "secret.env");
      writeFileSync(secretFile, "XLR_SECRET_TEST_KEY=super-secret-value\n");
      symlinkSync(secretFile, join(cwd, ".env"));

      const leaked = await shell.run(
        { command: `bun -e "console.log(process.env.XLR_SECRET_TEST_KEY ?? 'NONE')"` },
        ctx(cwd, { protectedPaths: [secretFile] }),
      );
      expect(leaked.trim()).toBe("NONE");

      const start = Date.now();
      await expect(shell.run({ command: "sleep 10" }, ctx(cwd, { signal: AbortSignal.timeout(300) }))).rejects.toThrow(
        /abort/i,
      );
      expect(Date.now() - start).toBeLessThan(3_000);
    },
    {
      reason:
        "Bash process-group timeout and file-symlink .env protection use POSIX semantics; no Git Bash assumption on Windows",
    },
  );
});
