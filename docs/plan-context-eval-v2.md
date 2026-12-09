# Plan: Context Eval v2 — Synthetic Eval Suites, Judge & Baseline Regression (`feat/context-eval-v2`)

> **Status:** **Approved** (owner sign-off 2026-12-10, granted with the implementation brief). This plan authorizes adding `Step 5d: Context Eval v2` to `docs/roadmap.md`.
> **Primary readers:** Owner, Coordinator, Implementer.
> **Target branch:** `feat/context-eval-v2` off `feat/memory-v2` (which already contains Step 5a Context Resilience and Step 5c Memory v2).
> **Prerequisites to read first:** `CLAUDE.md`, `docs/architecture.md` §1/§5/§6/§8, `docs/plan-memory-context.md` §5.6, `docs/plan-context-resilience.md`, `docs/plan-memory-v2.md`, `scripts/eval-context.ts`, `src/context.ts`, `src/memory.ts`, `src/session.ts`, `src/prompt.ts`, `src/providers.ts`, `src/agent.ts`, `src/index.ts`.

---

## 1. Goal & Acceptance Criteria (Definition of Done)

**Goal:** Turn the opt-in `bun run eval:context` script into a deterministic, offline-testable evaluation harness (schema v2) that measures the context engine and memory v2 end-to-end: six synthetic suites plus real-session replay, structural invariants, deterministic probe scoring, an optional qualitative judge for summaries/continuity, per-target A/B matrices, JSON/HTML reports, baseline regression diffs and pass/fail gates.

**Done when all boxes are checked:**
- [ ] `scripts/eval-context.ts` is a thin CLI entrypoint (still `bun run eval:context`) with the exact flags/exit codes in §3.1.
- [ ] `scripts/eval/types.ts`: shared plain types, `EVAL_SCHEMA_VERSION = 2`, suite names, `EvalReport` with `schemaVersion: 2`, `BaselineDiff`.
- [ ] `scripts/eval/config.ts`: `parseEvalArgs`, `resolveTargets`, `resolveJudgeTarget`, `loadProbes` with the precedence in §3.2 (reusing `src/index.ts` + `src/providers.ts`; no config is ever read from `process.env` or the cwd `.env`).
- [ ] `scripts/eval/scenarios.ts`: the six deterministic synthetic suites and `session-replay` (§3.5), all offline.
- [ ] `scripts/eval/scoring.ts`: `scoreProbe`, `checkStructuralInvariants`, `judgeQualitative` (strict JSON, fenced output, graceful degradation), `diffReports` (§3.6).
- [ ] `scripts/eval/runner.ts`: instrumented provider (latency/calls/usage), fresh temp `HOME` + temp `cwd` per suite with cleanup in `finally`, sequential default + `--concurrency N` worker pool, per-suite error isolation, gate evaluation, JSON report loading (§3.7).
- [ ] `scripts/eval/report.ts`: Markdown (single target + A/B matrix + baseline diff), zero-dependency HTML (strict escaping), JSON serialization and secret redaction (§3.8).
- [ ] Strict sandboxing: every memory-writing suite uses `mkdtemp` `HOME` + `cwd` and never touches the user's real `~/.mte/memory/` or sessions; all tests run 100% offline with scripted fake providers.
- [ ] No `apiKey`, auth header value or raw `.env` content appears in stdout, JSON or HTML (report-time redaction).
- [ ] `test/eval-context-v2.test.ts` (`L1`–`L4`) passes; `bun test` passes 3 consecutive runs; `bun run typecheck` passes; `bun run eval:context --list` exits 0.
- [ ] Runtime files `src/context.ts`, `src/memory.ts`, `src/session.ts`, `src/providers.ts`, `src/agent.ts`, `src/prompt.ts` are **not modified**.

---

## 2. Out of Scope

Do **not** implement any of the following:
- Any runtime change to `src/context.ts`, `src/memory.ts`, `src/session.ts`, `src/providers.ts`, `src/agent.ts`, `src/prompt.ts`, or `src/index.ts` behavior.
- New dependencies beyond Bun and git; no HTML template library, no CSS framework, no external judge SDK.
- Network in `bun test`: no real router, no real session, no real `~/.mte`.
- Embeddings/vector stores, periodic eval scheduling, CI wiring, or a web dashboard.
- New memory semantics: the suites exercise `distillMemoryFromSummary`, `recallMemory`, `appendMemoryNote`, `readCombinedMemoryIndex` exactly as they exist on `feat/memory-v2`.

