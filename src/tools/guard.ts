// Leaf module (imports no tool): the Tool type, the path guard (resolveIn / realTargetIn / replaceFile), arg checks, output clip
// (clip / cutAt) and childEnv, the env every spawned tool process gets. See docs/architecture.md §3.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { access, chmod, constants, lstat, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PrivacyController } from "../privacy.ts";
import type { TaskBridge } from "../tasks.ts";

export type ToolCtx = {
  cwd: string;
  signal: AbortSignal;
  env?: Record<string, string | undefined>; // variables a tool may use (e.g. the search key); never process.env
  protectedPaths?: string[]; // real paths no tool may read or write (the xlr config)
  allowedReadDirs?: string[]; // real directories outside cwd that read() may read (the session's .live/)
  allowedWritePaths?: string[]; // exact real file paths outside cwd that edit()/write() may modify (the live transcript.json)
  privacy?: PrivacyController; // privacy engine; absent in normal sessions
  tasks?: TaskBridge; // step 6a: the live task list bridge (task tool)
  onSkillsChanged?: (change?: { action: "save" | "delete"; scope: "project" | "global" }) => void | Promise<void>; // step 6b: called after skill save/delete so the live registry refreshes
  allowProjectSkills?: boolean; // trusted project skills allowed for skill list/read
  runSubagent?: (args: any, ctx: ToolCtx) => Promise<string>; // step 6d: synchronous subagent runner owned by the session
};

// Extra places a path tool may touch outside cwd. Reads name whole directories; writes name exact files only.
export type PathAccessOpts = {
  allowedDirs?: readonly string[];
  allowedPaths?: readonly string[];
};

export type StructuredToolBlock =
  | { type: "text"; text: string }
  | { type: "resource"; uri?: string; text?: string; mimeType?: string }
  | { type: "image"; mimeType: string; omitted: true }
  | { type: "other"; data: unknown };

export type StructuredToolResult = {
  text: string;
  structured?: unknown;
  blocks?: StructuredToolBlock[];
};

export type ToolOutput = string | StructuredToolResult;

const safeToolJson = (v: unknown): string => {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
};

export function isStructuredToolResult(v: unknown): v is StructuredToolResult {
  return typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as { text?: unknown }).text === "string";
}

// The model-facing form of a tool result: plain strings pass through; structured results keep the
// human-readable text and append the structured payload in a clearly delimited block.
export function formatToolOutputForModel(out: ToolOutput): string {
  if (typeof out === "string") return out;
  if (out.structured !== undefined) {
    const json = safeToolJson(out.structured);
    return out.text.trim() ? `${out.text}\n\n[structured]\n${json}` : json;
  }
  return out.text;
}

export const POLICY_CAPABILITIES = [
  "offline_analysis",
  "workspace_write",
  "network",
  "third_party_app",
  "device_read",
  "physical_effect",
] as const;
export type PolicyCapability = (typeof POLICY_CAPABILITIES)[number];

export const ISOLATION_LEVELS = ["env_only", "fs_sandbox", "net_sandbox", "device_sandbox", "com_confined"] as const;
export type IsolationLevel = (typeof ISOLATION_LEVELS)[number];

export type ToolPolicyDynamicResolution = {
  capabilities?: readonly PolicyCapability[];
  requireIsolation?: readonly IsolationLevel[];
  sensitiveData?: boolean;
  operation?: string;
  target?: string;
  alwaysable?: boolean;
};

export type ToolPolicyMeta = {
  capabilities?: readonly PolicyCapability[];
  requireIsolation?: readonly IsolationLevel[];
  sensitiveData?: boolean;
  serverName?: string;
  remoteName?: string;
  resolveDynamic?: (args: any) => ToolPolicyDynamicResolution | undefined;
};

