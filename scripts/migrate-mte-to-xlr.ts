#!/usr/bin/env -S bun --no-env-file
// Standalone one-time migration script: ~/.mte -> ~/.xlr.
//
// Reads ~/.mte only. Never writes to it. Defaults to a read-only dry-run; only --apply writes,
// and only after staging, validating privacy.json, verifying SHA-256 hashes and enforcing
// private POSIX modes. Publishes to ~/.xlr without ever overwriting an existing destination.
//
// Usage:
//   bun --no-env-file scripts/migrate-mte-to-xlr.ts [--dry-run | --apply] [--home <dir>]
//     [--include-providers] [--include-agents-md] [--backup-dir <path>]
//
// Exit codes: 0 success, 1 migration/security failure, 2 invalid arguments.
import { createHash, randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const POSIX = process.platform !== "win32";

const USAGE = `Usage: bun --no-env-file scripts/migrate-mte-to-xlr.ts [options]

Options:
  --dry-run             Read-only plan report (default).
  --apply               Write backup and publish selected items to ~/.xlr.
  --home <dir>          Home directory (defaults to HOME/USERPROFILE).
  --include-providers   Also migrate providers.json (contains secrets).
  --include-agents-md   Also migrate AGENTS.md (instructions).
  --backup-dir <path>   Custom private backup directory (must not exist or be a symlink).
  --help                Show this help.`;

export type MigrateArgs = {
  apply: boolean;
  home: string;
  includeProviders: boolean;
  includeAgentsMd: boolean;
  backupDir?: string;
  help: boolean;
};

export type ParseResult = { ok: true; args: MigrateArgs } | { ok: false; error: string };

class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function envValue(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseMigrateArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): ParseResult {
  let apply = false;
  let dryRun = false;
  let includeProviders = false;
  let includeAgentsMd = false;
  let homeArg: string | undefined;
  let backupArg: string | undefined;
  let help = false;

  const readValue = (flag: string, index: number): { value: string; nextIndex: number } | undefined => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("-")) {
      throw new Error(`${flag} requires a path value`);
    }
    return { value: next, nextIndex: index + 1 };
  };

  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--apply") {
        apply = true;
      } else if (arg === "--dry-run") {
        dryRun = true;
      } else if (arg === "--include-providers") {
        includeProviders = true;
      } else if (arg === "--include-agents-md") {
        includeAgentsMd = true;
      } else if (arg === "--help" || arg === "-h") {
        help = true;
      } else if (arg === "--home" || arg === "--backup-dir") {
        const parsed = readValue(arg, i);
        if (!parsed) return { ok: false, error: `${arg} requires a path value` };
        if (arg === "--home") homeArg = parsed.value;
        else backupArg = parsed.value;
        i = parsed.nextIndex;
      } else if (arg.startsWith("--home=")) {
        const value = arg.slice("--home=".length);
        if (!value) return { ok: false, error: "--home requires a path value" };
        homeArg = value;
      } else if (arg.startsWith("--backup-dir=")) {
        const value = arg.slice("--backup-dir=".length);
        if (!value) return { ok: false, error: "--backup-dir requires a path value" };
        backupArg = value;
      } else {
        return { ok: false, error: `unknown argument: ${arg}` };
      }
    }
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }

  if (apply && dryRun) {
    return { ok: false, error: "conflicting flags: --apply and --dry-run" };
  }

  const homeInput = homeArg ?? envValue(env.HOME) ?? envValue(env.USERPROFILE) ?? homedir();
  return {
    ok: true,
    args: {
      apply,
      home: resolve(homeInput),
      includeProviders,
      includeAgentsMd,
      ...(backupArg ? { backupDir: resolve(backupArg) } : {}),
      help,
    },
  };
}

type NodeKind = "file" | "dir" | "other";

export type SourceNode = {
  rel: string;
  kind: NodeKind;
};

export type SelectedNode = {
  rel: string;
  kind: "file" | "dir";
};

export type SelectedRoot = {
  name: string;
  kind: "file" | "dir";
  fileCount: number;
};

export type PlanNote = {
  name: string;
  reason: string;
  kind?: "file" | "dir" | "other";
};

