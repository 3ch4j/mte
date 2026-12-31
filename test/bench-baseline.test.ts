// Offline L1–L4 tests for the deterministic baseline benchmark harness.
// Every test uses local loopback servers and temporary HOME/cwd fixtures only.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BENCH_USAGE,
  type BenchReport,
  buildIsolatedEnv,
  computeByteBreakdown,
  computeFixtureSha256,
  EXPECTED_VISIBLE_TEXT,
  FENCED_CODE_BLOCK,
  FIXTURE_IDS,
  FIXTURE_NOTE_TEXT,
  FIXTURE_PROMPT,
  FIXTURE_SHA256,
  FIXTURE_TOOL_CALL,
  fixtureCorpus,
  fixtureDescriptors,
  formatHumanReport,
  LONG_NO_NEWLINE_PROSE,
  metricStats,
  parseBenchArgs,
  percentile,
  REASONING_DELTAS,
  runBenchmark,
  splitSystemPrompt,
  UTF8_EMOJI_TEXT,
} from "../scripts/bench-baseline.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const BENCH_SCRIPT = join(REPO_ROOT, "scripts", "bench-baseline.ts");
const DUMMY_KEY = "bench-offline-dummy-key";

let tmpRoot = "";
const spawned: ReturnType<typeof Bun.spawn>[] = [];

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "mte-bench-test-"));
});

afterEach(() => {
  for (const proc of spawned.splice(0)) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  }
  try {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch {
    // best-effort temp cleanup
  }
});

async function runBenchCli(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, "--no-env-file", BENCH_SCRIPT, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  spawned.push(proc);
  const timer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  }, opts.timeoutMs ?? 30_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

