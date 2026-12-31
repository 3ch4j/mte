// Black-box tests for the standalone ~/.mte -> ~/.xlr migration script.
// Every test uses an isolated temporary HOME; the real ~/.mte is never touched.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "migrate-mte-to-xlr.ts");
const POSIX = process.platform !== "win32";
const SECRET_PROVIDER_VALUE = "SECRET_PROVIDER_VALUE_MUST_NOT_BE_PRINTED_9f3a";

const VALID_PRIVACY = `${JSON.stringify(
  {
    version: 1,
    privacyMode: true,
    restrictedPaths: ["restricted/**"],
    restrictedMcpServers: ["restricted_mcp"],
    standardMcpServers: ["standard_mcp"],
    requireMcpClassification: true,
    summary: {
      allowedFields: ["status", "count"],
      deniedFields: ["email", "operator"],
      maxRows: 10,
      maxBytes: 2048,
      maxFieldLength: 80,
    },
  },
  null,
  2,
)}\n`;

type Fixture = { root: string; home: string; source: string };

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      // best-effort cleanup
    }
  }
});

function makeHome(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mte-migrate-test-")));
  roots.push(root);
  const home = join(root, "home");
  const source = join(home, ".mte");
  mkdirSync(source, { recursive: true });
  return { root, home, source };
}

function writeDefaultFixture(fx: Fixture): void {
  mkdirSync(join(fx.source, "sessions", "project-a"), { recursive: true });
  mkdirSync(join(fx.source, "memory"), { recursive: true });
  writeFileSync(
    join(fx.source, "sessions", "project-a", "session.jsonl"),
    '{"type":"message","text":"hello"}\n',
    "utf8",
  );
  writeFileSync(join(fx.source, "sessions", "project-a", "notes.txt"), "session note\n", "utf8");
  writeFileSync(join(fx.source, "memory", "decisions.md"), "# decisions\n\n- keep migration explicit\n", "utf8");
  writeFileSync(join(fx.source, "privacy.json"), VALID_PRIVACY, "utf8");
}

function writeExcludedFixture(fx: Fixture): void {
  mkdirSync(join(fx.source, "tools"), { recursive: true });
  mkdirSync(join(fx.source, "skills"), { recursive: true });
  writeFileSync(join(fx.source, "trusted.json"), '{"trusted":true}\n', "utf8");
  writeFileSync(join(fx.source, "mcp.json"), '{"mcpServers":{"x":{"command":"node"}}}\n', "utf8");
  writeFileSync(join(fx.source, "mcp-state.json"), '{"disabled":["x"]}\n', "utf8");
  writeFileSync(join(fx.source, "tools", "plugin.ts"), "export default [];\n", "utf8");
  writeFileSync(join(fx.source, "skills", "skill.md"), "# local skill\n", "utf8");
  writeFileSync(join(fx.source, "unknown.txt"), "unknown root file\n", "utf8");
  writeFileSync(
    join(fx.source, "providers.json"),
    `${JSON.stringify({ profiles: [{ name: "p", apiKey: SECRET_PROVIDER_VALUE }] })}\n`,
    "utf8",
  );
  writeFileSync(join(fx.source, "AGENTS.md"), "# local instructions\n", "utf8");
}

