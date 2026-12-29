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
import { checkStagedFilesForErrors, isSensitiveStagedFile } from "../scripts/hooks/git-hooks.ts";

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
    const dir = mkdtempSync(join(tmpdir(), "mte-githook-test-"));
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
});

describe("L2 format and framing", () => {
  test("extractEditedFilePath and isAutoFormattableRepoFile scope formatting to repo TS and config files only", () => {
    expect(extractEditedFilePath({ toolCall: { args: { Path: "src/retry.ts" } } })).toBe("src/retry.ts");
    expect(isAutoFormattableRepoFile(REPO_ROOT, join(REPO_ROOT, "src", "retry.ts"))).toBe(true);
    expect(isAutoFormattableRepoFile(REPO_ROOT, join(REPO_ROOT, "package.json"))).toBe(true);
    expect(isAutoFormattableRepoFile(REPO_ROOT, join(REPO_ROOT, "README.md"))).toBe(false);
    expect(isAutoFormattableRepoFile(REPO_ROOT, join(REPO_ROOT, "..", "outside.ts"))).toBe(false);

    // Verify cross-platform Biome command resolution (native win32 exe, JS launcher, and Bun .bin/biome.exe shim).
    const fakeRoot = mkdtempSync(join(tmpdir(), "mte-biome-resolve-"));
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
});

describe("L4 real-world edges", () => {
  test(".agents/hooks.json is valid JSON referencing existing scripts and post-tool silently formats edited TS", () => {
    const configPath = join(REPO_ROOT, ".agents", "hooks.json");
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(parsed["mte-safety-and-verify"]).toBeTruthy();

    const dir = mkdtempSync(join(tmpdir(), "mte-posthook-"));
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
});