export type MigratePlan = {
  sourceDir: string;
  targetDir: string;
  selected: SelectedNode[];
  selectedRoots: SelectedRoot[];
  excluded: PlanNote[];
  skipped: PlanNote[];
  fileCount: number;
  dirCount: number;
};

const HARD_EXCLUDED: ReadonlyMap<string, string> = new Map([
  ["trusted.json", "hard-excluded (project trust store; review manually)"],
  ["mcp.json", "hard-excluded (MCP configuration; review manually)"],
  ["mcp-state.json", "hard-excluded (MCP state; review manually)"],
  ["tools", "hard-excluded (local plugin tools; review manually)"],
  ["skills", "hard-excluded (local skills; review manually)"],
]);

const KNOWN_ROOTS = ["sessions", "memory", "privacy.json", "providers.json", "AGENTS.md"] as const;

const relJoin = (dirRel: string, name: string): string => (dirRel ? `${dirRel}/${name}` : name);

const pathForRel = (root: string, rel: string): string => join(root, ...rel.split("/"));

const compareRel = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function lstatIfExists(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw new MigrationError(`cannot inspect ${path}: ${errorMessage(error)}`);
  }
}

function assertNotSymlink(path: string, label: string): Stats | undefined {
  const st = lstatIfExists(path);
  if (st?.isSymbolicLink()) throw new MigrationError(`${label} must not be a symlink: ${path}`);
  return st;
}

function isInsideOrSame(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../")) return false;
  return !isAbsolute(rel);
}

