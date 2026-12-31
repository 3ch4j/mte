// Eval CLI flags + target resolution. See docs/plan-context-eval-v2.md §3.1/§3.2.
// Config belongs to xlr: the repo `.env` and `~/.xlr/providers.json` only, never the cwd `.env` or `process.env`.
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { type Config, loadConfig, loadProfileConfig } from "../../src/index.ts";
import {
  getActiveProvider,
  type LoadedProviders,
  loadProviders,
  type ProviderProfile,
  type ProvidersStore,
  providersPath,
} from "../../src/providers.ts";
import type { EvalCliOptions, EvalTarget, Probe, SuiteName } from "./types.ts";
import { SESSION_REPLAY_SUITE, SUITE_NAMES, SYNTHETIC_SUITES } from "./types.ts";

type Env = Record<string, string | undefined>;

export const EVAL_USAGE = [
  "usage: bun run eval:context [options]",
  "  --config <env>             custom .env file (bypasses providers.json unless --profile/--profiles is given)",
  "  --profile <name>           provider profile from ~/.xlr/providers.json",
  "  --profiles <a,b>           several provider profiles (A/B matrix)",
  "  --model <id>               model override",
  "  --models <a,b>             several models (A/B matrix)",
  "  --suite <a,b>              subset of the suites (default: all six synthetic suites)",
  "  --list                     list suites and exit",
  "  --session <path.jsonl>     replay a real session (adds the session-replay suite)",
  "  --probes <path.json>       custom probes for --session",
  "  --judge                    judge compaction summaries and continuity answers",
  "  --judge-model <id>         judge model override (implies --judge)",
  "  --judge-profile <name>     judge provider profile (implies --judge)",
  "  --baseline <path.json>     diff the report against a previous one",
  "  --tolerance <0..1>         allowed score drop (default 0.05)",
  "  --out <path.json>          write the EvalReport JSON",
  "  --html <path.html>         write a self-contained HTML report",
  "  --concurrency <N>          suites to run at once (default 1)",
  "  --fail-on-regression       exit 1 when --baseline detects a regression",
  "  --min-score <0..1>         exit 1 when a target scores below the threshold",
].join("\n");

const num = (name: string, raw: string, min: number, max: number): number => {
  const v = Number(raw);
  if (!/^-?\d+(?:\.\d+)?$/.test(raw.trim()) || !Number.isFinite(v) || v < min || v > max) {
    throw new Error(`--${name} must be a number between ${min} and ${max} (got "${raw}")\n${EVAL_USAGE}`);
  }
  return v;
};

const positiveInt = (name: string, raw: string): number => {
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < 1)
    throw new Error(`--${name} must be an integer >= 1 (got "${raw}")\n${EVAL_USAGE}`);
  return Number(raw);
};

const splitList = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

// A list flag that was passed must name at least one item: `--suite ","` is a usage error, never "not set".
const list = (name: string, raw: string | undefined): string[] => {
  if (raw === undefined) return [];
  const items = splitList(raw);
  if (!items.length) throw new Error(`--${name} must contain at least one item\n${EVAL_USAGE}`);
  return items;
};

const dedupe = (items: readonly string[]): string[] => [...new Set(items)];

// The suite names a comma list names, validated against SUITE_NAMES. Omitted means every synthetic suite.
function parseSuites(raw: string | undefined): SuiteName[] {
  if (raw === undefined) return [...SYNTHETIC_SUITES];
  const names = splitList(raw);
  if (!names.length) throw new Error(`--suite must contain at least one item\n${EVAL_USAGE}`);
  const unknown = names.find((n) => !(SUITE_NAMES as readonly string[]).includes(n));
  if (unknown !== undefined)
    throw new Error(`unknown suite "${unknown}" (available: ${SUITE_NAMES.join(", ")})\n${EVAL_USAGE}`);
  return dedupe(names) as SuiteName[];
}