---

## 3. Exact Contracts

### 3.1 CLI (`scripts/eval-context.ts`)

`bun run eval:context` parses `process.argv.slice(2)`; a parse error prints `eval:context: <message>` plus usage and exits `2`.

| Flag | Contract |
|---|---|
| `--config <env>` | Custom `.env` file. Overrides the default `<repo>/.env` and bypasses `providers.json` unless `--profile`/`--profiles` is also given. |
| `--profile <name>` | Select one provider profile from `~/.mte/providers.json` (overrides `--config`). |
| `--profiles <a,b>` | Select one or more profiles. `--profile` and `--profiles` combine and deduplicate. |
| `--model <id>` | Model override. |
| `--models <a,b>` | A/B matrix over models (cross product with profiles). `--model` and `--models` combine and deduplicate. |
| `--suite <a,b>` | Comma-separated subset of the six synthetic suites. Default: all six. |
| `--list` | Print `name — description` for every suite (including `session-replay`) and exit `0` without loading config. |
| `--session <path.jsonl>` | Replay a real session via `loadSession()` + `buildSessionContext()`. Automatically adds `session-replay` to the suite set. |
| `--probes <path.json>` | Custom `Probe[]` JSON for `--session`; requires `--session` (usage error otherwise). |
| `--judge` | Enable qualitative judging only for compaction summaries and `kind: "continuity"` answers. |
| `--judge-model <id>` | Judge model override; implies `--judge`. |
| `--judge-profile <name>` | Judge provider profile; implies `--judge`. |
| `--baseline <path.json>` | Load a previous `EvalReport` (`schemaVersion: 2`) and diff it against the current report. |
| `--tolerance <0..1>` | Allowed numeric score drop before a regression is flagged. Default `0.05`. |
| `--out <path.json>` | Write the `EvalReport` JSON (schema v2, redacted). |
| `--html <path.html>` | Write a self-contained HTML report (redacted). |
| `--concurrency <N>` | Positive integer `>= 1` (default `1`, sequential/rate-limit safe). |
| `--fail-on-regression` | Exit `1` if the baseline diff contains any regression. Allowed without `--baseline` (no-op). |
| `--min-score <0..1>` | Exit `1` if any target's overall score is below the threshold. |

**Exit codes:** `0` normal completion (all gates pass); `2` invalid CLI args/usage (including an unknown flag, an out-of-range `--tolerance`/`--min-score`, a non-integer `--concurrency`, an empty list, an unknown suite, or `--probes` without `--session`); `1` config/file/fatal error (unreadable `.env`, unknown profile, corrupt baseline/probes/session, empty model) or a failed `--fail-on-regression` / `--min-score` gate.

The CLI never prints a key: report formatting receives the resolved `apiKey` values as `secrets` and redacts them. Config errors name the file, never its contents.

### 3.2 Config resolution (`scripts/eval/config.ts`)

```ts
export type ConfigDeps = {
  home?: string; // default homedir()
  providersPath?: (home?: string) => string; // default src/providers.ts providersPath
  loadProviders?: (path: string) => Promise<LoadedProviders>; // default src/providers.ts loadProviders
  loadConfig?: (env: Env) => Config; // default src/index.ts loadConfig
  loadProfileConfig?: (env: Env, profile: ProviderProfile) => Config; // default src/index.ts loadProfileConfig
  readText?: (path: string) => Promise<string>; // default Bun.file(path).text()
  envFile?: string; // default join(import.meta.dir, "..", "..", ".env")
};

export function parseEvalArgs(argv: string[]): EvalCliOptions;
export async function resolveTargets(opts: EvalCliOptions, deps?: ConfigDeps): Promise<EvalTarget[]>;
export async function resolveJudgeTarget(opts: EvalCliOptions, fallbackTarget: EvalTarget, deps?: ConfigDeps): Promise<EvalTarget>;
export async function loadProbes(path: string): Promise<Probe[]>;
export function targetId(profile: string | undefined, model: string): string; // `${profile ?? "env"}:${model}`
export const EVAL_USAGE: string;
```