export type Tool<TOut extends ToolOutput = ToolOutput> = {
  name: string;
  description: string;
  parameters: object; // JSON Schema
  dangerous?: boolean | ((args: any) => boolean); // needs approve() before it runs; a function decides per call (e.g. subagent profile)
  requiresApproval?: boolean | ((args: any) => boolean); // optional override of the approval rule (default derived from dangerous)
  readOnlyAllowed?: boolean | ((args: any) => boolean); // optional explicit /plan gate override (false = blocked in /plan)
  alwaysable?: boolean; // false: every call is asked; "always" is neither offered nor remembered (a link can hide where a write lands)
  fingerprint?: string; // capability fingerprint; a change revokes a session-wide "always" approval even when the name is unchanged
  denyReason?: string | ((args: any) => string | undefined); // hard policy denial checked before /plan, approve(), "always" and bypass
  policy?: ToolPolicyMeta; // structured capability/isolation metadata consumed by the shared policy evaluator
  run(args: any, ctx: ToolCtx): Promise<TOut>;
};

// Reject special device and IPC nodes (character/block devices, and optionally FIFOs/sockets) before reading or writing.
// Non-existent paths (ENOENT) are allowed so `write` can create new regular files.
export async function assertNotDeviceNode(
  realPath: string,
  displayPath: string,
  opts: { includeIpc?: boolean } = {},
): Promise<void> {
  const includeIpc = opts.includeIpc !== false;
  const isBlocked = (st: {
    isCharacterDevice(): boolean;
    isBlockDevice(): boolean;
    isFIFO(): boolean;
    isSocket(): boolean;
  }): boolean => st.isCharacterDevice() || st.isBlockDevice() || (includeIpc && (st.isFIFO() || st.isSocket()));
  try {
    const lst = await lstat(realPath);
    if (isBlocked(lst)) {
      throw new Error(`blocked by policy: cannot access special device or IPC node (${displayPath})`);
    }
    if (lst.isSymbolicLink()) {
      const st = await stat(realPath);
      if (isBlocked(st)) {
        throw new Error(`blocked by policy: cannot access special device or IPC node (${displayPath})`);
      }
    }
  } catch (e: any) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return;
    throw e;
  }
}

// Whether a call is hard-denied by policy. A string denies every call; a function decides per call and fails closed on throw.
export function getToolDenyReason(tool: Pick<Tool, "denyReason">, args: any): string | undefined {
  const d = tool.denyReason;
  if (d === undefined) return undefined;
  if (typeof d === "string") return d.trim() !== "" ? d : undefined;
  if (typeof d === "function") {
    try {
      const reason = d(args);
      return typeof reason === "string" && reason.trim() !== "" ? reason : undefined;
    } catch {
      return "policy denial check failed";
    }
  }
  return "invalid policy denial configuration";
}

// Whether a call needs approval / is blocked by /plan mode. Conditional dangerous functions decide from the call arguments.
export function isToolDangerous(tool: Pick<Tool, "dangerous">, args: any): boolean {
  const d = tool.dangerous;
  if (typeof d === "function") {
    try {
      return Boolean(d(args));
    } catch {
      return true; // fail closed: a broken predicate must not let a dangerous call run unchecked
    }
  }
  return Boolean(d);
}

// Every child process gets its env from here. Bun.spawn's default env is a startup snapshot that ignores
// `delete process.env.X`, and index.ts deletes the API key there; a copy of the live env keeps it out of children.
// `TAVILY_API_KEY` is also removed by name: index.ts deletes it before tools run, but a tool imported by a test or a
// future caller must not hand it to a child either. Project `.env` loading is deliberately left alone here; shell.ts
// disables it only when the xlr config itself lives inside cwd (see below).
export const childEnv = () => {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.TAVILY_API_KEY;
  delete env.OPENAI_API_KEY;
  // Provider extras can carry a gateway key or a body secret; like TAVILY_API_KEY they must never reach a shell child.
  delete env.EXTRA_HEADERS;
  delete env.EXTRA_BODY;
  // Shell startup hooks/options must not inject arbitrary commands into non-interactive bash -c runs.
  delete env.BASH_ENV;
  delete env.ENV;
  delete env.SHELLOPTS;
  delete env.BASHOPTS;
  for (const k of Object.keys(env)) {
    if (k.startsWith("BASH_FUNC_")) delete env[k];
  }
  return env;
};

// Prepend flags that neutralize executable repository config (fsmonitor/hooks) for git invocations in untrusted repos.
export const safeGitArgs = (args: readonly string[]): string[] => [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  ...args,
];

