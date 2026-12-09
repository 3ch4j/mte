// Shared plain types for the context eval v2 harness. See docs/plan-context-eval-v2.md §3.3.
// No classes, no runtime logic beyond the constants: every other eval module reads these shapes.
import type { Config } from "../../src/index.ts";
import type { Provider } from "../../src/provider.ts";

export const EVAL_SCHEMA_VERSION = 2;

export const SYNTHETIC_SUITES = [
  "compaction-basic",
  "compaction-split",
  "compaction-multiround",
  "memory-flush",
  "memory-recall",
  "cache-stability",
] as const;

export const SESSION_REPLAY_SUITE = "session-replay";

export const SUITE_NAMES = [...SYNTHETIC_SUITES, SESSION_REPLAY_SUITE] as const;

export type SuiteName = (typeof SUITE_NAMES)[number];

// One deterministic fact check (or one continuity check) asked against a pipeline's history.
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
  concurrency: number; // default 1, sequential/rate-limit safe
  failOnRegression: boolean;
  minScore?: number;
};

// One resolved router/model pair the harness runs against.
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
  target: string; // the EvalTarget id
  ok: boolean;
  score: number; // 0..1 over probes + invariants (1 when neither exists)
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

export type Sandbox = {
  root: string;
  home: string;
  cwd: string;
  cleanup(): Promise<void>;
};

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

// What one suite receives: an instrumented provider bound to one target and a fresh temp HOME/cwd.
export type SuiteContext = {
  provider: Provider;
  cwd: string;
  home: string;
  contextWindow: number;
  signal: AbortSignal;
  judge?: JudgeFn;
  target?: EvalTarget;
  stats?: ProviderStats;
  sessionPath?: string;
  probes?: Probe[];
};

export type JudgeFn = (input: { kind: "summary" | "continuity"; text: string; question?: string }) => Promise<JudgeScore>;

export type SuiteDefinition = { name: SuiteName; description: string; run(ctx: SuiteContext): Promise<SuiteOutcome> };