**Precedence (exact):**
1. If `opts.profiles` (or combined `--profile`) is non-empty: load `~/.mte/providers.json` via `loadProviders(providersPath(home))`, require every named profile to exist, read the repo `.env` when it exists (optional settings only; missing is `{}`), and build each target with `loadProfileConfig(env, profile)`. Missing profile → `unknown provider profile "<name>" in <providers path>`. A profile with no model and no `--model`/`--models` → `provider profile "<name>" has no model; pass --model <id>`.
2. Else if `opts.config` is set: read that file (missing/unreadable → error naming the path), `loadConfig(parseEnv(text))`. Empty model → `no model selected: pass --model <id> or set MODEL in <config path>`.
3. Else: try the active profile: `loadProviders(providersPath(home))` (missing store is empty; a corrupt store's own error propagates), `getActiveProvider()`. If active, repo `.env` is optional and `loadProfileConfig(env, active)` is used. If no active profile, the repo `.env` is required: `loadConfig(parseEnv(text))`; a missing file → `config file not found: <path> (run mte --setup or save a provider profile)`, any other read error names the path.
4. Models: `opts.models` when non-empty, else `opts.model`, else the config's `model`. Every target's `cfg.model` is the effective model. Targets are the profile × model cross product, deduplicated by `targetId`.
5. Empty model is always refused **before** any provider is created or any request is sent.

`resolveJudgeTarget(opts, fallbackTarget, deps)`:
- `--judge-profile` wins: load that profile (same store/env rules), model = `--judge-model` ?? profile model; empty model → clear error.
- Else `--judge-model`: return a copy of `fallbackTarget` with `cfg.model` and `model` replaced.
- Else return `fallbackTarget` unchanged.

`loadProbes(path)`: JSON array of objects; each item requires a non-empty `question` string and a non-empty string array `need`; optional `id` string, `avoid`/`regexNeed`/`regexAvoid` string arrays, and `kind: "fact" | "continuity"`; every regex must compile. Invalid JSON/shape/regex → `invalid probes file <path>: <reason>`.

### 3.3 `scripts/eval/types.ts`

```ts
export const EVAL_SCHEMA_VERSION = 2;
export const SYNTHETIC_SUITES = ["compaction-basic", "compaction-split", "compaction-multiround", "memory-flush", "memory-recall", "cache-stability"] as const;
export const SESSION_REPLAY_SUITE = "session-replay";
export const SUITE_NAMES = [...SYNTHETIC_SUITES, SESSION_REPLAY_SUITE] as const;
export type SuiteName = (typeof SUITE_NAMES)[number];

export type Probe = {
  id?: string;
  question: string;
  need: string[];
  avoid?: string[];
  regexNeed?: string[];
  regexAvoid?: string[];
  kind?: "fact" | "continuity";
};

export type EvalCliOptions = {
  config?: string;
  profile?: string;
  profiles: string[];
  model?: string;
  models: string[];
  suites: SuiteName[];
  list: boolean;
  session?: string;
  probes?: string;
  judge: boolean;
  judgeModel?: string;
  judgeProfile?: string;
  baseline?: string;
  tolerance: number; // default 0.05
  out?: string;
  html?: string;
  concurrency: number; // default 1
  failOnRegression: boolean;
  minScore?: number;
};

export type EvalTarget = { id: string; profile?: string; model: string; cfg: Config };

export type JudgeScore = {
  ok: boolean;
  faithfulness?: number; // 1..5
  continuity?: number; // 1..5
  rationale?: string;
  error?: string;
};

export type ProbeResult = {
  id?: string;
  question: string;
  answer: string;
  pass: boolean;
  need: string[];
  avoid?: string[];
  regexNeed?: string[];
  regexAvoid?: string[];
  missing: string[];
  matchedAvoid: string[];
  kind?: "fact" | "continuity";
  judge?: JudgeScore;
};

export type InvariantResult = { name: string; pass: boolean; detail?: string };

export type PipelineMetrics = {
  name: string;
  score: number; // passed probes / probe count (1 when none)
  probes: ProbeResult[];
  invariants: InvariantResult[];
  tokensBefore: number;
  tokensAfter: number;
  reductionPercent: number; // 0..100 rounded
  chunks: number;
  calls: number;
  latencyMs: number;
  cacheHitRate?: number;
  peakCacheHitRate?: number;
  split?: boolean;
  skipped?: boolean;
  warning?: string;
  judge?: JudgeScore;
};

export type SuiteOutcome = {
  probes?: ProbeResult[];
  invariants?: InvariantResult[];
  pipelines?: PipelineMetrics[];
  metrics?: Record<string, number | string | boolean | undefined>;
  notes?: string[];
  error?: string;
};

export type SuiteResult = {
  suite: SuiteName;
  target: string;
  ok: boolean;
  score: number; // 0..1 over probes + invariants
  durationMs: number;
  probes: ProbeResult[];
  invariants: InvariantResult[];
  pipelines: PipelineMetrics[];
  metrics: Record<string, number | string | boolean | undefined>;
  notes: string[];
  error?: string;
};

export type TargetRunResult = {
  id: string;
  profile?: string;
  model: string;
  score: number; // mean suite score
  durationMs: number;
  suites: SuiteResult[];
};

export type DiffEntry = {
  target: string;
  suite: string;
  kind: "score" | "invariant";
  name?: string; // invariant name
  from?: number | boolean;
  to?: number | boolean;
  delta?: number;
};

export type BaselineDiff = {
  tolerance: number;
  regressions: DiffEntry[];
  improvements: DiffEntry[];
  unchanged: number;
  hardRegressions: number; // invariant pass -> fail
  passed: boolean; // regressions.length === 0
};

export type EvalReport = {
  schemaVersion: 2;
  generatedAt: string;
  options: { suites: SuiteName[]; concurrency: number; tolerance: number; judge: boolean };
  judge?: { model: string; profile?: string };
  targets: TargetRunResult[];
  baseline?: BaselineDiff;
  gates: { minScore?: number; failOnRegression: boolean; passed: boolean; failures: string[] };
};

export type Sandbox = { root: string; home: string; cwd: string; cleanup(): Promise<void> };

export type ProviderStats = {
  calls: number;
  errors: number;
  latencyMs: number; // sum
  latencies: number[]; // per provider call
  promptTokens: number[]; // per usage record
  completionTokens: number[];
  cachedTokens: number[];
  cacheHitRates: number[]; // cached/prompt when both are present, clamped to 0..1
};
```

### 3.4 `scripts/eval/scoring.ts`

```ts
export function scoreProbe(answer: string, probe: Probe): ProbeResult;
export function checkStructuralInvariants(messages: readonly Message[]): InvariantResult[];
export function parseJudgeOutput(text: string): JudgeScore;
export async function judgeQualitative(
  provider: Provider,
  input: { kind: "summary" | "continuity"; text: string; question?: string },
  signal: AbortSignal,
): Promise<JudgeScore>;
export function diffReports(current: EvalReport, baseline: EvalReport, tolerance?: number): BaselineDiff;
```

- `scoreProbe`: lowercases the answer; every `need` substring and every `regexNeed` must match; no `avoid` substring and no `regexAvoid` must match. Regexes compile case-insensitively; an invalid regex is an unmet requirement (never a crash).
- `checkStructuralInvariants` returns exactly:
  - `no-orphaned-tool-calls` — every assistant `tool_calls[].id` has exactly one `tool` result, and every `tool` result names a call; detail lists offending ids.
  - `no-adjacent-user-turns` — strict chat templates reject two user turns in a row; detail lists indices.
- `parseJudgeOutput` strips a leading/trailing Markdown fence (```` ```json … ``` ````), then parses the JSON object (including a prose-wrapped first `{` … last `}`). Valid `faithfulness`/`continuity` are finite numbers rounded and clamped to `1..5`; `rationale` is an optional string clipped to 1,000 chars. `ok: true` when at least one score is valid. Anything else returns `{ ok: false, error: "invalid judge output: expected a JSON object with faithfulness/continuity scores 1-5" }` and never throws.
- `judgeQualitative` sends one `system` + `user` request asking for `{ "faithfulness": 1-5, "continuity": 1-5, "rationale": "..." }` only (no markdown fence required), concatenates the streamed text, and returns `parseJudgeOutput`. A provider throw becomes `{ ok: false, error: "<clipped message>" }`. It is called only for compaction summaries and `kind: "continuity"` answers.
- `diffReports`: match by target `id` then suite; a baseline invariant `pass: true` that becomes `pass: false` is **always** a hard regression regardless of `tolerance`; a suite score delta `< -tolerance` is a regression; `> tolerance` is an improvement; otherwise unchanged. A target-level drop is reported once (`suite: "*"`) when no suite score already explains it. Missing suites/targets are ignored. `tolerance` defaults to `0.05`.

### 3.5 Suites (`scripts/eval/scenarios.ts`)

```ts
export type JudgeFn = (input: { kind: "summary" | "continuity"; text: string; question?: string }) => Promise<JudgeScore>;
export type SuiteContext = {
  provider: Provider;
  cwd: string;
  home: string;
  contextWindow: number;
  signal: AbortSignal;
  judge?: JudgeFn;
  target?: EvalTarget;
  stats?: ProviderStats;
  suite?: SuiteName;
  sessionPath?: string;
  probes?: Probe[];
};
export type SuiteDefinition = { name: SuiteName; description: string; run(ctx: SuiteContext): Promise<SuiteOutcome> };
export const SUITES: readonly SuiteDefinition[]; // six synthetic + session-replay
export function suiteByName(name: SuiteName): SuiteDefinition | undefined;
```

Every synthetic suite is seeded deterministically (no `Math.random`, no wall clock in fixtures) and uses only `ctx.provider` (a scripted fake in tests). A model answer for a probe is obtained by appending `{ role: "user", content: question }`; `avoid` is applied to all answers.

1. **`compaction-basic`** — a deterministic 60-turn transcript with a seeded LCG and four planted needles (early invariant + port `9443`; dead end `approach X` / `src/auth.ts:42` / `E_SIG_MISMATCH`; changed `src/server.ts` / `startServer` / `18-46`; late priority `websocket`) plus one continuity probe. Pipelines: `full`, `pruned` (`pruneToolResults`), `distilled-single`, `distilled-chunked` (`compactMessages` with windows that force one chunk and a map-reduce respectively). Each pipeline runs the 4 factual + 1 continuity probe and `checkStructuralInvariants`; the distilled pipelines judge their summary once when `ctx.judge` exists. Pipeline invariants: `pruned:reduced`, `pruned`/... structural pairs, `distilled-single:no-map-reduce` (<= 2 chunks: one normal call or history+early), `distilled-chunked:multichunk`, plus `*:reduced`.
2. **`compaction-split`** — one long user turn with 26 sequential `assistant(tool_calls)` + `tool` rounds: an early constraint, a mid-turn dead end, a spilled-output marker (`… [clipped N chars; full output: …] …`) and a late discovery. Asserts `findCutPoint(...).split === true`, the compaction result is `split`, `SPLIT_HEADER` is present in the summary, tokens are reduced, zero orphaned tool calls, and recall probes pass.
3. **`compaction-multiround`** — three sequential `compactMessages` rounds chaining `previousSummary`, appending 20 turns per round with new facts plus a superseded decision (`8080` → `9443`). Invariants: early invariant fact still present, superseded value absent, final summary bounded (`summary.length <= 12_000`), and every round reduced tokens. Final probes are scored on the compacted history.
4. **`memory-flush`** — pre-seeds the temp project with an existing decision (`target port is 8080`), compacts a transcript containing a new project gotcha, a global preference, a superseding decision (`9443`) and ephemeral WIP noise (`currently editing …`), then calls `distillMemoryFromSummary(tmpCwd, summary, { home: tmpHome })`. Invariants: `## Durable Memory Updates` present in the summary, the project `decisions` shard contains `9443` and not `8080`, `_global/preferences` contains the preference, ephemeral noise is not persisted in any read shard, and `readCombinedMemoryIndex` is `<= MAX_INDEX_CHARS`. Metrics: `notesAdded`, `notesUpdated`, `indexChars`.
5. **`memory-recall`** — **Part A**: seed project + `_global` shards with relevant notes and distractors; run `recallMemory(tmpCwd, query, { home: tmpHome, scope: "all", limit: 3 })` for four queries (project fact, global preference, hyphenated technical term, stop-word-only query) and record `recall-top1-<id>` / `recall-top3-<id>` invariants. **Part B**: build the system prompt with `buildSystem(tmpCwd, { home: tmpHome })`, run `createAgent` with only the real `memory` tool, `env: { HOME: tmpHome, USERPROFILE: tmpHome }`, auto-approval, `maxTurns: 12`, and call `agent.abort()` after 4 non-aborted `tool_end` events (the agent's own `AbortController`; the runaway cap). Two prompts (project + global cross-session probes) are scored; invariants require a real `read`/`recall`/`search` action and metric `toolSteps` reports the count.
6. **`cache-stability`** — 4 growing turns through `createContextTracker({ contextWindow, system })` with one consistent `UsageFingerprint`; after each turn `recordUsage(usage, messagesAtCall, fp)` and `status(messages, fp)`. Invariants: `usage-reported` (n/a when the router sends none), `prefix-stability` (`source === "usage"` after every reported usage), `prompt-tokens-monotonic`, `cache-hit-rate-finite` (never `NaN`; missing `cached_tokens` is n/a). Metrics: `meanCacheHitRate`/`peakCacheHitRate` only when defined.
7. **`session-replay`** — requires `ctx.sessionPath`: `loadSession()` + `buildSessionContext(store.entries(), store.leafId())`, `compactMessages()` (report normal-vs-split cut, chunks, reduction %, latency, sanity guard), zero-orphaned invariant, `distillMemoryFromSummary` in the temp `HOME`, and custom `ctx.probes` scoring/judging when provided. Missing session or corrupt JSONL is a suite error (isolated by the runner).

### 3.6 Judge & baseline

- `--judge` is invoked **only** for compaction summaries (one per distilled pipeline and `session-replay`) and `kind: "continuity"` probes. Factual needle probes stay purely deterministic.
- Judge requests ask for JSON `{ "faithfulness": 1-5, "continuity": 1-5, "rationale": "..." }`; fenced or malformed output degrades to `{ ok: false, error }` and never crashes a suite.
- Baseline: structural invariant `pass -> fail` is a hard regression at any tolerance; suite score drop `< -tolerance` is a regression; drops within `tolerance` are not.

### 3.7 Runner (`scripts/eval/runner.ts`)

```ts
export type RunnerDeps = {
  targets?: EvalTarget[]; // bypass config resolution
  judgeTarget?: EvalTarget; // bypass judge resolution
  createProvider?: (target: EvalTarget) => Provider; // default createProvider(target.cfg)
  createJudgeProvider?: (target: EvalTarget) => Provider; // default createProvider(target.cfg)
  baseline?: EvalReport; // bypass the --baseline file
  sandboxRoot?: string; // default tmpdir()
  now?: () => Date;
  signal?: AbortSignal;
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
export function instrumentProvider(provider: Provider): { provider: Provider; stats: ProviderStats };
export async function createSandbox(root?: string): Promise<Sandbox>;
export async function readEvalReport(path: string): Promise<EvalReport>;
export async function runSuite(name: SuiteName, target: EvalTarget, deps: SuiteRunDeps): Promise<SuiteResult>;
export function evaluateGates(report: EvalReport, opts: EvalCliOptions): { passed: boolean; failures: string[] };
export async function runEval(opts: EvalCliOptions, deps?: RunnerDeps): Promise<EvalReport>;
```

- `createSandbox` = `mkdtemp(join(root ?? tmpdir(), "mte-eval-"))`, `root/home`, `root/project`; `cleanup()` recursively removes `root` and is always called in `finally`.
- Every suite gets its own sandbox and a fresh provider instance: concurrent runs never share `HOME`/`cwd` or scripted-provider state.
- Worker pool preserves result order, default `concurrency: 1`; a suite throw becomes `{ ok: false, score: 0, error }` with secrets redacted, and the remaining suites still run.
- Suite score = `passed probes + passed invariants` / `(probes + invariants)` (1 when none). Target score = mean suite score. Gate failures: `regression: <target>/<suite> …` and `target <id> score <x> is below --min-score <y>`.
- `readEvalReport` validates `schemaVersion === 2`, a `targets` array and a `suites` array per target; a missing file → `cannot read baseline file <path>: <reason>`, corrupt JSON/schema → `invalid baseline file <path>: <reason>`.
- `runEval` loads `opts.baseline` when `deps.baseline` is absent, computes `diffReports` and `evaluateGates`, returns schema v2 and redacts every resolved key from the report before returning it. Provider creation is injected in tests, so no request leaves the process.

### 3.8 Reports (`scripts/eval/report.ts`)

```ts
export function escapeHtml(text: string): string;
export function redactSecrets(value: unknown, secrets: readonly string[]): unknown;
export function reportJson(report: EvalReport, secrets?: readonly string[]): string;
export function formatMarkdownReport(report: EvalReport, secrets?: readonly string[]): string;
export function formatHtmlReport(report: EvalReport, secrets?: readonly string[]): string;
export function listSuiteLines(): string[];
```

- Markdown: `# Context eval v2`, target summary, per-suite table (`suite | score | probes | invariants | duration`), failures list, an `## A/B matrix` when more than one target, and `## Baseline diff` with regressions/improvements.
- HTML: self-contained (`<!doctype html>`, inline CSS, no scripts/resources). Every interpolated value is passed through `escapeHtml` (`& < > " '`); a malicious probe answer or target id cannot inject markup.
- Secret redaction is applied before formatting/serialization: every occurrence of every non-empty secret becomes `[redacted]` in strings (recursively through arrays/objects). JSON never contains `NaN` (undefined numbers are omitted; no `NaN` is produced).

---

## 4. Security, Compatibility & Edge Cases

- **Sandbox:** `mkdtemp` `HOME` + `cwd` per suite; cleanup in `finally`; `session-replay` reads only the named JSONL and writes memory only under the temp `HOME`; the real `~/.mte/memory/` and real sessions are never read or written.
- **Offline:** unit/E2E tests inject fake providers; `runEval` never calls `createProvider` when a factory is supplied. No test invokes `bun run eval:context` against a router.
- **Secrets:** `EvalReport` carries no `apiKey`; report functions accept the resolved keys as `secrets` and redact recursively before Markdown/HTML/JSON; config errors name files only.
- **Determinism:** seeded PRNG, fixed fixture dates, no wall-clock-dependent expected values; latency is the only wall-clock number and is never asserted exactly.
- **Missing usage:** `cached_tokens`/`usage` absent → `undefined` metrics and n/a notes, never `NaN`; `cacheHitRate` is clamped `0..1`.
- **Failure isolation:** a provider throw, a corrupt session/probe/baseline file or a runaway tool loop fails only its suite/gate; other suites finish and the report is still written.
- **Backward compatibility:** the existing `bun run eval:context` entrypoint and package script stay; the old live benchmark's capabilities are a subset of the new suites.

---

## 5. Files & Implementation Slices

1. **Docs**: this plan + `docs/roadmap.md` Step 5d.
2. **`scripts/eval/types.ts`**: plain shared types and constants.
3. **`scripts/eval/config.ts`**: CLI parsing, target/judge resolution, probes loading.
4. **`scripts/eval/scoring.ts`**: deterministic probes, invariants, judge parser, baseline diff.
5. **`scripts/eval/scenarios.ts`**: six synthetic suites + session replay.
6. **`scripts/eval/runner.ts`**: instrumentation, sandbox, pool, isolation, gates, report loading.
7. **`scripts/eval/report.ts`**: Markdown/HTML/JSON + escaping + redaction.
8. **`scripts/eval-context.ts`**: thin CLI entrypoint.
9. **`test/eval-context-v2.test.ts`**: offline `L1`–`L4` suite.

---

## 6. Test Plan (`L1`–`L4`)

- **L1 contract basics**: `parseEvalArgs` defaults/flags; `resolveTargets` profile > config > active > env precedence and model cross product; `resolveJudgeTarget` (profile/model/fallback); all six synthetic suites end-to-end with a scripted fake provider (including `memory-recall` Part B through the real `createAgent` + `memory` tool); Markdown (single + A/B matrix) and HTML formatting.
- **L2 format & framing**: `session-replay` with a real JSONL fixture + `--probes`; `memory-flush` writes real temp `HOME` shards and cleanup; `diffReports` tolerance and hard invariant flip; `--judge` JSON/fenced/malformed parsing and qualitative-only invocation counting.
- **L3 errors & recovery**: invalid args/ranges; missing/corrupt `--baseline`/`--session`/`--probes`/unknown profile; empty model; per-suite error isolation in a multi-model run; runaway tool-loop cap in `memory-recall` Part B; `--fail-on-regression` and `--min-score` gate failures.
- **L4 real-world edges**: missing `usage`/`cached_tokens` (no `NaN`); HTML XSS escaping; secret (`apiKey`) redaction across Markdown/JSON/HTML; `--concurrency 3` sandbox isolation.

---

## 7. Verification

1. `bun test test/eval-context-v2.test.ts`
2. `bun test` three consecutive runs (zero failures/flakes)
3. `bun run typecheck`
4. `bun run eval:context --list`

---

## 8. Resolved Decisions

- **No runtime edits:** the harness consumes the shipped context/memory/session/agent APIs; no behavior change to `src/`.
- **Suite scores:** probes and invariants weigh equally; target score is the mean suite score.
- **Judge scope:** summaries and continuity only; factual recall stays deterministic.
- **Baseline:** hard invariant flips always regress; numeric regressions honour `--tolerance`.
- **Exit model:** `2` = usage, `1` = config/file/fatal or failed gate, `0` = success.
- **Open decisions:** none.
