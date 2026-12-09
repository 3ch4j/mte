// Report formatting: Markdown (single target, A/B matrix, baseline diff), self-contained HTML and redacted JSON.
// See docs/plan-context-eval-v2.md §3.8. Pure: no I/O, no dependencies.
import { redactSecrets } from "./scoring.ts";
export { redactSecrets } from "./scoring.ts";
import { SUITES } from "./scenarios.ts";
import type { BaselineDiff, DiffEntry, EvalReport, SuiteResult, TargetRunResult } from "./types.ts";

const pct = (score: number) => (Number.isFinite(score) ? `${(score * 100).toFixed(1).replace(/\.0$/, "")}%` : "n/a");
const ms = (n: number) => (!Number.isFinite(n) ? "n/a" : n >= 1_000 ? `${(n / 1_000).toFixed(1)}s` : `${Math.round(n)}ms`);
const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

// Markdown is also rendered by tools that pass raw HTML through: escape the HTML-significant characters there too, so a
// hostile probe answer or target id can never become live markup in the report.
const mdText = (s: string) => esc(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Every interpolated HTML value goes through this: text content, attributes and ids alike.
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const suiteLine = (s: SuiteResult) =>
  `| ${mdText(s.suite)} | ${pct(s.score)} | ${s.probes.filter((p) => p.pass).length}/${s.probes.length} | ${s.invariants.filter((i) => i.pass).length}/${s.invariants.length} | ${ms(s.durationMs)} |${s.ok ? "" : " ⚠"} |`;

const failuresOf = (targets: readonly TargetRunResult[]) => {
  const out: string[] = [];
  for (const t of targets) for (const s of t.suites) {
    if (s.error) out.push(`${t.id}/${s.suite}: ${s.error}`);
    for (const p of s.probes) {
      if (p.pass) continue;
      const answer = p.answer.replace(/\s+/g, " ").slice(0, 200);
      out.push(`${t.id}/${s.suite}/${p.id ?? p.question}: missing [${p.missing.join(", ")}]${p.matchedAvoid.length ? ` avoid [${p.matchedAvoid.join(", ")}]` : ""}${answer ? ` answer: ${answer}` : ""}`);
    }
    for (const i of s.invariants) if (!i.pass) out.push(`${t.id}/${s.suite}/${i.name}: ${i.detail ?? "failed"}`);
  }
  return out;
};

const diffLines = (diff: BaselineDiff) => {
  const lines: string[] = [`tolerance: ${diff.tolerance} · regressions: ${diff.regressions.length} · improvements: ${diff.improvements.length} · unchanged: ${diff.unchanged}`, ""];
  if (diff.regressions.length) {
    lines.push("### Regressions", "", "| target | suite | kind | from | to |", "|---|---|---|---|---|");
    for (const r of diff.regressions) lines.push(diffRow(r));
    lines.push("");
  }
  if (diff.improvements.length) {
    lines.push("### Improvements", "", "| target | suite | kind | from | to |", "|---|---|---|---|---|");
    for (const r of diff.improvements) lines.push(diffRow(r));
    lines.push("");
  }
  if (!diff.regressions.length && !diff.improvements.length) lines.push("No changes beyond tolerance.", "");
  lines.push(diff.passed ? "**Baseline: pass**" : "**Baseline: REGRESSION**");
  return lines;
};

const diffRow = (d: DiffEntry) =>
  `| ${mdText(d.target)} | ${esc(d.suite)} | ${d.kind}${d.name ? ` ${mdText(d.name)}` : ""} | ${String(d.from)} | ${String(d.to)} |`;

// Markdown: a single-target table or an A/B matrix, failures, baseline diff and per-pipeline details.
export function formatMarkdownReport(report: EvalReport, secrets: readonly string[] = []): string {
  const safe = redactSecrets(normalize(report), secrets) as EvalReport;
  const lines: string[] = ["# Context eval v2", ""];
  lines.push(`schemaVersion: ${safe.schemaVersion} · generated: ${safe.generatedAt} · concurrency: ${safe.options.concurrency}`);
  lines.push(`suites: ${safe.options.suites.join(", ")}`);
  if (safe.judge) lines.push(`judge: ${safe.judge.profile ? `${safe.judge.profile}/` : ""}${safe.judge.model}`);
  lines.push("");
  lines.push("| target | model | score | duration |", "|---|---|---|---|");
  for (const t of safe.targets) lines.push(`| ${mdText(t.id)} | ${mdText(t.model)} | ${pct(t.score)} | ${ms(t.durationMs)} |`);
  lines.push("");
  if (safe.targets.length > 1) {
    // A/B matrix: suites down, targets across.
    lines.push("## A/B matrix", "");
    lines.push(`| suite | ${safe.targets.map((t) => mdText(t.id)).join(" | ")} |`);
    lines.push(`|---|${safe.targets.map(() => "---").join("|")}|`);
    for (const suite of safe.options.suites) {
      const cells = safe.targets.map((t) => {
        const s = t.suites.find((x) => x.suite === suite);
        return s ? pct(s.score) : "—";
      });
      lines.push(`| ${suite} | ${cells.join(" | ")} |`);
    }
    lines.push("");
  }
  for (const target of safe.targets) {
    lines.push(`## ${mdText(target.id)}`, "");
    lines.push("| suite | score | probes | invariants | duration |", "|---|---|---|---|---|");
    for (const s of target.suites) lines.push(suiteLine({ ...s, suite: s.suite }));
    lines.push("");
    for (const s of target.suites) {
      if (!s.pipelines.length) continue;
      lines.push(`### ${mdText(target.id)} · ${s.suite}`, "");
      lines.push("| pipeline | score | reduction | tokens | chunks | calls | latency |", "|---|---|---|---|---|---|---|");
      for (const p of s.pipelines) lines.push(`| ${mdText(p.name)} | ${pct(p.score)} | ${p.reductionPercent}% | ${p.tokensBefore} → ${p.tokensAfter} | ${p.chunks} | ${p.calls} | ${ms(p.latencyMs)} |`);
      lines.push("");
      for (const p of s.pipelines) {
        if (!p.judge) continue;
        lines.push(`- judge ${mdText(p.name)}: ${p.judge.ok ? `faithfulness ${p.judge.faithfulness ?? "—"}/5 · continuity ${p.judge.continuity ?? "—"}/5` : `failed (${mdText(p.judge.error ?? "unknown error")})`}`);
      }
      if (s.pipelines.some((p) => p.judge)) lines.push("");
    }
  }
  const failures = failuresOf(safe.targets);
  lines.push("## Failures", "");
  if (failures.length) for (const f of failures) lines.push(`- ${mdText(f)}`);
  else lines.push("None.");
  lines.push("");
  if (safe.baseline) {
    lines.push("## Baseline diff", "");
    lines.push(...diffLines(safe.baseline));
    lines.push("");
  }
  lines.push("## Gates", "");
  lines.push(safe.gates.passed ? "**Pass**" : "**FAIL**");
  for (const f of safe.gates.failures) lines.push(`- ${mdText(f)}`);
  if (safe.targets.some((t) => t.suites.some((s) => s.notes.length))) {
    lines.push("", "## Notes", "");
    for (const t of safe.targets) for (const s of t.suites) for (const n of s.notes) lines.push(`- ${mdText(t.id)}/${s.suite}: ${mdText(n)}`);
  }
  lines.push("");
  return lines.join("\n");
}

// JSON: schema v2, secrets redacted, no NaN (JSON.stringify would emit null for it, so it is scrubbed first).
export function reportJson(report: EvalReport, secrets: readonly string[] = []): string {
  const safe = redactSecrets(normalize(report), secrets) as EvalReport;
  const scrub = (v: unknown): unknown => {
    if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
    if (Array.isArray(v)) return v.map(scrub);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        const clean = scrub(x);
        if (clean !== undefined) out[k] = clean;
      }
      return out;
    }
    return v;
  };
  return `${JSON.stringify(scrub(safe), null, 2)}\n`;
}