// The one spawn: nothing in this repo starts a child process without the live env (a caller's own variables are added on top).
export function spawnTool<
  const In extends Bun.SpawnOptions.Writable = "ignore",
  const Out extends Bun.SpawnOptions.Readable = "pipe",
  const Err extends Bun.SpawnOptions.Readable = "inherit",
>(cmd: string[], opts: Bun.SpawnOptions.SpawnOptions<In, Out, Err>) {
  return Bun.spawn<In, Out, Err>(cmd, { ...opts, env: { ...childEnv(), ...opts.env } });
}

// Spawn a child with an exact caller-constructed minimal environment (e.g. allowlisted MCP/shim env)
// while keeping all Bun.spawn calls centralized in guard.ts.
export function spawnExactEnv<
  const In extends Bun.SpawnOptions.Writable = "ignore",
  const Out extends Bun.SpawnOptions.Readable = "pipe",
  const Err extends Bun.SpawnOptions.Readable = "inherit",
>(cmd: string[], opts: Bun.SpawnOptions.SpawnOptions<In, Out, Err> & { env: Record<string, string | undefined> }) {
  return Bun.spawn<In, Out, Err>(cmd, opts);
}

// Case-insensitive on non-Linux filesystems (macOS/Windows) so `.ENV` matches Bun's env-file loader.
export const isEnvBasename = (p: string): boolean => {
  const b = process.platform === "linux" ? basename(p) : basename(p).toLowerCase();
  return b === ".env" || b.startsWith(".env.");
};

export const stripBunEnvFileFlags = (opts: string | undefined): string => {
  if (!opts) return "--no-env-file";
  const kept: string[] = [];
  const tokens = opts.split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "--env-file") {
      i++;
      continue;
    }
    if (t.startsWith("--env-file=")) continue;
    if (t === "--no-env-file") continue;
    kept.push(t);
  }
  kept.push("--no-env-file");
  return kept.join(" ");
};

// Check whether any protected `.env*` file (or symlink resolving to a protected path) exists inside or above `cwd`.
export const hasProtectedEnvFileAbove = (cwd: string, protectedPaths?: readonly string[]): boolean => {
  if (!protectedPaths?.length) return false;
  const root = (() => {
    try {
      return realpathSync.native(cwd);
    } catch {
      return resolve(cwd);
    }
  })();
  for (const p of protectedPaths) {
    const canonicalP = (() => {
      try {
        return realpathSync.native(p);
      } catch {
        return resolve(p);
      }
    })();
    if (isInside(root, canonicalP) && (isEnvBasename(p) || isEnvBasename(canonicalP))) return true;
  }
  for (let dir = root, up = ""; dir !== up; up = dir, dir = dirname(dir)) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    const hit = names.some((n) => {
      if (!isEnvBasename(n)) return false;
      try {
        return isProtectedReal(realpathSync.native(join(dir, n)), protectedPaths);
      } catch {
        return false;
      }
    });
    if (hit) return true;
  }
  return false;
};

// Clear inherited GIT_* overrides so a parent hook, worktree env, or hostile GIT_DIR cannot redirect git commands.
export const gitEnv = (): Record<string, string | undefined> => ({
  LC_ALL: "C",
  GIT_DISCOVERY_ACROSS_FILESYSTEM: "1",
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_CONFIG: undefined,
  GIT_CONFIG_PARAMETERS: undefined,
  GIT_CONFIG_COUNT: undefined,
});

// Ensure a private (0o700 on POSIX) directory exists, tightening any newly created `.live` parent too.
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(dir, 0o700).catch(() => {});
    const parent = dirname(dir);
    if (parent.endsWith(".live")) await chmod(parent, 0o700).catch(() => {});
  }
}

// Atomic private (0o600 on POSIX) file write for xlr-owned state/artifacts (transcript, tasks, subagent logs, archives, outputs).
export async function writePrivateFile(path: string, data: string): Promise<void> {
  const dir = dirname(path);
  await ensurePrivateDir(dir);
  const tmp = join(dir, `.xlr-${process.pid}-${crypto.randomUUID().slice(0, 8)}.tmp`);
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

// Model-supplied arguments are untrusted: `content: 123` must not become a silent overwrite.
export const str = (args: any, key: string): string => {
  const v = args?.[key];
  if (typeof v !== "string") throw new Error(`argument "${key}" is required and must be a string`);
  return v;
};

// Optional positive integer (1-based lines, caps): 0, -1, 1.5 and "2" are all rejected.
export const int = (args: any, key: string, def: number): number => {
  const v = args?.[key];
  if (v == null) return def; // models send null for an optional they mean to omit
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1)
    throw new Error(`argument "${key}" must be a positive integer`);
  return v;
};

