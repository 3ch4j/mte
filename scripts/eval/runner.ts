// The eval runner: instrumented providers, sandboxed temp HOME/cwd per suite, a bounded worker pool, failure isolation
// and the pass/fail gates. See docs/plan-context-eval-v2.md §3.7.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message, ToolSchema } from "../../src/provider.ts";
import { type Provider, createProvider as realCreateProvider } from "../../src/provider.ts";
import { loadProbes, resolveJudgeTarget, resolveTargets } from "./config.ts";
import { suiteByName } from "./scenarios.ts";
import { diffReports, judgeQualitative, redact, redactSecrets } from "./scoring.ts";
import {
  EVAL_SCHEMA_VERSION,
  type EvalCliOptions,
  type EvalReport,
  type EvalTarget,
  type Probe,
  type ProviderStats,
  type Sandbox,
  SESSION_REPLAY_SUITE,
  type SuiteContext,
  type SuiteName,
  type SuiteResult,
  SYNTHETIC_SUITES,
  type TargetRunResult,
} from "./types.ts";

// Wrap one provider and count calls, latency and the router's usage records. Each call is one async-generator run.
export function instrumentProvider(provider: Provider): { provider: Provider; stats: ProviderStats } {
  const stats: ProviderStats = {
    calls: 0,
    errors: 0,
    latencyMs: 0,
    latencies: [],
    promptTokens: [],
    completionTokens: [],
    cachedTokens: [],
    cacheHitRates: [],
  };
  const instrumented: Provider = async function* (messages: Message[], tools: ToolSchema[], signal: AbortSignal) {
    const start = performance.now();
    stats.calls++;
    try {
      for await (const ev of provider(messages, tools, signal)) {
        if (ev.type === "done" && ev.usage) {
          const usage = ev.usage;
          stats.promptTokens.push(usage.prompt_tokens);
          stats.completionTokens.push(usage.completion_tokens);
          if (usage.cached_tokens !== undefined) {
            stats.cachedTokens.push(usage.cached_tokens);
            if (usage.prompt_tokens > 0)
              stats.cacheHitRates.push(Math.min(1, Math.max(0, usage.cached_tokens / usage.prompt_tokens)));
          }
        }
        yield ev;
      }
    } catch (e) {
      stats.errors++;
      throw e;
    } finally {
      const elapsed = Math.max(0, performance.now() - start);
      stats.latencyMs += elapsed;
      stats.latencies.push(elapsed);
    }
  };
  return { provider: instrumented, stats };
}

// Fresh temp root + HOME + cwd per suite. Memory/session code writes `$HOME/.xlr/...` and `<cwd>/AGENTS.md` only, so the
// user's real `~/.xlr` is never reachable from a suite.
export async function createSandbox(root?: string): Promise<Sandbox> {
  const dir = await mkdtemp(join(root ?? tmpdir(), "xlr-eval-"));
  const home = join(dir, "home");
  const cwd = join(dir, "project");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  let cleaned = false;
  return {
    root: dir,
    home,
    cwd,
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    },
  };
}

// probes and invariants weigh equally; no checks at all counts as a full score.
const scoreOf = (probes: readonly { pass: boolean }[], invariants: readonly { pass: boolean }[]) => {
  const total = probes.length + invariants.length;
  if (total === 0) return 1;
  return (probes.filter((p) => p.pass).length + invariants.filter((i) => i.pass).length) / total;
};

