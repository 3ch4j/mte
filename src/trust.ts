// Project trust store (Step 6c): ~/.mte/trusted.json, keyed by realpath(cwd), holding a SHA-256 content hash of the
// project's .mte/mcp.json and .mte/tools/* regular files. See docs/plan-step-6-capabilities.md §3.3 and §4.
// Leaf module: no tool or session imports. Missing or corrupt files are treated as an empty store (never a crash).
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { realTarget, replaceFile } from "./tools/guard.ts";

export type TrustEntry = {
  hash: string;
  trustedAt: string; // ISO timestamp of the approval
};

export type TrustStore = {
  version: 1;
  projects: Record<string, TrustEntry>; // key: realpath(cwd) (resolve fallback when the directory is missing)
};

export type TrustOpts = {
  home?: string;
  now?: Date;
};

export type ProjectTrustOpts = TrustOpts & {
  trustedStore?: TrustStore | string; // preloaded store, or a path to a trusted.json file
};

const EMPTY_STORE = (): TrustStore => ({ version: 1, projects: {} });

const errCode = (e: unknown): unknown => (typeof e === "object" && e !== null && "code" in e ? e.code : undefined);

const realpathOr = (p: string): string => {
  try {
    return realpathSync.native(p);
  } catch {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  }
};

export function trustedPath(home?: string): string {
  return join(home ?? homedir(), ".mte", "trusted.json");
}

// The key used in trusted.json: realpath(cwd), falling back to resolve when the path does not exist yet.
export function projectTrustKey(cwd: string): string {
  return realpathOr(cwd);
}

async function readIfRegular(path: string, followLink: boolean): Promise<Uint8Array | undefined> {
  try {
    const st = followLink ? await stat(path) : await lstat(path);
    if (!st.isFile()) return undefined; // directories, FIFOs, sockets and (unless followed) links are not hashed
    return new Uint8Array(await readFile(path));
  } catch {
    return undefined; // missing, dangling link, permission error: omitted deterministically
  }
}

// SHA-256 of .mte/mcp.json + every regular file directly in .mte/tools/, sorted by relative path.
// Each entry hashes its relative path AND content, so a rename, contents change, add or delete changes the hash.
export async function projectTrustHash(cwd: string, _home?: string): Promise<string> {
  const base = projectTrustKey(cwd);
  const entries: { rel: string; data: Uint8Array }[] = [];

  const mcp = await readIfRegular(join(base, ".mte", "mcp.json"), false);
  if (mcp !== undefined) entries.push({ rel: ".mte/mcp.json", data: mcp });

  const toolsDir = join(base, ".mte", "tools");
  let names: string[] = [];
  try {
    const st = await lstat(toolsDir);
    if (st.isDirectory()) names = await readdir(toolsDir);
  } catch {
    names = [];
  }
  for (const name of names) {
    const data = await readIfRegular(join(toolsDir, name), false);
    if (data !== undefined) entries.push({ rel: `.mte/tools/${name}`, data });
  }

  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update("mte-project-trust-v1\n");
  for (const e of entries) {
    hasher.update(e.rel);
    hasher.update("\0");
    hasher.update(String(e.data.byteLength));
    hasher.update("\0");
    hasher.update(e.data);
    hasher.update("\0");
  }
  return hasher.digest("hex");
}

function sanitizeStore(raw: unknown): TrustStore {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return EMPTY_STORE();
  const projects: Record<string, TrustEntry> = {};
  const rawProjects = (raw as { projects?: unknown }).projects;
  if (rawProjects !== null && typeof rawProjects === "object" && !Array.isArray(rawProjects)) {
    for (const [key, val] of Object.entries(rawProjects as Record<string, unknown>)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (val === null || typeof val !== "object" || Array.isArray(val)) continue;
      const hash = (val as { hash?: unknown }).hash;
      const trustedAt = (val as { trustedAt?: unknown }).trustedAt;
      if (typeof hash !== "string" || hash.length === 0) continue;
      projects[key] = { hash, trustedAt: typeof trustedAt === "string" ? trustedAt : "" };
    }
  }
  return { version: 1, projects };
}

// Read a trusted.json at an explicit path. Missing/corrupt/invalid data yields an empty store.
export async function loadTrustedStoreFile(path: string): Promise<TrustStore> {
  try {
    const text = await readFile(path, "utf8");
    return sanitizeStore(JSON.parse(text));
  } catch {
    return EMPTY_STORE();
  }
}

export async function loadTrustedStore(home?: string): Promise<TrustStore> {
  return loadTrustedStoreFile(trustedPath(home));
}

async function resolveStore(opts: ProjectTrustOpts): Promise<TrustStore> {
  if (opts.trustedStore !== undefined) {
    return typeof opts.trustedStore === "string" ? loadTrustedStoreFile(opts.trustedStore) : opts.trustedStore;
  }
  return loadTrustedStore(opts.home);
}

export async function isProjectTrusted(cwd: string, opts: ProjectTrustOpts = {}): Promise<boolean> {
  try {
    const store = await resolveStore(opts);
    const entry = store.projects[projectTrustKey(cwd)];
    if (!entry) return false;
    const current = await projectTrustHash(cwd);
    return entry.hash === current;
  } catch {
    return false;
  }
}

// Atomic 0o600 write, like memory.ts: the target is created/tightened before replaceFile so the data is never
// briefly world-readable and a failed write leaves the old trust store intact.
async function writePrivate(real: string, data: string): Promise<number> {
  await mkdir(dirname(real), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const st = await stat(real).catch((e: unknown) => {
      if (errCode(e) === "ENOENT") return undefined;
      throw e;
    });
    if (st) await chmod(real, 0o600);
    else {
      try {
        await writeFile(real, "", { mode: 0o600, flag: "wx" });
      } catch (e) {
        if (errCode(e) !== "EEXIST") throw e;
      }
    }
  }
  return replaceFile(real, data);
}

export async function saveTrustedStore(store: TrustStore, home?: string): Promise<void> {
  const projects: Record<string, TrustEntry> = {};
  for (const [key, entry] of Object.entries(store.projects).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    projects[key] = { hash: entry.hash, trustedAt: entry.trustedAt };
  }
  const data = JSON.stringify({ version: 1, projects }, null, 2) + "\n";
  // Resolve the real target first (Windows 8.3 short paths, symlinked HOME): replaceFile's swap check compares real paths.
  await writePrivate(realTarget(trustedPath(home)), data);
}

// Record the current content hash as trusted for cwd. Returns the stored entry.
export async function trustProject(cwd: string, opts: TrustOpts = {}): Promise<TrustEntry> {
  const key = projectTrustKey(cwd);
  const hash = await projectTrustHash(cwd);
  const trustedAt = (opts.now ?? new Date()).toISOString();
  const store = await loadTrustedStore(opts.home);
  store.projects[key] = { hash, trustedAt };
  await saveTrustedStore(store, opts.home);
  return { hash, trustedAt };
}

export const setProjectTrusted = trustProject;