function cleanEnv(home: string, extra: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runCli(
  home: string,
  args: string[] = [],
  extraEnv: Record<string, string | undefined> = {},
): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync([process.execPath, "--no-env-file", SCRIPT, ...args], {
    cwd: home,
    env: cleanEnv(home, extraEnv),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

type TreeSnapshot = Record<string, { kind: string; mode: number; sha256?: string }>;

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readRegularFileAndMode(path: string): { mode: number; bytes: Buffer } {
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const fd = openSync(path, constants.O_RDONLY | noFollow);
  try {
    const st = fstatSync(fd);
    expect(st.isFile()).toBe(true);
    return { mode: st.mode & 0o777, bytes: readFileSync(fd) };
  } finally {
    closeSync(fd);
  }
}

function snapshot(root: string): TreeSnapshot {
  const out: TreeSnapshot = {};
  if (!existsSync(root)) return out;
  const rootSt = lstatSync(root);
  out["."] = {
    kind: rootSt.isSymbolicLink() ? "symlink" : rootSt.isDirectory() ? "dir" : rootSt.isFile() ? "file" : "other",
    mode: rootSt.mode & 0o777,
  };
  const visit = (absDir: string, relDir: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = join(absDir, entry.name);
      if (entry.isSymbolicLink()) {
        out[rel] = { kind: "symlink", mode: lstatSync(abs).mode & 0o777 };
      } else if (entry.isDirectory()) {
        out[rel] = { kind: "dir", mode: lstatSync(abs).mode & 0o777 };
        visit(abs, rel);
      } else if (entry.isFile()) {
        const { mode, bytes } = readRegularFileAndMode(abs);
        out[rel] = { kind: "file", mode, sha256: sha256Hex(bytes) };
      } else {
        out[rel] = { kind: "other", mode: lstatSync(abs).mode & 0o777 };
      }
    }
  };
  if (rootSt.isDirectory()) visit(root, "");
  return out;
}

function homeEntries(home: string): string[] {
  // Bun 1.4.4 / macOS runtime may create $HOME/.bun or $HOME/Library in a fresh temp HOME on spawn.
  return readdirSync(home)
    .filter((name) => name !== ".bun" && name !== "Library")
    .sort();
}

function findBackupDirs(home: string): string[] {
  return homeEntries(home).filter((name) => name.startsWith(".mte-backup-"));
}

function stagingEntries(home: string): string[] {
  return homeEntries(home).filter((name) => name.startsWith(".xlr.staging-"));
}

function readAllText(root: string): string {
  const parts: string[] = [];
  const visit = (absDir: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const abs = join(absDir, entry.name);
      if (entry.isDirectory()) visit(abs);
      else if (entry.isFile()) parts.push(readRegularFileAndMode(abs).bytes.toString("utf8"));
    }
  };
  if (existsSync(root)) visit(root);
  return parts.join("\n");
}

function makeDirLink(target: string, linkPath: string): void {
  symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

function assertPrivateModes(root: string): void {
  if (!POSIX) return;
  const snap = snapshot(root);
  for (const [rel, info] of Object.entries(snap)) {
    if (info.kind === "dir") expect(info.mode, `${rel} dir mode`).toBe(0o700);
    if (info.kind === "file") expect(info.mode, `${rel} file mode`).toBe(0o600);
  }
}

const EXPECTED_DEFAULT_TARGET_KEYS = [
  ".",
  "memory",
  "memory/decisions.md",
  "privacy.json",
  "sessions",
  "sessions/project-a",
  "sessions/project-a/notes.txt",
  "sessions/project-a/session.jsonl",
];

describe("L1 contract basics", () => {
  test("dry-run is the default and leaves source and home untouched", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    writeExcludedFixture(fx);
    const before = snapshot(fx.source);
    const res = runCli(fx.home, ["--home", fx.home]);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain("mode: dry-run");
    expect(res.stdout).toContain("privacy.json");
    expect(res.stdout).toContain("--include-providers");
    expect(res.stdout).toContain("--include-agents-md");
    expect(res.stdout).toContain("trusted.json");
    expect(res.stdout).toContain("hard-excluded");
    expect(res.stdout).toContain("unknown.txt");
    expect(res.stdout).toContain("not in allowlist");
    expect(res.stdout).toContain("not created in dry-run");
    expect(res.stderr).toBe("");
    expect(existsSync(join(fx.home, ".xlr"))).toBe(false);
    expect(findBackupDirs(fx.home)).toEqual([]);
    expect(stagingEntries(fx.home)).toEqual([]);
    expect(homeEntries(fx.home)).toEqual([".mte"]);
    expect(snapshot(fx.source)).toEqual(before);
  });

  test("apply migrates default allowlist into .xlr with a scoped private backup", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    writeExcludedFixture(fx);
    const before = snapshot(fx.source);
    const res = runCli(fx.home, ["--apply", "--home", fx.home]);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain("mode: apply");
    expect(res.stdout).toContain("published:");
    expect(res.stdout).toContain("verified:");
    expect(res.stdout).toContain("source .mte left untouched");

    const targetRoot = join(fx.home, ".xlr");
    const target = snapshot(targetRoot);
    expect(Object.keys(target).sort()).toEqual(EXPECTED_DEFAULT_TARGET_KEYS);
    for (const rel of [
      "memory/decisions.md",
      "privacy.json",
      "sessions/project-a/notes.txt",
      "sessions/project-a/session.jsonl",
    ]) {
      expect(target[rel]?.sha256).toBe(before[rel]?.sha256);
    }
    expect(readAllText(targetRoot)).not.toContain(SECRET_PROVIDER_VALUE);

    const backups = findBackupDirs(fx.home);
    expect(backups).toHaveLength(1);
    const backupRoot = join(fx.home, backups[0]!);
    const backup = snapshot(backupRoot);
    expect(Object.keys(backup).sort()).toEqual(EXPECTED_DEFAULT_TARGET_KEYS);
    for (const rel of [
      "memory/decisions.md",
      "privacy.json",
      "sessions/project-a/notes.txt",
      "sessions/project-a/session.jsonl",
    ]) {
      expect(backup[rel]?.sha256).toBe(before[rel]?.sha256);
    }
    expect(readAllText(backupRoot)).not.toContain(SECRET_PROVIDER_VALUE);

    expect(homeEntries(fx.home)).toEqual([".mte", backups[0]!, ".xlr"]);
    expect(stagingEntries(fx.home)).toEqual([]);
    assertPrivateModes(targetRoot);
    assertPrivateModes(backupRoot);
    expect(snapshot(fx.source)).toEqual(before);
  });

  test("--include-providers opts in providers.json without enabling AGENTS.md", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    writeExcludedFixture(fx);
    const before = snapshot(fx.source);
    const res = runCli(fx.home, ["--apply", "--home", fx.home, "--include-providers"]);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain("providers.json");
    expect(res.stdout).not.toContain(SECRET_PROVIDER_VALUE);

    const targetRoot = join(fx.home, ".xlr");
    expect(existsSync(join(targetRoot, "providers.json"))).toBe(true);
    expect(readFileSync(join(targetRoot, "providers.json"), "utf8")).toBe(
      readFileSync(join(fx.source, "providers.json"), "utf8"),
    );
    expect(existsSync(join(targetRoot, "AGENTS.md"))).toBe(false);

    const backups = findBackupDirs(fx.home);
    expect(backups).toHaveLength(1);
    const backupRoot = join(fx.home, backups[0]!);
    expect(existsSync(join(backupRoot, "providers.json"))).toBe(true);
    expect(existsSync(join(backupRoot, "AGENTS.md"))).toBe(false);
    expect(readAllText(backupRoot)).toContain(SECRET_PROVIDER_VALUE);
    expect(snapshot(fx.source)).toEqual(before);
  });

  test("--include-agents-md opts in AGENTS.md without enabling providers.json", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    writeExcludedFixture(fx);
    const res = runCli(fx.home, ["--apply", "--home", fx.home, "--include-agents-md"]);
    expect(res.exitCode, res.stderr).toBe(0);
    const targetRoot = join(fx.home, ".xlr");
    expect(readFileSync(join(targetRoot, "AGENTS.md"), "utf8")).toBe("# local instructions\n");
    expect(existsSync(join(targetRoot, "providers.json"))).toBe(false);
    const backups = findBackupDirs(fx.home);
    expect(backups).toHaveLength(1);
    const backupRoot = join(fx.home, backups[0]!);
    expect(existsSync(join(backupRoot, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(backupRoot, "providers.json"))).toBe(false);
  });
});

