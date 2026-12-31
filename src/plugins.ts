// Local plugin loader (Step 6c): discovers and imports *.ts / *.js tools from ~/.xlr/tools/ (always) and
// <cwd>/.xlr/tools/ (only when the project trust hash matches ~/.xlr/trusted.json). See docs/plan-step-6-capabilities.md §3.3.
import { realpathSync } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isPrivacySafeError, PrivacySafeError } from "./privacy.ts";
import {
  clip,
  ISOLATION_LEVELS,
  type IsolationLevel,
  isInside,
  POLICY_CAPABILITIES,
  type PolicyCapability,
  type Tool,
  type ToolCtx,
  type ToolPolicyMeta,
} from "./tools/guard.ts";
import { BUILTIN_TOOL_NAMES as TOOL_NAMES } from "./tools/index.ts";
import { isProjectTrusted, type TrustStore } from "./trust.ts";

// Built-in tool names can never be shadowed by a plugin (or MCP) tool.
export const RESERVED_TOOL_NAMES = TOOL_NAMES;
export const BUILTIN_TOOL_NAMES = RESERVED_TOOL_NAMES;
export const RESERVED_BUILTIN_NAMES = RESERVED_TOOL_NAMES;

export const PLUGIN_TOOL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export type PluginScope = "global" | "project";

export type PluginFile = {
  path: string;
  scope: PluginScope;
};

export type PluginFileInfo = {
  path: string;
  scope: PluginScope;
  tools: string[]; // names of the tools accepted from this file
};

export type PluginLoadOpts = {
  cwd: string;
  home?: string;
  env?: Record<string, string | undefined>;
  trusted?: boolean; // explicit override; omitted means check ~/.xlr/trusted.json against the current hash
  bustCache?: boolean; // add a per-load nonce to the ?t=<mtime> query (reload always picks up edits)
  trustedStore?: TrustStore | string; // preloaded store, or a path to a trusted.json file
};

export type PluginLoadResult = {
  tools: Tool<string>[];
  files: PluginFileInfo[];
  warnings: string[];
  skippedProject: boolean; // true when untrusted project plugin files existed and were not imported
};

const RESERVED = new Set<string>(RESERVED_TOOL_NAMES);

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const realOr = (p: string): string => {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
};

export function globalPluginsDir(home?: string): string {
  return join(home ?? homedir(), ".xlr", "tools");
}

export function projectPluginsDir(cwd: string): string {
  return join(cwd, ".xlr", "tools");
}

async function listPluginFiles(dir: string, scope: PluginScope, scopeBase?: string): Promise<PluginFile[]> {
  if (scope === "project" && scopeBase) {
    const xlrDir = join(scopeBase, ".xlr");
    try {
      const xlrStat = await lstat(xlrDir);
      if (!xlrStat.isDirectory() || xlrStat.isSymbolicLink()) return [];
      if (!isInside(realOr(scopeBase), realOr(xlrDir))) return [];
    } catch {
      return [];
    }
  }
  let names: string[];
  try {
    const st = await lstat(dir);
    if (!st.isDirectory()) return []; // a symlinked tools directory is not followed
    names = await readdir(dir);
  } catch {
    return []; // missing/unreadable directory is normal (zero errors/warnings)
  }
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out: PluginFile[] = [];
  for (const name of names) {
    if (!name.endsWith(".ts") && !name.endsWith(".js")) continue;
    const full = join(dir, name);
    try {
      const st = await lstat(full);
      if (!st.isFile()) continue; // 1-level only; symlinks, directories and odd files are skipped
      out.push({ path: full, scope });
    } catch {
      // vanished/unreadable entry: skip without crashing
    }
  }
  return out;
}

// Candidate plugin files in both scopes (does not import; loadPluginTools applies the trust gate).
export async function pluginFiles(cwd: string, home?: string): Promise<PluginFile[]> {
  const globalFiles = await listPluginFiles(globalPluginsDir(home), "global");
  const projectFiles = await listPluginFiles(projectPluginsDir(cwd), "project", cwd);
  const seen = new Set(globalFiles.map((f) => realOr(f.path)));
  const out = [...globalFiles];
  for (const f of projectFiles) {
    const key = realOr(f.path);
    if (seen.has(key)) continue; // cwd === ~/.xlr or the same directory linked twice
    seen.add(key);
    out.push(f);
  }
  return out;
}

export async function discoverPluginFiles(cwd: string, home?: string): Promise<PluginFile[]> {
  return pluginFiles(cwd, home);
}

let reloadSeq = 0;

const PLUGIN_CAPABILITY_SET = new Set<string>(POLICY_CAPABILITIES);
const PLUGIN_ISOLATION_SET = new Set<string>(ISOLATION_LEVELS);