// Every flag the CLI accepts. A parse failure is a usage error (exit 2), never a config error.
export function parseEvalArgs(argv: readonly string[]): EvalCliOptions {
  let values: Record<string, string | boolean | undefined>;
  try {
    const parsed = parseArgs({
      args: [...argv],
      strict: true,
      options: {
        config: { type: "string" },
        profile: { type: "string" },
        profiles: { type: "string" },
        model: { type: "string" },
        models: { type: "string" },
        suite: { type: "string" },
        list: { type: "boolean" },
        session: { type: "string" },
        probes: { type: "string" },
        judge: { type: "boolean" },
        "judge-model": { type: "string" },
        "judge-profile": { type: "string" },
        baseline: { type: "string" },
        tolerance: { type: "string" },
        out: { type: "string" },
        html: { type: "string" },
        concurrency: { type: "string" },
        "fail-on-regression": { type: "boolean" },
        "min-score": { type: "string" },
      },
    });
    values = parsed.values as Record<string, string | boolean | undefined>;
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : String(e)}\n${EVAL_USAGE}`);
  }
  const str = (key: string): string | undefined => {
    const v = values[key];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || v.trim() === "") throw new Error(`--${key} needs a value\n${EVAL_USAGE}`);
    return v.trim();
  };
  const profile = str("profile");
  const profiles = dedupe([...list("profile", profile), ...list("profiles", str("profiles"))]);
  const model = str("model");
  const models = dedupe([...list("model", model), ...list("models", str("models"))]);
  const session = str("session");
  const probes = str("probes");
  if (probes !== undefined && session === undefined)
    throw new Error(`--probes requires --session <path.jsonl>\n${EVAL_USAGE}`);
  const suites = parseSuites(str("suite"));
  const judgeModel = str("judge-model");
  const judgeProfile = str("judge-profile");
  if (suites.includes(SESSION_REPLAY_SUITE) && session === undefined) {
    throw new Error(`suite "session-replay" requires --session <path.jsonl>\n${EVAL_USAGE}`);
  }
  if (session !== undefined && !suites.includes(SESSION_REPLAY_SUITE)) suites.push(SESSION_REPLAY_SUITE);
  const tolerance = values.tolerance === undefined ? 0.05 : num("tolerance", String(values.tolerance), 0, 1);
  const minScore = values["min-score"] === undefined ? undefined : num("min-score", String(values["min-score"]), 0, 1);
  const concurrency = values.concurrency === undefined ? 1 : positiveInt("concurrency", String(values.concurrency));
  return {
    config: str("config"),
    profile,
    profiles,
    model,
    models,
    suites,
    list: values.list === true,
    session,
    probes,
    judge: values.judge === true || judgeModel !== undefined || judgeProfile !== undefined,
    judgeModel,
    judgeProfile,
    baseline: str("baseline"),
    tolerance,
    out: str("out"),
    html: str("html"),
    concurrency,
    failOnRegression: values["fail-on-regression"] === true,
    minScore,
  };
}

export type ConfigDeps = {
  home?: string;
  providersPath?: (home?: string) => string;
  loadProviders?: (path: string) => Promise<LoadedProviders>;
  loadConfig?: (env: Env) => Config;
  loadProfileConfig?: (env: Env, profile: ProviderProfile) => Config;
  readText?: (path: string) => Promise<string>;
  envFile?: string;
};

type ResolvedDeps = Required<
  Pick<
    ConfigDeps,
    "home" | "providersPath" | "loadProviders" | "loadConfig" | "loadProfileConfig" | "readText" | "envFile"
  >
>;

function depsOf(deps?: ConfigDeps): ResolvedDeps {
  return {
    home: deps?.home ?? homedir(),
    providersPath: deps?.providersPath ?? providersPath,
    loadProviders: deps?.loadProviders ?? loadProviders,
    loadConfig: deps?.loadConfig ?? loadConfig,
    loadProfileConfig: deps?.loadProfileConfig ?? loadProfileConfig,
    readText: deps?.readText ?? ((path) => Bun.file(path).text()),
    envFile: deps?.envFile ?? join(import.meta.dir, "..", "..", ".env"),
  };
}

const isEnoent = (e: unknown): boolean =>
  typeof e === "object" && e !== null && "code" in e && (e as { code?: unknown }).code === "ENOENT";

// The repo .env is optional: a provider profile drives the session without one. Any other read error is fatal.
async function optionalEnv(path: string, deps: ResolvedDeps): Promise<Env> {
  try {
    return parseEnv(await deps.readText(path));
  } catch (e) {
    if (isEnoent(e)) return {};
    throw new Error(`cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function requiredEnv(path: string, deps: ResolvedDeps): Promise<Env> {
  try {
    return parseEnv(await deps.readText(path));
  } catch (e) {
    if (isEnoent(e)) throw new Error(`config file not found: ${path} (run xlr --setup or save a provider profile)`);
    throw new Error(`cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// A profile supplies the router; the "optional settings" .env is the explicit --config when one was given, else the repo one.
const settingsEnv = (opts: EvalCliOptions, deps: ResolvedDeps): Promise<Env> =>
  opts.config !== undefined ? requiredEnv(opts.config, deps) : optionalEnv(deps.envFile, deps);

export function targetId(profile: string | undefined, model: string): string {
  return `${profile ?? "env"}:${model}`;
}

function effectiveModels(opts: EvalCliOptions, cfg: Config, where: string): string[] {
  // `--models` wins over `--model`; parseEvalArgs combines them, but a direct caller may set either.
  const requested = dedupe([...opts.models, ...splitList(opts.model)]);
  const models = requested.length ? requested : cfg.model.trim() ? [cfg.model.trim()] : [];
  if (!models.length) throw new Error(`no model selected: pass --model <id> or set MODEL in ${where}`);
  return models;
}

function withModel(cfg: Config, model: string): Config {
  return { ...cfg, model };
}

async function loadStore(home: string, deps: ResolvedDeps): Promise<{ store: ProvidersStore; path: string }> {
  const path = deps.providersPath(home);
  const loaded = await deps.loadProviders(path);
  return { store: loaded.store, path };
}

function profileByName(profiles: readonly ProviderProfile[], name: string, path: string): ProviderProfile {
  const found = profiles.find((p) => p.name === name);
  if (!found) throw new Error(`unknown provider profile "${name}" in ${path}`);
  return found;
}

// Resolve every target the run will exercise: profiles × models, a single config, or the active profile.
export async function resolveTargets(opts: EvalCliOptions, deps?: ConfigDeps): Promise<EvalTarget[]> {
  const d = depsOf(deps);
  const wanted = dedupe([...opts.profiles, ...splitList(opts.profile)]);
  const targets: EvalTarget[] = [];
  const push = (target: EvalTarget) => {
    if (!targets.some((t) => t.id === target.id)) targets.push(target);
  };

  if (wanted.length) {
    const { store, path } = await loadStore(d.home, d);
    const env = await settingsEnv(opts, d);
    for (const name of wanted) {
      const profile = profileByName(store.providers, name, path);
      const cfg = d.loadProfileConfig(env, profile);
      for (const model of effectiveModels(opts, cfg, `provider profile "${name}"`)) {
        push({ id: targetId(name, model), profile: name, model, cfg: withModel(cfg, model) });
      }
    }
    return targets;
  }

  if (opts.config !== undefined) {
    const env = await requiredEnv(opts.config, d);
    const cfg = d.loadConfig(env);
    for (const model of effectiveModels(opts, cfg, opts.config)) {
      push({ id: targetId(undefined, model), model, cfg: withModel(cfg, model) });
    }
    return targets;
  }

  const { store } = await loadStore(d.home, d);
  const active = getActiveProvider(store);
  if (active) {
    const env = await optionalEnv(d.envFile, d); // no --config can reach here (branch 3)
    const cfg = d.loadProfileConfig(env, active);
    for (const model of effectiveModels(opts, cfg, `provider profile "${active.name}"`)) {
      push({ id: targetId(active.name, model), profile: active.name, model, cfg: withModel(cfg, model) });
    }
    return targets;
  }
  const env = await requiredEnv(d.envFile, d);
  const cfg = d.loadConfig(env);
  for (const model of effectiveModels(opts, cfg, d.envFile)) {
    push({ id: targetId(undefined, model), model, cfg: withModel(cfg, model) });
  }
  return targets;
}

// The judge runs on a provider of its own: its profile wins, then its model, else the active target.
export async function resolveJudgeTarget(
  opts: EvalCliOptions,
  fallbackTarget: EvalTarget,
  deps?: ConfigDeps,
): Promise<EvalTarget> {
  const d = depsOf(deps);
  if (opts.judgeProfile !== undefined) {
    const { store, path } = await loadStore(d.home, d);
    const profile = profileByName(store.providers, opts.judgeProfile, path);
    const env = await settingsEnv(opts, d);
    const cfg = d.loadProfileConfig(env, profile);
    const model = opts.judgeModel?.trim() || cfg.model.trim();
    if (!model)
      throw new Error(
        `no judge model selected: pass --judge-model <id> or set MODEL on provider profile "${profile.name}"`,
      );
    return { id: targetId(profile.name, model), profile: profile.name, model, cfg: withModel(cfg, model) };
  }
  if (opts.judgeModel !== undefined) {
    const model = opts.judgeModel.trim();
    if (!model) throw new Error("--judge-model needs a value");
    return {
      id: targetId(fallbackTarget.profile, model),
      profile: fallbackTarget.profile,
      model,
      cfg: withModel(fallbackTarget.cfg, model),
    };
  }
  return { ...fallbackTarget, cfg: { ...fallbackTarget.cfg, model: fallbackTarget.model } };
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

// Custom probes: `[{ id?, question, need, avoid?, regexNeed?, regexAvoid?, kind? }]`.
export async function loadProbes(path: string): Promise<Probe[]> {
  let text: string;
  try {
    text = await Bun.file(path).text();
  } catch (e) {
    throw new Error(`cannot read probes file ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`invalid probes file ${path}: not valid JSON`);
  }
  if (!Array.isArray(raw)) throw new Error(`invalid probes file ${path}: expected a JSON array`);
  const out: Probe[] = [];
  for (const [i, item] of raw.entries()) {
    const where = `invalid probes file ${path}: item ${i}`;
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new Error(`${where} is not an object`);
    const o = item as Record<string, unknown>;
    if (typeof o.question !== "string" || !o.question.trim()) throw new Error(`${where} needs a non-empty "question"`);
    if (!isStringArray(o.need) || !o.need.length || o.need.some((s) => !s))
      throw new Error(`${where} needs a non-empty "need" string array`);
    if (o.id !== undefined && typeof o.id !== "string") throw new Error(`${where} has a non-string "id"`);
    if (o.avoid !== undefined && !isStringArray(o.avoid)) throw new Error(`${where} has a non-string-array "avoid"`);
    if (o.regexNeed !== undefined && !isStringArray(o.regexNeed))
      throw new Error(`${where} has a non-string-array "regexNeed"`);
    if (o.regexAvoid !== undefined && !isStringArray(o.regexAvoid))
      throw new Error(`${where} has a non-string-array "regexAvoid"`);
    if (o.kind !== undefined && o.kind !== "fact" && o.kind !== "continuity")
      throw new Error(`${where} has an invalid "kind"`);
    for (const pattern of [
      ...((o.regexNeed as string[] | undefined) ?? []),
      ...((o.regexAvoid as string[] | undefined) ?? []),
    ]) {
      try {
        new RegExp(pattern, "i");
      } catch {
        throw new Error(`${where} has an invalid regex "${pattern}"`);
      }
    }
    out.push({
      ...(typeof o.id === "string" ? { id: o.id } : {}),
      question: o.question,
      need: o.need,
      ...(o.avoid ? { avoid: o.avoid as string[] } : {}),
      ...(o.regexNeed ? { regexNeed: o.regexNeed as string[] } : {}),
      ...(o.regexAvoid ? { regexAvoid: o.regexAvoid as string[] } : {}),
      ...(o.kind ? { kind: o.kind as "fact" | "continuity" } : {}),
    });
  }
  return out;
}
