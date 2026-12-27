import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shell } from "../src/tools/shell.ts";

const POSIX = process.platform !== "win32";
const HAS_BASH = POSIX && Boolean(Bun.which("bash"));
// Platform notes for the platform-specific cases below:
// - The POSIX bash checks use Bash-only syntax/redirections and stay POSIX-only; Windows uses Bun Shell (no Git Bash dependency).
// - The protected-.env/timeout check uses file-symlink setup and a POSIX process-group signal; it stays POSIX-only.
// - Windows-compatible checks below use only the supported Bun Shell subset and portable commands.
const dirs: string[] = [];

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "mte-shell-contract-"));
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

  test("supported Bun Shell commands: echo, pipe, &&, and non-zero exit", async () => {
    const cwd = makeDir();
    const out = await shell.run({ command: "echo alpha && echo beta" }, ctx(cwd));
    expect(out).toContain("alpha");
    expect(out).toContain("beta");
    const piped = await shell.run({ command: `echo beta | bun -e "console.log(require('fs').readFileSync(0,'utf8').trim().toUpperCase())"` }, ctx(cwd));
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

    const out = await shell.run(
      { command: `bun -e "console.log('out-line'); console.error('err-line')"` },
      ctx(cwd),
    );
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

  // POSIX-only: Bash-only syntax and redirection semantics; Windows' supported Bun Shell subset is covered above.
  test.skipIf(!HAS_BASH)("POSIX bash supports for loops, heredocs, arithmetic, >&2, > /dev/null 2>&1, and set -e", async () => {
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
  });
});

describe("L3 errors (shell contract #17)", () => {
  test("empty command and delete guard are rejected before spawning", async () => {
    const cwd = makeDir();
    await expect(shell.run({ command: "   " }, ctx(cwd))).rejects.toThrow(/empty/i);
    await expect(shell.run({ command: "rm somefile.txt" }, ctx(cwd))).rejects.toThrow(/forbidden/i);
  });

  test("dash-leading command runs as a command, not as a shell/runtime flag", async () => {
    const cwd = makeDir();
    const out = await shell.run({ command: "--not-a-real-cmd" }, ctx(cwd));
    expect(out).toMatch(/exit code: /);
  });
});

describe("L4 real-world edges (shell contract #17)", () => {
  // POSIX-only: file-symlink setup (file symlinks on Windows may need privilege) and POSIX process-group bashing semantics.
  test.skipIf(!HAS_BASH)("timeout kills bash process group and protected .env is not loaded by bun inside bash", async () => {
    const cwd = makeDir();
    const secretFile = join(makeDir(), "secret.env");
    writeFileSync(secretFile, "MTE_SECRET_TEST_KEY=super-secret-value\n");
    symlinkSync(secretFile, join(cwd, ".env"));

    const leaked = await shell.run(
      { command: `bun -e "console.log(process.env.MTE_SECRET_TEST_KEY ?? 'NONE')"` },
      ctx(cwd, { protectedPaths: [secretFile] }),
    );
    expect(leaked.trim()).toBe("NONE");

    const start = Date.now();
    await expect(shell.run({ command: "sleep 10" }, ctx(cwd, { signal: AbortSignal.timeout(300) }))).rejects.toThrow(/abort/i);
    expect(Date.now() - start).toBeLessThan(3_000);
  });
});
