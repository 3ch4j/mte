// Repository-level static policy checks for CI and local verification.
// Zero external dependencies; works identically on Linux, macOS, and Windows.
//
// Usage:
//   bun --no-env-file scripts/check-repo-policy.ts [--root <dir>] [--no-git]
//
// Exit codes: 0 pass, 1 policy violation, 2 invalid arguments.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

export type PolicyViolation = {
  rule: string;
  file: string;
  message: string;
};

export type PolicyResult = {
  ok: boolean;
  checks: number;
  violations: PolicyViolation[];
};

export type PolicyOptions = {
  root: string;
  useGit: boolean;
};

const VALID_OS = new Set(["linux", "darwin", "win32"]);
const LEVEL_RE = /^L[1-4] /;
const ONLY_CALL_RE = /(?:^|[^\w$.])(?:test|it|describe)\.only\s*\(/;
const CONFLICT_START_RE = /^<{7}(?:\s|$)/;
const CONFLICT_MID_RE = /^={7}$/;
const CONFLICT_END_RE = /^>{7}(?:\s|$)/;

const DISALLOWED_SDK_EXACT = new Set([
  "openai",
  "@anthropic-ai/sdk",
  "@google/genai",
  "@google/generative-ai",
  "ai",
  "langchain",
  "cohere-ai",
  "@mistralai/mistralai",
]);

const DISALLOWED_SDK_PREFIXES = ["@ai-sdk/", "@langchain/"];

const ALLOWED_ENV_NAMES = new Set([".env.example", ".env.sample", ".env.template"]);
const FORBIDDEN_EXACT_NAMES = new Set(["providers.json", "trusted.json", "id_rsa", "id_ed25519"]);
const FORBIDDEN_EXTENSIONS = [".pem", ".key", ".p12", ".pfx"];

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "coverage",
  "reports",
  "downloaded",
  "target",
  ".venv",
  "__pycache__",
]);

function normPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function isDisallowedSdk(pkgName: string): boolean {
  const lower = pkgName.toLowerCase();
  if (DISALLOWED_SDK_EXACT.has(lower)) return true;
  return DISALLOWED_SDK_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function isSensitiveFilename(relPath: string): string | undefined {
  const norm = normPath(relPath);
  const name = basename(norm);
  const lower = name.toLowerCase();
  if ((lower === ".env" || lower.startsWith(".env.")) && !ALLOWED_ENV_NAMES.has(lower)) {
    return "environment secret file must not be tracked";
  }
  if (FORBIDDEN_EXACT_NAMES.has(lower)) {
    return `sensitive file '${name}' must not be tracked`;
  }
  for (const ext of FORBIDDEN_EXTENSIONS) {
    if (lower.endsWith(ext)) return `private key/certificate (${ext}) must not be tracked`;
  }
  return undefined;
}

function walkFiles(root: string, dir = root, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      walkFiles(root, full, out);
    } else if (st.isFile()) {
      out.push(normPath(relative(root, full)));
    }
  }
  return out;
}