function readRegularFileNoFollow(path: string, label: string): Buffer {
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | noFollow);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") throw new MigrationError(`${label} must not be a symlink: ${path}`);
    if (code === "ENOENT") throw new MigrationError(`${label} disappeared: ${path}`);
    throw new MigrationError(`cannot read ${label} ${path}: ${errorMessage(error)}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new MigrationError(`${label} must be a regular file: ${path}`);
    if (noFollow === 0 && lstatSync(path).isSymbolicLink()) {
      throw new MigrationError(`${label} must not be a symlink: ${path}`);
    }
    return readFileSync(fd);
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    throw new MigrationError(`cannot read ${label} ${path}: ${errorMessage(error)}`);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close failures on read-only descriptors
    }
  }
}

function scanSource(sourceDir: string): Map<string, SourceNode> {
  const nodes = new Map<string, SourceNode>();
  const visit = (absDir: string, relDir: string): void => {
    let names: string[];
    try {
      names = readdirSync(absDir);
    } catch (error) {
      throw new MigrationError(`cannot read source directory ${relDir || "."}: ${errorMessage(error)}`);
    }
    names.sort(compareRel);
    for (const name of names) {
      const rel = relJoin(relDir, name);
      const abs = join(absDir, name);
      const st = lstatIfExists(abs);
      if (!st) throw new MigrationError(`source entry disappeared during scan: ${rel}`);
      if (st.isSymbolicLink()) throw new MigrationError(`source entry must not be a symlink: ${rel}`);
      if (st.isDirectory()) {
        nodes.set(rel, { rel, kind: "dir" });
        visit(abs, rel);
      } else if (st.isFile()) {
        nodes.set(rel, { rel, kind: "file" });
      } else {
        nodes.set(rel, { rel, kind: "other" });
      }
    }
  };
  visit(sourceDir, "");
  return nodes;
}

function buildPlan(
  sourceDir: string,
  targetDir: string,
  nodes: Map<string, SourceNode>,
  includeProviders: boolean,
  includeAgentsMd: boolean,
): MigratePlan {
  const rootNodes = [...nodes.values()]
    .filter((node) => !node.rel.includes("/"))
    .sort((a, b) => compareRel(a.rel, b.rel));
  const selected: SelectedNode[] = [];
  const selectedRoots: SelectedRoot[] = [];
  const excluded: PlanNote[] = [];
  const skipped: PlanNote[] = [];

  const selectTree = (rootName: string, kind: "file" | "dir"): void => {
    const members =
      kind === "file"
        ? [nodes.get(rootName)!]
        : [...nodes.values()]
            .filter((node) => node.rel === rootName || node.rel.startsWith(`${rootName}/`))
            .sort((a, b) => {
              const depthA = a.rel.split("/").length;
              const depthB = b.rel.split("/").length;
              return depthA - depthB || compareRel(a.rel, b.rel);
            });
    for (const member of members) {
      if (member.kind === "other") {
        throw new MigrationError(`selected source entry is not a regular file or directory: ${member.rel}`);
      }
      selected.push({ rel: member.rel, kind: member.kind });
    }
    const fileCount = kind === "file" ? 1 : members.filter((member) => member.kind === "file").length;
    selectedRoots.push({ name: rootName, kind, fileCount });
  };

  for (const rootNode of rootNodes) {
    const name = rootNode.rel;
    const hardReason = HARD_EXCLUDED.get(name);
    if (hardReason !== undefined) {
      excluded.push({ name, reason: hardReason, kind: rootNode.kind });
      continue;
    }
    if (name === "sessions" || name === "memory") {
      if (rootNode.kind !== "dir") throw new MigrationError(`${name} must be a directory in source .mte`);
      selectTree(name, "dir");
      continue;
    }
    if (name === "privacy.json") {
      if (rootNode.kind !== "file") throw new MigrationError("privacy.json must be a regular file");
      selectTree(name, "file");
      continue;
    }
    if (name === "providers.json") {
      if (includeProviders) {
        if (rootNode.kind !== "file") throw new MigrationError("providers.json must be a regular file");
        selectTree(name, "file");
      } else {
        excluded.push({
          name,
          reason: "excluded (contains secrets; pass --include-providers to migrate)",
          kind: rootNode.kind,
        });
      }
      continue;
    }
    if (name === "AGENTS.md") {
      if (includeAgentsMd) {
        if (rootNode.kind !== "file") throw new MigrationError("AGENTS.md must be a regular file");
        selectTree(name, "file");
      } else {
        excluded.push({
          name,
          reason: "excluded (instructions; pass --include-agents-md to migrate)",
          kind: rootNode.kind,
        });
      }
      continue;
    }
    excluded.push({ name, reason: "excluded (not in allowlist; review manually)", kind: rootNode.kind });
  }

  const knownKinds: Record<(typeof KNOWN_ROOTS)[number], "file" | "dir"> = {
    sessions: "dir",
    memory: "dir",
    "privacy.json": "file",
    "providers.json": "file",
    "AGENTS.md": "file",
  };
  for (const known of KNOWN_ROOTS) {
    if (!nodes.has(known)) {
      skipped.push({ name: known, reason: "not present in source", kind: knownKinds[known] });
    }
  }

  return {
    sourceDir,
    targetDir,
    selected,
    selectedRoots,
    excluded,
    skipped,
    fileCount: selected.filter((node) => node.kind === "file").length,
    dirCount: selected.filter((node) => node.kind === "dir").length,
  };
}

const PRIVACY_TOP_KEYS = new Set([
  "version",
  "privacyMode",
  "restrictedPaths",
  "restrictedMcpServers",
  "standardMcpServers",
  "requireMcpClassification",
  "summary",
]);
const PRIVACY_SUMMARY_KEYS = new Set(["allowedFields", "deniedFields", "maxRows", "maxBytes", "maxFieldLength"]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function validatePrivacyBytes(bytes: Buffer): void {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new MigrationError(`privacy.json is not valid JSON: ${errorMessage(error)}`);
  }
  if (!isPlainObject(raw)) {
    throw new MigrationError("privacy.json schema error: root must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!PRIVACY_TOP_KEYS.has(key)) {
      throw new MigrationError(`privacy.json schema error: unknown field '${key}'`);
    }
  }
  if (raw.version !== undefined && raw.version !== 1) {
    throw new MigrationError("privacy.json schema error: version must be 1");
  }
  if (raw.privacyMode !== undefined && typeof raw.privacyMode !== "boolean") {
    throw new MigrationError("privacy.json schema error: privacyMode must be a boolean");
  }
  for (const key of ["restrictedPaths", "restrictedMcpServers", "standardMcpServers"] as const) {
    if (raw[key] !== undefined && !isStringArray(raw[key])) {
      throw new MigrationError(`privacy.json schema error: ${key} must be an array of strings`);
    }
  }
  if (raw.requireMcpClassification !== undefined && typeof raw.requireMcpClassification !== "boolean") {
    throw new MigrationError("privacy.json schema error: requireMcpClassification must be a boolean");
  }
  if (raw.summary !== undefined) {
    if (!isPlainObject(raw.summary)) {
      throw new MigrationError("privacy.json schema error: summary must be an object");
    }
    const summary = raw.summary;
    for (const key of Object.keys(summary)) {
      if (!PRIVACY_SUMMARY_KEYS.has(key)) {
        throw new MigrationError(`privacy.json schema error: unknown summary field '${key}'`);
      }
    }
    for (const key of ["allowedFields", "deniedFields"] as const) {
      if (summary[key] !== undefined && !isStringArray(summary[key])) {
        throw new MigrationError(`privacy.json schema error: summary.${key} must be an array of strings`);
      }
    }
    if (
      summary.maxRows !== undefined &&
      (typeof summary.maxRows !== "number" || !Number.isFinite(summary.maxRows) || summary.maxRows < 0)
    ) {
      throw new MigrationError("privacy.json schema error: summary.maxRows must be a non-negative number");
    }
    for (const key of ["maxBytes", "maxFieldLength"] as const) {
      if (
        summary[key] !== undefined &&
        (typeof summary[key] !== "number" || !Number.isFinite(summary[key]) || summary[key] <= 0)
      ) {
        throw new MigrationError(`privacy.json schema error: summary.${key} must be a positive number`);
      }
    }
  }
}

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function makePrivateDir(path: string, label: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      throw new MigrationError(`${label} already exists: ${path}`);
    }
    throw new MigrationError(`cannot create ${label} ${path}: ${errorMessage(error)}`);
  }
  if (POSIX) {
    try {
      chmodSync(path, 0o700);
    } catch (error) {
      throw new MigrationError(`cannot set private mode on ${label} ${path}: ${errorMessage(error)}`);
    }
  }
  const st = lstatIfExists(path);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new MigrationError(`${label} must be a real directory: ${path}`);
  }
}

type CopyRecord = { rel: string; sha256: string };
type CopyResult = { files: CopyRecord[]; dirs: string[] };

function copyPrivateTree(
  sourceRoot: string,
  nodes: readonly SelectedNode[],
  destRoot: string,
  label: string,
): CopyResult {
  const files: CopyRecord[] = [];
  const dirs: string[] = [];
  const sorted = [...nodes].sort((a, b) => {
    const depthA = a.rel.split("/").length;
    const depthB = b.rel.split("/").length;
    return depthA - depthB || compareRel(a.rel, b.rel);
  });

  for (const node of sorted) {
    const sourcePath = pathForRel(sourceRoot, node.rel);
    const destPath = pathForRel(destRoot, node.rel);
    const sourceSt = lstatIfExists(sourcePath);
    if (!sourceSt) throw new MigrationError(`${label}: source entry disappeared: ${node.rel}`);
    if (sourceSt.isSymbolicLink()) throw new MigrationError(`${label}: symlink encountered: ${node.rel}`);
    if (node.kind === "dir") {
      if (!sourceSt.isDirectory()) throw new MigrationError(`${label}: expected directory: ${node.rel}`);
      makePrivateDir(destPath, `${label} directory`);
      dirs.push(node.rel);
      continue;
    }
    if (!sourceSt.isFile()) throw new MigrationError(`${label}: expected regular file: ${node.rel}`);
    const bytes = readRegularFileNoFollow(sourcePath, `${label} source file ${node.rel}`);
    const sourceHash = sha256Hex(bytes);
    try {
      writeFileSync(destPath, bytes, { mode: 0o600, flag: "wx" });
    } catch (error) {
      throw new MigrationError(`cannot write ${label} file ${node.rel}: ${errorMessage(error)}`);
    }
    if (POSIX) {
      try {
        chmodSync(destPath, 0o600);
      } catch (error) {
        throw new MigrationError(`cannot set private mode on ${label} file ${node.rel}: ${errorMessage(error)}`);
      }
    }
    const copiedBytes = readRegularFileNoFollow(destPath, `${label} copied file ${node.rel}`);
    const copiedHash = sha256Hex(copiedBytes);
    if (copiedHash !== sourceHash) {
      throw new MigrationError(`SHA-256 mismatch for ${node.rel}: source ${sourceHash} != copied ${copiedHash}`);
    }
    const sourceAfterHash = sha256Hex(readRegularFileNoFollow(sourcePath, `${label} source file ${node.rel}`));
    if (sourceAfterHash !== copiedHash) {
      throw new MigrationError(
        `SHA-256 mismatch for ${node.rel}: source changed during copy (${sourceAfterHash} != ${copiedHash})`,
      );
    }
    files.push({ rel: node.rel, sha256: sourceHash });
  }

  return { files, dirs };
}

function walkRealTree(root: string, label: string): SelectedNode[] {
  const entries: SelectedNode[] = [];
  const visit = (absDir: string, relDir: string): void => {
    let names: string[];
    try {
      names = readdirSync(absDir);
    } catch (error) {
      throw new MigrationError(`cannot read ${label} directory ${relDir || "."}: ${errorMessage(error)}`);
    }
    names.sort(compareRel);
    for (const name of names) {
      const rel = relJoin(relDir, name);
      const abs = join(absDir, name);
      const st = lstatIfExists(abs);
      if (!st) throw new MigrationError(`${label} entry disappeared: ${rel}`);
      if (st.isSymbolicLink()) throw new MigrationError(`${label} must not contain a symlink: ${rel}`);
      if (st.isDirectory()) {
        entries.push({ rel, kind: "dir" });
        visit(abs, rel);
      } else if (st.isFile()) {
        entries.push({ rel, kind: "file" });
      } else {
        throw new MigrationError(`${label} must contain only regular files and directories: ${rel}`);
      }
    }
  };
  visit(root, "");
  return entries;
}

function enforcePrivateModes(root: string, label: string): void {
  const rootSt = lstatIfExists(root);
  if (!rootSt) throw new MigrationError(`${label} disappeared: ${root}`);
  if (rootSt.isSymbolicLink()) throw new MigrationError(`${label} must not be a symlink: ${root}`);
  if (!rootSt.isDirectory()) throw new MigrationError(`${label} must be a directory: ${root}`);
  const entries = walkRealTree(root, label);
  if (POSIX) {
    try {
      chmodSync(root, 0o700);
    } catch (error) {
      throw new MigrationError(`cannot set private mode on ${label}: ${errorMessage(error)}`);
    }
    const rootMode = lstatSync(root).mode & 0o777;
    if (rootMode !== 0o700) {
      throw new MigrationError(`${label} directory mode must be 0700 (got ${rootMode.toString(8)})`);
    }
    for (const entry of entries) {
      const abs = pathForRel(root, entry.rel);
      const want = entry.kind === "dir" ? 0o700 : 0o600;
      try {
        chmodSync(abs, want);
      } catch (error) {
        throw new MigrationError(`cannot set private mode on ${label} ${entry.rel}: ${errorMessage(error)}`);
      }
      const actual = lstatSync(abs).mode & 0o777;
      if (actual !== want) {
        throw new MigrationError(`${label} ${entry.rel} mode must be ${want.toString(8)} (got ${actual.toString(8)})`);
      }
    }
  }
}

function defaultBackupPath(home: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  for (let index = 0; index < 1000; index++) {
    const suffix = index === 0 ? stamp : `${stamp}-${index}`;
    const candidate = join(home, `.mte-backup-${suffix}`);
    const st = lstatIfExists(candidate);
    if (!st) return candidate;
    if (st.isSymbolicLink()) throw new MigrationError(`backup target must not be a symlink: ${candidate}`);
  }
  throw new MigrationError("cannot allocate a unique timestamped backup directory");
}

function nearestExistingPath(path: string): string {
  let current = path;
  for (;;) {
    if (lstatIfExists(current)) return current;
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

function backupAncestorSymlink(backupPath: string, homeDir: string): string | undefined {
  let current = dirname(backupPath);
  for (;;) {
    const st = lstatIfExists(current);
    if (st?.isSymbolicLink()) {
      // Allow system path symlinks that are ancestors of home itself (for example /var -> /private/var on macOS),
      // but reject any symlinked component introduced below/relative to the backup target.
      if (!isInsideOrSame(current, homeDir)) return current;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

function validateBackupTarget(backupPath: string, sourceDir: string, targetDir: string): void {
  const st = assertNotSymlink(backupPath, "backup target");
  if (st) {
    throw new MigrationError(`backup target already exists; refusing to overwrite: ${backupPath}`);
  }
  if (isInsideOrSame(sourceDir, backupPath)) {
    throw new MigrationError(`backup target must not be inside source .mte: ${backupPath}`);
  }
  if (isInsideOrSame(targetDir, backupPath)) {
    throw new MigrationError(`backup target must not be inside target .xlr: ${backupPath}`);
  }
  const homeDir = dirname(targetDir);
  const symlinkAncestor = backupAncestorSymlink(backupPath, homeDir);
  if (symlinkAncestor) {
    throw new MigrationError(`backup target ancestor must not be a symlink: ${symlinkAncestor}`);
  }
  const parent = dirname(backupPath);
  let parentSt: Stats;
  try {
    parentSt = statSync(parent);
  } catch (error) {
    throw new MigrationError(`backup parent directory is not available: ${parent}: ${errorMessage(error)}`);
  }
  if (!parentSt.isDirectory()) {
    throw new MigrationError(`backup parent is not a directory: ${parent}`);
  }

  // Resolve the nearest existing ancestor through realpath so a symlink/alias cannot smuggle the backup
  // path into the read-only source tree or the publish target.
  const existingAncestor = nearestExistingPath(backupPath);
  let canonicalAncestor: string;
  let canonicalSource: string;
  let canonicalHome: string;
  try {
    canonicalAncestor = realpathSync(existingAncestor);
    canonicalSource = realpathSync(sourceDir);
    canonicalHome = realpathSync(homeDir);
  } catch (error) {
    throw new MigrationError(`cannot resolve backup target safely: ${errorMessage(error)}`);
  }
  const suffix = relative(existingAncestor, backupPath);
  const resolvedBackup = suffix ? join(canonicalAncestor, suffix) : canonicalAncestor;
  if (isInsideOrSame(canonicalSource, resolvedBackup)) {
    throw new MigrationError(`backup target resolves inside source .mte: ${backupPath}`);
  }
  const canonicalTarget = join(canonicalHome, basename(targetDir));
  if (isInsideOrSame(canonicalTarget, resolvedBackup)) {
    throw new MigrationError(`backup target resolves inside target .xlr: ${backupPath}`);
  }
}

function createStagingDir(targetDir: string): string {
  const parent = dirname(targetDir);
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = join(parent, `.xlr.staging-${process.pid}-${randomBytes(6).toString("hex")}`);
    const existing = lstatIfExists(candidate);
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw new MigrationError(`staging path must not be a symlink: ${candidate}`);
      }
      continue;
    }
    try {
      mkdirSync(candidate, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") continue;
      throw new MigrationError(`cannot create staging directory: ${errorMessage(error)}`);
    }
    if (POSIX) {
      try {
        chmodSync(candidate, 0o700);
      } catch (error) {
        try {
          rmSync(candidate, { recursive: true, force: true });
        } catch {
          // best-effort cleanup
        }
        throw new MigrationError(`cannot set private mode on staging directory: ${errorMessage(error)}`);
      }
    }
    const st = lstatIfExists(candidate);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      throw new MigrationError(`staging path must be a real directory: ${candidate}`);
    }
    return candidate;
  }
  throw new MigrationError("cannot allocate a unique staging directory");
}

function createBackupDir(backupPath: string): string {
  const st = assertNotSymlink(backupPath, "backup target");
  if (st) throw new MigrationError(`backup target already exists; refusing to overwrite: ${backupPath}`);
  makePrivateDir(backupPath, "backup directory");
  return backupPath;
}

function publishStaging(stagingDir: string, targetDir: string): void {
  const targetSt = assertNotSymlink(targetDir, "target .xlr");
  if (targetSt) throw new MigrationError(`target .xlr already exists; refusing to overwrite: ${targetDir}`);

  // Atomically claim the destination path with mkdir on every platform. mkdir fails atomically with
  // EEXIST whether the racing path is a directory, regular file or symlink, so we never overwrite it.
  try {
    mkdirSync(targetDir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
      const again = lstatIfExists(targetDir);
      if (again?.isSymbolicLink()) {
        throw new MigrationError(`target .xlr must not be a symlink: ${targetDir}`);
      }
      throw new MigrationError(`target .xlr already exists; refusing to overwrite: ${targetDir}`);
    }
    throw new MigrationError(`cannot publish target .xlr: ${errorMessage(error)}`);
  }

  const moved: string[] = [];
  try {
    if (POSIX) {
      try {
        chmodSync(targetDir, 0o700);
      } catch (error) {
        throw new MigrationError(`cannot set private mode on target .xlr: ${errorMessage(error)}`);
      }
    }
    const claimSt = lstatIfExists(targetDir);
    if (!claimSt || claimSt.isSymbolicLink() || !claimSt.isDirectory()) {
      throw new MigrationError(`target .xlr claim is not a real directory: ${targetDir}`);
    }
    let entries: string[];
    try {
      entries = readdirSync(stagingDir);
    } catch (error) {
      throw new MigrationError(`cannot read staging directory: ${errorMessage(error)}`);
    }
    entries.sort(compareRel);
    for (const entry of entries) {
      const from = join(stagingDir, entry);
      const to = join(targetDir, entry);
      const fromSt = lstatIfExists(from);
      if (!fromSt) throw new MigrationError(`staging entry disappeared: ${entry}`);
      if (fromSt.isSymbolicLink()) throw new MigrationError(`staging entry must not be a symlink: ${entry}`);
      const existingTo = lstatIfExists(to);
      if (existingTo) {
        throw new MigrationError(`target .xlr changed during publish: ${entry} already exists`);
      }
      renameSync(from, to);
      moved.push(entry);
    }
    rmdirSync(stagingDir);
  } catch (error) {
    // Roll back only entries this run moved into our freshly claimed target, then remove the empty claim.
    for (const entry of moved) {
      try {
        rmSync(join(targetDir, entry), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // best-effort rollback
      }
    }
    try {
      rmdirSync(targetDir);
    } catch {
      // A non-empty claim means someone else wrote into it; never remove their data.
    }
    if (error instanceof MigrationError) throw error;
    throw new MigrationError(`cannot publish target .xlr: ${errorMessage(error)}`);
  }
}

function displayName(name: string, kind: "file" | "dir" | "other"): string {
  return kind === "dir" ? `${name}/` : name;
}

function buildReportLines(
  plan: MigratePlan,
  args: MigrateArgs,
  backupPath: string,
  applied: boolean,
  backupPathUsed?: string,
): string[] {
  const lines: string[] = [];
  lines.push("migrate mte -> xlr");
  lines.push(`mode: ${args.apply ? "apply" : "dry-run"}`);
  lines.push(`source: ${plan.sourceDir}`);
  lines.push(`target: ${plan.targetDir}`);
  lines.push(
    `selected: ${plan.selectedRoots.length} root(s), ${plan.fileCount} file(s), ${plan.dirCount} directory(ies)`,
  );
  if (plan.selectedRoots.length === 0) {
    lines.push("  selected: (none)");
  }
  for (const root of plan.selectedRoots) {
    const suffix =
      root.name === "providers.json"
        ? " (secrets; values redacted)"
        : root.name === "AGENTS.md"
          ? " (instructions)"
          : "";
    if (root.kind === "dir") {
      lines.push(`  selected: ${root.name}/ (directory, ${root.fileCount} file(s))${suffix}`);
    } else {
      lines.push(`  selected: ${root.name} (file)${suffix}`);
    }
  }
  lines.push(`excluded: ${plan.excluded.length} item(s)`);
  for (const item of plan.excluded) {
    lines.push(`  excluded: ${displayName(item.name, item.kind ?? "file")}: ${item.reason}`);
  }
  lines.push(`skipped: ${plan.skipped.length} item(s)`);
  for (const item of plan.skipped) {
    lines.push(`  skipped: ${displayName(item.name, item.kind ?? "file")}: ${item.reason}`);
  }
  if (!applied) {
    lines.push(`backup: ${backupPath} (not created in dry-run)`);
    lines.push("summary: dry-run only; nothing was written (pass --apply to migrate)");
  } else {
    lines.push(`backup: ${backupPathUsed ?? backupPath} (private; dirs 0700 / files 0600 on POSIX)`);
    lines.push(`published: ${plan.targetDir}`);
    lines.push(`verified: ${plan.fileCount} file(s) by SHA-256`);
    lines.push(
      `summary: migrated ${plan.fileCount} file(s) across ${plan.selectedRoots.length} root(s); source .mte left untouched`,
    );
  }
  return lines;
}

export function runMigration(args: MigrateArgs): string[] {
  const sourceDir = join(args.home, ".mte");
  const targetDir = join(args.home, ".xlr");

  const sourceSt = assertNotSymlink(sourceDir, "source .mte");
  if (!sourceSt) throw new MigrationError(`source .mte not found: ${sourceDir}`);
  if (!sourceSt.isDirectory()) throw new MigrationError(`source .mte must be a directory: ${sourceDir}`);

  const targetSt = assertNotSymlink(targetDir, "target .xlr");
  if (targetSt) throw new MigrationError(`target .xlr already exists; refusing to overwrite: ${targetDir}`);

  const backupPath = args.backupDir ? resolve(args.backupDir) : defaultBackupPath(args.home);
  validateBackupTarget(backupPath, sourceDir, targetDir);

  const nodes = scanSource(sourceDir);
  const plan = buildPlan(sourceDir, targetDir, nodes, args.includeProviders, args.includeAgentsMd);

  const privacySelected = plan.selected.some((node) => node.rel === "privacy.json" && node.kind === "file");
  if (privacySelected) {
    const privacyBytes = readRegularFileNoFollow(join(sourceDir, "privacy.json"), "source privacy.json");
    validatePrivacyBytes(privacyBytes);
  }

  if (!args.apply) {
    return buildReportLines(plan, args, backupPath, false);
  }

  let stagingDir: string | undefined;
  let createdBackupDir: string | undefined;
  let published = false;
  try {
    stagingDir = createStagingDir(targetDir);
    const staged = copyPrivateTree(sourceDir, plan.selected, stagingDir, "staging");
    if (staged.files.length !== plan.fileCount) {
      throw new MigrationError(
        `staging file count mismatch: expected ${plan.fileCount}, copied ${staged.files.length}`,
      );
    }
    enforcePrivateModes(stagingDir, "staging");
    if (privacySelected) {
      const stagedPrivacy = readRegularFileNoFollow(pathForRel(stagingDir, "privacy.json"), "staged privacy.json");
      validatePrivacyBytes(stagedPrivacy);
    }

    // Re-check target before creating the backup so an existing/racing target fails without extra writes.
    const targetBeforeBackup = assertNotSymlink(targetDir, "target .xlr");
    if (targetBeforeBackup) {
      throw new MigrationError(`target .xlr already exists; refusing to overwrite: ${targetDir}`);
    }

    createdBackupDir = createBackupDir(backupPath);
    const backupCopied = copyPrivateTree(stagingDir, plan.selected, createdBackupDir, "backup");
    if (backupCopied.files.length !== plan.fileCount) {
      throw new MigrationError(
        `backup file count mismatch: expected ${plan.fileCount}, copied ${backupCopied.files.length}`,
      );
    }
    enforcePrivateModes(createdBackupDir, "backup");

    publishStaging(stagingDir, targetDir);
    published = true;
    stagingDir = undefined;

    return buildReportLines(plan, args, backupPath, true, createdBackupDir);
  } catch (error) {
    if (stagingDir && !published) {
      try {
        rmSync(stagingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // best-effort cleanup of our staging directory
      }
    }
    if (createdBackupDir) {
      try {
        rmSync(createdBackupDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // best-effort cleanup of our incomplete backup directory
      }
    }
    if (error instanceof MigrationError) throw error;
    throw new MigrationError(errorMessage(error));
  }
}

if (import.meta.main) {
  const parsed = parseMigrateArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`migrate: invalid arguments: ${parsed.error}`);
    process.exit(2);
  }
  if (parsed.args.help) {
    console.log(USAGE);
    process.exit(0);
  }
  try {
    const lines = runMigration(parsed.args);
    for (const line of lines) console.log(line);
    process.exit(0);
  } catch (error) {
    console.error(`migrate: ${errorMessage(error)}`);
    process.exit(1);
  }
}
