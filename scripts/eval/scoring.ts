// Deterministic scoring, structural invariants, the qualitative judge parser and baseline diffing.
// See docs/plan-context-eval-v2.md §3.4/§3.6. Pure except judgeQualitative's one provider call.
import type { Message, Provider } from "../../src/provider.ts";
import type { BaselineDiff, DiffEntry, EvalReport, InvariantResult, JudgeScore, Probe, ProbeResult } from "./types.ts";

// Report redaction: every non-empty secret becomes [redacted]. Markdown/HTML/JSON all pass through it.
export const redact = (text: string, secrets: readonly string[]): string => {
  let out = text;
  for (const secret of secrets) if (secret) out = out.split(secret).join("[redacted]");
  return out;
};

// Recursively replace every non-empty secret in strings (keys untouched). The report boundary applies it with every
// resolved key, so an error raised for one target can never echo another target's key.
export function redactSecrets(value: unknown, secrets: readonly string[]): unknown {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redact(v, secrets);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x);
      return out;
    }
    return v;
  };
  return walk(value);
}

// One probe against one answer: every need and regexNeed matches, no avoid/regexAvoid does. Case-insensitive.
export function scoreProbe(answer: string, probe: Probe): ProbeResult {
  const text = answer.toLowerCase();
  const missing: string[] = [];
  for (const need of probe.need) if (!text.includes(need.toLowerCase())) missing.push(need);
  for (const pattern of probe.regexNeed ?? []) {
    let ok = false;
    try {
      ok = new RegExp(pattern, "i").test(answer);
    } catch {
      ok = false; // an invalid pattern is an unmet requirement, never a crash
    }
    if (!ok) missing.push(`/${pattern}/`);
  }
  const matchedAvoid: string[] = [];
  for (const avoid of probe.avoid ?? []) if (text.includes(avoid.toLowerCase())) matchedAvoid.push(avoid);
  for (const pattern of probe.regexAvoid ?? []) {
    let hit = false;
    try {
      hit = new RegExp(pattern, "i").test(answer);
    } catch {
      hit = false;
    }
    if (hit) matchedAvoid.push(`/${pattern}/`);
  }
  return {
    ...(probe.id !== undefined ? { id: probe.id } : {}),
    question: probe.question,
    answer,
    pass: missing.length === 0 && matchedAvoid.length === 0,
    need: [...probe.need],
    ...(probe.avoid ? { avoid: [...probe.avoid] } : {}),
    ...(probe.regexNeed ? { regexNeed: [...probe.regexNeed] } : {}),
    ...(probe.regexAvoid ? { regexAvoid: [...probe.regexAvoid] } : {}),
    missing,
    matchedAvoid,
    ...(probe.kind ? { kind: probe.kind } : {}),
  };
}

const summarizeIds = (ids: readonly string[]) => (ids.length <= 8 ? ids.join(", ") : `${ids.slice(0, 8).join(", ")}, … (${ids.length})`);

// The two invariants every sendable history must keep: one result per call, no adjacent user turns.
export function checkStructuralInvariants(messages: readonly Message[]): InvariantResult[] {
  const calls = new Map<string, number>();
  const results = new Map<string, number>();
  for (const m of messages) {
    if (m.role === "assistant") for (const c of m.tool_calls ?? []) calls.set(c.id, (calls.get(c.id) ?? 0) + 1);
    else if (m.role === "tool") results.set(m.tool_call_id, (results.get(m.tool_call_id) ?? 0) + 1);
  }
  const orphans: string[] = [];
  for (const [id, n] of calls) {
    if (n !== 1) orphans.push(`${id} (call ×${n})`);
    else if ((results.get(id) ?? 0) !== 1) orphans.push(`${id} (results ×${results.get(id) ?? 0})`);
  }
  for (const [id, n] of results) if (!calls.has(id)) orphans.push(`${id} (result ×${n}, no call)`);
  const adjacent: number[] = [];
  for (let i = 1; i < messages.length; i++) if (messages[i]!.role === "user" && messages[i - 1]!.role === "user") adjacent.push(i);
  return [
    {
      name: "no-orphaned-tool-calls",
      pass: orphans.length === 0,
      ...(orphans.length ? { detail: summarizeIds(orphans) } : {}),
    },
    {
      name: "no-adjacent-user-turns",
      pass: adjacent.length === 0,
      ...(adjacent.length ? { detail: `adjacent user turns at ${summarizeIds(adjacent.map(String))}` } : {}),
    },
  ];
}

const JUDGE_ERROR = "invalid judge output: expected a JSON object with faithfulness/continuity scores 1-5";

const clampScore = (v: unknown): number | undefined => {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return Math.min(5, Math.max(1, Math.round(v)));
};