function listTrackedFiles(root: string, useGit: boolean): string[] {
  if (useGit && existsSync(join(root, ".git"))) {
    const proc = Bun.spawnSync(["git", "-C", root, "ls-files", "-z"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode === 0) {
      const raw = new TextDecoder().decode(proc.stdout);
      return raw
        .split("\0")
        .filter((item) => item.length > 0)
        .map(normPath);
    }
  }
  return walkFiles(root);
}

function checkPackageJson(root: string, violations: PolicyViolation[]): void {
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) {
    violations.push({ rule: "package-json", file: "package.json", message: "missing package.json" });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    violations.push({ rule: "package-json", file: "package.json", message: `invalid JSON: ${msg}` });
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    violations.push({ rule: "package-json", file: "package.json", message: "root value must be an object" });
    return;
  }
  const pkg = parsed as Record<string, unknown>;
  for (const field of ["dependencies", "optionalDependencies"] as const) {
    const deps = pkg[field];
    if (deps !== undefined) {
      if (!deps || typeof deps !== "object" || Array.isArray(deps)) {
        violations.push({
          rule: "zero-runtime-deps",
          file: "package.json",
          message: `${field} must be absent or an empty object`,
        });
      } else {
        const names = Object.keys(deps as Record<string, unknown>);
        if (names.length > 0) {
          violations.push({
            rule: "zero-runtime-deps",
            file: "package.json",
            message: `runtime ${field} are forbidden (found: ${names.join(", ")})`,
          });
        }
      }
    }
  }
  for (const field of ["devDependencies", "peerDependencies"] as const) {
    const deps = pkg[field];
    if (deps && typeof deps === "object" && !Array.isArray(deps)) {
      for (const name of Object.keys(deps as Record<string, unknown>)) {
        if (isDisallowedSdk(name)) {
          violations.push({
            rule: "no-provider-sdk",
            file: "package.json",
            message: `disallowed provider SDK in ${field}: ${name}`,
          });
        }
      }
    }
  }
}

function checkGitignoreAndTrackedSecrets(root: string, files: string[], violations: PolicyViolation[]): void {
  const ignorePath = join(root, ".gitignore");
  if (!existsSync(ignorePath)) {
    violations.push({ rule: "gitignore-env", file: ".gitignore", message: "missing .gitignore" });
  } else {
    const lines = readFileSync(ignorePath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"));
    const ignoresEnv = lines.some((l) => l === ".env" || l === "/.env" || l === "**/.env");
    if (!ignoresEnv) {
      violations.push({ rule: "gitignore-env", file: ".gitignore", message: ".gitignore must ignore .env" });
    }
  }

  for (const rel of files) {
    const reason = isSensitiveFilename(rel);
    if (reason) {
      violations.push({ rule: "no-tracked-secrets", file: rel, message: reason });
    }
  }
}

function checkTestOnlyAndConflicts(root: string, files: string[], violations: PolicyViolation[]): void {
  const scanForConflicts = (rel: string): boolean =>
    rel.startsWith("src/") ||
    rel.startsWith("scripts/") ||
    rel.startsWith("test/") ||
    rel.startsWith(".github/") ||
    rel === "package.json" ||
    rel === "tsconfig.json" ||
    rel === "biome.json";

  for (const rel of files) {
    const checkOnly = rel.startsWith("test/") && rel.endsWith(".ts");
    const checkConflicts = scanForConflicts(rel);
    if (!checkOnly && !checkConflicts) continue;

    const full = join(root, rel);
    if (!existsSync(full)) continue;
    let content: string;
    try {
      content = readFileSync(full, "utf8");
    } catch {
      continue;
    }

    const lines = content.split(/\r?\n/);
    let sawStart = false;
    let sawMid = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (checkOnly) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("//") && !trimmed.startsWith("*") && ONLY_CALL_RE.test(line)) {
          violations.push({
            rule: "no-focused-tests",
            file: `${rel}:${i + 1}`,
            message: "focused .only() call is forbidden in committed tests",
          });
        }
      }
      if (checkConflicts) {
        if (CONFLICT_START_RE.test(line)) {
          sawStart = true;
          sawMid = false;
        } else if (sawStart && CONFLICT_MID_RE.test(line)) {
          sawMid = true;
        } else if (sawStart && sawMid && CONFLICT_END_RE.test(line)) {
          violations.push({
            rule: "no-conflict-markers",
            file: `${rel}:${i + 1}`,
            message: "unresolved Git merge conflict marker detected",
          });
          sawStart = false;
          sawMid = false;
        }
      }
    }
  }
}