describe("L1 contract basics", () => {
  test("parseBenchArgs applies defaults, parses overrides, and rejects invalid flags", () => {
    expect(parseBenchArgs([])).toEqual({ ok: true, options: { runs: 30, json: false } });
    expect(parseBenchArgs(["--runs", "3", "--json", "--out", "reports/bench.json"])).toEqual({
      ok: true,
      options: { runs: 3, json: true, out: "reports/bench.json" },
    });
    expect(parseBenchArgs(["--help"]).ok).toBe(true);

    for (const argv of [
      ["--runs", "0"],
      ["--runs", "-1"],
      ["--runs", "abc"],
      ["--runs", "1.5"],
      ["--runs"],
      ["--out"],
      ["--bogus"],
    ]) {
      expect(parseBenchArgs(argv).ok, JSON.stringify(argv)).toBe(false);
    }
  });

  test("CLI --runs 3 --json emits a structured offline report with metadata, metrics, and fixtures", async () => {
    const res = await runBenchCli(["--runs", "3", "--json"]);
    expect(res.exitCode, res.stderr).toBe(0);
    const report = JSON.parse(res.stdout) as BenchReport;

    expect(report.schemaVersion).toBe(1);
    expect(report.kind).toBe("bench-baseline");
    expect(report.gitSha).toMatch(/^(?:[0-9a-f]{40}|unknown)$/);
    expect(report.bunVersion).toBe(Bun.version);
    expect(report.os).toBe(process.platform);
    expect(report.arch).toBe(process.arch);
    expect(report.fixtureSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.fixtureHash).toBe(report.fixtureSha256);
    expect(report.runs).toBe(3);
    expect(report.samples).toHaveLength(3);
    expect(report.samples.map((sample) => sample.cold)).toEqual([true, false, false]);
    expect(report.samples.every((sample) => sample.ok && sample.exitCode === 0)).toBe(true);
    expect(report.samples.every((sample) => sample.requestCount === 2)).toBe(true);

    expect(report.metrics.coldStartupMs.count).toBe(1);
    expect(report.metrics.warmStartupMs.count).toBe(2);
    for (const key of [
      "coldStartupMs",
      "warmStartupMs",
      "requestSentMs",
      "firstVisibleTextDeltaMs",
      "firstPrintableOutputBytesMs",
      "lastFlushMs",
    ] as const) {
      const stats = report.metrics[key];
      expect(typeof stats.p50, key).toBe("number");
      expect(typeof stats.p95, key).toBe("number");
      expect(stats.unit).toBe("ms");
    }
    expect(report.metrics.warmStartupMs.p50).toBeLessThanOrEqual(report.metrics.warmStartupMs.p95!);

    expect(report.fixtures.map((fixture) => fixture.id)).toEqual([...FIXTURE_IDS]);
    for (const fixture of report.fixtures) {
      expect(fixture.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(fixture.bytes).toBeGreaterThan(0);
    }

    expect(report.byteBreakdown.unit).toBe("bytes");
    expect(report.byteBreakdown.basis).toBe("http-request-json-wire");
    expect(report.byteBreakdown.requestBodyBytes).toBeGreaterThan(0);
    expect(report.byteBreakdown.staticSystemInstructionsBytes).toBeGreaterThan(0);
    expect(report.byteBreakdown.dynamicContextBytes).toBeGreaterThan(0);
    expect(report.byteBreakdown.dynamicContextIndexesBytes).toBe(report.byteBreakdown.dynamicContextBytes);
    expect(report.byteBreakdown.toolSchemasBytes).toBeGreaterThan(0);
    expect(report.byteBreakdown.toolResultsBytes).toBeGreaterThan(0);
    expect(report.byteBreakdown.toolResultCount).toBeGreaterThanOrEqual(1);

    expect(report.usage).toEqual({
      known: false,
      source: "none",
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    });
    expect(report.scenarios.eof.ok).toBe(true);
    expect(report.scenarios.cancellation.ok).toBe(true);
  }, 30_000);
});

describe("L2 format and framing", () => {
  test("fixtures are deterministic and cover long prose, UTF-8 splits, fences, reasoning, tools, EOF, and cancellation", () => {
    expect(LONG_NO_NEWLINE_PROSE.length).toBeGreaterThan(4096);
    expect(LONG_NO_NEWLINE_PROSE).not.toContain("\n");
    expect(UTF8_EMOJI_TEXT).toContain("🚀");
    expect(UTF8_EMOJI_TEXT).toContain("日本語");
    expect(FENCED_CODE_BLOCK.startsWith("```ts\n")).toBe(true);
    expect(FENCED_CODE_BLOCK.endsWith("\n```")).toBe(true);
    expect(REASONING_DELTAS.length).toBeGreaterThan(1);
    expect(FIXTURE_TOOL_CALL.name).toBe("read");
    expect(FIXTURE_TOOL_CALL.args.path).toBeTruthy();
    expect(EXPECTED_VISIBLE_TEXT).toContain(LONG_NO_NEWLINE_PROSE);
    expect(EXPECTED_VISIBLE_TEXT).toContain(UTF8_EMOJI_TEXT);
    expect(EXPECTED_VISIBLE_TEXT).toContain(FENCED_CODE_BLOCK);

    const descriptors = fixtureDescriptors();
    expect(descriptors.map((item) => item.id)).toEqual([...FIXTURE_IDS]);
    expect(FIXTURE_IDS).toEqual([
      "long-no-newline-prose",
      "utf8-emoji-split",
      "fenced-code-block",
      "reasoning-deltas",
      "tool-call",
      "eof",
      "cancellation",
    ]);
    expect(fixtureDescriptors()).toEqual(descriptors);
    for (const item of descriptors) {
      expect(item.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(item.bytes).toBeGreaterThan(0);
    }

    expect(computeFixtureSha256()).toBe(FIXTURE_SHA256);
    expect(computeFixtureSha256(fixtureCorpus())).toBe(FIXTURE_SHA256);
    const changed = computeFixtureSha256({ ...fixtureCorpus(), prompt: `${FIXTURE_PROMPT}-changed` });
    expect(changed).not.toBe(FIXTURE_SHA256);
  });

  test("protocol byte breakdown separates static system, dynamic context/indexes, tool schemas, and tool results as bytes", () => {
    const system = "STATIC SYSTEM INSTRUCTIONS\n\n# Environment\n\n- cwd: /tmp/offline-fixture\n";
    const body = {
      model: "fixture-model",
      messages: [
        { role: "system", content: system },
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"note.txt"}' } }],
        },
        { role: "tool", tool_call_id: "c1", content: FIXTURE_NOTE_TEXT },
      ],
      tools: [
        {
          type: "function",
          function: { name: "read", description: "read a file", parameters: { type: "object", properties: {} } },
        },
      ],
    };

    const breakdown = computeByteBreakdown(body);
    const { staticPart, dynamicPart } = splitSystemPrompt(system);
    expect(staticPart).toBe("STATIC SYSTEM INSTRUCTIONS");
    expect(dynamicPart.startsWith("\n\n# Environment\n")).toBe(true);
    expect(breakdown.unit).toBe("bytes");
    expect(breakdown.basis).toBe("http-request-json-wire");
    expect(breakdown.requestBodyBytes).toBe(Buffer.byteLength(JSON.stringify(body), "utf8"));
    expect(breakdown.staticSystemInstructionsBytes).toBeGreaterThan(0);
    expect(breakdown.dynamicContextBytes).toBeGreaterThan(0);
    expect(breakdown.dynamicContextIndexesBytes).toBe(breakdown.dynamicContextBytes);
    expect(breakdown.toolSchemasBytes).toBeGreaterThan(0);
    expect(breakdown.toolResultsBytes).toBeGreaterThan(0);
    expect(breakdown.toolSchemaCount).toBe(1);
    expect(breakdown.toolResultCount).toBe(1);
    expect(breakdown.messageCount).toBe(4);
    expect(breakdown.staticSystemInstructionsBytes + breakdown.dynamicContextBytes).toBeLessThanOrEqual(
      breakdown.systemMessageBytes,
    );
    expect(Object.keys(breakdown)).not.toContain("tokens");
    expect(() => computeByteBreakdown("{not-json")).toThrow(/not valid JSON/);
    expect(() => computeByteBreakdown({ messages: [] }, -1)).not.toThrow(); // negative raw length is ignored
  });

  test("--out writes the JSON report and human output never includes fixture text or credentials", async () => {
    const outPath = join(tmpRoot, "nested", "bench-report.json");
    const res = await runBenchCli(["--runs", "1", "--json", "--out", outPath]);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    const stdoutReport = JSON.parse(res.stdout) as BenchReport;
    const fileReport = JSON.parse(readFileSync(outPath, "utf8")) as BenchReport;
    expect(fileReport).toEqual(stdoutReport);

    const human = formatHumanReport(stdoutReport);
    expect(human).toContain("bench-baseline: git=");
    expect(human).toContain("coldStartupMs");
    expect(human).toContain("usage unknown (null)");
    for (const sensitive of [LONG_NO_NEWLINE_PROSE, FIXTURE_NOTE_TEXT, DUMMY_KEY, UTF8_EMOJI_TEXT]) {
      expect(res.stdout).not.toContain(sensitive);
      expect(res.stderr).not.toContain(sensitive);
      expect(human).not.toContain(sensitive);
    }
    expect(res.stdout).not.toContain(FIXTURE_PROMPT);
  }, 30_000);
});