// Per path segment, so "..foo" is fine but ".." and "../x" are not.
export const isInside = (base: string, target: string) => {
  const rel = relative(base, target);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};

// Where a write to `abs` really lands: the real path of the nearest existing ancestor (symlinks and junctions followed),
// plus the segments below it that do not exist yet (write targets may not exist).
// A dangling link counts as existing (lstat) and is refused, since writing would follow it.
export const realTarget = (abs: string): string => {
  for (let q = abs; ; q = dirname(q)) {
    try {
      return join(realpathSync.native(q), relative(q, abs));
    } catch {
      try {
        lstatSync(q);
      } catch {
        if (dirname(q) !== q) continue;
        throw new Error(`cannot resolve ${abs}`);
      }
      throw new Error(`${abs}: unresolvable link (outside working directory?)`);
    }
  }
};

// The safety check of every path tool, and the real target it judged. The write approval shows THIS path, so what the user
// reads is what was checked: `innocent/x` where `innocent` is a link to `.git/hooks` is shown (and checked) as `.git/hooks/x`.
// Also refuses a protected path (the xlr config, through a link or not), so every tool that reads or writes a file judges both
// in this one call and then uses the path it returned.
export const canonicalPath = (p: string): string => {
  const abs = resolve(p);
  for (let q = abs; ; q = dirname(q)) {
    try {
      return join(realpathSync.native(q), relative(q, abs));
    } catch {
      try {
        lstatSync(q);
        return abs;
      } catch {
        if (dirname(q) !== q) continue;
        return abs;
      }
    }
  }
};

const isSymlinkPath = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

// Guard a session `.live/` directory (and optional direct subdirectory like `outputs`/`archives`/`subagents`) against
// symlinks swapped in at either path. Returns the resolved real path.
export function assertSafeLiveDir(liveDir: string, sub?: string): string {
  const absLive = resolve(liveDir);
  if (isSymlinkPath(absLive)) throw new Error("live directory must not be a symlink");
  const stLive = (() => {
    try {
      return lstatSync(absLive);
    } catch {
      return undefined;
    }
  })();
  if (stLive && !stLive.isDirectory()) throw new Error("live directory is not a directory");
  const realLive = realTarget(absLive);
  if (!sub) return realLive;
  const absSub = resolve(absLive, sub);
  if (isSymlinkPath(absSub)) throw new Error(`live subdirectory "${sub}" must not be a symlink`);
  const stSub = (() => {
    try {
      return lstatSync(absSub);
    } catch {
      return undefined;
    }
  })();
  if (stSub && !stSub.isDirectory()) throw new Error(`live subdirectory "${sub}" is not a directory`);
  const realSub = realTarget(absSub);
  if (!isInside(realLive, realSub)) throw new Error(`live subdirectory "${sub}" escapes the live directory`);
  return realSub;
}