function parsePluginPolicy(rawPolicy: unknown): { policy?: ToolPolicyMeta; invalidReason?: string } {
  if (rawPolicy === undefined) return {};
  if (typeof rawPolicy !== "object" || rawPolicy === null || Array.isArray(rawPolicy)) {
    return { invalidReason: "invalid plugin policy metadata" };
  }
  const src = rawPolicy as Record<string, unknown>;
  const policy: ToolPolicyMeta = {};
  if (src.capabilities !== undefined) {
    if (
      !Array.isArray(src.capabilities) ||
      src.capabilities.some((c) => typeof c !== "string" || !PLUGIN_CAPABILITY_SET.has(c))
    ) {
      return { invalidReason: "invalid plugin policy capabilities" };
    }
    policy.capabilities = [...(src.capabilities as PolicyCapability[])];
  }
  if (src.requireIsolation !== undefined) {
    if (
      !Array.isArray(src.requireIsolation) ||
      src.requireIsolation.some((l) => typeof l !== "string" || !PLUGIN_ISOLATION_SET.has(l))
    ) {
      return { invalidReason: "invalid plugin policy requireIsolation" };
    }
    policy.requireIsolation = [...(src.requireIsolation as IsolationLevel[])];
  }
  if (src.sensitiveData !== undefined) {
    if (typeof src.sensitiveData !== "boolean") return { invalidReason: "invalid plugin policy sensitiveData" };
    policy.sensitiveData = src.sensitiveData;
  }
  if (src.resolveDynamic !== undefined) {
    if (typeof src.resolveDynamic !== "function") return { invalidReason: "invalid plugin policy resolveDynamic" };
    policy.resolveDynamic = src.resolveDynamic as ToolPolicyMeta["resolveDynamic"];
  }
  return { policy };
}

function wrapTool(raw: any): Tool<string> {
  const run = async (args: any, ctx: ToolCtx): Promise<string> => {
    if (ctx.privacy) {
      const g = ctx.privacy.canUsePlugin(raw.name);
      if (!g.allowed) throw new PrivacySafeError(g.code, g.message);
    }
    try {
      const out = await raw.run(args, ctx);
      return clip(String(out ?? ""));
    } catch (e) {
      if (isPrivacySafeError(e)) throw e;
      throw new Error(clip(errText(e)));
    }
  };
  const tool: Tool<string> = {
    name: raw.name,
    description: raw.description,
    parameters: raw.parameters,
    dangerous: raw.dangerous === undefined ? true : raw.dangerous,
    // Fail-closed default for plugins: never rememberable unless the plugin explicitly declares `alwaysable: true`
    // (and even then, PolicyEvaluator forces `alwaysable: false` for restricted/sensitive/physical capabilities).
    alwaysable: typeof raw.alwaysable === "boolean" ? raw.alwaysable : false,
    run,
  };
  if (typeof raw.fingerprint === "string" && raw.fingerprint.trim() !== "") {
    tool.fingerprint = raw.fingerprint;
  }
  if (raw.requiresApproval !== undefined) {
    tool.requiresApproval =
      typeof raw.requiresApproval === "boolean" || typeof raw.requiresApproval === "function"
        ? raw.requiresApproval
        : true; // fail closed
  }
  if (raw.readOnlyAllowed !== undefined) {
    tool.readOnlyAllowed =
      typeof raw.readOnlyAllowed === "boolean" || typeof raw.readOnlyAllowed === "function"
        ? raw.readOnlyAllowed
        : false; // fail closed
  }
  const parsedPolicy = parsePluginPolicy(raw.policy);
  if (parsedPolicy.invalidReason !== undefined) {
    tool.denyReason = parsedPolicy.invalidReason;
    tool.alwaysable = false;
  } else if (parsedPolicy.policy !== undefined) {
    tool.policy = parsedPolicy.policy;
  }
  if (raw.denyReason !== undefined && tool.denyReason === undefined) {
    tool.denyReason =
      typeof raw.denyReason === "string" || typeof raw.denyReason === "function"
        ? raw.denyReason
        : "invalid plugin denyReason";
  }
  return tool;
}