describe("L3 errors and recovery", () => {
  test("CLI invalid arguments exit 2 with usage and no stdout", async () => {
    const cases = [["--runs", "0"], ["--runs", "abc"], ["--runs"], ["--out"], ["--unknown"]];
    for (const args of cases) {
      const res = await runBenchCli(args);
      expect(res.exitCode, JSON.stringify(args)).toBe(2);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("bench-baseline: invalid arguments");
      expect(res.stderr).toContain(BENCH_USAGE.split("\n")[0]!);
    }
    const help = await runBenchCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("--runs N");
  });

  test("cancellation fixture aborts a hung stream and leaves a clean report", async () => {
    const report = await runBenchmark({ runs: 1, timeoutMs: 15_000, cancellationTimeoutMs: 5_000 });
    expect(report.scenarios.cancellation.ok).toBe(true);
    expect(report.scenarios.cancellation.cancelled).toBe(true);
    expect(report.scenarios.cancellation.firstTextSeen).toBe(true);
    expect(report.scenarios.cancellation.forcedKill).toBe(false);
    expect(report.scenarios.cancellation.exitCode).not.toBe(0);
    if (process.platform !== "win32") {
      expect(report.scenarios.cancellation.resultEventSeen).toBe(true);
      expect(report.scenarios.cancellation.resultOk).toBe(false);
      expect(report.scenarios.cancellation.exitCode).toBe(1);
    }
    expect(report.scenarios.eof.ok).toBe(true);
  }, 30_000);

  test("metric statistics use null for missing samples and reject runtime failures cleanly", async () => {
    const empty = metricStats([]);
    expect(empty).toEqual({ unit: "ms", count: 0, p50: null, p95: null, min: null, max: null, mean: null });
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([5, 1, 3, 2, 4], 95)).toBe(5);
    expect(percentile([], 50)).toBeNull();
    expect(metricStats([10, 20, 30]).p50).toBe(20);
    expect(metricStats([10, 20, 30]).p95).toBe(30);

    await expect(runBenchmark({ runs: 0 })).rejects.toThrow(/positive integer/);
    const missingEntry = join(tmpRoot, "does-not-exist.ts");
    await expect(runBenchmark({ runs: 1, entry: missingEntry })).rejects.toThrow(/benchmark fixture|exited/);

    const missingOutParent = join(tmpRoot, "as-a-directory");
    mkdirSync(missingOutParent, { recursive: true });
    const outErr = await runBenchCli(["--runs", "1", "--out", missingOutParent]);
    expect(outErr.exitCode).toBe(1);
    expect(outErr.stdout).toBe("");
    expect(outErr.stderr).toContain("bench-baseline:");
    expect(outErr.stderr).not.toContain("at file:");
  }, 30_000);
});

