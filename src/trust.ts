// Project trust store (Step 6c): ~/.xlr/trusted.json, keyed by realpath(cwd), holding a SHA-256 content hash of the
// project's .xlr/mcp.json and .xlr/tools/* regular files. See docs/plan-step-6-capabilities.md §3.3 and §4.
// Leaf module: no tool or session imports. Missing or corrupt files are treated as an empty store (never a crash).
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isInside, realTarget, replaceFile } from "./tools/guard.ts";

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
  expectedHash?: string; // if supplied, refuse to trust when files changed since the prompt was displayed
};

export type ProjectTrustDescription = {
  hash: string;
  mcpServers: { name: string; target: string; envVars: string[]; shadowsGlobal: boolean }[];
  pluginFiles: string[];
  skillFiles: string[];
  shadowedSkills: string[];
  warnings: string[];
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
  return join(home ?? homedir(), ".xlr", "trusted.json");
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

// Check that <base>/.xlr is a real non-symlink directory staying inside realpath(base).
async function safeProjectXlrDir(base: string): Promise<string | undefined> {
  const xlrDir = join(base, ".xlr");
  try {
    const st = await lstat(xlrDir);
    if (!st.isDirectory()) return undefined;
    const realXlr = realpathOr(xlrDir);
    if (!isInside(base, realXlr)) return undefined;
    return realXlr;
  } catch {
    return undefined;
  }
}

async function collectRegularFilesRecursive(
  dir: string,
  relPrefix: string,
  base: string,
  out: { rel: string; data: Uint8Array }[],
): Promise<void> {
  let names: string[];
  try {
    const st = await lstat(dir);
    if (!st.isDirectory()) return;
    if (!isInside(base, realpathOr(dir))) return;
    names = await readdir(dir);
  } catch {
    return;
  }
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const full = join(dir, name);
    const rel = `${relPrefix}/${name}`;
    try {
      const st = await lstat(full);
      if (st.isSymbolicLink()) continue; // never follow symlinks inside .xlr/
      if (st.isDirectory()) {
        await collectRegularFilesRecursive(full, rel, base, out);
      } else if (st.isFile()) {
        const data = new Uint8Array(await readFile(full));
        out.push({ rel, data });
      }
    } catch {
      // missing, unreadable, vanished: omitted deterministically
    }
  }
}