function checkPlatformManifest(root: string, violations: PolicyViolation[]): void {
  const rel = "test/platform-manifest.json";
  const manifestPath = join(root, rel);
  if (!existsSync(manifestPath)) {
    violations.push({ rule: "platform-manifest", file: rel, message: "missing test/platform-manifest.json" });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    violations.push({ rule: "platform-manifest", file: rel, message: `invalid JSON: ${msg}` });
    return;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    violations.push({ rule: "platform-manifest", file: rel, message: "manifest must be a non-empty array" });
    return;
  }

  const seen = new Set<string>();
  const missingFiles = new Set<string>();
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      violations.push({ rule: "platform-manifest", file: rel, message: `entry #${i} must be an object` });
      continue;
    }
    const rec = item as Record<string, unknown>;
    const file = rec.file;
    const title = rec.title;
    const osList = rec.os;

    if (typeof file !== "string" || !file.startsWith("test/") || file.includes("\\")) {
      violations.push({
        rule: "platform-manifest",
        file: rel,
        message: `entry #${i} has invalid file path (must be forward-slash path under test/)`,
      });
    } else if (!missingFiles.has(file) && !existsSync(join(root, file))) {
      missingFiles.add(file);
      violations.push({
        rule: "platform-manifest",
        file: rel,
        message: `referenced test file does not exist: ${file}`,
      });
    }

    if (typeof title !== "string" || !LEVEL_RE.test(title)) {
      violations.push({
        rule: "platform-manifest",
        file: rel,
        message: `entry #${i} title must start with L1..L4 prefix`,
      });
    }

    if (!Array.isArray(osList) || osList.length === 0) {
      violations.push({
        rule: "platform-manifest",
        file: rel,
        message: `entry #${i} must assign at least one OS`,
      });
    } else {
      const uniqueOs = new Set<string>();
      for (const osName of osList) {
        if (typeof osName !== "string" || !VALID_OS.has(osName)) {
          violations.push({
            rule: "platform-manifest",
            file: rel,
            message: `entry #${i} has invalid OS value: ${String(osName)}`,
          });
        } else if (uniqueOs.has(osName)) {
          violations.push({
            rule: "platform-manifest",
            file: rel,
            message: `entry #${i} has duplicate OS value: ${osName}`,
          });
        } else {
          uniqueOs.add(osName);
        }
      }
    }

    if (typeof file === "string" && typeof title === "string") {
      const key = `${file}\0${title}`;
      if (seen.has(key)) {
        violations.push({
          rule: "platform-manifest",
          file: rel,
          message: `duplicate entry: ${file} :: ${title}`,
        });
      } else {
        seen.add(key);
      }
    }
  }
}

export function runRepoPolicyChecks(options: PolicyOptions): PolicyResult {
  const root = resolve(options.root);
  const violations: PolicyViolation[] = [];
  const files = listTrackedFiles(root, options.useGit);

  checkPackageJson(root, violations);
  checkGitignoreAndTrackedSecrets(root, files, violations);
  checkTestOnlyAndConflicts(root, files, violations);
  checkPlatformManifest(root, violations);

  return {
    ok: violations.length === 0,
    checks: 5,
    violations,
  };
}

export function parsePolicyArgs(argv: string[]): { ok: true; options: PolicyOptions } | { ok: false; error: string } {
  let root = process.cwd();
  let useGit = true;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root") {
      const next = argv[++i];
      if (!next || next.startsWith("-")) {
        return { ok: false, error: "--root requires a directory path" };
      }
      root = next;
    } else if (arg === "--no-git") {
      useGit = false;
    } else {
      return { ok: false, error: `unknown argument: ${arg}` };
    }
  }

  return { ok: true, options: { root, useGit } };
}

if (import.meta.main) {
  const parsed = parsePolicyArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`policy: invalid arguments: ${parsed.error}`);
    process.exit(2);
  }
  const result = runRepoPolicyChecks(parsed.options);
  if (!result.ok) {
    for (const v of result.violations) {
      console.error(`policy: ${v.rule} [${v.file}] ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`policy: ok (${result.checks} checks passed)`);
  process.exit(0);
}