describe("L2 format and framing", () => {
  test("hard-excluded and unknown items are never copied and are reported with reasons", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    writeExcludedFixture(fx);
    const res = runCli(fx.home, ["--apply", "--home", fx.home, "--include-providers", "--include-agents-md"]);
    expect(res.exitCode, res.stderr).toBe(0);
    const targetRoot = join(fx.home, ".xlr");
    const targetKeys = Object.keys(snapshot(targetRoot));
    for (const forbidden of [
      "trusted.json",
      "mcp.json",
      "mcp-state.json",
      "tools",
      "tools/plugin.ts",
      "skills",
      "skills/skill.md",
      "unknown.txt",
    ]) {
      expect(targetKeys).not.toContain(forbidden);
    }
    expect(targetKeys).toContain("providers.json");
    expect(targetKeys).toContain("AGENTS.md");

    const backups = findBackupDirs(fx.home);
    expect(backups).toHaveLength(1);
    const backupKeys = Object.keys(snapshot(join(fx.home, backups[0]!)));
    expect(backupKeys).not.toContain("trusted.json");
    expect(backupKeys).not.toContain("mcp.json");
    expect(backupKeys).not.toContain("mcp-state.json");
    expect(backupKeys).not.toContain("tools");
    expect(backupKeys).not.toContain("skills");
    expect(backupKeys).not.toContain("unknown.txt");

    for (const name of ["trusted.json", "mcp.json", "mcp-state.json", "tools/", "skills/"]) {
      expect(res.stdout).toContain(name);
    }
    expect(res.stdout.match(/hard-excluded/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
    expect(res.stdout).toContain("unknown.txt: excluded (not in allowlist; review manually)");
  });

  test("apply never prints providers.json secret values and still copies them when opted in", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    writeExcludedFixture(fx);
    const dry = runCli(fx.home, ["--home", fx.home, "--include-providers"]);
    expect(dry.exitCode, dry.stderr).toBe(0);
    expect(dry.stdout).not.toContain(SECRET_PROVIDER_VALUE);
    expect(dry.stderr).not.toContain(SECRET_PROVIDER_VALUE);
    expect(dry.stdout).toContain("redacted");
    expect(existsSync(join(fx.home, ".xlr"))).toBe(false);

    const res = runCli(fx.home, ["--apply", "--home", fx.home, "--include-providers"]);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).not.toContain(SECRET_PROVIDER_VALUE);
    expect(res.stderr).not.toContain(SECRET_PROVIDER_VALUE);
    expect(readFileSync(join(fx.home, ".xlr", "providers.json"), "utf8")).toContain(SECRET_PROVIDER_VALUE);
    const backups = findBackupDirs(fx.home);
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(fx.home, backups[0]!, "providers.json"), "utf8")).toContain(SECRET_PROVIDER_VALUE);
  });

  test("copied files match source SHA-256 and POSIX modes are private", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    const binary = Buffer.from(Array.from({ length: 1024 }, (_, index) => index % 256));
    writeFileSync(join(fx.source, "sessions", "project-a", "blob.bin"), binary);
    mkdirSync(join(fx.source, "sessions", "empty"), { recursive: true });
    if (POSIX) {
      chmodSync(join(fx.source, "sessions", "project-a", "session.jsonl"), 0o644);
      chmodSync(join(fx.source, "privacy.json"), 0o644);
      chmodSync(join(fx.source, "memory"), 0o755);
    }
    const before = snapshot(fx.source);
    const res = runCli(fx.home, ["--apply", "--home", fx.home]);
    expect(res.exitCode, res.stderr).toBe(0);

    const targetRoot = join(fx.home, ".xlr");
    const target = snapshot(targetRoot);
    const backups = findBackupDirs(fx.home);
    expect(backups).toHaveLength(1);
    const backupRoot = join(fx.home, backups[0]!);
    const backup = snapshot(backupRoot);
    for (const [rel, info] of Object.entries(before)) {
      if (rel === "." || info.kind !== "file") continue;
      if (rel === "sessions/project-a/blob.bin" || rel === "sessions/project-a/session.jsonl") {
        expect(target[rel]?.sha256).toBe(info.sha256);
        expect(backup[rel]?.sha256).toBe(info.sha256);
      }
    }
    expect(target["sessions/empty"]?.kind).toBe("dir");
    expect(backup["sessions/empty"]?.kind).toBe("dir");
    expect(target["sessions/project-a/blob.bin"]?.sha256).toBe(sha256Hex(binary));
    assertPrivateModes(targetRoot);
    assertPrivateModes(backupRoot);
    expect(snapshot(fx.source)).toEqual(before);
  });

  test("dry-run report includes source, target, selected, excluded, skipped and backup plan", () => {
    const fx = makeHome();
    mkdirSync(join(fx.source, "memory"), { recursive: true });
    writeFileSync(join(fx.source, "memory", "only.md"), "# only\n", "utf8");
    const res = runCli(fx.home, ["--home", fx.home]);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain(`source: ${join(fx.home, ".mte")}`);
    expect(res.stdout).toContain(`target: ${join(fx.home, ".xlr")}`);
    expect(res.stdout).toContain("selected: memory/ (directory, 1 file(s))");
    expect(res.stdout).toContain("skipped: sessions/: not present in source");
    expect(res.stdout).toContain("skipped: privacy.json: not present in source");
    expect(res.stdout).toContain("backup: ");
    expect(res.stdout).toContain("(not created in dry-run)");
    expect(res.stdout).toContain("summary: dry-run only; nothing was written");
    expect(existsSync(join(fx.home, ".xlr"))).toBe(false);
  });
});

