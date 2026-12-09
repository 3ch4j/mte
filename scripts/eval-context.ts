#!/usr/bin/env -S bun --no-env-file
// Opt-in context eval v2: deterministic synthetic suites + real-session replay, an optional judge, A/B matrices,
// baseline diffs and gates. See docs/plan-context-eval-v2.md.
// NEVER runs from `bun test`: only `bun run eval:context` (this file's main) starts it, and it calls the user's real router.
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { EVAL_USAGE, loadProbes, parseEvalArgs, resolveJudgeTarget, resolveTargets } from "./eval/config.ts";
import { formatHtmlReport, formatMarkdownReport, listSuiteLines, reportJson } from "./eval/report.ts";
import { runEval } from "./eval/runner.ts";
import type { EvalCliOptions, EvalTarget, Probe } from "./eval/types.ts";
import { loadSession } from "../src/session.ts";

// One line, no stack: usage errors exit 2, config/file/gate errors exit 1.
const fail = (e: unknown, code: number): never => {
  const message = e instanceof Error ? e.message : String(e);
  console.error(`eval:context: ${message}`);
  process.exit(code);
};

const parsed = (argv: readonly string[]): EvalCliOptions => {
  try {
    return parseEvalArgs(argv);
  } catch (e) {
    return fail(e, 2);
  }
};

async function main(argv: readonly string[]): Promise<number> {
  const opts = parsed(argv);
  if (opts.list) {
    for (const line of listSuiteLines()) console.log(line);
    return 0;
  }

  let targets: EvalTarget[];
  let judgeTarget: EvalTarget | undefined;
  let probes: Probe[] | undefined;
  try {
    targets = await resolveTargets(opts);
    if (opts.judge) judgeTarget = await resolveJudgeTarget(opts, targets[0]!);
    if (opts.probes) probes = await loadProbes(opts.probes);
  } catch (e) {
    return fail(e, 1);
  }

  let report;
  try {
    // Named files are config inputs: a missing/corrupt one is a config error (exit 1), not a silently failed suite.
    if (opts.session !== undefined) await loadSession(opts.session);
    report = await runEval(opts, {
      targets,
      ...(judgeTarget ? { judgeTarget } : {}),
      ...(probes ? { probes } : {}),
    });
  } catch (e) {
    return fail(e, 1);
  }

  // Secrets never reach a report: they are only used for redaction here. The judge may use another key.
  const secrets = [...targets.map((t) => t.cfg.apiKey), ...(judgeTarget ? [judgeTarget.cfg.apiKey] : [])].filter((k) => k.length > 0);
  console.log(formatMarkdownReport(report, secrets));

  try {
    if (opts.out) {
      await mkdir(dirname(opts.out), { recursive: true });
      await Bun.write(opts.out, reportJson(report, secrets));
      console.log(`wrote ${opts.out}`);
    }
    if (opts.html) {
      await mkdir(dirname(opts.html), { recursive: true });
      await Bun.write(opts.html, formatHtmlReport(report, secrets));
      console.log(`wrote ${opts.html}`);
    }
  } catch (e) {
    return fail(e, 1);
  }
  return report.gates.passed ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
export { EVAL_USAGE, main };