describe("L4 real-world edges", () => {
  test("temporary HOME/USERPROFILE and project .env decoys are never read or leaked", async () => {
    const decoyHome = join(tmpRoot, "decoy-home");
    const decoyCwd = join(tmpRoot, "decoy-project");
    mkdirSync(join(decoyHome, ".mte"), { recursive: true });
    mkdirSync(decoyCwd, { recursive: true });
    const homeSecret = "sk-home-decoy-secret-never-read";
    const projectSecret = "sk-project-decoy-secret-never-read";
    writeFileSync(
      join(decoyHome, ".mte", "providers.json"),
      JSON.stringify({
        active: "decoy",
        providers: [{ name: "decoy", baseUrl: "http://127.0.0.1:1/v1", apiKey: homeSecret, model: "decoy" }],
      }),
      "utf8",
    );
    writeFileSync(join(decoyHome, ".mte", "AGENTS.md"), "decoy home instructions", "utf8");
    writeFileSync(
      join(decoyCwd, ".env"),
      `OPENAI_BASE_URL=http://127.0.0.1:1/v1\nOPENAI_API_KEY=${projectSecret}\nMODEL=decoy-model\n`,
      "utf8",
    );
    const env = {
      ...process.env,
      HOME: decoyHome,
      USERPROFILE: decoyHome,
      OPENAI_API_KEY: homeSecret,
      OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
      MODEL: "parent-decoy-model",
    };

    const res = await runBenchCli(["--runs", "1", "--json"], { cwd: decoyCwd, env });
    expect(res.exitCode, res.stderr).toBe(0);
    for (const output of [res.stdout, res.stderr]) {
      expect(output).not.toContain(homeSecret);
      expect(output).not.toContain(projectSecret);
      expect(output).not.toContain("decoy home instructions");
    }
    const report = JSON.parse(res.stdout) as BenchReport;
    expect(report.kind).toBe("bench-baseline");
    expect(report.scenarios.cancellation.ok).toBe(true);
    expect(JSON.stringify(report)).not.toContain(homeSecret);
    expect(JSON.stringify(report)).not.toContain(projectSecret);
    // The decoy files were not modified or consumed.
    expect(readFileSync(join(decoyCwd, ".env"), "utf8")).toContain(projectSecret);
    expect(readFileSync(join(decoyHome, ".mte", "AGENTS.md"), "utf8")).toBe("decoy home instructions");

    const isolated = buildIsolatedEnv(join(tmpRoot, "fresh-home"), {
      OPENAI_API_KEY: homeSecret,
      MODEL: "m",
      HOME: decoyHome,
      PATH: process.env.PATH,
    });
    expect(isolated.HOME).not.toBe(decoyHome);
    expect(isolated.USERPROFILE).toBe(isolated.HOME);
    expect(isolated.OPENAI_API_KEY).toBeUndefined();
    expect(isolated.MODEL).toBeUndefined();
    expect(isolated.PATH).toBe(process.env.PATH);
  }, 30_000);

  test("unknown usage stays null and boundary timings stay ordered with bytes explicitly labelled", async () => {
    const report = await runBenchmark({ runs: 1 });
    expect(report.usage.known).toBe(false);
    expect(report.usage.source).toBe("none");
    expect(report.usage.promptTokens).toBeNull();
    expect(report.usage.completionTokens).toBeNull();
    expect(report.usage.totalTokens).toBeNull();
    expect(Object.values(report.usage).includes(0)).toBe(false);

    const sample = report.samples[0]!;
    expect(sample.requestSentMs).toBeGreaterThan(0);
    expect(sample.firstPrintableOutputBytesMs).toBeGreaterThanOrEqual(sample.requestSentMs);
    expect(sample.firstVisibleTextDeltaMs).toBeGreaterThanOrEqual(sample.requestSentMs);
    expect(sample.lastFlushMs).toBeGreaterThanOrEqual(sample.firstVisibleTextDeltaMs);
    expect(sample.events.reasoningDeltas).toBeGreaterThan(0);
    expect(sample.events.toolStarts).toBeGreaterThan(0);
    expect(sample.events.toolEnds).toBeGreaterThan(0);

    expect(report.metrics.warmStartupMs.count).toBe(0);
    expect(report.metrics.warmStartupMs.p50).toBeNull();
    expect(report.metrics.warmStartupMs.p95).toBeNull();

    expect(report.byteBreakdown.unit).toBe("bytes");
    expect(report.byteBreakdown.toolResultsBytes).toBeGreaterThan(0);
    expect(JSON.stringify(report.byteBreakdown)).not.toContain("tokens");
    const detail = report.fixtures.find((fixture) => fixture.id === "utf8-emoji-split");
    expect(detail?.bytes).toBe(Buffer.byteLength(UTF8_EMOJI_TEXT, "utf8"));
  }, 30_000);
});
