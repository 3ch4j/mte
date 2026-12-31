// Implementer tests for the file-deletion guard (docs/plan-glob-and-delete-guard.md §3.3, §4).
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format → L3 errors → L4 real-world edges.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Tool, tools } from "../src/tools/index.ts";
import { findDeleteCommand } from "../src/tools/shell.ts";

let cwd: string; // a real temp dir, not inside any git repo
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "del-guard-")));
});
afterEach(() => {
  try {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {}
});

const shellTool = (): Tool<string> => {
  const t = tools.find((t) => t.name === "shell");
  if (!t) throw new Error("shell tool not registered");
  return t as Tool<string>;
};
const runShell = (command: string) => shellTool().run({ command }, { cwd, signal: new AbortController().signal });
const fail = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected rejection");
    },
    (e: Error) => e,
  );

describe("L1 contract basics", () => {
  test("finds every direct deletion command and names it", () => {
    const cases: [string, string][] = [
      ["rm foo.txt", "rm"],
      ["rm -rf logs/", "rm"],
      ["rmdir build", "rmdir"],
      ["unlink a.txt", "unlink"],
      ["shred secret.txt", "shred"],
      ["del a.txt", "del"],
      ["erase a.txt", "erase"],
      ["rd build", "rd"],
      ["git rm foo.txt", "git rm"],
      ["git clean -fd", "git clean"],
      ["find . -name '*.log' -delete", "find -delete"],
    ];
    for (const [command, hit] of cases) expect(findDeleteCommand(command)).toBe(hit);
  });

  test("shell.run refuses a deletion before spawning and leaves the file on disk", async () => {
    const target = join(cwd, "target.txt");
    writeFileSync(target, "keep me");
    const e = await fail(runShell("rm target.txt"));
    expect(e.message).toContain("blocked: file deletion is forbidden in xlr (rm)");
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("keep me");
  });
});

describe("L2 format and framing", () => {
  test("blocks chained and obfuscated spellings", () => {
    const commands = [
      "ls && rm a",
      "true; /bin/rm a",
      "\\rm a",
      "'rm' a",
      '"rm" a',
      "echo $(rm a)",
      "echo `rm a`",
      "sudo rm -rf a",
      "sudo -u root rm -rf a",
      "env rm a",
      "command rm a",
      "git -C sub rm a",
      "echo a | xargs rm",
      "find . -name '*.tmp' | xargs rm",
      "FOO=1 rm a",
    ];
    for (const command of commands) expect(findDeleteCommand(command), command).toBeDefined();
  });

  test("recognizes git and find options without losing the subcommand", () => {
    expect(findDeleteCommand("git --no-pager clean -n")).toBe("git clean");
    expect(findDeleteCommand("git --git-dir=.git rm a")).toBe("git rm");
    expect(findDeleteCommand("git -c core.x=y clean -fd")).toBe("git clean");
    expect(findDeleteCommand("xargs -0 -n 1 rm")).toBe("rm");
  });
});

describe("L3 errors and boundaries", () => {
  test("does not flag benign commands that merely contain the words", () => {
    const commands = [
      'echo "rm -rf foo"',
      "echo 'git clean -fd'",
      "grep rm README.md",
      "cat firmware/rm_notes.txt",
      "arm-none-eabi-gcc --version",
      "chmod +x script.sh",
      "git status",
      "git diff",
      'git commit -m "rm old file"',
      'git log --grep="rm"',
      "find . -name '*.c'",
      "ls -la",
    ];
    for (const command of commands) expect(findDeleteCommand(command), command).toBeUndefined();
  });

  test("an empty command has no deletion hit", () => {
    expect(findDeleteCommand("")).toBeUndefined();
    expect(findDeleteCommand("   ")).toBeUndefined();
  });
});

describe("L4 real-world edges", () => {
  test("a real shell call cannot delete a file, and the content survives", async () => {
    const target = join(cwd, "target.txt");
    writeFileSync(target, "irreplaceable");
    for (const command of ["rm target.txt", "find . -name 'target.txt' -delete", "true; /bin/rm target.txt"]) {
      const e = await fail(runShell(command));
      expect(e.message).toMatch(/^blocked: file deletion is forbidden in xlr/);
      expect(existsSync(target)).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("irreplaceable");
    }
  });

  test("a benign command that quotes a deletion string still executes", async () => {
    expect((await runShell('echo "rm -rf"')).trim()).toBe("rm -rf");
  });
});
