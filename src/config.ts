// Config loading, validation, model persistence, first-run wizard, and git repo check.
// Extracted from src/index.ts so CLI/REPL/print/eval share one clean module.
import { accessSync, chmodSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { errText } from "./agent.ts";
import { DEFAULT_CONTEXT_WINDOW } from "./context.ts";
import { type ModelInfo, parseExtraBody, parseExtraHeaders } from "./provider.ts";
import {
  DEFAULT_PROTOCOL,
  emptyStore,
  getActiveProvider,
  isProtocol,
  loadProviders,
  PROTOCOLS,
  type Protocol,
  type ProviderProfile,
  type ProvidersStore,
  protocolOf,
  providersPath,
  validateProfile,
} from "./providers.ts";
import { DEFAULT_FORMAT, EFFORTS, FORMATS, isEffort, isFormat } from "./reasoning.ts";
import type { RetryInfo } from "./retry.ts";
import { canonicalPath, gitEnv, safeGitArgs, spawnTool } from "./tools/guard.ts";
import { clean, parseApproval, parseShowReasoning } from "./ui.ts";

export type Env = Record<string, string | undefined>;
// Where the active context limit came from: the config file (`env`), `/context <value>` (`manual`), the router's `/models`
// metadata (`router`), or the built-in fallback (`default`). Precedence: manual > env > router > default.
export type ContextSource = "env" | "manual" | "router" | "default";
// `eof`: the answer when stdin ends at this prompt; without one, EOF is an error (a required answer is missing).
export type Ask = (q: string, eof?: string) => Promise<string>;

export const isHttpUrl = (s: string) => /^https?:$/.test(URL.parse(s)?.protocol ?? "");

// A file that may not exist yet (a first run, or a session driven by a provider profile with no `.env`): realpath when it does,
// else the resolved path. Used for the protected-path list and the mode warning, so neither can throw ENOENT at startup.
export function realOrResolve(p: string): string {
  return canonicalPath(p);
}

const defaultWrite = (s: string) => {
  void process.stdout.write(s);
};
const defaultDie = (e: unknown, where = ""): never => {
  console.error(`Error: ${clean(errText(e))}${where}`);
  process.exit(1);
};

type ConfigErrorOptions = { safeErrors?: boolean };
const invalidChoice = (name: string, choices: readonly string[], value: string, safe: boolean) => {
  const rule = `${name} must be one of ${choices.join(", ")}`;
  return safe ? rule : `${rule} (got "${value}")`;
};
const invalidInteger = (name: string, min: number, value: string, safe: boolean) => {
  const rule = `${name} must be an integer >= ${min}`;
  return safe ? rule : `${rule} (got "${value}")`;
};

export function loadConfig(env: Env, opts?: ConfigErrorOptions) {
  const safe = opts?.safeErrors === true;
  const need = (name: string) => {
    const v = env[name]?.trim();
    if (!v) throw new Error(`${name} is not set`);
    return v;
  };
  const baseUrl = need("OPENAI_BASE_URL");
  if (!isHttpUrl(baseUrl)) throw new Error("OPENAI_BASE_URL must be an http:// or https:// URL");
  // API_PROTOCOL picks the wire protocol. It is env-only in .env mode; a saved profile supplies its own fixed protocol.
  const rawProtocol = env.API_PROTOCOL?.trim() ?? "";
  const protocol = (rawProtocol.toLowerCase() || DEFAULT_PROTOCOL) as Protocol;
  if (!isProtocol(protocol)) throw new Error(invalidChoice("API_PROTOCOL", PROTOCOLS, rawProtocol, safe));
  // REASONING_FORMAT picks the SHAPE of the body (env-only in .env mode: a session cannot switch it by accident).
  const reasoningFormat = env.REASONING_FORMAT?.trim().toLowerCase() || DEFAULT_FORMAT;
  if (!isFormat(reasoningFormat)) throw new Error(invalidChoice("REASONING_FORMAT", FORMATS, reasoningFormat, safe));
  // Router-specific extras exist only in this mode: a profile-driven session takes them from the profile, never from .env.
  const extraHeaders = parseExtraHeaders(env.EXTRA_HEADERS, opts);
  const extraBody = parseExtraBody(env.EXTRA_BODY, "EXTRA_BODY", undefined, protocol, opts);
  return {
    baseUrl,
    apiKey: env.OPENAI_API_KEY?.trim() ?? "", // local routers need none
    model: env.MODEL?.trim() ?? "", // optional: /model, or the startup picker, chooses one
    protocol,
    reasoningFormat,
    ...(Object.keys(extraHeaders).length && { extraHeaders }),
    ...(Object.keys(extraBody).length && { extraBody }),
    ...settingsOf(env, opts),
  };
}

// Everything that is NOT part of a provider profile. A provider profile supplies the router, the key and the reasoning format;
// these settings still come from xlr's own .env, or their defaults when the file does not exist (a profile alone is enough).
function settingsOf(env: Env, opts?: ConfigErrorOptions) {
  const safe = opts?.safeErrors === true;
  const int = (name: string, min: number) => {
    const v = env[name]?.trim();
    if (!v) return undefined;
    if (!/^\d+$/.test(v) || +v < min) throw new Error(invalidInteger(name, min, v, safe));
    return +v;
  };
  // REASONING_EFFORT is only the STARTING level; /thinking overrides it. Empty or `default` means "send no field".
  const reasoningEffort = env.REASONING_EFFORT?.trim().toLowerCase() || "default";
  if (!isEffort(reasoningEffort)) throw new Error(invalidChoice("REASONING_EFFORT", EFFORTS, reasoningEffort, safe));
  // CONTEXT_WINDOW is an optional override: unset means the limit follows the model the router reports (flex context), while
  // a set value pins one ceiling for every model, exactly as before.
  const contextWindowOverride = int("CONTEXT_WINDOW", 1);
  return {
    contextWindowOverride,
    contextWindow: contextWindowOverride ?? DEFAULT_CONTEXT_WINDOW,
    idleTimeoutMs: int("IDLE_TIMEOUT_MS", 0), // 0 = no timer
    connectTimeoutMs: int("CONNECT_TIMEOUT_MS", 0),
    maxRetries: int("MAX_RETRIES", 0),
    retryBaseDelayMs: int("RETRY_BASE_MS", 0),
    retryMaxDelayMs: int("RETRY_MAX_MS", 0),
    reasoningEffort,
    showReasoning: parseShowReasoning(env.SHOW_REASONING, opts),
    tavilyApiKey: env.TAVILY_API_KEY?.trim() ?? "", // optional: without it only url mode works
    subagentModel: env.SUBAGENT_MODEL?.trim() || undefined, // optional step 6d model override for subagents
  };
}

// The live config the provider reads on every request. `/providers` rewrites the auth fields and the format in place, exactly
// as `/model` and `/thinking` rewrite `model` and `reasoningEffort`, so a running agent needs no rebuilt provider.
export type Config = ReturnType<typeof loadConfig> & {
  authHeader?: string;
  authScheme?: string;
  extraHeaders?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  autoDiscover?: boolean;
  onRetry?: (info: RetryInfo) => void;
};

// One model id, resolved against the router's list. Three steps, in order: exact key, case-insensitive id, and a unique
// `/`-suffix match. The query is trimmed first.
export function findCachedModel(cache: ReadonlyMap<string, ModelInfo>, model: string): ModelInfo | undefined {
  const q = model.trim(); // a saved or pasted id may carry a stray blank; the cache keys never do
  if (!q) return undefined;
  const exact = cache.get(q);
  if (exact) return exact;
  const lower = q.toLowerCase();
  let ci: ModelInfo | undefined;
  let suffix: ModelInfo | undefined;
  let suffixMatches = 0;
  for (const m of cache.values()) {
    const id = m.id.toLowerCase();
    if (id === lower) ci ??= m;
    // The separator is required: `xflash` must not match `deepseek/x-flash`-style ids that merely share a tail.
    if (id.endsWith(`/${lower}`)) {
      suffixMatches++;
      suffix ??= m;
    }
  }
  if (ci) return ci;
  return suffixMatches === 1 ? suffix : undefined;
}

// Exact-ID capability lookup: case-insensitive or suffix matches must never attach another deployment's thinking levels.
export function findExactCachedModel(cache: ReadonlyMap<string, ModelInfo>, model: string): ModelInfo | undefined {
  const q = model.trim();
  if (!q) return undefined;
  return cache.get(q);
}

// A session driven by an active provider profile: the profile supplies everything router-specific, and .env (when it exists)
// only adds the optional settings above. The profile was validated when the store was loaded.
export function loadProfileConfig(env: Env, profile: ProviderProfile, opts?: ConfigErrorOptions): Config {
  const err = validateProfile(profile, opts);
  if (err) throw new Error(opts?.safeErrors ? `provider profile: ${err}` : `provider "${profile.name}": ${err}`);
  return {
    baseUrl: profile.baseUrl,
    apiKey: profile.apiKey, // never trimmed: a key is opaque
    model: profile.model?.trim() ?? "",
    protocol: protocolOf(profile), // a profile's protocol is fixed; .env only adds the optional settings
    reasoningFormat: profile.reasoningFormat,
    ...(profile.authHeader && { authHeader: profile.authHeader }),
    ...(profile.authScheme !== undefined && { authScheme: profile.authScheme }),
    ...(profile.headers && Object.keys(profile.headers).length && { extraHeaders: { ...profile.headers } }),
    ...(profile.extraBody && Object.keys(profile.extraBody).length && { extraBody: { ...profile.extraBody } }),
    ...(profile.autoDiscover !== undefined && { autoDiscover: profile.autoDiscover }),
    ...settingsOf(env, opts),
  };
}

// "not a repo" gets the `git init` hint; any other failure (safe.directory, git missing, inside .git/) shows what git itself said.
export async function checkGit(cwd: string) {
  let why: string;
  // Resolve symlinks and clear inherited GIT_* overrides so a symlinked repo, mount boundary, or parent git hook env
  // never causes a false "not a git repository" warning.
  const dir = (() => {
    try {
      return realpathSync.native(cwd);
    } catch {
      return cwd;
    }
  })();
  const env = gitEnv();
  try {
    const p = spawnTool(["git", ...safeGitArgs(["rev-parse", "--is-inside-work-tree"])], {
      cwd: dir,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    if (code === 0 && stdout.trim() === "true") {
      // The branch names the checkout in the status row. A detached HEAD (or an old git without the
      // subcommand) has no current branch: fall back to symbolic-ref (unborn branch on old git), never an empty "()".
      let branch: string | undefined;
      try {
        const b = spawnTool(["git", ...safeGitArgs(["branch", "--show-current"])], {
          cwd: dir,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env,
        });
        const [bo, , bc] = await Promise.all([new Response(b.stdout).text(), new Response(b.stderr).text(), b.exited]);
        if (bc === 0) branch = bo.trim() || undefined;
        if (!branch) {
          const s = spawnTool(["git", ...safeGitArgs(["symbolic-ref", "--short", "HEAD"])], {
            cwd: dir,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            env,
          });
          const [so, , sc] = await Promise.all([
            new Response(s.stdout).text(),
            new Response(s.stderr).text(),
            s.exited,
          ]);
          if (sc === 0) branch = so.trim() || undefined;
        }
      } catch {
        branch = undefined; // git present enough for rev-parse but not for this: no branch shown
      }
      return { ok: true, message: "", branch };
    }
    if (code === 0) why = "inside the .git directory, not a working tree";
    else if (/not a git repository/i.test(stderr))
      return {
        ok: false,
        message: "⚠ This folder is not a git repo (git is used for undo). Run `git init` to enable it.",
      };
    else why = stderr.trim().split("\n")[0] || `git exited with code ${code}`;
  } catch (e) {
    why = errText(e); // git is not installed
  }
  return { ok: false, message: `⚠ Could not check git: ${clean(why)}` };
}

// The wizard (first run, or --setup): ask for the three settings and write the xlr env file.
const WIZARD_KEYS = ["OPENAI_BASE_URL", "OPENAI_API_KEY", "TAVILY_API_KEY"];
const WIZARD_LINE = new RegExp(`^\\s*(export\\s+)?(${WIZARD_KEYS.join("|")})\\s*=`); // a line that sets one of the wizard's keys
const sameOthers = (before: Env, now: Env) =>
  Object.keys(before)
    .filter((k) => !WIZARD_KEYS.includes(k))
    .every((k) => before[k] === now[k]);

export function ensureWritable(envFile: string) {
  const stat = (p: string) => {
    try {
      return statSync(p);
    } catch (e: any) {
      if (e?.code === "ENOENT") return undefined;
      throw e;
    }
  };
  const denied = (p: string) => {
    try {
      accessSync(p, 0o2);
      return false;
    } catch (e: any) {
      return e?.code !== "ENOENT";
    }
  }; // W_OK
  let dir = dirname(envFile);
  let st = stat(dir);
  while (!st && dir !== dirname(dir)) st = stat((dir = dirname(dir)));
  if (!st?.isDirectory() || denied(dir) || denied(envFile)) throw new Error(`config file is not writable: ${envFile}`);
}

export async function setup(envFile: string, ask: Ask, write: (s: string) => void = defaultWrite) {
  write(`Config will be written to ${envFile}\n`);
  const old = await Bun.file(envFile)
    .text()
    .catch((e) => {
      if (e?.code === "ENOENT") return "";
      throw e;
    });
  const before = parseEnv(old);
  const oldTavily = before.TAVILY_API_KEY?.trim() ?? "";
  const tavilyPrompt = oldTavily
    ? "TAVILY_API_KEY (Tavily Search key — https://app.tavily.com/home; Enter keeps the old key): "
    : "TAVILY_API_KEY (Tavily Search key — create one at https://app.tavily.com/home, paste it here; Enter to skip, web search will be off): ";
  const kept =
    old
      .match(/[^\n]*\n|[^\n]+$/g)
      ?.filter((l) => !WIZARD_LINE.test(l))
      .join("") ?? "";
  if (!sameOthers(before, parseEnv(kept)))
    throw new Error(
      "the old file has a multi-line value containing a wizard variable name; fix it by hand or delete the file, then run --setup again",
    );
  const quotes = (s: string) => [s, `"${s}"`, `'${s}'`, `\`${s}\``];
  const fits = (v: string) => quotes(v).some((x) => parseEnv(`K=${x}\n`).K === v);
  const check = (ok: boolean, v: string) =>
    !ok
      ? "invalid value, try again"
      : fits(v)
        ? undefined
        : "this value cannot be saved correctly in a .env file, change it and try again";
  const field = async (q: string, validate: (v: string) => string | undefined, eof?: string) => {
    for (;;) {
      const v = await ask(q, eof);
      const err = validate(v);
      if (err === undefined) return v;
      write(`  ${err}\n`);
    }
  };
  const render = (url: string, key: string, tavily: string) => {
    for (const a of quotes(url))
      for (const b of quotes(key))
        for (const d of quotes(tavily)) {
          const text = `OPENAI_BASE_URL=${a}\nOPENAI_API_KEY=${b}\nTAVILY_API_KEY=${d}\n${kept}`;
          const p = parseEnv(text);
          if (
            p.OPENAI_BASE_URL === url &&
            p.OPENAI_API_KEY === key &&
            p.TAVILY_API_KEY === tavily &&
            sameOthers(before, p)
          )
            return text;
        }
  };
  for (;;) {
    const url = await field("OPENAI_BASE_URL (e.g. http://localhost:20128/v1): ", (v) => check(isHttpUrl(v), v));
    const key = await field("OPENAI_API_KEY (leave empty for a local router): ", (v) => check(true, v));
    const tavily = (await field(tavilyPrompt, (v) => check(true, v || oldTavily), "")) || oldTavily;
    const text = render(url, key, tavily);
    if (text) {
      const dir = dirname(envFile);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32" && dir.endsWith(".xlr")) chmodSync(dir, 0o700);
      const tmp = `${envFile}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      try {
        await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
        if (process.platform !== "win32") chmodSync(tmp, 0o600);
        renameSync(tmp, envFile);
        try {
          const stale = `${envFile}.tmp`;
          if (lstatSync(stale).isFile()) rmSync(stale, { force: true });
        } catch {}
      } catch (e) {
        rmSync(tmp, { force: true });
        throw e;
      }
      return;
    }
    write("  these values cannot be written together to the .env file (their quotes interfere), start again\n");
  }
}

const saveQueues = new Map<string, Promise<unknown>>();

export async function saveModelToEnv(envFile: string, model: string): Promise<string | undefined> {
  const key = resolve(envFile);
  const prev = saveQueues.get(key);
  const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(() => saveModelToEnvNow(envFile, model));
  saveQueues.set(key, run);
  try {
    return await run;
  } finally {
    if (saveQueues.get(key) === run) saveQueues.delete(key);
  }
}

async function saveModelToEnvNow(envFile: string, model: string): Promise<string | undefined> {
  const fail = (why: string) => `could not save MODEL to ${envFile}: ${why}`;
  if (!model || /[\r\n]/.test(model)) return fail("the model name cannot be written to a .env file");
  const MODEL_LINE = /^\s*(export\s+)?MODEL\s*=/;
  let text: string;
  try {
    text = await Bun.file(envFile).text();
  } catch (e: any) {
    if (e?.code !== "ENOENT") return fail(clean(errText(e)));
    text = "";
  }
  try {
    accessSync(envFile, 0o2);
  } catch (e: any) {
    if (e?.code !== "ENOENT") return fail("the config file is read-only");
  }
  const lines: { body: string; eol: string }[] = [];
  for (let i = 0; i < text.length; ) {
    const j = text.indexOf("\n", i);
    if (j < 0) {
      lines.push({ body: text.slice(i), eol: "" });
      break;
    }
    let body = text.slice(i, j);
    let eol = "\n";
    if (body.endsWith("\r")) {
      body = body.slice(0, -1);
      eol = "\r\n";
    }
    lines.push({ body, eol });
    i = j + 1;
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const prefixOf = (body: string) => body.match(/^(\s*(?:export\s+)?)MODEL\s*=/)?.[1] ?? "";
  const first = lines.find((l) => MODEL_LINE.test(l.body));
  const prefix = first ? prefixOf(first.body) : "";
  let before: Env;
  try {
    before = parseEnv(text);
  } catch (e) {
    return fail(clean(errText(e)));
  }
  const others = Object.keys(before).filter((k) => k !== "MODEL");
  for (const q of [model, `"${model}"`, `'${model}'`, `\`${model}\``]) {
    const row = { body: `${prefix}MODEL=${q}`, eol };
    const out: { body: string; eol: string }[] = [];
    let placed = false;
    for (const l of lines) {
      if (!MODEL_LINE.test(l.body)) {
        out.push(l);
        continue;
      }
      if (!placed) {
        out.push({ body: row.body, eol: l.eol || eol });
        placed = true;
      }
    }
    if (!placed) {
      if (out.length) {
        if (!out.at(-1)!.eol) out[out.length - 1] = { ...out.at(-1)!, eol };
        out.push({ body: row.body, eol });
      } else out.push({ body: row.body, eol });
    }
    const next = out.map((l) => l.body + l.eol).join("");
    let parsed: Env;
    try {
      parsed = parseEnv(next);
    } catch {
      continue;
    }
    if (parsed.MODEL !== model) continue;
    if (others.some((k) => parsed[k] !== before[k])) continue;
    if (Object.keys(parsed).some((k) => k !== "MODEL" && !(k in before))) continue;
    const tmp = `${envFile}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(tmp, "", { mode: 0o600, flag: "wx" });
      if (process.platform !== "win32") chmodSync(tmp, 0o600);
      await Bun.write(tmp, next); // written under 0o600: secrets are never briefly world-readable
      renameSync(tmp, envFile);
      return undefined;
    } catch (e) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* the original failure is the one to report */
      }
      return fail(clean(errText(e)));
    }
  }
  return fail("the model name cannot be quoted safely");
}

const STORE_DIAGNOSTIC = Symbol("xlr.storeDiagnostic");
const attachStoreDiagnostic = (err: Error): Error => {
  (err as Error & { [STORE_DIAGNOSTIC]?: boolean })[STORE_DIAGNOSTIC] = true;
  return err;
};
const isStoreDiagnostic = (e: unknown): boolean =>
  e instanceof Error && Boolean((e as Error & { [STORE_DIAGNOSTIC]?: boolean })[STORE_DIAGNOSTIC]);

// Config belongs to xlr: the file comes from `--config <file>` or the xlr dir, never from the cwd or the process
// env, because Bun loads a project's .env into process.env and a project must not redirect our config.
export async function resolveConfig(
  flags: { config?: string; setup?: boolean },
  ask: Ask,
  opts?: { nonInteractive?: boolean; print?: boolean; onWarning?: (msg: string) => void; write?: (s: string) => void },
) {
  const envFile = flags.config ?? join(import.meta.dir, "..", ".env");
  const write = opts?.write ?? defaultWrite;
  const warn = opts?.onWarning ?? ((msg: string) => write(`⚠ ${msg}\n`));
  const configOpts = opts?.print ? { safeErrors: true } : undefined;
  try {
    const st = await Bun.file(envFile)
      .stat()
      .catch((e) => {
        if (e?.code === "ENOENT") return undefined;
        throw e;
      });
    if (st && !st.isFile()) throw new Error("config path is not a file");
    if (!st && flags.config !== undefined && !flags.setup)
      throw new Error("config file not found; use --setup to create it");
    if (flags.setup) {
      if (st && parseApproval(await ask(`overwrite ${envFile}? [y/N] `)) !== "yes") process.exit(0);
      ensureWritable(envFile);
      await setup(envFile, ask, write);
      if (flags.config !== undefined)
        return {
          cfg: loadConfig(parseEnv(await Bun.file(envFile).text()), configOpts),
          envFile,
          providers: undefined,
          mode: "env" as const,
        };
      const ppNow = providersPath();
      let saved: { store: ProvidersStore; exists: boolean; warning?: string } | undefined;
      try {
        saved = await loadProviders(ppNow, configOpts);
      } catch (e) {
        write(`⚠ ${clean(errText(e))}\n`);
      }
      if (saved?.warning) write(`⚠ ${saved.warning}\n`);
      return {
        cfg: loadConfig(parseEnv(await Bun.file(envFile).text()), configOpts),
        envFile,
        providers: { path: ppNow, store: saved?.store ?? emptyStore() },
        mode: "env" as const,
      };
    }
    if (flags.config !== undefined) {
      return {
        cfg: loadConfig(parseEnv(await Bun.file(envFile).text()), configOpts),
        envFile,
        providers: undefined,
        mode: "env" as const,
      };
    }
    const pp = providersPath();
    let store: { store: ProvidersStore; exists: boolean; warning?: string };
    let storeError: Error | undefined;
    try {
      store = await loadProviders(pp, configOpts);
    } catch (e) {
      storeError = e instanceof Error ? e : new Error(errText(e));
      warn(clean(errText(e)));
      store = { store: emptyStore(), exists: true };
    }
    if (store.warning) warn(store.warning);
    const active = getActiveProvider(store.store);
    if (active) {
      const env = st ? parseEnv(await Bun.file(envFile).text()) : {};
      return {
        cfg: loadProfileConfig(env, active, configOpts),
        envFile,
        providers: { path: pp, store: store.store },
        mode: "profile" as const,
      };
    }
    if (st)
      return {
        cfg: loadConfig(parseEnv(await Bun.file(envFile).text()), configOpts),
        envFile,
        providers: { path: pp, store: store.store },
        mode: "env" as const,
      };
    if (opts?.nonInteractive) {
      // The invalid store is why no usable config exists: surface its value-free diagnostic as the primary error
      // instead of missing-.env guidance, and do not append the unrelated .env path to it.
      if (storeError) throw attachStoreDiagnostic(storeError);
      throw new Error("config file not found; use --setup to create it or configure a provider profile");
    }
    ensureWritable(envFile);
    await setup(envFile, ask, write);
    return {
      cfg: loadConfig(parseEnv(await Bun.file(envFile).text()), configOpts),
      envFile,
      providers: { path: pp, store: store.store },
      mode: "env" as const,
    };
  } catch (e) {
    if (opts?.nonInteractive) {
      if (isStoreDiagnostic(e)) throw e;
      throw new Error(`${errText(e)} (${envFile})`);
    }
    return defaultDie(e, ` (${envFile})`);
  }
}