export function realTargetIn(
  cwd: string,
  p: string,
  protectedPaths?: readonly string[],
  opts?: PathAccessOpts,
): string {
  const abs = resolve(cwd, p);
  let real: string | undefined;
  const realCwd = (() => {
    try {
      return realpathSync.native(cwd);
    } catch {
      return resolve(cwd);
    }
  })();
  if (isInside(cwd, abs) || isInside(realCwd, abs)) {
    const target = realTarget(abs); // the real path is only looked up for a lexically inside path
    if (isInside(realCwd, target)) real = target;
  }
  if (real === undefined && opts?.allowedDirs?.length) {
    // A read-only pane outside cwd (the session's .live/): reject a symlinked allowed dir, and require the real target
    // to stay inside that directory so a link planted in it cannot reach the rest of the disk.
    const dir = opts.allowedDirs.find((d) => {
      const absDir = resolve(d);
      if (isSymlinkPath(absDir)) return false;
      return isInside(absDir, abs) || isInside(canonicalPath(absDir), abs);
    });
    if (dir !== undefined) {
      const target = realTarget(abs);
      if (isInside(canonicalPath(dir), target)) real = target;
    }
  }
  if (real === undefined && opts?.allowedPaths?.length) {
    // Exact files only (the live transcript.json): reject a symlinked parent dir, match lexically or by real path, and
    // require the judged target to be that exact file. A symlink swapped in AT the file resolves elsewhere and is refused.
    const allowed = opts.allowedPaths.find((a) => {
      const absAllowed = resolve(a);
      if (isSymlinkPath(dirname(absAllowed))) return false;
      return foldPath(abs) === foldPath(absAllowed) || foldPath(abs) === foldPath(exactRealPath(absAllowed));
    });
    if (allowed !== undefined) {
      const target = realTarget(abs);
      if (foldPath(target) === foldPath(exactRealPath(allowed))) real = target;
    }
  }
  if (real === undefined) throw new Error(`path is outside the working directory: ${p}`);
  if (isProtectedReal(real, protectedPaths)) throw new Error(`path is protected (xlr config): ${p}`);
  return real;
}

// Paths are compared after resolving links. macOS and Windows filesystems fold case (macOS also normalizes Unicode);
// Linux does not. The same fold is used by search.ts to reject link-crossed hits.
export const foldPath = (p: string) => (process.platform === "linux" ? p : p.normalize("NFC").toLowerCase());

// The exact file an allowed path names: every ancestor is resolved, the final component is judged literally. This is what
// makes an allowed write target immune to a symlink swapped in at the file itself (realTarget would follow it elsewhere).
export const exactRealPath = (p: string) => join(canonicalPath(dirname(resolve(p))), basename(resolve(p)));

// Whether a REAL path (already through realpath) names one of the protected files. Ancestor resolution handles
// non-existent protected files under symlinked parents (e.g. /tmp -> /private/tmp, /var/run -> /run).
export const isProtectedReal = (real: string, protectedPaths?: readonly string[]) => {
  if (!protectedPaths?.length) return false;
  const p = foldPath(canonicalPath(real));
  return protectedPaths.some((q) => foldPath(canonicalPath(q)) === p);
};

// The config file must be unreadable and unwritable through every tool, even behind a symlink: realTargetIn judges the real
// target (and refuses one outside the working directory) and then checks it against the protected list.
export function resolveIn(cwd: string, p: string, protectedPaths?: readonly string[], opts?: PathAccessOpts): string {
  realTargetIn(cwd, p, protectedPaths, opts);
  return resolve(cwd, p);
}