export type SuiteRunDeps = {
  createProvider: (target: EvalTarget) => Provider;
  createJudgeProvider?: (target: EvalTarget) => Provider;
  judgeTarget?: EvalTarget;
  sessionPath?: string;
  probes?: Probe[];
  sandboxRoot?: string;
  signal?: AbortSignal;
};

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// Run exactly one suite in its own sandbox; a throw or a rejected run comes back as an isolated SuiteResult.
export async function runSuite(name: string, target: EvalTarget, deps: SuiteRunDeps): Promise<SuiteResult> {
  const definition = suiteByName(name);
  const started = performance.now();
  const secrets = [target.cfg.apiKey];
  if (!definition) {
    return {
      suite: name as SuiteResult["suite"],
      target: target.id,
      ok: false,
      score: 0,
      durationMs: 0,
      probes: [],
      invariants: [],
      pipelines: [],
      metrics: {},
      notes: [],
      error: `unknown suite "${name}"`,
    };
  }
  let sandbox: Sandbox | undefined;
  try {
    sandbox = await createSandbox(deps.sandboxRoot);
    const { provider, stats } = instrumentProvider(deps.createProvider(target));
    const signal = deps.signal ?? new AbortController().signal;
    const judge =
      deps.judgeTarget && deps.createJudgeProvider
        ? instrumentProvider(deps.createJudgeProvider(deps.judgeTarget)).provider
        : undefined;
    const ctx: SuiteContext = {
      provider,
      cwd: sandbox.cwd,
      home: sandbox.home,
      contextWindow: target.cfg.contextWindow,
      signal,
      stats,
      target,
      ...(judge ? { judge: (input) => judgeQualitative(judge, input, signal) } : {}),
      ...(deps.sessionPath ? { sessionPath: deps.sessionPath } : {}),
      ...(deps.probes ? { probes: deps.probes } : {}),
    };
    const outcome = await definition.run(ctx);
    const probes = outcome.probes ?? [];
    const invariants = outcome.invariants ?? [];
    return {
      suite: definition.name,
      target: target.id,
      ok: !outcome.error,
      score: scoreOf(probes, invariants),
      durationMs: Math.round(performance.now() - started),
      probes,
      invariants,
      pipelines: outcome.pipelines ?? [],
      metrics: outcome.metrics ?? {},
      notes: (outcome.notes ?? []).map((n) => redact(n, secrets)),
      ...(outcome.error ? { error: redact(outcome.error, secrets) } : {}),
    };
  } catch (e) {
    return {
      suite: definition.name,
      target: target.id,
      ok: false,
      score: 0,
      durationMs: Math.round(performance.now() - started),
      probes: [],
      invariants: [],
      pipelines: [],
      metrics: {},
      notes: [],
      error: redact(errorText(e).replace(/\s+/g, " ").trim(), secrets),
    };
  } finally {
    await sandbox?.cleanup().catch(() => {});
  }
}

export type RunnerDeps = {
  targets?: EvalTarget[];
  judgeTarget?: EvalTarget;
  createProvider?: (target: EvalTarget) => Provider;
  createJudgeProvider?: (target: EvalTarget) => Provider;
  baseline?: EvalReport;
  probes?: Probe[];
  sandboxRoot?: string;
  now?: () => Date;
  signal?: AbortSignal;
};

// A fixed-size worker pool: at most `limit` suites in flight, results returned in input order.
async function pool<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

const suiteNamesOf = (opts: EvalCliOptions): SuiteName[] =>
  opts.suites.length ? [...opts.suites] : [...SYNTHETIC_SUITES];

// Gate evaluation: a failed baseline diff (only when requested) and any target below --min-score.
export function evaluateGates(report: EvalReport, opts: EvalCliOptions): { passed: boolean; failures: string[] } {
  const failures: string[] = [];
  if (opts.failOnRegression && report.baseline) {
    for (const r of report.baseline.regressions) {
      failures.push(
        `regression: ${r.target}/${r.suite}${r.kind === "invariant" ? ` invariant ${r.name}` : ""} (${String(r.from)} -> ${String(r.to)})`,
      );
    }
  }
  if (opts.minScore !== undefined) {
    for (const target of report.targets) {
      if (target.score < opts.minScore)
        failures.push(`target ${target.id} score ${target.score.toFixed(3)} is below --min-score ${opts.minScore}`);
    }
  }
  return { passed: failures.length === 0, failures };
}

