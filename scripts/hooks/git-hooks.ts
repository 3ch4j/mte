// Local Git hooks (`pre-commit` and `pre-push`) for xlr.
// Runs locally with Bun (0 LLM tokens, zero external runtime dependencies).
//
// Usage:
//   bun --no-env-file scripts/hooks/git-hooks.ts pre-commit
//   bun --no-env-file scripts/hooks/git-hooks.ts pre-push
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { runRepoPolicyChecks } from "../check-repo-policy.ts";
import { resolveBiomeCommand } from "./agent-hooks.ts";

const ALLOWED_ENV_NAMES = new Set([".env.example", ".env.sample", ".env.template"]);
const FORBIDDEN_EXACT_NAMES = new Set(["providers.json", "trusted.json", "id_rsa", "id_ed25519"]);
const FORBIDDEN_EXTENSIONS = [".pem", ".key", ".p12", ".pfx"];
const ONLY_CALL_RE = /(?:^|[^\w$.])(?:test|it|describe)\.only\s*\(/;
const BIOME_CONFIG_FILES = new Set(["package.json", "tsconfig.json", "biome.json"]);

function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function runCmd(cmd: string[], cwd: string): { exitCode: number; stdout: string; stderr: string } {
  try {
    const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
    return {
      exitCode: proc.exitCode ?? 1,
      stdout: new TextDecoder().decode(proc.stdout),
      stderr: new TextDecoder().decode(proc.stderr),
    };
  } catch (error) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

export function isSensitiveStagedFile(relPath: string): string | undefined {
  const name = basename(norm(relPath));
  const lower = name.toLowerCase();
  if ((lower === ".env" || lower.startsWith(".env.")) && !ALLOWED_ENV_NAMES.has(lower)) {
    return "environment secret file must not be committed";
  }
  if (FORBIDDEN_EXACT_NAMES.has(lower)) {
    return `sensitive file '${name}' must not be committed`;
  }
  for (const ext of FORBIDDEN_EXTENSIONS) {
    if (lower.endsWith(ext)) return `private key/certificate (${ext}) must not be committed`;
  }
  return undefined;
}

export function isRustFormatStagedFile(relPath: string): boolean {
  const rel = norm(relPath);
  return rel.startsWith("rust/") && (rel.endsWith(".rs") || basename(rel) === "Cargo.toml");
}

export function isRustChangedFile(relPath: string): boolean {
  return norm(relPath).startsWith("rust/");
}

// Pure selection helpers: pre-commit only formats when staged Rust files and a
// rust/ workspace exist; pre-push lints/tests when the push touches rust/**.
export function rustPreCommitCommands(root: string, stagedFiles: readonly string[]): string[][] {
  if (!stagedFiles.some(isRustFormatStagedFile)) return [];
  if (!existsSync(join(root, "rust", "Cargo.toml"))) return [];
  return [["cargo", "fmt", "--manifest-path", "rust/Cargo.toml", "--check"]];
}

export function rustPrePushCommands(root: string, changedFiles: readonly string[] | null): string[][] {
  if (changedFiles !== null && !changedFiles.some(isRustChangedFile)) return [];
  if (!existsSync(join(root, "rust", "Cargo.toml"))) return [];
  return [
    ["cargo", "clippy", "--manifest-path", "rust/Cargo.toml", "--workspace", "--all-targets", "--", "-D", "warnings"],
    ["cargo", "test", "--manifest-path", "rust/Cargo.toml", "--workspace"],
  ];
}

export type HookCommandResult = { exitCode: number; stdout: string; stderr: string };
export type HookCommandRunner = (cmd: string[], cwd: string) => HookCommandResult;

export type RustHookRunResult = {
  ok: boolean;
  failedCommand?: string[];
  stdout: string;
  stderr: string;
};

export function runRustHookCommands(
  root: string,
  commands: readonly (readonly string[])[],
  runner: HookCommandRunner = runCmd,
): RustHookRunResult {
  for (const command of commands) {
    const cmd = [...command];
    let result: HookCommandResult;
    try {
      result = runner(cmd, root);
    } catch (error) {
      result = {
        exitCode: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
    if (result.exitCode !== 0) {
      return { ok: false, failedCommand: cmd, stdout: result.stdout, stderr: result.stderr };
    }
  }
  return { ok: true, stdout: "", stderr: "" };
}

export function checkStagedFilesForErrors(
  root: string,
  stagedFiles: string[],
  branch: string,
  allowMainCommit: boolean,
): string[] {
  const errors: string[] = [];

  if (branch === "main" && !allowMainCommit) {
    errors.push(
      "Direct commits to 'main' are blocked (see docs/review-workflow.md). Create a feature branch, or set XLR_ALLOW_MAIN_COMMIT=1 to override.",
    );
  }

  for (const raw of stagedFiles) {
    const rel = norm(raw);
    const sensitive = isSensitiveStagedFile(rel);
    if (sensitive) {
      errors.push(`[secret-guard] ${rel}: ${sensitive}`);
    }

    if (rel.startsWith("test/") && rel.endsWith(".ts")) {
      const full = join(root, rel);
      if (existsSync(full)) {
        const lines = readFileSync(full, "utf8").split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? "";
          const trimmed = line.trim();
          if (!trimmed.startsWith("//") && !trimmed.startsWith("*") && ONLY_CALL_RE.test(line)) {
            errors.push(`[no-focused-tests] ${rel}:${i + 1}: focused .only() call is forbidden`);
          }
        }
      }
    }
  }

  return errors;
}

function runPreCommit(root: string): number {
  const branchRes = runCmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], root);
  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "";

  const stagedRes = runCmd(["git", "diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"], root);
  if (stagedRes.exitCode !== 0) {
    console.error(`pre-commit: failed to list staged files: ${stagedRes.stderr.trim()}`);
    return 1;
  }
  const stagedFiles = stagedRes.stdout
    .split("\0")
    .filter((s) => s.length > 0)
    .map(norm);

  const allowMain = process.env.XLR_ALLOW_MAIN_COMMIT === "1";
  const basicErrors = checkStagedFilesForErrors(root, stagedFiles, branch, allowMain);
  if (basicErrors.length > 0) {
    for (const err of basicErrors) console.error(`pre-commit: ${err}`);
    return 1;
  }

  if (stagedFiles.length === 0) return 0;

  // Check Biome formatting + lint errors on staged files only (fast, ~30ms).
  const biomeTargets = stagedFiles.filter(
    (f) =>
      BIOME_CONFIG_FILES.has(f) ||
      ((f.startsWith("src/") || f.startsWith("scripts/") || f.startsWith("test/")) && f.endsWith(".ts")),
  );
  if (biomeTargets.length > 0) {
    const biome = runCmd(
      [...resolveBiomeCommand(root), "check", "--staged", "--diagnostic-level=error", "--no-errors-on-unmatched"],
      root,
    );
    if (biome.exitCode !== 0) {
      process.stderr.write(biome.stdout);
      process.stderr.write(biome.stderr);
      console.error("pre-commit: Biome check failed on staged files. Run `bunx biome check --write --staged` to fix.");
      return 1;
    }
  }

  // Check repository policy if package.json, .gitignore, or manifest changed.
  if (
    stagedFiles.includes("package.json") ||
    stagedFiles.includes(".gitignore") ||
    stagedFiles.includes("test/platform-manifest.json")
  ) {
    const policy = runRepoPolicyChecks({ root, useGit: true });
    if (!policy.ok) {
      for (const v of policy.violations) {
        console.error(`pre-commit: policy: ${v.rule} [${v.file}] ${v.message}`);
      }
      return 1;
    }
  }

  // Fast typecheck when any TS file or tsconfig changed (~100ms).
  const hasTs = stagedFiles.some((f) => f.endsWith(".ts") || f === "tsconfig.json");
  if (hasTs) {
    const tc = runCmd([process.execPath, "check"], root);
    if (tc.exitCode !== 0) {
      process.stderr.write(tc.stdout);
      process.stderr.write(tc.stderr);
      console.error("pre-commit: `bun check` failed.");
      return 1;
    }
  }

  // Ensure every test in staged test files carries an L1..L4 prefix.
  const stagedTests = stagedFiles.filter((f) => f.startsWith("test/") && f.endsWith(".test.ts"));
  if (stagedTests.length > 0) {
    const unlevelled = runCmd([process.execPath, "test", "-t", "^(?!L[1-4] )", ...stagedTests], root);
    const out = `${unlevelled.stdout}\n${unlevelled.stderr}`;
    const matchedZero = out.includes('error: regex "^(?!L[1-4] )" matched 0 tests');
    const ranSome = /^Ran [0-9]+ tests?/m.test(out);
    if (!matchedZero || ranSome) {
      process.stderr.write(out);
      console.error("pre-commit: every test in staged test files must start with L1..L4 prefix.");
      return 1;
    }
  }

  // Rust formatting for staged Rust files only: TS-only commits execute zero cargo commands.
  const rustCheck = runRustHookCommands(root, rustPreCommitCommands(root, stagedFiles));
  if (!rustCheck.ok) {
    process.stderr.write(rustCheck.stdout);
    process.stderr.write(rustCheck.stderr);
    console.error(
      `pre-commit: Rust format check failed (${rustCheck.failedCommand?.join(" ") ?? "cargo fmt --check"}). Run \`cargo fmt --manifest-path rust/Cargo.toml\` to fix.`,
    );
    return 1;
  }

  return 0;
}

export function resolvePrePushBaseRef(root: string, runner: HookCommandRunner = runCmd): string | null {
  const rev = (ref: string): string | null => {
    const res = runner(["git", "rev-parse", "--verify", "--quiet", ref], root);
    if (res.exitCode !== 0) return null;
    const sha = res.stdout.trim();
    return sha.length > 0 ? sha : null;
  };
  const head = rev("HEAD");
  if (!head) return null;
  if (rev("@{upstream}")) return "@{upstream}";
  if (rev("origin/main")) return "origin/main";
  const localMain = rev("refs/heads/main");
  if (localMain && localMain !== head) return "refs/heads/main";
  if (rev("HEAD~1")) return "HEAD~1";
  return null;
}

export function listPrePushChangedFiles(root: string, runner: HookCommandRunner = runCmd): string[] | null {
  const baseRef = resolvePrePushBaseRef(root, runner);
  const res = baseRef
    ? runner(["git", "diff", "--name-only", `${baseRef}...HEAD`], root)
    : runner(["git", "diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "HEAD"], root);
  if (res.exitCode !== 0) return null;
  return res.stdout
    .split(/\r?\n/)
    .map((s) => norm(s.trim()))
    .filter(Boolean);
}

function runPrePush(root: string): number {
  const policy = runRepoPolicyChecks({ root, useGit: true });
  if (!policy.ok) {
    for (const v of policy.violations) {
      console.error(`pre-push: policy: ${v.rule} [${v.file}] ${v.message}`);
    }
    return 1;
  }

  const tc = runCmd([process.execPath, "check"], root);
  if (tc.exitCode !== 0) {
    process.stderr.write(tc.stdout);
    process.stderr.write(tc.stderr);
    console.error("pre-push: `bun check` failed.");
    return 1;
  }

  const unlevelled = runCmd([process.execPath, "test", "-t", "^(?!L[1-4] )"], root);
  const out = `${unlevelled.stdout}\n${unlevelled.stderr}`;
  const matchedZero = out.includes('error: regex "^(?!L[1-4] )" matched 0 tests');
  const ranSome = /^Ran [0-9]+ tests?/m.test(out);
  if (!matchedZero || ranSome) {
    process.stderr.write(out);
    console.error("pre-push: found unleveled test(s) missing L1..L4 prefix.");
    return 1;
  }

  const changed = listPrePushChangedFiles(root);

  const rustCheck = runRustHookCommands(root, rustPrePushCommands(root, changed));
  if (!rustCheck.ok) {
    process.stderr.write(rustCheck.stdout);
    process.stderr.write(rustCheck.stderr);
    console.error(`pre-push: Rust check failed (${rustCheck.failedCommand?.join(" ") ?? "cargo"}).`);
    return 1;
  }

  // Helpful non-blocking warning if test files changed without touching platform-manifest.json.
  if (changed !== null) {
    const touchedTests = changed.some((f) => f.startsWith("test/") && f.endsWith(".test.ts"));
    const touchedManifest = changed.includes("test/platform-manifest.json");
    if (touchedTests && !touchedManifest) {
      console.warn(
        "pre-push: note — test files changed without updating test/platform-manifest.json. If you added, removed, or renamed any test title, update the manifest before opening a PR.",
      );
    }
  }

  return 0;
}

if (import.meta.main) {
  const mode = process.argv[2];
  const root = resolve(process.argv[3] ?? process.cwd());
  if (mode === "pre-commit") {
    process.exit(runPreCommit(root));
  }
  if (mode === "pre-push") {
    process.exit(runPrePush(root));
  }
  console.error(`git-hooks: unknown mode '${mode ?? ""}' (expected pre-commit | pre-push)`);
  process.exit(2);
}