export async function loadPluginTools(opts: PluginLoadOpts): Promise<PluginLoadResult> {
  const { cwd } = opts;
  const home = opts.home ?? opts.env?.HOME ?? opts.env?.USERPROFILE ?? homedir();
  const warnings: string[] = [];
  const tools: Tool<string>[] = [];
  const files: PluginFileInfo[] = [];
  const seenNames = new Map<string, string>(); // plugin tool name -> source file
  let skippedProject = false;

  const globalFiles = await listPluginFiles(globalPluginsDir(home), "global");
  const allProjectFiles = await listPluginFiles(projectPluginsDir(cwd), "project", cwd);
  const globalKeys = new Set(globalFiles.map((f) => realOr(f.path)));
  const projectFiles = allProjectFiles.filter((f) => !globalKeys.has(realOr(f.path)));

  let trusted: boolean;
  if (opts.trusted !== undefined) {
    trusted = opts.trusted;
  } else {
    try {
      trusted = await isProjectTrusted(cwd, { home, trustedStore: opts.trustedStore });
    } catch {
      trusted = false;
    }
  }

  if (!trusted && projectFiles.length > 0) {
    skippedProject = true;
    warnings.push(
      `project plugin tools skipped (untrusted project): ${projectPluginsDir(cwd)} (${projectFiles.length} file(s); approve the project to trust this exact content hash)`,
    );
  }

  const toLoad: PluginFile[] = [...globalFiles, ...(trusted ? projectFiles : [])];

  for (const file of toLoad) {
    let mtime: string;
    try {
      const st = await stat(file.path);
      mtime = String(st.mtimeMs);
    } catch (e) {
      warnings.push(`plugin ${file.path}: cannot stat file: ${errText(e)}`);
      continue;
    }

    const query = `?t=${encodeURIComponent(mtime)}${opts.bustCache ? `&r=${++reloadSeq}` : ""}`;
    // pathToFileURL normalizes the path; Bun 1.4.5 ignores the query on file:// URLs, so import the normalized path with it.
    const specifier = `${fileURLToPath(pathToFileURL(file.path))}${query}`;
    let mod: any;
    try {
      mod = await import(specifier);
    } catch (e) {
      warnings.push(`plugin ${file.path}: failed to import: ${errText(e)}`);
      continue;
    }

    let candidates: unknown[];
    if (mod?.default !== undefined) {
      candidates = Array.isArray(mod.default) ? mod.default : [mod.default];
    } else if (mod?.tools !== undefined) {
      if (!Array.isArray(mod.tools)) {
        warnings.push(`plugin ${file.path}: export "tools" must be an array; skipped`);
        continue;
      }
      candidates = mod.tools;
    } else {
      warnings.push(`plugin ${file.path}: module exports neither a default tool nor "tools"; skipped`);
      continue;
    }

    if (candidates.length === 0) {
      warnings.push(`plugin ${file.path}: exported no tools`);
      continue;
    }

    const accepted: string[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const raw = candidates[i];
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        warnings.push(`plugin ${file.path}: invalid tool at index ${i} (expected an object); skipped`);
        continue;
      }
      const name = (raw as { name?: unknown }).name;
      if (typeof name !== "string" || !PLUGIN_TOOL_NAME_RE.test(name)) {
        warnings.push(
          `plugin ${file.path}: invalid tool name ${JSON.stringify(name)} (must match ${PLUGIN_TOOL_NAME_RE}); skipped`,
        );
        continue;
      }
      if (name.startsWith("mcp__")) {
        warnings.push(`plugin ${file.path}: tool "${name}" uses reserved "mcp__" prefix; skipped`);
        continue;
      }
      if (RESERVED.has(name)) {
        warnings.push(`plugin ${file.path}: tool "${name}" collides with reserved built-in name; skipped`);
        continue;
      }
      const prev = seenNames.get(name);
      if (prev !== undefined) {
        warnings.push(`plugin ${file.path}: duplicate tool "${name}" (already provided by ${prev}); skipped`);
        continue;
      }
      const description = (raw as { description?: unknown }).description;
      if (typeof description !== "string" || description.trim() === "") {
        warnings.push(`plugin ${file.path}: tool "${name}": description must be a non-empty string; skipped`);
        continue;
      }
      const parameters = (raw as { parameters?: unknown }).parameters;
      if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) {
        warnings.push(`plugin ${file.path}: tool "${name}": parameters must be an object; skipped`);
        continue;
      }
      const run = (raw as { run?: unknown }).run;
      if (typeof run !== "function") {
        warnings.push(`plugin ${file.path}: tool "${name}": run must be a function; skipped`);
        continue;
      }
      const r = raw as Record<string, unknown>;
      if (r.dangerous !== undefined && typeof r.dangerous !== "boolean" && typeof r.dangerous !== "function") {
        warnings.push(
          `plugin ${file.path}: tool "${name}": dangerous must be a boolean or function; defaulting to true`,
        );
      }
      const tool = wrapTool({
        ...raw,
        name,
        description,
        parameters,
        run,
        dangerous:
          r.dangerous === undefined || (typeof r.dangerous !== "boolean" && typeof r.dangerous !== "function")
            ? true
            : r.dangerous,
      });
      seenNames.set(name, file.path);
      tools.push(tool);
      accepted.push(name);
    }
    files.push({ path: file.path, scope: file.scope, tools: accepted });
  }

  return { tools, files, warnings, skippedProject };
}

export const loadPlugins = loadPluginTools;

export function pluginsSummary(result: Pick<PluginLoadResult, "files" | "warnings" | "skippedProject">): string {
  const lines: string[] = [];
  for (const f of result.files) lines.push(`${f.scope}: ${f.path}${f.tools.length ? ` [${f.tools.join(", ")}]` : ""}`);
  if (result.skippedProject) lines.push("project plugins skipped (untrusted project)");
  for (const w of result.warnings) lines.push(`warning: ${w}`);
  return lines.length ? lines.join("\n") : "no plugin tools loaded";
}