describe("L3 errors and recovery", () => {
  test("corrupt or schema-invalid privacy.json is rejected without writes", () => {
    const cases = [
      { content: "{not json", expected: "not valid JSON" },
      { content: JSON.stringify({ version: 2 }), expected: "schema error" },
      { content: JSON.stringify({ version: 1, privacyMode: "yes" }), expected: "schema error" },
      { content: JSON.stringify([1, 2, 3]), expected: "schema error" },
    ];
    for (const item of cases) {
      const fx = makeHome();
      writeDefaultFixture(fx);
      writeFileSync(join(fx.source, "privacy.json"), item.content, "utf8");
      const before = snapshot(fx.source);
      const dry = runCli(fx.home, ["--home", fx.home]);
      expect(dry.exitCode).toBe(1);
      expect(dry.stderr).toContain("privacy.json");
      expect(dry.stderr).toContain(item.expected);

      const res = runCli(fx.home, ["--apply", "--home", fx.home]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("privacy.json");
      expect(res.stderr).toContain(item.expected);
      expect(existsSync(join(fx.home, ".xlr"))).toBe(false);
      expect(findBackupDirs(fx.home)).toEqual([]);
      expect(stagingEntries(fx.home)).toEqual([]);
      expect(snapshot(fx.source)).toEqual(before);
    }

    // Matches src/privacy.ts: omitting `version` is valid and defaults to version 1.
    const validOmittedVersion = makeHome();
    writeDefaultFixture(validOmittedVersion);
    writeFileSync(
      join(validOmittedVersion.source, "privacy.json"),
      JSON.stringify({ privacyMode: true, restrictedPaths: ["secrets/**"] }),
      "utf8",
    );
    const okRes = runCli(validOmittedVersion.home, ["--apply", "--home", validOmittedVersion.home]);
    expect(okRes.exitCode, okRes.stderr).toBe(0);
    expect(existsSync(join(validOmittedVersion.home, ".xlr", "privacy.json"))).toBe(true);
  });

  test("symlinked source, target, backup target or source entries are rejected", () => {
    {
      const fx = makeHome();
      rmSync(fx.source, { recursive: true, force: true });
      const outside = join(fx.root, "outside-source");
      mkdirSync(outside);
      writeFileSync(join(outside, "privacy.json"), VALID_PRIVACY, "utf8");
      makeDirLink(outside, fx.source);
      const res = runCli(fx.home, ["--apply", "--home", fx.home]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("symlink");
      expect(existsSync(join(fx.home, ".xlr"))).toBe(false);
    }
    {
      const fx = makeHome();
      writeDefaultFixture(fx);
      const outside = join(fx.root, "outside-target");
      mkdirSync(outside);
      writeFileSync(join(outside, "keep.txt"), "keep target\n", "utf8");
      const xlrLink = join(fx.home, ".xlr");
      makeDirLink(outside, xlrLink);
      const res = runCli(fx.home, ["--apply", "--home", fx.home]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("symlink");
      expect(lstatSync(xlrLink).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep target\n");
      expect(findBackupDirs(fx.home)).toEqual([]);
    }
    {
      const fx = makeHome();
      writeDefaultFixture(fx);
      const outside = join(fx.root, "outside-backup");
      mkdirSync(outside);
      writeFileSync(join(outside, "keep.txt"), "keep backup\n", "utf8");
      const backupLink = join(fx.root, "backup-link");
      makeDirLink(outside, backupLink);
      const res = runCli(fx.home, ["--apply", "--home", fx.home, "--backup-dir", backupLink]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("symlink");
      expect(existsSync(join(fx.home, ".xlr"))).toBe(false);
      expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep backup\n");
    }
    {
      const fx = makeHome();
      writeDefaultFixture(fx);
      const outside = join(fx.root, "outside-session");
      mkdirSync(outside);
      writeFileSync(join(outside, "leak.txt"), "leak\n", "utf8");
      makeDirLink(outside, join(fx.source, "sessions", "linked"));
      const res = runCli(fx.home, ["--apply", "--home", fx.home]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("symlink");
      expect(existsSync(join(fx.home, ".xlr"))).toBe(false);
      expect(findBackupDirs(fx.home)).toEqual([]);
      expect(stagingEntries(fx.home)).toEqual([]);
    }
    {
      const fx = makeHome();
      writeDefaultFixture(fx);
      const outside = join(fx.root, "outside-tools");
      mkdirSync(join(fx.source, "tools"), { recursive: true });
      mkdirSync(outside);
      makeDirLink(outside, join(fx.source, "tools", "linked"));
      const res = runCli(fx.home, ["--apply", "--home", fx.home]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("symlink");
      expect(existsSync(join(fx.home, ".xlr"))).toBe(false);
    }
  });

  test("existing target is refused without overwriting or writing a backup", () => {
    {
      const fx = makeHome();
      writeDefaultFixture(fx);
      const targetRoot = join(fx.home, ".xlr");
      mkdirSync(targetRoot);
      writeFileSync(join(targetRoot, "sentinel.txt"), "existing target\n", "utf8");
      const beforeTarget = snapshot(targetRoot);
      const beforeSource = snapshot(fx.source);
      const res = runCli(fx.home, ["--apply", "--home", fx.home]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("already exists");
      expect(snapshot(targetRoot)).toEqual(beforeTarget);
      expect(snapshot(fx.source)).toEqual(beforeSource);
      expect(findBackupDirs(fx.home)).toEqual([]);
      expect(stagingEntries(fx.home)).toEqual([]);
    }
    {
      const fx = makeHome();
      writeDefaultFixture(fx);
      const targetRoot = join(fx.home, ".xlr");
      mkdirSync(targetRoot);
      const res = runCli(fx.home, ["--apply", "--home", fx.home]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("already exists");
      expect(lstatSync(targetRoot).isDirectory()).toBe(true);
      expect(readdirSync(targetRoot)).toEqual([]);
      expect(findBackupDirs(fx.home)).toEqual([]);
    }
  });

  test("target appearing mid-run is refused without clobbering and staging is cleaned", async () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    const chunk = Buffer.alloc(128 * 1024, 0x5a);
    for (let index = 0; index < 120; index++) {
      writeFileSync(join(fx.source, "sessions", `bulk-${index}.bin`), chunk);
    }
    const proc = Bun.spawn([process.execPath, "--no-env-file", SCRIPT, "--apply", "--home", fx.home], {
      cwd: fx.home,
      env: cleanEnv(fx.home),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let raced = false;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (stagingEntries(fx.home).length > 0) {
        mkdirSync(join(fx.home, ".xlr"));
        writeFileSync(join(fx.home, ".xlr", "sentinel.txt"), "race sentinel\n", "utf8");
        raced = true;
        break;
      }
      if (proc.exitCode !== null) break;
      await Bun.sleep(1);
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(raced, `script finished before race window; stdout=${stdout} stderr=${stderr}`).toBe(true);
    expect(exitCode, `stdout=${stdout} stderr=${stderr}`).not.toBe(0);
    expect(stderr).toContain("already exists");
    expect(readFileSync(join(fx.home, ".xlr", "sentinel.txt"), "utf8")).toBe("race sentinel\n");
    expect(stagingEntries(fx.home)).toEqual([]);
    expect(findBackupDirs(fx.home)).toEqual([]);
  });

  test("backup-dir inside source .mte, including a ..backup name, is refused", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    const before = snapshot(fx.source);
    const backupPath = join(fx.source, "..backup");
    const res = runCli(fx.home, ["--apply", "--home", fx.home, "--backup-dir", backupPath]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("source .mte");
    expect(existsSync(backupPath)).toBe(false);
    expect(existsSync(join(fx.home, ".xlr"))).toBe(false);
    expect(stagingEntries(fx.home)).toEqual([]);
    expect(findBackupDirs(fx.home)).toEqual([]);
    expect(snapshot(fx.source)).toEqual(before);
  });

  test("symlinked backup ancestor into source .mte is refused and source stays untouched", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    const before = snapshot(fx.source);
    const link = join(fx.home, "mte-link");
    makeDirLink(fx.source, link);
    const backupPath = join(link, "backup");
    const res = runCli(fx.home, ["--apply", "--home", fx.home, "--backup-dir", backupPath]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("symlink");
    expect(existsSync(join(fx.source, "backup"))).toBe(false);
    expect(existsSync(join(fx.home, ".xlr"))).toBe(false);
    expect(stagingEntries(fx.home)).toEqual([]);
    expect(findBackupDirs(fx.home)).toEqual([]);
    expect(snapshot(fx.source)).toEqual(before);
  });

  test("race-created regular file at .xlr during publish is refused with contents preserved", async () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    const chunk = Buffer.alloc(128 * 1024, 0x6b);
    for (let index = 0; index < 200; index++) {
      writeFileSync(join(fx.source, "sessions", `publish-race-${index}.bin`), chunk);
    }
    const proc = Bun.spawn([process.execPath, "--no-env-file", SCRIPT, "--apply", "--home", fx.home], {
      cwd: fx.home,
      env: cleanEnv(fx.home),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let raced = false;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (findBackupDirs(fx.home).length > 0) {
        writeFileSync(join(fx.home, ".xlr"), "race regular file\n", { flag: "wx" });
        raced = true;
        break;
      }
      if (proc.exitCode !== null) break;
      await Bun.sleep(1);
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(raced, `script finished before publish race window; stdout=${stdout} stderr=${stderr}`).toBe(true);
    expect(exitCode, `stdout=${stdout} stderr=${stderr}`).not.toBe(0);
    expect(stderr).toContain("already exists");
    const targetPath = join(fx.home, ".xlr");
    expect(readRegularFileAndMode(targetPath).bytes.toString("utf8")).toBe("race regular file\n");
    expect(stagingEntries(fx.home)).toEqual([]);
    expect(findBackupDirs(fx.home)).toEqual([]);
  });

  test("existing custom backup directory is rejected before publish", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    const backupDir = join(fx.root, "existing-backup");
    mkdirSync(backupDir);
    writeFileSync(join(backupDir, "keep.txt"), "keep backup\n", "utf8");
    const before = snapshot(backupDir);
    const res = runCli(fx.home, ["--apply", "--home", fx.home, "--backup-dir", backupDir]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("already exists");
    expect(existsSync(join(fx.home, ".xlr"))).toBe(false);
    expect(snapshot(backupDir)).toEqual(before);
    expect(stagingEntries(fx.home)).toEqual([]);
  });

  test("invalid CLI arguments exit 2 without touching home", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    const before = snapshot(fx.source);
    for (const args of [["--unknown"], ["--home"], ["--backup-dir"], ["--apply", "--dry-run"]]) {
      const res = runCli(fx.home, args);
      expect(res.exitCode, args.join(" ")).toBe(2);
      expect(res.stderr).toContain("invalid arguments");
      expect(res.stdout).toBe("");
    }
    const help = runCli(fx.home, ["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("Usage:");
    expect(homeEntries(fx.home)).toEqual([".mte"]);
    expect(snapshot(fx.source)).toEqual(before);
  });
});

describe("L4 real-world edges", () => {
  test("HOME/USERPROFILE are used when --home is omitted", () => {
    {
      const fx = makeHome();
      writeDefaultFixture(fx);
      const res = runCli(fx.home, ["--apply"], { USERPROFILE: undefined });
      expect(res.exitCode, res.stderr).toBe(0);
      expect(existsSync(join(fx.home, ".xlr", "privacy.json"))).toBe(true);
      expect(res.stdout).toContain(`source: ${join(fx.home, ".mte")}`);
    }
    {
      const fx = makeHome();
      writeDefaultFixture(fx);
      const res = runCli(fx.home, ["--apply"], { HOME: undefined });
      expect(res.exitCode, res.stderr).toBe(0);
      expect(existsSync(join(fx.home, ".xlr", "privacy.json"))).toBe(true);
    }
  });

  test("custom --backup-dir is used and stays private", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    const customBackup = join(fx.root, "custom-backup");
    const res = runCli(fx.home, ["--apply", "--home", fx.home, "--backup-dir", customBackup]);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(existsSync(customBackup)).toBe(true);
    expect(findBackupDirs(fx.home)).toEqual([]);
    const backup = snapshot(customBackup);
    expect(backup["privacy.json"]?.kind).toBe("file");
    expect(backup["sessions/project-a/session.jsonl"]?.kind).toBe("file");
    assertPrivateModes(customBackup);
    expect(existsSync(join(fx.home, ".xlr", "privacy.json"))).toBe(true);
  });

  test("nested session trees and empty directories are preserved", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    mkdirSync(join(fx.source, "sessions", "project-a", "deep", "nested"), { recursive: true });
    writeFileSync(
      join(fx.source, "sessions", "project-a", "deep", "nested", "artifact.txt"),
      "deep artifact\n",
      "utf8",
    );
    mkdirSync(join(fx.source, "sessions", "empty-dir"), { recursive: true });
    const res = runCli(fx.home, ["--apply", "--home", fx.home]);
    expect(res.exitCode, res.stderr).toBe(0);
    const targetRoot = join(fx.home, ".xlr");
    const target = snapshot(targetRoot);
    expect(target["sessions/project-a/deep/nested/artifact.txt"]?.kind).toBe("file");
    expect(target["sessions/empty-dir"]?.kind).toBe("dir");
    expect(readFileSync(join(targetRoot, "sessions/project-a/deep/nested/artifact.txt"), "utf8")).toBe(
      "deep artifact\n",
    );
    const backups = findBackupDirs(fx.home);
    expect(backups).toHaveLength(1);
    const backup = snapshot(join(fx.home, backups[0]!));
    expect(backup["sessions/empty-dir"]?.kind).toBe("dir");
    expect(backup["sessions/project-a/deep/nested/artifact.txt"]?.kind).toBe("file");
  });

  test("minimal source with missing optional allowlist entries migrates cleanly", () => {
    const fx = makeHome();
    mkdirSync(join(fx.source, "memory"), { recursive: true });
    writeFileSync(join(fx.source, "memory", "only.md"), "# only\n", "utf8");
    const res = runCli(fx.home, ["--apply", "--home", fx.home]);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain("skipped: sessions/: not present in source");
    expect(res.stdout).toContain("skipped: privacy.json: not present in source");
    expect(res.stdout).toContain("skipped: providers.json: not present in source");
    expect(res.stdout).toContain("skipped: AGENTS.md: not present in source");
    const target = snapshot(join(fx.home, ".xlr"));
    expect(Object.keys(target).sort()).toEqual([".", "memory", "memory/only.md"]);
    const backups = findBackupDirs(fx.home);
    expect(backups).toHaveLength(1);
    expect(Object.keys(snapshot(join(fx.home, backups[0]!))).sort()).toEqual([".", "memory", "memory/only.md"]);
  });

  test("apply is one-time: a second apply refuses and preserves the first target", () => {
    const fx = makeHome();
    writeDefaultFixture(fx);
    const first = runCli(fx.home, ["--apply", "--home", fx.home]);
    expect(first.exitCode, first.stderr).toBe(0);
    const targetRoot = join(fx.home, ".xlr");
    const beforeTarget = snapshot(targetRoot);
    const beforeSource = snapshot(fx.source);
    const backupsBefore = findBackupDirs(fx.home);
    expect(backupsBefore).toHaveLength(1);
    const second = runCli(fx.home, ["--apply", "--home", fx.home]);
    expect(second.exitCode).toBe(1);
    expect(second.stderr).toContain("already exists");
    expect(snapshot(targetRoot)).toEqual(beforeTarget);
    expect(snapshot(fx.source)).toEqual(beforeSource);
    expect(findBackupDirs(fx.home)).toEqual(backupsBefore);
    expect(stagingEntries(fx.home)).toEqual([]);
  });
});