// Load + validate a previous report for --baseline.
export async function readEvalReport(path: string): Promise<EvalReport> {
  let text: string;
  try {
    text = await Bun.file(path).text();
  } catch (e) {
    throw new Error(`cannot read baseline file ${path}: ${errorText(e)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`invalid baseline file ${path}: not valid JSON`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    throw new Error(`invalid baseline file ${path}: expected a JSON object`);
  const report = raw as Partial<EvalReport>;
  if (report.schemaVersion !== EVAL_SCHEMA_VERSION) {
    throw new Error(
      `invalid baseline file ${path}: unsupported schemaVersion ${JSON.stringify(report.schemaVersion)} (expected ${EVAL_SCHEMA_VERSION})`,
    );
  }
  if (!Array.isArray(report.targets)) throw new Error(`invalid baseline file ${path}: targets must be an array`);
  for (const [i, target] of report.targets.entries()) {
    if (target === null || typeof target !== "object" || typeof (target as { id?: unknown }).id !== "string") {
      throw new Error(`invalid baseline file ${path}: targets[${i}] has no string id`);
    }
    const suites = (target as { suites?: unknown }).suites;
    if (!Array.isArray(suites)) {
      throw new Error(`invalid baseline file ${path}: targets[${i}].suites must be an array`);
    }
    for (const [j, suite] of suites.entries()) {
      const where = `invalid baseline file ${path}: targets[${i}].suites[${j}]`;
      if (suite === null || typeof suite !== "object" || Array.isArray(suite))
        throw new Error(`${where} is not an object`);
      const entry = suite as { suite?: unknown; score?: unknown; invariants?: unknown };
      if (typeof entry.suite !== "string") throw new Error(`${where} has no string suite name`);
      if (typeof entry.score !== "number" || !Number.isFinite(entry.score))
        throw new Error(`${where} has no finite numeric score`);
      if (!Array.isArray(entry.invariants)) throw new Error(`${where}.invariants must be an array`);
    }
  }
  return report as EvalReport;
}

function validateOptions(opts: EvalCliOptions) {
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1)
    throw new Error("--concurrency must be an integer >= 1");
  if (!Number.isFinite(opts.tolerance) || opts.tolerance < 0 || opts.tolerance > 1)
    throw new Error("--tolerance must be between 0 and 1");
  if (opts.minScore !== undefined && (!Number.isFinite(opts.minScore) || opts.minScore < 0 || opts.minScore > 1)) {
    throw new Error("--min-score must be between 0 and 1");
  }
  const names = suiteNamesOf(opts);
  if (names.includes(SESSION_REPLAY_SUITE) && !opts.session)
    throw new Error('suite "session-replay" requires --session <path.jsonl>');
}

// Run every target × suite, diff the baseline (when set), gate and assemble a schema v2 report.
export async function runEval(opts: EvalCliOptions, deps: RunnerDeps = {}): Promise<EvalReport> {
  validateOptions(opts);
  // Targets, the judge and custom probes resolve exactly like the CLI does when the caller does not inject them.
  const targets = deps.targets ?? (await resolveTargets(opts));
  if (!targets.length) throw new Error("no eval targets resolved");
  const noModel = targets.find((t) => !t.model.trim() || !t.cfg.model.trim());
  if (noModel) throw new Error(`no model selected for target "${noModel.id}": pass --model <id> before any request`);
  const judgeTarget = opts.judge ? (deps.judgeTarget ?? (await resolveJudgeTarget(opts, targets[0]!))) : undefined;
  const createProvider = deps.createProvider ?? ((target: EvalTarget) => realCreateProvider(target.cfg));
  const createJudgeProvider = deps.createJudgeProvider ?? ((target: EvalTarget) => realCreateProvider(target.cfg));
  const now = deps.now ?? (() => new Date());
  const suiteNames = suiteNamesOf(opts);
  const baseline = deps.baseline ?? (opts.baseline !== undefined ? await readEvalReport(opts.baseline) : undefined);
  const judgeWanted = judgeTarget !== undefined;
  const customProbes = deps.probes ?? (opts.probes !== undefined ? await loadProbes(opts.probes) : undefined);

  const targetResults: TargetRunResult[] = [];
  for (const target of targets) {
    const started = performance.now();
    const runs = await pool(suiteNames, opts.concurrency, (name) =>
      runSuite(name, target, {
        createProvider,
        ...(judgeWanted ? { createJudgeProvider, judgeTarget: judgeTarget! } : {}),
        ...(opts.session ? { sessionPath: opts.session } : {}),
        ...(customProbes ? { probes: customProbes } : {}),
        ...(deps.sandboxRoot ? { sandboxRoot: deps.sandboxRoot } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
      }),
    );
    targetResults.push({
      id: target.id,
      ...(target.profile !== undefined ? { profile: target.profile } : {}),
      model: target.model,
      score: runs.length ? runs.reduce((n, r) => n + r.score, 0) / runs.length : 1,
      durationMs: Math.round(performance.now() - started),
      suites: runs,
    });
  }

  const report: EvalReport = {
    schemaVersion: EVAL_SCHEMA_VERSION,
    generatedAt: now().toISOString(),
    options: { suites: suiteNames, concurrency: opts.concurrency, tolerance: opts.tolerance, judge: opts.judge },
    ...(judgeTarget
      ? {
          judge: {
            model: judgeTarget.model,
            ...(judgeTarget.profile !== undefined ? { profile: judgeTarget.profile } : {}),
          },
        }
      : {}),
    targets: targetResults,
    ...(baseline
      ? {
          baseline: diffReports(
            {
              schemaVersion: EVAL_SCHEMA_VERSION,
              generatedAt: "",
              options: {
                suites: suiteNames,
                concurrency: opts.concurrency,
                tolerance: opts.tolerance,
                judge: opts.judge,
              },
              targets: targetResults,
              gates: { failOnRegression: false, passed: true, failures: [] },
            },
            baseline,
            opts.tolerance,
          ),
        }
      : {}),
    gates: {
      ...(opts.minScore !== undefined ? { minScore: opts.minScore } : {}),
      failOnRegression: opts.failOnRegression,
      passed: true,
      failures: [],
    },
  };
  const gates = evaluateGates(report, opts);
  report.gates.passed = gates.passed;
  report.gates.failures = gates.failures;
  // The report boundary scrubs every resolved key: a caller that serializes the report itself is safe too.
  const secrets = [...targets, ...(judgeTarget ? [judgeTarget] : [])]
    .map((t) => t.cfg.apiKey)
    .filter((k) => k.length > 0);
  return redactSecrets(report, secrets) as EvalReport;
}