// SHA-256 of .xlr/mcp.json + every regular non-symlink file recursively in .xlr/tools/** and .xlr/skills/**.
// Rejects symlinked .xlr/ parent directories. Each entry hashes relative path AND content.
export async function projectTrustHash(cwd: string, _home?: string): Promise<string> {
  const base = projectTrustKey(cwd);
  const entries: { rel: string; data: Uint8Array }[] = [];
  const xlrDir = await safeProjectXlrDir(base);

  if (xlrDir) {
    const mcp = await readIfRegular(join(xlrDir, "mcp.json"), false);
    if (mcp !== undefined) entries.push({ rel: ".xlr/mcp.json", data: mcp });

    await collectRegularFilesRecursive(join(xlrDir, "tools"), ".xlr/tools", xlrDir, entries);
    await collectRegularFilesRecursive(join(xlrDir, "skills"), ".xlr/skills", xlrDir, entries);
  }

  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update("xlr-project-trust-v1\n");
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

// SHA-256 of ONLY .xlr/mcp.json and .xlr/tools/** (excluding .xlr/skills/**). Used to verify that concurrent
// changes to MCP config or plugins cannot be silently auto-trusted when refreshing trust after an approved skill edit.
export async function projectNonSkillTrustHash(cwd: string): Promise<string> {
  const base = projectTrustKey(cwd);
  const entries: { rel: string; data: Uint8Array }[] = [];
  const xlrDir = await safeProjectXlrDir(base);

  if (xlrDir) {
    const mcp = await readIfRegular(join(xlrDir, "mcp.json"), false);
    if (mcp !== undefined) entries.push({ rel: ".xlr/mcp.json", data: mcp });

    await collectRegularFilesRecursive(join(xlrDir, "tools"), ".xlr/tools", xlrDir, entries);
  }

  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update("xlr-project-non-skill-trust-v1\n");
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

const ENV_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
function collectEnvRefs(v: unknown, out: Set<string>): void {
  if (typeof v === "string") {
    for (const m of v.matchAll(ENV_REF_RE)) if (m[1]) out.add(m[1]);
  } else if (Array.isArray(v)) {
    for (const item of v) collectEnvRefs(item, out);
  } else if (v !== null && typeof v === "object") {
    for (const item of Object.values(v as Record<string, unknown>)) collectEnvRefs(item, out);
  }
}

// Compute the trust hash plus a concise human-readable summary of all artifacts being trusted (plugins, MCP servers +
// commands/URLs + referenced ${VAR} names, skills, and any global shadows).
export async function describeProjectTrust(cwd: string, home?: string): Promise<ProjectTrustDescription> {
  const base = projectTrustKey(cwd);
  const hash = await projectTrustHash(cwd);
  const warnings: string[] = [];
  const mcpServers: ProjectTrustDescription["mcpServers"] = [];
  const pluginFiles: string[] = [];
  const skillFiles: string[] = [];
  const shadowedSkills: string[] = [];

  const xlrDir = await safeProjectXlrDir(base);
  if (!xlrDir) {
    const rawXlr = join(base, ".xlr");
    try {
      const st = await lstat(rawXlr);
      if (st.isSymbolicLink()) warnings.push(".xlr is a symlink (ignored)");
    } catch {}
    return { hash, mcpServers, pluginFiles, skillFiles, shadowedSkills, warnings };
  }

  const globalDir = join(home ?? homedir(), ".xlr");
  const globalMcpNames = new Set<string>();
  try {
    const text = await readFile(join(globalDir, "mcp.json"), "utf8");
    const parsed = JSON.parse(text) as { mcpServers?: unknown };
    if (parsed?.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)) {
      for (const name of Object.keys(parsed.mcpServers)) globalMcpNames.add(name);
    }
  } catch {}

  const mcpBytes = await readIfRegular(join(xlrDir, "mcp.json"), false);
  if (mcpBytes !== undefined) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(mcpBytes)) as { mcpServers?: unknown };
      if (parsed?.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)) {
        for (const [name, raw] of Object.entries(parsed.mcpServers as Record<string, unknown>)) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
          const r = raw as Record<string, unknown>;
          const refs = new Set<string>();
          collectEnvRefs(r, refs);
          const target =
            typeof r.url === "string" && r.url.trim()
              ? r.url.trim()
              : typeof r.command === "string"
                ? [r.command, ...(Array.isArray(r.args) ? r.args.filter((a) => typeof a === "string") : [])].join(" ")
                : "(invalid)";
          const shadowsGlobal = globalMcpNames.has(name);
          if (shadowsGlobal) warnings.push(`project MCP server "${name}" shadows global server`);
          mcpServers.push({ name, target, envVars: [...refs].sort(), shadowsGlobal });
        }
      }
    } catch {
      warnings.push(".xlr/mcp.json is not valid JSON");
    }
  }

  const toolEntries: { rel: string; data: Uint8Array }[] = [];
  await collectRegularFilesRecursive(join(xlrDir, "tools"), ".xlr/tools", xlrDir, toolEntries);
  for (const e of toolEntries) pluginFiles.push(e.rel);

  const skillEntries: { rel: string; data: Uint8Array }[] = [];
  await collectRegularFilesRecursive(join(xlrDir, "skills"), ".xlr/skills", xlrDir, skillEntries);
  const globalSkillNames = new Set<string>();
  try {
    const names = await readdir(join(globalDir, "skills"));
    for (const n of names) {
      if (n.startsWith(".")) continue;
      globalSkillNames.add(n.endsWith(".md") ? n.slice(0, -3) : n);
    }
  } catch {}
  for (const e of skillEntries) {
    skillFiles.push(e.rel);
    const rest = e.rel.slice(".xlr/skills/".length);
    const first = rest.split("/")[0] ?? "";
    const skillName = first.endsWith(".md") ? first.slice(0, -3) : first;
    if (skillName && globalSkillNames.has(skillName) && !shadowedSkills.includes(skillName)) {
      shadowedSkills.push(skillName);
      warnings.push(`project skill "${skillName}" shadows global skill`);
    }
  }

  return { hash, mcpServers, pluginFiles, skillFiles, shadowedSkills, warnings };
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
  const path = trustedPath(home);
  const st = await lstat(path).catch((e: unknown) => {
    if (errCode(e) === "ENOENT") return undefined;
    throw e;
  });
  if (st?.isSymbolicLink()) throw new Error("trusted.json must not be a symlink");
  const projects: Record<string, TrustEntry> = {};
  for (const [key, entry] of Object.entries(store.projects).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    projects[key] = { hash: entry.hash, trustedAt: entry.trustedAt };
  }
  const data = JSON.stringify({ version: 1, projects }, null, 2) + "\n";
  // Resolve the real target first (Windows 8.3 short paths, symlinked HOME): replaceFile's swap check compares real paths.
  await writePrivate(realTarget(path), data);
}

// Record the current content hash as trusted for cwd. Returns the stored entry.
export async function trustProject(cwd: string, opts: TrustOpts = {}): Promise<TrustEntry> {
  const key = projectTrustKey(cwd);
  const hash = await projectTrustHash(cwd);
  if (opts.expectedHash !== undefined && hash !== opts.expectedHash) {
    throw new Error("project .xlr files changed during trust confirmation");
  }
  const trustedAt = (opts.now ?? new Date()).toISOString();
  const store = await loadTrustedStore(opts.home);
  store.projects[key] = { hash, trustedAt };
  await saveTrustedStore(store, opts.home);
  return { hash, trustedAt };
}

export const setProjectTrusted = trustProject;