// A report loaded from an older/partial file must never crash a formatter: fill the required structure with safe defaults.
const normalize = (report: EvalReport): EvalReport => ({
  ...report,
  schemaVersion: 2,
  options: report.options ?? { suites: [], concurrency: 1, tolerance: 0.05, judge: false },
  targets: (report.targets ?? []).map((t) => ({
    ...t,
    suites: (t.suites ?? []).map((s) => ({ ...s, probes: s.probes ?? [], invariants: s.invariants ?? [], pipelines: s.pipelines ?? [], metrics: s.metrics ?? {}, notes: s.notes ?? [] })),
    score: t.score ?? 0,
    durationMs: t.durationMs ?? 0,
  })),
  gates: report.gates ?? { failOnRegression: false, passed: true, failures: [] },
});

const htmlCell = (text: string) => `<td>${escapeHtml(text)}</td>`;

// Self-contained HTML: inline CSS, no scripts, no external resources, every value escaped.
export function formatHtmlReport(report: EvalReport, secrets: readonly string[] = []): string {
  const safe = redactSecrets(normalize(report), secrets) as EvalReport;
  const parts: string[] = [];
  parts.push("<!doctype html>");
  parts.push('<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">');
  parts.push("<title>Context eval v2</title>");
  parts.push(
    "<style>body{font:14px/1.5 system-ui,sans-serif;margin:2rem;color:#1b1f24;background:#fff}" +
      "h1,h2,h3{line-height:1.25}table{border-collapse:collapse;margin:1rem 0}th,td{border:1px solid #d0d7de;padding:.35rem .6rem;text-align:left}" +
      "th{background:#f6f8fa}.pass{color:#116329;font-weight:600}.fail{color:#a40e26;font-weight:600}code{background:#f6f8fa;padding:.1rem .25rem;border-radius:4px}</style></head><body>",
  );
  parts.push("<h1>Context eval v2</h1>");
  parts.push(
    `<p>schemaVersion ${safe.schemaVersion} · generated ${escapeHtml(safe.generatedAt)} · concurrency ${safe.options.concurrency} · judge ${
      safe.judge ? escapeHtml(`${safe.judge.profile ? `${safe.judge.profile}/` : ""}${safe.judge.model}`) : "off"
    }</p>`,
  );
  parts.push(`<p>suites: ${escapeHtml(safe.options.suites.join(", "))}</p>`);

  parts.push("<h2>Targets</h2><table><thead><tr><th>target</th><th>model</th><th>score</th><th>duration</th></tr></thead><tbody>");
  for (const t of safe.targets) {
    parts.push(`<tr>${htmlCell(t.id)}${htmlCell(t.model)}${htmlCell(pct(t.score))}${htmlCell(ms(t.durationMs))}</tr>`);
  }
  parts.push("</tbody></table>");

  if (safe.targets.length > 1) {
    parts.push("<h2>A/B matrix</h2><table><thead><tr><th>suite</th>");
    for (const t of safe.targets) parts.push(`<th>${escapeHtml(t.id)}</th>`);
    parts.push("</tr></thead><tbody>");
    for (const suite of safe.options.suites) {
      parts.push(`<tr><th>${escapeHtml(suite)}</th>`);
      for (const t of safe.targets) {
        const s = t.suites.find((x) => x.suite === suite);
        parts.push(htmlCell(s ? pct(s.score) : "—"));
      }
      parts.push("</tr>");
    }
    parts.push("</tbody></table>");
  }

  for (const target of safe.targets) {
    parts.push(`<h2>${escapeHtml(target.id)}</h2>`);
    parts.push("<table><thead><tr><th>suite</th><th>score</th><th>probes</th><th>invariants</th><th>duration</th></tr></thead><tbody>");
    for (const s of target.suites) {
      parts.push(
        `<tr>${htmlCell(s.suite)}${htmlCell(pct(s.score))}${htmlCell(`${s.probes.filter((p) => p.pass).length}/${s.probes.length}`)}` +
          `${htmlCell(`${s.invariants.filter((i) => i.pass).length}/${s.invariants.length}`)}${htmlCell(ms(s.durationMs))}</tr>`,
      );
    }
    parts.push("</tbody></table>");
    for (const s of target.suites) {
      if (!s.pipelines.length) continue;
      parts.push(`<h3>${escapeHtml(target.id)} · ${escapeHtml(s.suite)}</h3>`);
      parts.push("<table><thead><tr><th>pipeline</th><th>score</th><th>reduction</th><th>tokens</th><th>chunks</th><th>calls</th></tr></thead><tbody>");
      for (const p of s.pipelines) {
        parts.push(
          `<tr>${htmlCell(p.name)}${htmlCell(pct(p.score))}${htmlCell(`${p.reductionPercent}%`)}${htmlCell(`${p.tokensBefore} → ${p.tokensAfter}`)}` +
            `${htmlCell(String(p.chunks))}${htmlCell(String(p.calls))}</tr>`,
        );
      }
      parts.push("</tbody></table>");
      // Probe answers are model output: always escaped, never injected as markup.
      for (const p of s.pipelines) {
        for (const probe of p.probes) {
          parts.push(`<p><strong>${escapeHtml(probe.id ?? probe.question)}</strong>: ${escapeHtml(probe.answer)}</p>`);
        }
      }
    }
  }

  const failures = failuresOf(safe.targets);
  parts.push("<h2>Failures</h2>");
  parts.push(failures.length ? `<ul>${failures.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>` : "<p>None.</p>");

  if (safe.baseline) {
    parts.push("<h2>Baseline diff</h2>");
    const d = safe.baseline;
    parts.push(`<p>tolerance ${d.tolerance} · regressions ${d.regressions.length} · improvements ${d.improvements.length} · unchanged ${d.unchanged}</p>`);
    if (d.regressions.length) {
      parts.push("<table><thead><tr><th>target</th><th>suite</th><th>kind</th><th>from</th><th>to</th></tr></thead><tbody>");
      for (const r of d.regressions) parts.push(`<tr>${htmlCell(r.target)}${htmlCell(r.suite)}${htmlCell(`${r.kind}${r.name ? ` ${r.name}` : ""}`)}${htmlCell(String(r.from))}${htmlCell(String(r.to))}</tr>`);
      parts.push("</tbody></table>");
    }
    parts.push(`<p class="${d.passed ? "pass" : "fail"}">${d.passed ? "baseline pass" : "baseline regression"}</p>`);
  }

  parts.push(`<h2>Gates</h2><p class="${safe.gates.passed ? "pass" : "fail"}">${safe.gates.passed ? "Pass" : "FAIL"}</p>`);
  if (safe.gates.failures.length) parts.push(`<ul>${safe.gates.failures.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>`);
  parts.push("</body></html>");
  return parts.join("\n");
}

// `--list`: one line per suite, in a stable order.
export function listSuiteLines(): string[] {
  return SUITES.map((s) => `${s.name} — ${s.description}`);
}