// The one way a tool writes a file: `real` is a realTargetIn result (links already followed and judged), never a lexical path.
// The data goes to a temp file next to it, then a rename puts it in place, so a failed write (disk full, killed process) leaves
// the old file whole instead of truncated. An existing file keeps its permission bits (setuid/setgid/sticky are dropped) and
// must be writable (a read-only file is refused, as a plain write would be; rename alone would replace it). A directory is
// refused up front, before any temp file is written. Every directory on the way to the target must still be the real path that
// was judged: a link swapped in after the check makes realpath differ, and nothing is created there or written. The temp file is
// created 0o600 and written under that mode, so a file the user made private is never briefly world-readable. Returns the number
// of bytes written. Known limits: owner and hard links are not kept (rename makes a new inode), and a swap in the instant
// between the last check and rename is not caught.
export async function replaceFile(real: string, data: string, opts?: { private?: boolean }): Promise<number> {
  const dir = dirname(real);
  const old = await stat(real).catch((e: any) => {
    if (e?.code === "ENOENT") return undefined;
    throw e;
  });
  if (old?.isDirectory())
    throw Object.assign(new Error(`EISDIR: illegal operation on a directory, write '${real}'`), { code: "EISDIR" }); // bun's own words: the tool would only get here for a directory
  if (old) await access(real, constants.W_OK); // EACCES, like Bun.write on a read-only file
  // The nearest existing ancestor must still be the real path that was judged, checked BEFORE mkdir: a link swapped in after the
  // check would otherwise send mkdir outside cwd. realTarget follows links, so a swapped ancestor shows as a different path.
  const unmoved = () => {
    if (realTarget(dir) !== dir)
      throw new Error(`${real}: the directory changed during the write; nothing was written`);
  };
  unmoved();
  if (!old) await mkdir(dir, { recursive: true }); // write creates missing parent directories
  unmoved(); // `dir` itself (now made) again, before the temp file: a swap in between is refused
  const tmp = join(dir, `.xlr-${crypto.randomUUID().slice(0, 8)}.tmp`); // short and fixed: a 255-byte file name still gets a name ENAMETOOLONG does not hit
  const mode = opts?.private ? 0o600 : old ? old.mode & 0o777 : 0o666 & ~process.umask(); // private writes stay 0o600; existing files drop setuid/setgid/sticky
  try {
    await writeFile(tmp, "", { mode: 0o600, flag: "wx" }); // Bun.write would create it with the umask (e.g. 0o644) before the data
    const n = await Bun.write(tmp, data); // written under 0o600: private content is never briefly world-readable
    if (mode !== 0o600) await chmod(tmp, mode); // only after the data is in, as a plain create/overwrite would
    unmoved();
    await rename(tmp, real);
    return n;
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

// One cap for every tool result: read cuts to it and clip() trims whatever is longer (a trailer must fit inside it).
export const MAX_RESULT = 30_000;

export const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff; // a head that may have its tail next
export const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff; // a tail that may not start a string

// Where to cut s so it keeps at most max chars without splitting a surrogate pair (half an emoji).
export const cutAt = (s: string, max: number) => (isHigh(s.charCodeAt(max - 1)) ? max - 1 : max);

// Long output keeps its head (about 2/3) and its tail (1/3): the end holds the exit code, the error, where it hung.
// The result is at most `max` chars, marker included. Both cuts prefer a line boundary (no fragment after the marker
// passes for a real line, e.g. a search hit with its path cut off) and never split a surrogate pair.
// `spillPath` (plan-context-resilience §3.2) is the file the FULL output was written to: the marker then says so, and its own
// length counts toward `max`. Without it the marker is byte-identical to what it has always been.
const MARKER_ROOM = 40; // the "[clipped N chars]" marker counts toward max

// Where one clip lands: `end` closes the head, `start` opens the tail, `room` chars of source are kept in all.
function clipWindow(s: string, room: number): { end: number; start: number } {
  const head = Math.floor((room * 2) / 3);
  const from = s.length - (room - head); // start of the tail window
  // a line cut is used only if it keeps at least half of its window; otherwise cut on characters
  let end = s.lastIndexOf("\n", head - 1);
  if (end < head / 2) end = cutAt(s, head);
  let start = s.indexOf("\n", from - 1) + 1; // from - 1: a line that starts exactly at the window is kept whole
  if (start === 0 || start - from > (s.length - from) / 2) start = from + (isLow(s.charCodeAt(from)) ? 1 : 0);
  return { end, start };
}

const plainMarker = (omitted: number) => `\n… [clipped ${omitted} chars] …\n`;
const spillMarker = (omitted: number, path: string) => `\n… [clipped ${omitted} chars; full output: ${path}] …\n`;

export function clip(s: string, max = MAX_RESULT, spillPath?: string): string {
  if (s.length <= max) return s;
  if (spillPath === undefined) {
    if (max < 2 * MARKER_ROOM) return s.slice(0, cutAt(s, max)); // no room for a marker plus both ends
    const { end, start } = clipWindow(s, max - MARKER_ROOM);
    return s.slice(0, end) + plainMarker(start - end) + s.slice(start);
  }
  // The marker carries a path, and the omitted count's own digits are part of it, so the room is a fixed point: find it with
  // the smallest marker first and shrink only when the real count needed more digits. The plain clip is the fallback when
  // `max` leaves no room for a path at all (the file still holds the full output; the caller's result stays <= max).
  let room = max - spillMarker(0, spillPath).length;
  if (room < MARKER_ROOM) return clip(s, max);
  for (let attempt = 0; attempt < 4; attempt++) {
    const { end, start } = clipWindow(s, room);
    const marker = spillMarker(start - end, spillPath);
    if (room + marker.length <= max) return s.slice(0, end) + marker + s.slice(start);
    room = max - marker.length;
    if (room < 0) return clip(s, max);
  }
  return clip(s, max);
}