// The judge's answer: JSON, optionally inside a Markdown fence, optionally surrounded by prose.
export function parseJudgeOutput(text: string): JudgeScore {
  const raw = text.trim();
  if (!raw) return { ok: false, error: JUDGE_ERROR };
  const fenced = raw.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```$/);
  const body = (fenced?.[1] ?? raw).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    const from = body.indexOf("{");
    const to = body.lastIndexOf("}");
    if (from < 0 || to <= from) return { ok: false, error: JUDGE_ERROR };
    try {
      parsed = JSON.parse(body.slice(from, to + 1));
    } catch {
      return { ok: false, error: JUDGE_ERROR };
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, error: JUDGE_ERROR };
  const o = parsed as Record<string, unknown>;
  const faithfulness = clampScore(o.faithfulness);
  const continuity = clampScore(o.continuity);
  if (faithfulness === undefined && continuity === undefined) return { ok: false, error: JUDGE_ERROR };
  const rationale = typeof o.rationale === "string" ? o.rationale.trim().slice(0, 1_000) : undefined;
  return {
    ok: true,
    ...(faithfulness !== undefined ? { faithfulness } : {}),
    ...(continuity !== undefined ? { continuity } : {}),
    ...(rationale ? { rationale } : {}),
  };
}

const judgeSystem = [
  "You are a strict, terse evaluator of a coding agent's compacted context.",
  'Answer with ONE JSON object and nothing else: { "faithfulness": 1-5, "continuity": 1-5, "rationale": "..." }.',
  "faithfulness: does the summary preserve exact facts (paths, ports, errors, constraints) without invention?",
  "continuity: could another model continue the work from this summary without repeating a known dead end?",
].join("\n");

// One qualitative judge call. Only summaries and continuity answers ever reach it (plan §3.6).
export async function judgeQualitative(
  provider: Provider,
  input: { kind: "summary" | "continuity"; text: string; question?: string },
  signal: AbortSignal,
): Promise<JudgeScore> {
  const task = input.kind === "summary"
    ? `Judge this compaction summary:\n\n${input.text}`
    : `Question: ${input.question ?? ""}\n\nAnswer to judge:\n\n${input.text}`;
  try {
    let text = "";
    let final: string | undefined;
    for await (const ev of provider([{ role: "system", content: judgeSystem }, { role: "user", content: task }], [], signal)) {
      if (ev.type === "text") text += ev.delta;
      else if (ev.type === "done") final = ev.message.content ?? undefined;
    }
    return parseJudgeOutput(text || final || "");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, error: message.replace(/\s+/g, " ").trim().slice(0, 300) || "judge call failed" };
  }
}

// Compare a current report against a baseline: hard invariant flips always regress, score drops honour the tolerance.
export function diffReports(current: EvalReport, baseline: EvalReport, tolerance = 0.05): BaselineDiff {
  const regressions: DiffEntry[] = [];
  const improvements: DiffEntry[] = [];
  let unchanged = 0;
  let hardRegressions = 0;
  const baselineTargets = new Map(baseline.targets.map((t) => [t.id, t]));
  // An exact-tolerance drop must not flag because binary subtraction (0.75 - 0.8) lands a hair below -0.05.
  const eps = 1e-9;
  const regressedBy = (delta: number) => delta < -tolerance - eps;
  const improvedBy = (delta: number) => delta > tolerance + eps;
  for (const target of current.targets) {
    const before = baselineTargets.get(target.id);
    if (!before) continue;
    const beforeSuites = new Map(before.suites.map((s) => [s.suite, s]));
    let suiteScoreRegressed = false;
    for (const suite of target.suites) {
      const prev = beforeSuites.get(suite.suite);
      if (!prev) continue;
      const delta = suite.score - prev.score;
      if (regressedBy(delta)) {
        regressions.push({ target: target.id, suite: suite.suite, kind: "score", from: prev.score, to: suite.score, delta });
        suiteScoreRegressed = true;
      } else if (improvedBy(delta)) improvements.push({ target: target.id, suite: suite.suite, kind: "score", from: prev.score, to: suite.score, delta });
      else unchanged++;
      const beforeInvariants = new Map((prev.invariants ?? []).map((i) => [i.name, i]));
      for (const invariant of suite.invariants ?? []) {
        const old = beforeInvariants.get(invariant.name);
        if (!old || old.pass === invariant.pass) continue;
        if (old.pass && !invariant.pass) {
          hardRegressions++;
          regressions.push({ target: target.id, suite: suite.suite, kind: "invariant", name: invariant.name, from: true, to: false });
        } else {
          improvements.push({ target: target.id, suite: suite.suite, kind: "invariant", name: invariant.name, from: false, to: true });
        }
      }
    }
    // A target-level drop is reported when no suite already explains it (a caller may hand-build a targets-only report).
    const targetDelta = target.score - before.score;
    if (regressedBy(targetDelta) && !suiteScoreRegressed) {
      regressions.push({ target: target.id, suite: "*", kind: "score", from: before.score, to: target.score, delta: targetDelta });
    } else if (improvedBy(targetDelta) && !target.suites.some((s) => beforeSuites.has(s.suite) && improvedBy(s.score - beforeSuites.get(s.suite)!.score))) {
      improvements.push({ target: target.id, suite: "*", kind: "score", from: before.score, to: target.score, delta: targetDelta });
    }
  }
  return { tolerance, regressions, improvements, unchanged, hardRegressions, passed: regressions.length === 0 };
}
