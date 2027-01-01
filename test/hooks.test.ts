import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  evaluatePreTool,
  extractEditedFilePath,
  isAutoFormattableRepoFile,
  resolveBiomeCommand,
} from "../scripts/hooks/agent-hooks.ts";
import {
  checkStagedFilesForErrors,
  isSensitiveStagedFile,
  listPrePushChangedFiles,
  resolvePrePushBaseRef,
  runRustHookCommands,
  rustPreCommitCommands,
  rustPrePushCommands,
} from "../scripts/hooks/git-hooks.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const AGENT_HOOK_SCRIPT = join(REPO_ROOT, "scripts", "hooks", "agent-hooks.ts");
const GIT_HOOK_SCRIPT = join(REPO_ROOT, "scripts", "hooks", "git-hooks.ts");

describe("L1 contract basics", () => {
  test("agent PreToolUse blocks direct src/index.ts without --no-env-file, secret .env reads, and force-push to main", () => {
    expect(
      evaluatePreTool({
        toolCall: { name: "run_command", args: { CommandLine: "bun src/index.ts --help" } },
      }).decision,
    ).toBe("deny");

    expect(
      evaluatePreTool({
        toolCall: { name: "run_command", args: { CommandLine: "bun --no-env-file src/index.ts --help" } },
      }),
    ).toEqual({});

    expect(
      evaluatePreTool({
        toolCall: { name: "run_command", args: { CommandLine: "cat .env" } },
      }).decision,
    ).toBe("deny");

    expect(
      evaluatePreTool({
        toolCall: { name: "run_command", args: { CommandLine: "cat .env.example" } },
      }),
    ).toEqual({});

    expect(
      evaluatePreTool({
        toolCall: { name: "run_command", args: { CommandLine: "git push --force origin main" } },
      }).decision,
    ).toBe("deny");
  });

  test("agent PreToolUse asks before running eval:context without --list and allows --list", () => {
    expect(
      evaluatePreTool({
        toolCall: { name: "run_command", args: { CommandLine: "bun run eval:context" } },
      }).decision,
    ).toBe("ask");

    expect(
      evaluatePreTool({
        toolCall: { name: "run_command", args: { CommandLine: "bun run eval:context --list" } },
      }),
    ).toEqual({});
  });

  test("git pre-commit guards block main commits, sensitive files, and focused .only() tests", () => {
    const dir = mkdtempSync(join(tmpdir(), "xlr-githook-test-"));
    try {
      mkdirSync(join(dir, "test"), { recursive: true });
      const focused = `${["describe", "only"].join(".")}("L1 bad", () => {});\n`;
      writeFileSync(join(dir, "test", "bad.test.ts"), focused, "utf8");

      const errors = checkStagedFilesForErrors(dir, [".env", "providers.json", "test/bad.test.ts"], "main", false);
      expect(errors.some((e) => e.includes("Direct commits to 'main'"))).toBe(true);
      expect(errors.some((e) => e.includes(".env"))).toBe(true);
      expect(errors.some((e) => e.includes("providers.json"))).toBe(true);
      expect(errors.some((e) => e.includes("focused .only()"))).toBe(true);

      expect(isSensitiveStagedFile(".env.example")).toBeUndefined();
      expect(checkStagedFilesForErrors(dir, [".env.example"], "feat/x", false)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Rust hook command selection runs cargo only for rust changes with a rust workspace and never for TS-only commits", () => {
    const dir = mkdtempSync(join(tmpdir(), "xlr-rust-hook-test-"));
    try {
      // Without rust/Cargo.toml, staged Rust files select no cargo command.
      expect(rustPreCommitCommands(dir, ["rust/src/lib.rs"])).toEqual([]);
      expect(rustPrePushCommands(dir, ["rust/src/lib.rs"])).toEqual([]);

      mkdirSync(join(dir, "rust", "src"), { recursive: true });
      writeFileSync(join(dir, "rust", "Cargo.toml"), "[workspace]\n", "utf8");

      // TS-only commits/patches never select Rust commands.
      expect(rustPreCommitCommands(dir, ["src/index.ts", "test/hooks.test.ts"])).toEqual([]);
      expect(rustPrePushCommands(dir, ["src/index.ts", "scripts/hooks/git-hooks.ts"])).toEqual([]);
      expect(rustPreCommitCommands(dir, ["rust/README.md"])).toEqual([]);

      const expectedFmt = [["cargo", "fmt", "--manifest-path", "rust/Cargo.toml", "--check"]];
      expect(rustPreCommitCommands(dir, ["rust/src/lib.rs"])).toEqual(expectedFmt);
      expect(rustPreCommitCommands(dir, ["rust/crates/xlr-core/Cargo.toml"])).toEqual(expectedFmt);
      expect(rustPreCommitCommands(dir, ["rust\\src\\lib.rs"])).toEqual(expectedFmt);

      const expectedPush = [
        [
          "cargo",
          "clippy",
          "--manifest-path",
          "rust/Cargo.toml",
          "--workspace",
          "--all-targets",
          "--",
          "-D",
          "warnings",
        ],
        ["cargo", "test", "--manifest-path", "rust/Cargo.toml", "--workspace"],
      ];
      expect(rustPrePushCommands(dir, ["rust/crates/xlr-core/src/lib.rs"])).toEqual(expectedPush);
      expect(rustPrePushCommands(dir, ["rust/Cargo.lock"])).toEqual(expectedPush);

      let calls = 0;
      const runner = () => {
        calls++;
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      expect(runRustHookCommands(dir, rustPreCommitCommands(dir, ["src/index.ts"]), runner).ok).toBe(true);
      expect(calls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("L2 format and framing", () => {
  test("extractEditedFilePath and isAutoFormattableRepoFile scope formatting to repo TS and config files only", () => {
    expect(extractEditedFilePath({ toolCall: { args: { Path: "src/retry.ts" } } })).toBe("src/retry.ts");
    expect(isAutoFormattableRepoFile(REPO_ROOT, join(REPO_ROOT, "src", "retry.ts"))).toBe(true);
    expect(isAutoFormattableRepoFile(REPO_ROOT, join(REPO_ROOT, "package.json"))).toBe(true);
    expect(isAutoFormattableRepoFile(REPO_ROOT, join(REPO_ROOT, "README.md"))).toBe(false);
    expect(isAutoFormattableRepoFile(REPO_ROOT, join(REPO_ROOT, "..", "outside.ts"))).toBe(false);

    // Verify cross-platform Biome command resolution (native win32 exe, JS launcher, and Bun .bin/biome.exe shim).
    const fakeRoot = mkdtempSync(join(tmpdir(), "xlr-biome-resolve-"));
    try {
      const opts = { platform: "win32" as const, arch: "x64", extraRoots: [] as string[], env: {} };
      expect(resolveBiomeCommand(fakeRoot, opts)).toEqual(["biome"]);

      const winShim = join(fakeRoot, "node_modules", ".bin", "biome.exe");
      mkdirSync(join(fakeRoot, "node_modules", ".bin"), { recursive: true });
      writeFileSync(winShim, "", "utf8");
      expect(resolveBiomeCommand(fakeRoot, opts)).toEqual([winShim]);

      const jsEntry = join(fakeRoot, "node_modules", "@biomejs", "biome", "bin", "biome");
      mkdirSync(join(fakeRoot, "node_modules", "@biomejs", "biome", "bin"), { recursive: true });
      writeFileSync(jsEntry, "", "utf8");
      expect(resolveBiomeCommand(fakeRoot, opts)).toEqual([process.execPath, "--no-env-file", jsEntry]);

      const nativeWin = join(fakeRoot, "node_modules", "@biomejs", "cli-win32-x64", "biome.exe");
      mkdirSync(join(fakeRoot, "node_modules", "@biomejs", "cli-win32-x64"), { recursive: true });
      writeFileSync(nativeWin, "", "utf8");
      expect(resolveBiomeCommand(fakeRoot, opts)).toEqual([nativeWin]);
    } finally {
      rmSync(fakeRoot, { recursive: true, force: true });
    }
  });

  test("agent-hooks CLI returns valid strict camelCase JSON on stdout for pre-tool and stop", () => {
    const pre = Bun.spawnSync([process.execPath, "--no-env-file", AGENT_HOOK_SCRIPT, "pre-tool"], {
      stdin: new TextEncoder().encode(
        JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "bun run typecheck" } } }),
      ),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(pre.exitCode).toBe(0);
    expect(JSON.parse(new TextDecoder().decode(pre.stdout))).toEqual({});

    const stopLoopGuard = Bun.spawnSync([process.execPath, "--no-env-file", AGENT_HOOK_SCRIPT, "stop"], {
      stdin: new TextEncoder().encode(
        JSON.stringify({ cwd: REPO_ROOT, terminationReason: "NO_TOOL_CALL", continuationActive: true }),
      ),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(stopLoopGuard.exitCode).toBe(0);
    expect(JSON.parse(new TextDecoder().decode(stopLoopGuard.stdout))).toEqual({ decision: "allow" });
  });
});

describe("L3 errors and recovery", () => {
  test("git-hooks CLI exits 2 on unknown mode and agent-hooks tolerates malformed stdin", () => {
    const badGit = Bun.spawnSync([process.execPath, "--no-env-file", GIT_HOOK_SCRIPT, "bogus"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(badGit.exitCode).toBe(2);
    expect(new TextDecoder().decode(badGit.stderr)).toContain("unknown mode");

    const badStdin = Bun.spawnSync([process.execPath, "--no-env-file", AGENT_HOOK_SCRIPT, "pre-tool"], {
      stdin: new TextEncoder().encode("{not json"),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(badStdin.exitCode).toBe(0);
    expect(JSON.parse(new TextDecoder().decode(badStdin.stdout))).toEqual({});
  });

  test("runRustHookCommands stops on the first failing cargo command and propagates output or thrown spawn errors", () => {
    const dir = mkdtempSync(join(tmpdir(), "xlr-rust-hook-fail-"));
    try {
      const commands = [
        ["cargo", "fmt", "--manifest-path", "rust/Cargo.toml", "--check"],
        ["cargo", "test", "--manifest-path", "rust/Cargo.toml", "--workspace"],
      ];
      const calls: string[][] = [];
      const failed = runRustHookCommands(dir, commands, (cmd) => {
        calls.push(cmd);
        return { exitCode: 1, stdout: "fmt diff output", stderr: "fmt failure detail" };
      });
      expect(failed.ok).toBe(false);
      expect(failed.failedCommand).toEqual(commands[0]);
      expect(failed.stdout).toBe("fmt diff output");
      expect(failed.stderr).toBe("fmt failure detail");
      expect(calls).toHaveLength(1);

      const thrown = runRustHookCommands(dir, [commands[0]!], () => {
        throw new Error("spawn cargo ENOENT");
      });
      expect(thrown.ok).toBe(false);
      expect(thrown.stderr).toContain("spawn cargo ENOENT");
      expect(thrown.failedCommand).toEqual(commands[0]);

      const success = runRustHookCommands(dir, commands, () => ({ exitCode: 0, stdout: "", stderr: "" }));
      expect(success.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("L4 real-world edges", () => {
  test(".agents/hooks.json is valid JSON referencing existing scripts and post-tool silently formats edited TS", () => {
    const configPath = join(REPO_ROOT, ".agents", "hooks.json");
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(parsed["xlr-safety-and-verify"]).toBeTruthy();

    const dir = mkdtempSync(join(tmpdir(), "xlr-posthook-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      const messy = join(dir, "src", "demo.ts");
      writeFileSync(messy, "export const   x=1\n", "utf8");

      const post = Bun.spawnSync([process.execPath, "--no-env-file", AGENT_HOOK_SCRIPT, "post-tool"], {
        cwd: REPO_ROOT,
        stdin: new TextEncoder().encode(
          JSON.stringify({ cwd: dir, toolCall: { name: "write_file", args: { Path: messy } } }),
        ),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(post.exitCode).toBe(0);
      expect(JSON.parse(new TextDecoder().decode(post.stdout))).toEqual({});
      expect(readFileSync(messy, "utf8")).toContain("export const x = 1;");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("listPrePushChangedFiles catches earlier rust commits on new branches and detached HEAD without origin/main", () => {
    const dir = mkdtempSync(join(tmpdir(), "xlr-prepush-base-"));
    const git = (args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(r.stderr)}`);
      }
    };
    try {
      mkdirSync(join(dir, "rust", "src"), { recursive: true });
      writeFileSync(join(dir, "README.md"), "# base\n", "utf8");
      git(["init", "-q", "-b", "main"]);
      git(["config", "user.email", "t@e.invalid"]);
      git(["config", "user.name", "T"]);
      git(["add", "-A"]);
      git(["commit", "-qm", "base"]);

      git(["checkout", "-qb", "feature/multi"]);
      writeFileSync(join(dir, "rust", "Cargo.toml"), "[workspace]\n", "utf8");
      writeFileSync(join(dir, "rust", "src", "lib.rs"), "pub fn a() {}\n", "utf8");
      git(["add", "-A"]);
      git(["commit", "-qm", "rust change"]);

      writeFileSync(join(dir, "tsfile.ts"), "export const x = 1;\n", "utf8");
      git(["add", "-A"]);
      git(["commit", "-qm", "ts change"]);

      expect(resolvePrePushBaseRef(dir)).toBe("refs/heads/main");
      const branchChanged = listPrePushChangedFiles(dir);
      expect(branchChanged).toContain("rust/src/lib.rs");
      expect(branchChanged).toContain("tsfile.ts");
      expect(rustPrePushCommands(dir, branchChanged)).toHaveLength(2);

      git(["checkout", "-q", "--detach", "HEAD"]);
      expect(resolvePrePushBaseRef(dir)).toBe("refs/heads/main");
      const detachedChanged = listPrePushChangedFiles(dir);
      expect(detachedChanged).toContain("rust/src/lib.rs");
      expect(rustPrePushCommands(dir, detachedChanged)).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
