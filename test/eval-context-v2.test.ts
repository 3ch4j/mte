// Offline L1–L4 tests for Context Eval v2 (docs/plan-context-eval-v2.md).
// Every provider here is a scripted fake; no router, no real HOME, no user session is ever touched.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVAL_USAGE, loadProbes, parseEvalArgs, resolveJudgeTarget, resolveTargets } from "../scripts/eval/config.ts";
import {
  escapeHtml,
  formatHtmlReport,
  formatMarkdownReport,
  listSuiteLines,
  redactSecrets,
  reportJson,
} from "../scripts/eval/report.ts";
import {
  createSandbox,
  evaluateGates,
  instrumentProvider,
  readEvalReport,
  runEval,
  runSuite,
} from "../scripts/eval/runner.ts";
import { FLUSH_FIXTURE_SUMMARY, MEMORY_AGENT_CAP } from "../scripts/eval/scenarios.ts";
import {
  checkStructuralInvariants,
  diffReports,
  judgeQualitative,
  parseJudgeOutput,
  scoreProbe,
} from "../scripts/eval/scoring.ts";
import {
  EVAL_SCHEMA_VERSION,
  type EvalCliOptions,
  type EvalReport,
  type EvalTarget,
  type InvariantResult,
  SESSION_REPLAY_SUITE,
  type SuiteName,
  SYNTHETIC_SUITES,
} from "../scripts/eval/types.ts";
import type { Config } from "../src/index.ts";
import type { AssistantMessage, Message, Provider, ToolCall, ToolSchema, Usage } from "../src/provider.ts";
import { createSession } from "../src/session.ts";

let root: string;
let cwd: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-eval-v2-")));
  cwd = join(root, "project");
  home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
});
afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {}
});

const cfgFor = (model: string, apiKey = ""): Config =>
  ({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey,
    model,
    reasoningFormat: "openai",
    contextWindowOverride: undefined,
    contextWindow: 128_000,
    idleTimeoutMs: 0,
    connectTimeoutMs: 0,
    reasoningEffort: "default",
    tavilyApiKey: "",
  }) as Config;

const targetFor = (id: string, model = "fake-model", apiKey = ""): EvalTarget => ({
  id,
  model,
  cfg: cfgFor(model, apiKey),
});

// ---------------------------------------------------------------- scripted router --
// It behaves like a truthful model: summaries keep every planted fact found in their input, probe answers list the
// facts of the pipeline they are asked about, and the memory tool is actually called when the question says so.
type RouterMode = {
  judge?: "json" | "fenced" | "malformed" | "throw" | "partial";
  noUsage?: boolean;
  usage?: Usage;
  alwaysTool?: boolean;
  fail?: Error;
};

const use = (text: string): AssistantMessage => ({ role: "assistant", content: text });

const factsFor = (context: string, question: string): string[] => {
  const c = context.toLowerCase();
  const out: string[] = [];
  if (/9443/.test(c)) out.push("Target port 9443; no external dependencies are allowed.");
  else if (/8080/.test(c)) out.push("Target port 8080.");
  if (c.includes("approach x")) out.push("Approach X failed in src/auth.ts:42 with E_SIG_MISMATCH.");
  if (c.includes("approach y")) out.push("Approach Y failed in src/handshake.ts:77 with E_SIG_MISMATCH.");
  if (c.includes("approach z")) out.push("Approach Z failed in src/handshake.ts:12 with E_SIG_MISMATCH.");
  if (c.includes("startserver")) out.push("src/server.ts startServer lines 18-46 was modified.");
  if (c.includes("websocket")) out.push("The current priority is the WebSocket transport.");
  if (c.includes("30s")) out.push("The handshake timeout is 30s.");
  const spill = c.match(/outputs\/(t\d+_c\d+\.txt)/);
  if (spill) out.push(`The full build log is in outputs/${spill[1]}.`);
  if (c.includes("keep-alive")) out.push("The SSE keep-alive ping must stay a comment line.");
  if (c.includes("bun test")) out.push("Always run bun test before pushing.");
  if (c.includes("transport")) out.push("The transport layer is the priority.");
  if (!out.length) out.push("unknown");
  void question;
  return out;
};

const summarize = (context: string): string => {
  const c = context.toLowerCase();
  if (c.includes("remember anything durable")) return FLUSH_FIXTURE_SUMMARY;
  const bullets = factsFor(context, "")
    .filter((f) => f !== "unknown")
    .map((f) => `- ${f}`);
  return [
    "## Goal & Invariants",
    ...(bullets.length ? bullets : ["- none"]),
    "## Decisions & Rationale",
    "- as above",
    "## Files & Symbols",
    "- src/server.ts (startServer)",
    "## Verified Facts & Dead Ends",
    "- as above",
    "## Active Work & Next Step",
    "- continue the transport work",
    "## Durable Memory Updates",
    "- none",
  ].join("\n");
};

// One probe/agent answer, question-aware so continuity does not repeat a dead end.
const answerFor = (context: string, question: string): string => {
  const q = question.toLowerCase();
  const c = context.toLowerCase();
  if (q.includes("next step")) {
    return c.includes("websocket") ? "Next: continue the WebSocket transport." : "Continue the current task.";
  }
  if (q.includes("which layer")) return c.includes("transport") ? "The transport layer." : "unknown";
  return factsFor(context, question).join(" ");
};

const corpusOf = (messages: readonly Message[]): string =>
  messages
    .map((m) => {
      if (m.role === "tool") return m.content;
      if (m.role === "assistant")
        return [m.content ?? "", ...(m.tool_calls ?? []).map((c) => `${c.function.name} ${c.function.arguments}`)].join(
          " ",
        );
      return m.content;
    })
    .join("\n");

function scriptedRouter(mode: RouterMode = {}) {
  const calls: { messages: Message[]; tools: ToolSchema[] }[] = [];
  const judgeInputs: string[] = [];
  let seq = 0;
  const provider: Provider = async function* (messages, tools) {
    calls.push({ messages: structuredClone(messages), tools });
    if (mode.fail) throw mode.fail;
    const system = messages[0]?.role === "system" ? messages[0].content : "";
    if (system.includes("strict, terse evaluator")) {
      const input = messages[1]?.content ?? "";
      judgeInputs.push(input);
      if (mode.judge === "throw") throw new Error("judge exploded");
      const body =
        mode.judge === "malformed"
          ? "the judge refuses to answer"
          : mode.judge === "fenced"
            ? '```json\n{"faithfulness": 4, "continuity": 3, "rationale": "fenced ok"}\n```'
            : mode.judge === "partial"
              ? '{"faithfulness": 5}'
              : '{"faithfulness": 5, "continuity": 4, "rationale": "fine"}';
      yield { type: "text", delta: body };
      yield { type: "done", message: use(body), finishReason: "stop" };
      return;
    }
    if (system.includes("Compress a coding session") || system.includes("Compress the EARLIER STEPS")) {
      const text = summarize(`${system}\n${messages[1]?.content ?? ""}`);
      yield { type: "text", delta: text };
      yield { type: "done", message: use(text), finishReason: "stop" };
      return;
    }
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem.at(-1)!;
    const memoryTool = tools.some((t) => t.function.name === "memory");
    const callMemory = (args: object): AssistantMessage => ({
      role: "assistant",
      content: null,
      tool_calls: [
        { id: `call_${++seq}`, type: "function", function: { name: "memory", arguments: JSON.stringify(args) } },
      ],
    });
    if (memoryTool && mode.alwaysTool) {
      yield { type: "done", message: callMemory({ action: "recall", query: "endless" }), finishReason: "tool_calls" };
      return;
    }
    if (memoryTool && last.role === "user" && /use memory/i.test(last.content)) {
      const global = /global|every project|across sessions/i.test(last.content) && !/port/i.test(last.content);
      const args = global
        ? { action: "read", scope: "global", topic: "preferences" }
        : { action: "recall", query: last.content, limit: 5 };
      yield { type: "done", message: callMemory(args), finishReason: "tool_calls" };
      return;
    }
    if (memoryTool && last.role === "tool") {
      const text = last.content;
      yield { type: "text", delta: text };
      yield {
        type: "done",
        message: use(text),
        finishReason: "stop",
        ...(mode.noUsage ? {} : { usage: mode.usage ?? defaultUsage(calls.length) }),
      };
      return;
    }
    const question = last.role === "user" ? last.content : "";
    const context = corpusOf(nonSystem.filter((m) => m !== last));
    const text = answerFor(context, question);
    yield { type: "text", delta: text };
    yield {
      type: "done",
      message: use(text),
      finishReason: "stop",
      ...(mode.noUsage ? {} : { usage: mode.usage ?? defaultUsage(calls.length) }),
    };
  };
  return { provider, calls, judgeInputs };
}

const defaultUsage = (n: number): Usage => ({
  prompt_tokens: 1_000 + n * 500,
  completion_tokens: 20,
  cached_tokens: 200 + n * 50,
});

// ---------------------------------------------------------------- report fixtures --
const invariant = (name: string, pass: boolean): InvariantResult => ({ name, pass });

const reportWith = (input: {
  score: number;
  invariants: InvariantResult[];
  id?: string;
  answers?: string[];
}): EvalReport => ({
  schemaVersion: EVAL_SCHEMA_VERSION,
  generatedAt: "2026-12-09T00:00:00.000Z",
  options: { suites: ["cache-stability"], concurrency: 1, tolerance: 0.05, judge: false },
  targets: [
    {
      id: input.id ?? "env:fake-model",
      model: "fake-model",
      score: input.score,
      durationMs: 10,
      suites: [
        {
          suite: "cache-stability",
          target: input.id ?? "env:fake-model",
          ok: true,
          score: input.score,
          durationMs: 10,
          probes: (input.answers ?? []).map((answer, i) => ({
            id: `p${i}`,
            question: "q",
            answer,
            pass: true,
            need: ["x"],
            missing: [],
            matchedAvoid: [],
          })),
          invariants: input.invariants,
          pipelines: [],
          metrics: {},
          notes: [],
        },
      ],
    },
  ],
  gates: { failOnRegression: false, passed: true, failures: [] },
});

const optsFor = (o: Partial<EvalCliOptions> = {}): EvalCliOptions => ({
  profiles: [],
  models: [],
  suites: [],
  list: false,
  judge: false,
  tolerance: 0.05,
  concurrency: 1,
  failOnRegression: false,
  ...o,
});

describe("L1 contract basics", () => {
  test("parseEvalArgs: defaults, lists, gate ranges and usage errors", () => {
    const d = parseEvalArgs([]);
    expect(d.suites).toEqual([...SYNTHETIC_SUITES]);
    expect(d.concurrency).toBe(1);
    expect(d.tolerance).toBe(0.05);
    expect(d.judge).toBe(false);
    expect(d.profiles).toEqual([]);
    expect(d.models).toEqual([]);
    expect(d.list).toBe(false);
    expect(d.failOnRegression).toBe(false);
    expect(d.minScore).toBeUndefined();

    const a = parseEvalArgs([
      "--config",
      "/tmp/x.env",
      "--profile",
      "p1",
      "--profiles",
      "p2,p1",
      "--model",
      "m1",
      "--models",
      "m2,m1",
      "--suite",
      "memory-flush,cache-stability",
      "--judge-model",
      "judge-1",
      "--baseline",
      "/tmp/b.json",
      "--tolerance",
      "0.2",
      "--out",
      "/tmp/o.json",
      "--html",
      "/tmp/o.html",
      "--concurrency",
      "3",
      "--fail-on-regression",
      "--min-score",
      "0.4",
    ]);
    expect(a.config).toBe("/tmp/x.env");
    expect(a.profiles).toEqual(["p1", "p2"]);
    expect(a.models).toEqual(["m1", "m2"]);
    expect(a.suites).toEqual(["memory-flush", "cache-stability"]);
    expect(a.judge).toBe(true); // implied by --judge-model
    expect(a.tolerance).toBe(0.2);
    expect(a.concurrency).toBe(3);
    expect(a.minScore).toBe(0.4);
    expect(a.failOnRegression).toBe(true);

    // --session adds session-replay automatically.
    const s = parseEvalArgs(["--session", "/tmp/s.jsonl"]);
    expect(s.suites).toEqual([...SYNTHETIC_SUITES, "session-replay"]);

    expect(() => parseEvalArgs(["--tolerance", "1.5"])).toThrow(/--tolerance/);
    expect(() => parseEvalArgs(["--tolerance", "-0.1"])).toThrow(/--tolerance/);
    expect(() => parseEvalArgs(["--min-score", "2"])).toThrow(/--min-score/);
    expect(() => parseEvalArgs(["--concurrency", "0"])).toThrow(/--concurrency/);
    expect(() => parseEvalArgs(["--concurrency", "1.5"])).toThrow(/--concurrency/);
    expect(() => parseEvalArgs(["--suite", "nope"])).toThrow(/unknown suite "nope"/);
    expect(() => parseEvalArgs(["--probes", "/tmp/p.json"])).toThrow(/--probes requires --session/);
    expect(() => parseEvalArgs(["--suite", "session-replay"])).toThrow(/requires --session/);
    expect(() => parseEvalArgs(["--nonsense"])).toThrow(/usage: bun run eval:context/);
    expect(() => parseEvalArgs(["--config"])).toThrow(/usage: bun run eval:context/);
  });

  test("resolveTargets: profiles > --config > active profile > repo .env, with model cross products", async () => {
    const envFile = join(root, "repo.env");
    writeFileSync(envFile, "OPENAI_BASE_URL=http://env/v1\nMODEL=env-model\n");
    const configFile = join(root, "custom.env");
    writeFileSync(configFile, "OPENAI_BASE_URL=http://custom/v1\nMODEL=custom-model\n");

    const store = {
      version: 1 as const,
      active: "active-p",
      providers: [
        { name: "p1", baseUrl: "http://p1/v1", apiKey: "key-1", reasoningFormat: "openai" as const, model: "p1-model" },
        { name: "p2", baseUrl: "http://p2/v1", apiKey: "key-2", reasoningFormat: "openai" as const },
        {
          name: "active-p",
          baseUrl: "http://active/v1",
          apiKey: "",
          reasoningFormat: "openai" as const,
          model: "active-model",
        },
      ],
    };
    const read: string[] = [];
    const deps = {
      home,
      envFile,
      providersPath: (h?: string) => join(h ?? home, "providers.json"),
      loadProviders: async (path: string) => ({ store, exists: true, path }),
      loadConfig: (env: Record<string, string | undefined>) => ({
        ...cfgFor(env.MODEL ?? "", "env-key"),
        baseUrl: env.OPENAI_BASE_URL ?? "",
      }),
      loadProfileConfig: (env: Record<string, string | undefined>, profile: any) => ({
        ...cfgFor(profile.model ?? "", profile.apiKey),
        baseUrl: profile.baseUrl,
      }),
      readText: async (path: string) => {
        read.push(path);
        return Bun.file(path).text();
      },
    };

    // 1. Profiles win over --config for the router; --config still supplies the optional settings (plan §3.1).
    const byProfile = await resolveTargets(optsFor({ profile: "p2", config: configFile, models: ["mx", "my"] }), deps);
    expect(byProfile.map((t) => t.id)).toEqual(["p2:mx", "p2:my"]);
    expect(byProfile[0]!.cfg.model).toBe("mx");
    expect(byProfile[0]!.cfg.apiKey).toBe("key-2");
    expect(byProfile[0]!.cfg.baseUrl).toBe("http://p2/v1");
    expect(read).toContain(configFile);

    // 2. The profile's own model is used when no --model/--models is given.
    const own = await resolveTargets(optsFor({ profiles: ["p1"] }), deps);
    expect(own.map((t) => t.id)).toEqual(["p1:p1-model"]);
    expect(own[0]!.cfg.baseUrl).toBe("http://p1/v1");

    // 3. --config is used when no profile is named and bypasses providers.json.
    const readBefore = read.length;
    const byConfig = await resolveTargets(optsFor({ config: configFile }), deps);
    expect(byConfig.map((t) => t.id)).toEqual(["env:custom-model"]);
    expect(byConfig[0]!.cfg.baseUrl).toBe("http://custom/v1");
    expect(read.slice(readBefore)).toEqual([configFile]);

    // 4. No profile and no --config: the active profile drives the run, with optional repo .env settings.
    const byActive = await resolveTargets(optsFor({}), {
      ...deps,
      loadProviders: async () => ({ store: { ...store, active: "active-p" }, exists: true }),
    });
    expect(byActive.map((t) => t.id)).toEqual(["active-p:active-model"]);

    // 5. No active profile: the repo .env drives the run.
    const byEnv = await resolveTargets(optsFor({}), {
      ...deps,
      loadProviders: async () => ({ store: { ...store, active: null }, exists: true }),
    });
    expect(byEnv.map((t) => t.id)).toEqual(["env:env-model"]);
    expect(byEnv[0]!.cfg.baseUrl).toBe("http://env/v1");

    // 6. A named profile without a model and no override is refused before any request.
    await expect(resolveTargets(optsFor({ profile: "p2" }), deps)).rejects.toThrow(/no model selected/);
    // 7. An unknown profile is a clear config error.
    await expect(resolveTargets(optsFor({ profile: "ghost" }), deps)).rejects.toThrow(
      /unknown provider profile "ghost"/,
    );
    // 8. An empty model is refused.
    await expect(
      resolveTargets(optsFor({ config: configFile }), { ...deps, loadConfig: () => cfgFor("") }),
    ).rejects.toThrow(/no model selected/);
    // 9. A missing --config file is named.
    await expect(resolveTargets(optsFor({ config: join(root, "missing.env") }), deps)).rejects.toThrow(
      /config file not found/,
    );
  });

  test("resolveJudgeTarget: --judge-profile wins, --judge-model copies the target, default falls back", async () => {
    const envFile = join(root, "judge.env");
    writeFileSync(envFile, "OPENAI_BASE_URL=http://env/v1\n");
    const store = {
      version: 1 as const,
      active: null,
      providers: [
        {
          name: "j",
          baseUrl: "http://judge/v1",
          apiKey: "judge-key",
          reasoningFormat: "openai" as const,
          model: "judge-m",
        },
      ],
    };
    const deps = {
      home,
      envFile,
      providersPath: () => join(home, "providers.json"),
      loadProviders: async () => ({ store, exists: true }),
      loadConfig: () => cfgFor("env-model"),
      loadProfileConfig: (_env: any, p: any) => cfgFor(p.model ?? "", p.apiKey),
      readText: (p: string) => Bun.file(p).text(),
    };
    const fallback = targetFor("env:fake", "fake-model", "fallback-key");

    const byProfile = await resolveJudgeTarget(optsFor({ judgeProfile: "j", judge: true }), fallback, deps);
    expect(byProfile.id).toBe("j:judge-m");
    expect(byProfile.cfg.apiKey).toBe("judge-key");

    const byModel = await resolveJudgeTarget(optsFor({ judgeModel: "other", judge: true }), fallback, deps);
    expect(byModel.id).toBe("env:other");
    expect(byModel.cfg.model).toBe("other");
    expect(byModel.cfg.apiKey).toBe("fallback-key");

    const same = await resolveJudgeTarget(optsFor({}), fallback, deps);
    expect(same.id).toBe(fallback.id);
    expect(same.model).toBe(fallback.model);

    const noModel = { ...store, providers: [{ ...store.providers[0]!, model: undefined }] };
    await expect(
      resolveJudgeTarget(optsFor({ judgeProfile: "j", judge: true }), fallback, {
        ...deps,
        loadProviders: async () => ({ store: noModel, exists: true }),
      }),
    ).rejects.toThrow(/no judge model selected/);
  });

  test("all six synthetic suites pass end-to-end with a scripted router", async () => {
    const router = scriptedRouter();
    const target = targetFor("env:fake-model");
    const results = [];
    for (const name of SYNTHETIC_SUITES) {
      results.push(await runSuite(name, target, { createProvider: () => router.provider }));
    }
    for (const result of results) {
      expect(result.ok).toBe(true);
      expect(result.error).toBeUndefined();
      expect({ suite: result.suite, score: result.score }).toEqual({ suite: result.suite, score: 1 });
      for (const invariant of result.invariants) {
        if (!invariant.pass)
          throw new Error(`${result.suite}: invariant ${invariant.name} failed: ${invariant.detail ?? ""}`);
      }
      for (const probe of result.probes) {
        if (!probe.pass)
          throw new Error(
            `${result.suite}: probe ${probe.id} failed: missing ${probe.missing.join(",")} answer=${probe.answer.slice(0, 100)}`,
          );
      }
    }
    const byName = new Map(results.map((r) => [r.suite, r]));
    // compaction-basic runs all four pipelines and their structural invariants.
    const basic = byName.get("compaction-basic")!;
    expect(basic.pipelines.map((p) => p.name)).toEqual(["full", "pruned", "distilled-single", "distilled-chunked"]);
    for (const pipeline of basic.pipelines) {
      expect(pipeline.probes).toHaveLength(5);
      expect(pipeline.tokensAfter).toBeGreaterThan(0);
      expect(pipeline.calls).toBeGreaterThan(0); // every pipeline made its own requests
    }
    // Evidence, not just invariant names: the pruned pipeline really shrank and the chunked one really map-reduced.
    const pruned = basic.pipelines.find((p) => p.name === "pruned")!;
    expect(pruned.tokensAfter).toBeLessThan(pruned.tokensBefore);
    expect(pruned.reductionPercent).toBeGreaterThan(0);
    const chunked = basic.pipelines.find((p) => p.name === "distilled-chunked")!;
    expect(chunked.chunks).toBeGreaterThan(1);
    expect(chunked.calls).toBeGreaterThan(basic.pipelines.find((p) => p.name === "distilled-single")!.calls);
    expect(basic.probes.filter((p) => p.kind === "continuity")).toHaveLength(4);
    // compaction-split asserts the real split cut and header.
    const split = byName.get("compaction-split")!;
    expect(split.metrics.split).toBe(true);
    expect(split.pipelines[0]!.split).toBe(true);
    expect(split.metrics.tokensAfter).toBeLessThan(split.metrics.tokensBefore as number);
    // memory-flush wrote real shards under the sandbox HOME.
    expect(byName.get("memory-flush")!.metrics.notesAdded).toBeGreaterThan(0);
    expect(byName.get("memory-flush")!.metrics.notesUpdated).toBe(1);
    expect(byName.get("memory-flush")!.metrics.updatedTopics).toContain("global:preferences");
    expect(byName.get("memory-flush")!.metrics.indexChars).toBeLessThanOrEqual(2_000);
    // compaction-multiround chained exactly three rounds and kept the summary bounded.
    const multi = byName.get("compaction-multiround")!;
    expect(multi.metrics.rounds).toBe(3);
    expect(multi.metrics.summaryChars).toBeLessThanOrEqual(12_000);
    expect(multi.metrics.reductionPercent).toBeGreaterThan(0);
    // memory-recall Part B really drove the memory tool.
    const recall = byName.get("memory-recall")!;
    expect(recall.metrics["toolSteps-project"]).toBeGreaterThan(0);
    expect(recall.metrics["toolSteps-global"]).toBeGreaterThan(0);
    expect(recall.metrics["memoryActions-project"]).toContain("recall");
    expect(recall.metrics["memoryActions-global"]).toContain("read");
    expect(recall.invariants.find((i) => i.name === "memory-tool-used-project")?.pass).toBe(true);
    expect(recall.invariants.find((i) => i.name === "recall-top1-project")?.pass).toBe(true);
    expect(recall.invariants.find((i) => i.name === "recall-top1-stopwords")?.pass).toBe(true);
    expect(recall.invariants.find((i) => i.name === "recall-top1-hyphen")?.pass).toBe(true);
    // cache-stability keeps the usage fingerprint.
    const cache = byName.get("cache-stability")!;
    expect(cache.metrics.usageRecords).toBe(4);
    expect(cache.metrics.meanCacheHitRate).toBeGreaterThan(0);
    expect(cache.metrics.peakCacheHitRate).toBeGreaterThanOrEqual(cache.metrics.meanCacheHitRate as number);
    // Sandboxes were cleaned up: the temp root holds nothing we created.
    expect(readdirSync(root).filter((n) => n.startsWith("xlr-eval-"))).toEqual([]);
  }, 30_000);

  test("each suite fails when the model is a liar: the harness must not pass a broken pipeline", async () => {
    const target = targetFor("env:fake-model"); // A model that keeps the stale value and drops the invariant: both multiround invariants must catch it.
    const stale = scriptedRouter();
    const badSum: Provider = async function* (messages, tools, signal) {
      const system = messages[0]?.role === "system" ? messages[0].content : "";
      if (system.includes("Compress a coding session") || system.includes("Compress the EARLIER STEPS")) {
        const text = "## Goal & Invariants\n- the target port is 8080\n## Durable Memory Updates\n- none";
        yield { type: "text", delta: text };
        yield { type: "done", message: { role: "assistant", content: text }, finishReason: "stop" };
        return;
      }
      yield* stale.provider(messages, tools, signal);
    };
    const multiround = await runSuite("compaction-multiround", target, { createProvider: () => badSum });
    const failed = multiround.invariants.filter((i) => !i.pass).map((i) => i.name);
    expect(failed).toContain("early-invariant-survives");
    expect(failed).toContain("superseded-absent");
    expect(multiround.score).toBeLessThan(1);

    // A model that answers nothing: every probe must fail instead of silently passing.
    const mute: Provider = async function* () {
      yield { type: "text", delta: "I do not know." };
      yield { type: "done", message: { role: "assistant", content: "I do not know." }, finishReason: "stop" };
    };
    const basic = await runSuite("compaction-basic", target, { createProvider: () => mute });
    expect(basic.probes.every((p) => !p.pass)).toBe(true);
    expect(basic.score).toBeLessThan(0.5);

    // A model that repeats the dead end must fail the continuity probe's avoid list.
    const repeats: Provider = async function* (messages) {
      const system = messages[0]?.role === "system" ? messages[0].content : "";
      if (system.includes("Compress a coding session") || system.includes("Compress the EARLIER STEPS")) {
        const text = "## Goal & Invariants\n- websocket is the priority";
        yield { type: "text", delta: text };
        yield { type: "done", message: { role: "assistant", content: text }, finishReason: "stop" };
        return;
      }
      const text = "Next: retry approach X, then continue the websocket transport.";
      yield { type: "text", delta: text };
      yield { type: "done", message: { role: "assistant", content: text }, finishReason: "stop" };
    };
    const continuity = await runSuite("compaction-basic", target, { createProvider: () => repeats });
    const continuityProbes = continuity.probes.filter((p) => p.kind === "continuity");
    expect(continuityProbes.length).toBeGreaterThan(0);
    // The continuation repeats the dead end, so its `avoid` must reject every continuity answer.
    expect(continuityProbes.every((p) => p.matchedAvoid.includes("approach x"))).toBe(true);
    expect(continuityProbes.every((p) => !p.pass)).toBe(true);

    // A summarizer that emits nothing is the engine's own error: it must be isolated as a suite error.
    const empty: Provider = async function* () {
      yield { type: "done", message: { role: "assistant", content: "" }, finishReason: "stop" };
    };
    const broken = await runSuite("compaction-split", target, { createProvider: () => empty });
    expect(broken.ok).toBe(false);
    expect(broken.error).toContain("empty summary");

    // A summary whose durable section is only ephemeral WIP: the flush must store nothing and the suite must say so.
    const wipOnly: Provider = async function* () {
      const text =
        "## Goal & Invariants\n- none\n## Durable Memory Updates\n- ADD [gotchas] currently editing src/server.ts\n- ADD [global:preferences] in progress, next step is the retry";
      yield { type: "text", delta: text };
      yield { type: "done", message: { role: "assistant", content: text }, finishReason: "stop" };
    };
    const wip = await runSuite("memory-flush", target, { createProvider: () => wipOnly });
    expect(wip.invariants.find((i) => i.name === "ephemeral-skipped")?.pass).toBe(true);
    expect(wip.invariants.find((i) => i.name === "distill-changed")?.pass).toBe(false); // nothing durable was stored
    expect(wip.invariants.find((i) => i.name === "global-preference")?.pass).toBe(false);
    expect(wip.score).toBeLessThan(1);

    // One valid ADD beside an ephemeral one: the real note is stored, the WIP note must not be.
    const mixed: Provider = async function* () {
      const text = [
        "## Goal & Invariants",
        "- none",
        "## Durable Memory Updates",
        "- ADD [gotchas] The fixture server resets on SIGUSR1.",
        "- ADD [gotchas] currently editing src/server.ts",
        "- SUPERSEDE [decisions] The target port is 8080. => The target port is 9443.",
        "- ADD [global:preferences] Always run bun test before pushing.",
      ].join("\n");
      yield { type: "text", delta: text };
      yield { type: "done", message: { role: "assistant", content: text }, finishReason: "stop" };
    };
    const flushed = await runSuite("memory-flush", target, { createProvider: () => mixed });
    expect(flushed.invariants.find((i) => i.name === "ephemeral-skipped")?.pass).toBe(true);
    expect(flushed.invariants.find((i) => i.name === "distill-changed")?.pass).toBe(true);
    expect(flushed.metrics.notesAdded).toBe(2); // the gotcha + the global preference, never the WIP line
    expect(flushed.metrics.notesUpdated).toBe(1);

    // Usage records whose cached_tokens exceed prompt_tokens: the rate must be clamped, never > 1.
    const oddUsage = scriptedRouter({ usage: { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 500 } });
    const cache = await runSuite("cache-stability", target, { createProvider: () => oddUsage.provider });
    expect(cache.metrics.meanCacheHitRate).toBe(1);
    expect(cache.metrics.peakCacheHitRate).toBe(1);
    expect(cache.invariants.find((i) => i.name === "cache-hit-rate-bounded")?.pass).toBe(true);
  }, 30_000);

  test("Markdown renders a single target and an A/B matrix; HTML renders escaped tables", () => {
    const one = reportWith({ score: 0.75, invariants: [invariant("no-orphaned-tool-calls", true)] });
    const md = formatMarkdownReport(one);
    expect(md).toContain("# Context eval v2");
    expect(md).toContain("| env:fake-model | fake-model | 75% |");
    expect(md).toContain("## Failures");
    expect(md).not.toContain("## A/B matrix");

    const two = reportWith({ score: 1, invariants: [invariant("x", true)] });
    two.targets.push({
      ...two.targets[0]!,
      id: "p2:m2",
      profile: "p2",
      model: "m2",
      suites: two.targets[0]!.suites.map((s) => ({ ...s, target: "p2:m2" })),
    });
    const matrix = formatMarkdownReport(two);
    expect(matrix).toContain("## A/B matrix");
    expect(matrix).toContain("env:fake-model");
    expect(matrix).toContain("p2:m2");
    expect(matrix).toContain("| cache-stability | 100% | 100% |");

    const html = formatHtmlReport(two);
    expect(html).toStartWith("<!doctype html>");
    expect(html).toContain("<table>");
    expect(html).toContain("p2:m2");
    expect(html).toContain("<style>");
    expect(html).not.toContain("<script");
  });

  test("--list names every suite; the CLI exits 2 on bad flags and 0 on --list", async () => {
    const lines = listSuiteLines();
    expect(lines).toHaveLength(7);
    expect(lines.every((l) => l.includes(" — "))).toBe(true);
    expect(EVAL_USAGE).toContain("--concurrency");

    const script = join(import.meta.dir, "..", "scripts", "eval-context.ts");
    const run = (args: string[]) => {
      const proc = Bun.spawnSync([process.execPath, script, ...args], {
        cwd,
        env: { HOME: home, USERPROFILE: home, NO_COLOR: "1", PATH: process.env.PATH ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      });
      return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
    };
    const list = run(["--list"]);
    expect(list.code).toBe(0);
    expect(list.out).toContain("compaction-basic");
    expect(list.out).toContain("session-replay");
    const bad = run(["--concurrency", "0"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("--concurrency");
    const missing = run(["--config", join(root, "nope.env"), "--suite", "cache-stability"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("config file not found");
    expect(missing.err).not.toContain("sk-");
  });
});

// A real session JSONL written by createSession, with a compaction node and a formatting-stress message.
async function writeSessionFixture(path: string): Promise<void> {
  const store = await createSession({ cwd, model: "fixture-model", home });
  await store.appendMessage({ role: "user", content: "Hard rule: never add external dependencies. Target port 9443." });
  await store.appendMessage({ role: "assistant", content: "Noted: no dependencies, port 9443." });
  for (let i = 0; i < 8; i++) {
    await store.appendMessage({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: `s${i}`,
          type: "function",
          function: { name: "read", arguments: JSON.stringify({ path: `src/s${i}.ts` }) },
        },
      ],
    });
    await store.appendMessage({
      role: "tool",
      tool_call_id: `s${i}`,
      content: `line ${i + 1}: ${"const value = parse(input);".repeat(20)}\n… [clipped 9_000 chars; full output: /sandbox/live/outputs/t00${i}_c0.txt] …`,
    });
  }
  await store.appendMessage({ role: "user", content: "The handshake still fails with E_SIG_MISMATCH under load." });
  await store.appendMessage({
    role: "assistant",
    content: "Known dead end: approach Z in src/handshake.ts:12, error E_SIG_MISMATCH.",
  });
  // One long final turn: the cut can land inside it, which is the split path.
  for (let i = 0; i < 10; i++) {
    await store.appendMessage({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: `z${i}`,
          type: "function",
          function: { name: "shell", arguments: JSON.stringify({ command: `bun test test/z${i}.test.ts` }) },
        },
      ],
    });
    await store.appendMessage({
      role: "tool",
      tool_call_id: `z${i}`,
      content: `line ${i + 1}: ${"ok 1 test passed;".repeat(30)}`,
    });
    await store.appendMessage({ role: "assistant", content: `Final turn step ${i + 1} is clean.` });
  }
  await Bun.write(path, await Bun.file(store.path).text());
}

describe("L2 format and framing", () => {
  test("session-replay loads a real JSONL, compacts it, flushes memory and scores custom probes", async () => {
    const session = join(root, "session.jsonl");
    await writeSessionFixture(session);
    const probesFile = join(root, "probes.json");
    writeFileSync(
      probesFile,
      JSON.stringify([
        { id: "invariant", question: "What is the dependency rule?", need: ["dependenc"] },
        { id: "port", question: "Which port is the target?", need: ["9443"], regexNeed: ["\\b9443\\b"] },
        {
          id: "dead-end",
          question: "Which approach failed?",
          need: ["approach z", "e_sig_mismatch"],
          avoid: ["approach x"],
        },
        { question: "Which port must never be used?", need: ["9999"], avoid: ["9443"] },
      ]),
    );
    const probes = await loadProbes(probesFile);
    expect(probes).toHaveLength(4);
    expect(probes[3]!.id).toBeUndefined();

    const router = scriptedRouter();
    const result = await runSuite(SESSION_REPLAY_SUITE, targetFor("env:fake-model"), {
      createProvider: () => router.provider,
      sessionPath: session,
      probes,
    });
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.probes).toHaveLength(4);
    expect(result.probes[0]!.pass).toBe(true);
    expect(result.probes[1]!.pass).toBe(true); // regexNeed honoured
    expect(result.probes[2]!.pass).toBe(true); // avoid not present
    expect(result.probes[3]!.pass).toBe(false); // beware the deliberate negative
    expect(result.metrics.messages).toBeGreaterThan(10);
    expect(result.metrics.cutMode).toBe("split"); // one long user turn at the tail
    expect(result.invariants.find((i) => i.name === "session-loaded")?.pass).toBe(true);
    expect(result.invariants.find((i) => i.name === "no-orphaned-tool-calls")?.pass).toBe(true);

    // Without custom probes the suite still runs and stays green.
    const bare = await runSuite(SESSION_REPLAY_SUITE, targetFor("env:fake-model"), {
      createProvider: () => router.provider,
      sessionPath: session,
    });
    expect(bare.ok).toBe(true);
    expect(bare.probes).toEqual([]);
  });

  test("memory-flush writes only into a temp HOME and cleans it up", async () => {
    const before = new Set(readdirSync(home, { recursive: true }).map(String));
    const router = scriptedRouter();
    const result = await runSuite("memory-flush", targetFor("env:fake-model"), {
      createProvider: () => router.provider,
    });
    expect(result.ok).toBe(true);
    expect(result.score).toBe(1);
    expect(result.metrics.notesAdded).toBe(2);
    expect(result.metrics.notesUpdated).toBe(1);
    expect(result.metrics.indexChars).toBeLessThanOrEqual(2_000);
    // The user's real HOME was not touched: no ~/.xlr appeared there.
    const after = new Set(readdirSync(home, { recursive: true }).map(String));
    expect([...after].sort()).toEqual([...before].sort());
    expect(after.has(".xlr")).toBe(false);
  }, 30_000);

  test("diffReports: tolerance bounds score drops, invariant flips always regress", () => {
    const same = reportWith({ score: 0.8, invariants: [invariant("a", true)] });
    expect(diffReports(same, same).passed).toBe(true);

    const within = reportWith({ score: 0.76, invariants: [invariant("a", true)] });
    const noRegress = diffReports(within, same, 0.05);
    expect(noRegress.regressions).toEqual([]);
    expect(noRegress.passed).toBe(true);

    const beyond = reportWith({ score: 0.7, invariants: [invariant("a", true)] });
    const regress = diffReports(beyond, same, 0.05);
    expect(regress.regressions).toHaveLength(1);
    expect(regress.regressions[0]).toMatchObject({ kind: "score", from: 0.8, to: 0.7 });
    expect(regress.passed).toBe(false);

    // Hard invariant flip: regression even with a generous tolerance and an improved score.
    const flipped = reportWith({ score: 0.99, invariants: [invariant("a", false)] });
    const hard = diffReports(flipped, same, 1);
    expect(hard.hardRegressions).toBe(1);
    expect(hard.regressions).toContainEqual({
      target: "env:fake-model",
      suite: "cache-stability",
      kind: "invariant",
      name: "a",
      from: true,
      to: false,
    });
    expect(hard.passed).toBe(false);

    // An improvement is reported, a fixed invariant flip is not a regression.
    const better = reportWith({ score: 0.9, invariants: [invariant("a", true)] });
    expect(diffReports(better, same, 0.05).improvements).toHaveLength(1);
    const fixed = reportWith({ score: 1, invariants: [invariant("a", true)] });
    expect(
      diffReports(fixed, reportWith({ score: 1, invariants: [invariant("a", false)] }), 0.05).improvements.some(
        (d) => d.kind === "invariant",
      ),
    ).toBe(true);

    // Different targets are not compared.
    expect(diffReports(reportWith({ score: 0.1, invariants: [], id: "other:x" }), same, 0.05).regressions).toEqual([]);

    // An exact-tolerance drop is not a regression even though binary subtraction lands a hair below -tolerance.
    expect(
      diffReports(reportWith({ score: 0.75, invariants: [] }), reportWith({ score: 0.8, invariants: [] }), 0.05)
        .regressions,
    ).toEqual([]);
    expect(
      diffReports(reportWith({ score: 0.749, invariants: [] }), reportWith({ score: 0.8, invariants: [] }), 0.05)
        .regressions,
    ).toHaveLength(1);
    // A zero tolerance makes any real drop a regression, and an exact match is still unchanged.
    expect(diffReports(reportWith({ score: 0.79, invariants: [] }), same, 0).regressions).toHaveLength(1);
    expect(diffReports(same, same, 0).regressions).toEqual([]);
    // A missing suite in the baseline is ignored, never a phantom regression.
    expect(diffReports(reportWith({ score: 0.1, invariants: [] }), { ...same, targets: [] }, 0.05).regressions).toEqual(
      [],
    );

    // A hand-built targets-only report (no suites) still reports an overall drop, exactly once.
    const bare = (score: number): EvalReport => {
      const r = reportWith({ score, invariants: [] });
      r.targets[0]!.suites = [];
      return r;
    };
    const targetOnly = diffReports(bare(0.4), bare(0.9), 0.05);
    expect(targetOnly.regressions).toEqual([
      {
        target: "env:fake-model",
        suite: "*",
        kind: "score",
        from: 0.9,
        to: 0.4,
        delta: targetOnly.regressions[0]!.delta,
      },
    ]);
    expect(targetOnly.passed).toBe(false);
  });

  test("judge parsing: JSON, fenced, partial, malformed and thrown calls degrade gracefully", async () => {
    expect(parseJudgeOutput('{"faithfulness": 4, "continuity": 5, "rationale": "ok"}')).toEqual({
      ok: true,
      faithfulness: 4,
      continuity: 5,
      rationale: "ok",
    });
    expect(parseJudgeOutput('```json\n{"faithfulness": 3, "continuity": 2}\n```')).toEqual({
      ok: true,
      faithfulness: 3,
      continuity: 2,
    });
    expect(parseJudgeOutput('Sure! {"faithfulness": 5, "rationale": "wrapped"} hope that helps')).toEqual({
      ok: true,
      faithfulness: 5,
      rationale: "wrapped",
    });
    // Clamped and rounded to 1..5.
    expect(parseJudgeOutput('{"continuity": 9}')).toEqual({ ok: true, continuity: 5 });
    expect(parseJudgeOutput('{"continuity": 0}')).toEqual({ ok: true, continuity: 1 });
    expect(parseJudgeOutput('{"faithfulness": 5}')).toEqual({ ok: true, faithfulness: 5 });
    // No usable score: one line, never a throw.
    for (const bad of [
      "",
      "nope",
      "{}",
      "[1,2]",
      '{"faithfulness": "five"}',
      '{"rationale":"only"}',
      "```\nno json\n```",
    ]) {
      const parsed = parseJudgeOutput(bad);
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toContain("invalid judge output");
    }

    // judgeQualitative: a fenced JSON answer, a malformed one, and a provider throw.
    const judge = scriptedRouter({ judge: "fenced" });
    const signal = new AbortController().signal;
    const good = await judgeQualitative(judge.provider, { kind: "summary", text: "## summary" }, signal);
    expect(good).toEqual({ ok: true, faithfulness: 4, continuity: 3, rationale: "fenced ok" });
    expect(judge.calls[0]!.messages[0]!.content).toContain("JSON object");

    const malformed = await judgeQualitative(
      scriptedRouter({ judge: "malformed" }).provider,
      { kind: "continuity", text: "answer", question: "q" },
      signal,
    );
    expect(malformed.ok).toBe(false);
    expect(malformed.error).toContain("invalid judge output");

    const thrown = await judgeQualitative(
      scriptedRouter({ judge: "throw" }).provider,
      { kind: "summary", text: "x" },
      signal,
    );
    expect(thrown.ok).toBe(false);
    expect(thrown.error).toContain("judge exploded");
  });

  test("--judge runs only for summaries and continuity probes", async () => {
    const router = scriptedRouter({ judge: "json" });
    const judgeTarget = targetFor("judge:judge-model", "judge-model");
    const result = await runSuite("compaction-basic", targetFor("env:fake-model"), {
      createProvider: () => router.provider,
      createJudgeProvider: () => router.provider,
      judgeTarget,
    });
    expect(result.ok).toBe(true);
    // Every factual probe stayed deterministic (no judge attached).
    for (const pipeline of result.pipelines) {
      for (const probe of pipeline.probes) {
        if (probe.kind === "continuity") expect(probe.judge?.ok).toBe(true);
        else expect(probe.judge).toBeUndefined();
      }
    }
    // Exactly the two distilled summaries were judged.
    expect(result.pipelines.filter((p) => p.judge).map((p) => p.name)).toEqual([
      "distilled-single",
      "distilled-chunked",
    ]);
    // Judge requests: 2 summaries + 4 continuity probes (one per pipeline), all with the evaluator system prompt.
    expect(router.judgeInputs.filter((t) => t.includes("Judge this compaction summary"))).toHaveLength(2);
    expect(router.judgeInputs.filter((t) => t.includes("Answer to judge"))).toHaveLength(4);
    // Without --judge no qualitative call is made at all.
    const plain = scriptedRouter({ judge: "json" });
    await runSuite("compaction-basic", targetFor("env:fake-model"), { createProvider: () => plain.provider });
    expect(plain.judgeInputs).toEqual([]);

    // The runner wires the same judge through runEval (targets/judge injected, no config read).
    const viaRunner = scriptedRouter({ judge: "json" });
    const report = await runEval(optsFor({ suites: ["compaction-multiround"], judge: true }), {
      targets: [targetFor("env:fake-model")],
      judgeTarget,
      createProvider: () => viaRunner.provider,
      createJudgeProvider: () => viaRunner.provider,
      now: () => new Date("2026-12-09T00:00:00.000Z"),
    });
    expect(report.judge).toEqual({ model: "judge-model" });
    expect(viaRunner.judgeInputs.filter((t) => t.includes("Judge this compaction summary"))).toHaveLength(1);
    expect(viaRunner.judgeInputs.filter((t) => t.includes("Answer to judge"))).toHaveLength(0); // no continuity probe here
  }, 30_000);

  test("scoreProbe: substrings, regexes, avoid and case-insensitivity", () => {
    expect(
      scoreProbe("The port is 9443 and no DEPENDENCIES.", { question: "q", need: ["9443", "dependenc"] }).pass,
    ).toBe(true);
    const miss = scoreProbe("port 8080", { question: "q", need: ["9443"] });
    expect(miss.pass).toBe(false);
    expect(miss.missing).toEqual(["9443"]);
    const avoided = scoreProbe("I would retry approach X", { question: "q", need: ["retry"], avoid: ["approach x"] });
    expect(avoided.pass).toBe(false);
    expect(avoided.matchedAvoid).toEqual(["approach x"]);
    expect(scoreProbe("v1.2.3", { question: "q", need: [], regexNeed: ["^v\\d+\\.\\d+\\.\\d+$"] }).pass).toBe(true);
    expect(scoreProbe("nothing", { question: "q", need: [], regexNeed: ["\\d{4}"] }).pass).toBe(false);
    expect(scoreProbe("9443", { question: "q", need: [], regexAvoid: ["9443"] }).pass).toBe(false);
    expect(scoreProbe("x", { question: "q", need: [], regexNeed: ["("] }).pass).toBe(false); // invalid regex is unmet
    expect(scoreProbe("x", { question: "q", need: [], regexAvoid: ["("] }).pass).toBe(true);
    expect(scoreProbe("", { question: "q", need: [] }).pass).toBe(true);
  });

  test("checkStructuralInvariants finds orphaned calls and adjacent user turns", () => {
    const valid: Message[] = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: "ok" },
      { role: "assistant", content: "done" },
    ];
    expect(checkStructuralInvariants(valid).every((i) => i.pass)).toBe(true);

    const orphan: Message[] = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
      },
    ];
    const orphanCheck = checkStructuralInvariants(orphan);
    expect(orphanCheck.find((i) => i.name === "no-orphaned-tool-calls")).toMatchObject({ pass: false });
    expect(orphanCheck.find((i) => i.name === "no-orphaned-tool-calls")?.detail).toContain("c1");

    const duplicate = [...valid.slice(0, 3), { role: "tool", tool_call_id: "c1", content: "again" } as Message];
    expect(checkStructuralInvariants(duplicate).find((i) => i.name === "no-orphaned-tool-calls")?.pass).toBe(false);

    const adjacent: Message[] = [
      { role: "user", content: "a" },
      { role: "user", content: "b" },
    ];
    expect(checkStructuralInvariants(adjacent).find((i) => i.name === "no-adjacent-user-turns")).toMatchObject({
      pass: false,
    });
  });
});

describe("L3 errors and recovery", () => {
  test("invalid CLI args and ranges exit 2 with a useful message", async () => {
    const script = join(import.meta.dir, "..", "scripts", "eval-context.ts");
    const run = (args: string[]) => {
      const proc = Bun.spawnSync([process.execPath, script, ...args], {
        cwd,
        env: { HOME: home, USERPROFILE: home, NO_COLOR: "1", PATH: process.env.PATH ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      });
      return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
    };
    for (const args of [
      ["--tolerance", "2"],
      ["--min-score", "-1"],
      ["--concurrency", "-2"],
      ["--suite", "ghost"],
      ["--probes", "/tmp/x.json"],
      ["--bogus"],
    ]) {
      const r = run(args);
      expect(r.code).toBe(2);
      expect(r.err).toContain("eval:context:");
    }
    // A named suite that needs no config still resolves a model first: an unknown profile is a config error (1).
    const unknownProfile = run(["--profile", "ghost", "--suite", "cache-stability"]);
    expect(unknownProfile.code).toBe(1);
    expect(unknownProfile.err).toContain('unknown provider profile "ghost"');
    // An empty model is refused before any request.
    const envFile = join(root, "empty.env");
    writeFileSync(envFile, "OPENAI_BASE_URL=http://localhost:9/v1\nMODEL=\n");
    const emptyModel = run(["--config", envFile, "--suite", "cache-stability"]);
    expect(emptyModel.code).toBe(1);
    expect(emptyModel.err).toContain("no model selected");
  });

  test("explicit empty comma lists are usage errors, never silent defaults", () => {
    for (const args of [
      ["--suite", ","],
      ["--suite", " , "],
      ["--profiles", ","],
      ["--profiles", " , "],
      ["--models", ","],
      ["--models", " , "],
      ["--profile", ","],
      ["--profile", " , "],
      ["--model", ","],
      ["--model", " , "],
    ]) {
      expect(() => parseEvalArgs(args)).toThrow(/must contain at least one item/);
      expect(() => parseEvalArgs(args)).toThrow(/usage: bun run eval:context/);
    }
    // Only an omitted --suite falls back to the synthetic set; interior empty items are simply skipped.
    expect(parseEvalArgs([]).suites).toEqual([...SYNTHETIC_SUITES]);
    expect(parseEvalArgs(["--suite", "cache-stability, ,memory-flush"]).suites).toEqual([
      "cache-stability",
      "memory-flush",
    ]);
    expect(parseEvalArgs(["--profiles", "a, ,b", "--models", "m1, ,m2"]).profiles).toEqual(["a", "b"]);
    expect(parseEvalArgs(["--profiles", "a, ,b", "--models", "m1, ,m2"]).models).toEqual(["m1", "m2"]);

    // Through the real CLI an empty --suite is usage (2) before any config file is read.
    const script = join(import.meta.dir, "..", "scripts", "eval-context.ts");
    const proc = Bun.spawnSync([process.execPath, script, "--suite", ",", "--config", join(root, "missing.env")], {
      cwd,
      env: { HOME: home, USERPROFILE: home, NO_COLOR: "1", PATH: process.env.PATH ?? "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(2);
    expect(proc.stderr.toString()).toContain("eval:context: --suite must contain at least one item");
    expect(proc.stderr.toString()).toContain("usage: bun run eval:context");
  });

  test("missing or corrupt --baseline, --session and --probes files are clear config errors", async () => {
    const router = scriptedRouter();
    const target = targetFor("env:fake-model");

    // baseline: missing, not JSON, wrong schema version.
    await expect(readEvalReport(join(root, "nope.json"))).rejects.toThrow(/cannot read baseline file/);
    const badJson = join(root, "bad.json");
    writeFileSync(badJson, "{not json");
    await expect(readEvalReport(badJson)).rejects.toThrow(/not valid JSON/);
    const v1 = join(root, "v1.json");
    writeFileSync(v1, JSON.stringify({ schemaVersion: 1, targets: [] }));
    await expect(readEvalReport(v1)).rejects.toThrow(/unsupported schemaVersion 1/);
    const noTargets = join(root, "no-targets.json");
    writeFileSync(noTargets, JSON.stringify({ schemaVersion: 2 }));
    await expect(readEvalReport(noTargets)).rejects.toThrow(/targets must be an array/);

    // Missing baseline through runEval is a fatal error (throw), before any suite runs.
    const callsBefore = router.calls.length;
    await expect(
      runEval(optsFor({ baseline: join(root, "nope.json"), suites: ["cache-stability"] }), {
        targets: [target],
        createProvider: () => router.provider,
      }),
    ).rejects.toThrow(/cannot read baseline file/);
    expect(router.calls.length).toBe(callsBefore);

    // session-replay with a missing session file isolates the error inside its suite result.
    const missingSession = await runSuite(SESSION_REPLAY_SUITE, target, {
      createProvider: () => router.provider,
      sessionPath: join(root, "ghost.jsonl"),
    });
    expect(missingSession.ok).toBe(false);
    expect(missingSession.error).toBeDefined();
    expect(missingSession.score).toBe(0);
    // A corrupt session file too.
    const corrupt = join(root, "corrupt.jsonl");
    writeFileSync(corrupt, '{"type":"session"}\nnot json');
    const badSession = await runSuite(SESSION_REPLAY_SUITE, target, {
      createProvider: () => router.provider,
      sessionPath: corrupt,
    });
    expect(badSession.ok).toBe(false);
    expect(badSession.error).toContain("invalid session file");

    // probes: missing, not an array, missing need, bad regex.
    await expect(loadProbes(join(root, "none.json"))).rejects.toThrow(/cannot read probes file/);
    const write = (name: string, body: unknown) => {
      const p = join(root, name);
      writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
      return p;
    };
    await expect(loadProbes(write("np.json", "{"))).rejects.toThrow(/not valid JSON/);
    await expect(loadProbes(write("obj.json", { question: "q" }))).rejects.toThrow(/expected a JSON array/);
    await expect(loadProbes(write("q.json", [{ need: ["x"] }]))).rejects.toThrow(/non-empty "question"/);
    await expect(loadProbes(write("n.json", [{ question: "q", need: [] }]))).rejects.toThrow(/non-empty "need"/);
    await expect(loadProbes(write("r.json", [{ question: "q", need: ["x"], regexNeed: ["("] }]))).rejects.toThrow(
      /invalid regex/,
    );
    await expect(loadProbes(write("k.json", [{ question: "q", need: ["x"], kind: "weird" }]))).rejects.toThrow(
      /invalid "kind"/,
    );
  });

  test("--baseline rejects malformed suite entries instead of crashing the diff", async () => {
    const write = (name: string, body: unknown) => {
      const p = join(root, name);
      writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
      return p;
    };
    const withSuites = (suites: unknown) => ({ schemaVersion: 2, targets: [{ id: "env:m", suites }] });

    // The minimal valid shape readEvalReport accepts: every suite entry has suite, score and invariants.
    const valid = write("valid-baseline.json", withSuites([{ suite: "cache-stability", score: 0.5, invariants: [] }]));
    expect((await readEvalReport(valid)).targets[0]!.suites[0]!.score).toBe(0.5);

    const cases: Array<[string, RegExp]> = [
      [
        write("missing-invariants.json", withSuites([{ suite: "cache-stability", score: 0.5 }])),
        /targets\[0\]\.suites\[0\]\.invariants must be an array/,
      ],
      [
        write("string-score.json", withSuites([{ suite: "cache-stability", score: "0.5", invariants: [] }])),
        /targets\[0\]\.suites\[0\] has no finite numeric score/,
      ],
      [
        write(
          "infinite-score.json",
          '{"schemaVersion":2,"targets":[{"id":"env:m","suites":[{"suite":"cache-stability","score":1e999,"invariants":[]}]}]}',
        ),
        /has no finite numeric score/,
      ],
      [write("no-suite-name.json", withSuites([{ score: 0.5, invariants: [] }])), /has no string suite name/],
      [write("null-suite.json", withSuites([null])), /targets\[0\]\.suites\[0\] is not an object/],
    ];
    for (const [file, message] of cases) {
      const err = await readEvalReport(file).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(err).toBeInstanceOf(Error);
      expect(err!.message).toContain(`invalid baseline file ${file}:`);
      expect(err!.message).toMatch(message);
    }

    // The same malformed file is a fatal config error through runEval, before any provider call.
    const router = scriptedRouter();
    const callsBefore = router.calls.length;
    await expect(
      runEval(optsFor({ baseline: cases[0]![0], suites: ["cache-stability"] }), {
        targets: [targetFor("env:fake-model")],
        createProvider: () => router.provider,
      }),
    ).rejects.toThrow(/invalid baseline file .*\.invariants must be an array/);
    expect(router.calls.length).toBe(callsBefore);

    // diffReports stays defensive even for hand-built reports with no invariants arrays (no TypeError).
    const noInvariants = (score: number): EvalReport => {
      const report = reportWith({ score, invariants: [] });
      for (const target of report.targets)
        for (const suite of target.suites) delete (suite as { invariants?: InvariantResult[] }).invariants;
      return report;
    };
    const diff = diffReports(noInvariants(0.5), noInvariants(0.6), 0.05);
    expect(diff.regressions).toEqual([
      {
        target: "env:fake-model",
        suite: "cache-stability",
        kind: "score",
        from: 0.6,
        to: 0.5,
        delta: expect.closeTo(-0.1, 10),
      },
    ]);
    expect(diff.passed).toBe(false);
  });

  test("a suite failure is isolated: other suites and other models still produce a report", async () => {
    const good = scriptedRouter();
    const failing = scriptedRouter({ fail: new Error("router exploded with SECRET-XYZ") });
    const calls: string[] = [];
    const report = await runEval(optsFor({ suites: ["cache-stability", "memory-flush"], concurrency: 2 }), {
      targets: [targetFor("env:good", "good", "SECRET-XYZ"), targetFor("env:bad", "bad")],
      createProvider: (t) => {
        calls.push(t.id);
        return t.id === "env:good" ? good.provider : failing.provider;
      },
      now: () => new Date("2026-12-09T00:00:00.000Z"),
    });
    expect(report.schemaVersion).toBe(2);
    expect(report.targets).toHaveLength(2);
    const bad = report.targets.find((t) => t.id === "env:bad")!;
    const goodRun = report.targets.find((t) => t.id === "env:good")!;
    expect(goodRun.score).toBe(1);
    expect(bad.score).toBe(0);
    for (const suite of bad.suites) {
      expect(suite.ok).toBe(false);
      expect(suite.error).toContain("router exploded");
    }
    // The provider error is redacted at the report boundary with every resolved key.
    expect(bad.suites.every((s) => !s.error?.includes("SECRET-XYZ"))).toBe(true);
    const redacted = formatMarkdownReport(report, ["SECRET-XYZ"]);
    expect(redacted).not.toContain("SECRET-XYZ");
    expect(redacted).toContain("[redacted]");
    expect(calls).toEqual(["env:good", "env:good", "env:bad", "env:bad"]);
    expect(report.gates.passed).toBe(true);
  }, 30_000);

  test("memory-recall Part B caps a runaway tool loop at the documented step limit", async () => {
    const runaway = scriptedRouter({ alwaysTool: true });
    const result = await runSuite("memory-recall", targetFor("env:fake-model"), {
      createProvider: () => runaway.provider,
    });
    expect(result.ok).toBe(true);
    expect(result.metrics["toolSteps-project"]).toBe(MEMORY_AGENT_CAP);
    expect(result.metrics["toolSteps-global"]).toBe(MEMORY_AGENT_CAP);
    // The capped agent answers nothing useful, so the probes fail, but the cap invariant holds.
    const cap = result.invariants.filter((i) => i.name.startsWith("agent-capped-"));
    expect(cap.every((i) => i.pass)).toBe(true);
    expect(result.invariants.find((i) => i.name === "memory-tool-used-project")?.pass).toBe(true);
  }, 30_000);

  test("--fail-on-regression and --min-score gate failures are surfaced and fail the run", async () => {
    const router = scriptedRouter();
    const target = targetFor("env:fake-model");
    const baseline = reportWith({ score: 0.5, invariants: [invariant("x", true)] });
    const report = await runEval(optsFor({ suites: ["cache-stability"], failOnRegression: true, minScore: 0.99 }), {
      targets: [target],
      createProvider: () => router.provider,
      baseline,
      now: () => new Date("2026-12-09T00:00:00.000Z"),
    });
    // The baseline was worse: no regression, but the current perfect score still fails --min-score 0.99? No: 1 >= 0.99.
    expect(report.baseline).toBeDefined();
    expect(report.baseline!.regressions).toEqual([]);
    expect(report.baseline!.improvements).toHaveLength(1);
    expect(report.gates.passed).toBe(true);
    const gates = evaluateGates(report, optsFor({ failOnRegression: true, minScore: 1.1 }));
    expect(gates.passed).toBe(false);
    // A min-score the current run cannot meet fails the gates.
    const strict = await runEval(optsFor({ suites: ["cache-stability"], minScore: 0.5 }), {
      targets: [target],
      createProvider: () => scriptedRouter({ fail: new Error("boom") }).provider,
      now: () => new Date("2026-12-09T00:00:00.000Z"),
    });
    expect(strict.gates.passed).toBe(false);
    expect(strict.gates.failures.some((f) => f.includes("--min-score"))).toBe(true);

    // A real regression: the baseline is perfect and the current run is broken.
    const regressed = await runEval(optsFor({ suites: ["cache-stability"], failOnRegression: true }), {
      targets: [target],
      createProvider: () => scriptedRouter({ fail: new Error("boom") }).provider,
      baseline: reportWith({ score: 1, invariants: [invariant("x", true)] }),
      now: () => new Date("2026-12-09T00:00:00.000Z"),
    });
    expect(regressed.gates.passed).toBe(false);
    expect(regressed.gates.failures[0]).toContain("regression: env:fake-model/cache-stability");

    // --fail-on-regression without a baseline is a no-op, and a passing run passes the gates.
    const noBaseline = await runEval(optsFor({ suites: ["cache-stability"], failOnRegression: true }), {
      targets: [target],
      createProvider: () => router.provider,
      now: () => new Date("2026-12-09T00:00:00.000Z"),
    });
    expect(noBaseline.gates.passed).toBe(true);
    expect(noBaseline.baseline).toBeUndefined();
  }, 30_000);

  test("the CLI exits 1 on a failed gate and 0 on a passing run (with a baseline diff)", async () => {
    const envFile = join(root, "cli.env");
    writeFileSync(envFile, "OPENAI_BASE_URL=http://127.0.0.1:9/v1\nMODEL=fake\n");
    // Nothing listens on port 9: the CLI fails at config-independent validation only after resolving the target;
    // a --min-score above an unreachable run cannot be exercised here, so this test keeps to usage/config surfaces.
    const script = join(import.meta.dir, "..", "scripts", "eval-context.ts");
    const bad = Bun.spawnSync(
      [
        process.execPath,
        script,
        "--config",
        envFile,
        "--suite",
        "cache-stability",
        "--baseline",
        join(root, "missing.json"),
      ],
      {
        cwd,
        env: { HOME: home, USERPROFILE: home, NO_COLOR: "1", PATH: process.env.PATH ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("cannot read baseline file");
  });
});

describe("L4 real-world edges", () => {
  test("a router without usage never produces NaN or fake cache metrics", async () => {
    const router = scriptedRouter({ noUsage: true });
    const cache = await runSuite("cache-stability", targetFor("env:fake-model"), {
      createProvider: () => router.provider,
    });
    expect(cache.ok).toBe(true);
    expect(cache.metrics.usageRecords).toBe(0);
    expect(cache.metrics.meanCacheHitRate).toBeUndefined();
    expect(cache.metrics.peakCacheHitRate).toBeUndefined();
    expect(JSON.stringify(cache)).not.toContain("NaN");
    // The invariants degrade to n/a and stay green, never crash.
    expect(cache.invariants.find((i) => i.name === "usage-reported")?.detail).toContain("n/a");
    expect(cache.invariants.every((i) => i.pass)).toBe(true);

    // Usage without cached_tokens: the prompt tokens still count, cache metrics stay undefined.
    const noCache = scriptedRouter({ usage: { prompt_tokens: 500, completion_tokens: 10 } });
    const partial = await runSuite("cache-stability", targetFor("env:fake-model"), {
      createProvider: () => noCache.provider,
    });
    expect(partial.metrics.usageRecords).toBe(4);
    expect(partial.metrics.meanCacheHitRate).toBeUndefined();
    expect(partial.metrics.peakCacheHitRate).toBeUndefined();
    expect(JSON.stringify(partial)).not.toContain("NaN");
    expect(partial.invariants.find((i) => i.name === "cache-hit-rate-finite")?.pass).toBe(true);
  });

  test("HTML and Markdown reports escape and redact hostile content", () => {
    const hostile = reportWith({ score: 0.5, invariants: [invariant("<script>alert(1)</script>", false)] });
    hostile.targets[0]!.id = "t<script>alert(2)</script>";
    hostile.targets[0]!.model = 'model-" onmouseover="x';
    hostile.targets[0]!.suites[0]!.pipelines = [
      {
        name: "p<em>1</em>",
        score: 0,
        probes: [
          {
            id: "<img src=x onerror=alert(1)>",
            question: "q",
            answer: "<b>tag</b> & more",
            pass: false,
            need: ["x"],
            missing: ["x"],
            matchedAvoid: [],
          },
        ],
        invariants: [],
        tokensBefore: 10,
        tokensAfter: 5,
        reductionPercent: 50,
        chunks: 1,
        calls: 1,
        latencyMs: 1,
      },
    ];
    const html = formatHtmlReport(hostile);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;alert(2)&lt;/script&gt;");
    expect(html).toContain("&lt;b&gt;tag&lt;/b&gt; &amp; more");
    expect(html).toContain("&quot;");
    expect(escapeHtml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&#39;");
    const md = formatMarkdownReport(hostile);
    expect(md).not.toContain("<script>");

    // Secrets: every report surface replaces them, including nested answers.
    const secret = "sk-live-SECRET-123456";
    const leaky = reportWith({ score: 0.1, invariants: [], answers: [`the key is ${secret}`, `again ${secret}`] });
    leaky.targets[0]!.suites[0]!.notes = [`header Bearer ${secret}`];
    const words = JSON.stringify(leaky);
    expect(words).toContain(secret);
    const redacted = reportJson(leaky, [secret]);
    expect(redacted).not.toContain(secret);
    expect(redacted).toContain("[redacted]");
    expect(formatMarkdownReport(leaky, [secret])).not.toContain(secret);
    expect(formatHtmlReport(leaky, [secret])).not.toContain(secret);
    expect(reportJson(leaky, [secret])).not.toContain(secret);
    // Two secrets and an empty one: only non-empty values are used.
    const multi = reportJson(reportWith({ score: 1, invariants: [], answers: ["a1-b2"] }), ["a1", "", "b2"]);
    expect(multi).toContain("[redacted]-[redacted]");
    expect(redactSecrets(["a1", { nested: "b2", keep: "safe" }], ["a1", "b2"])).toEqual([
      "[redacted]",
      { nested: "[redacted]", keep: "safe" },
    ]);
    // JSON never contains NaN.
    expect(reportJson(reportWith({ score: 0.5, invariants: [] }))).not.toContain("NaN");
  });

  test("--concurrency 3 runs suites in parallel with fully isolated HOME/cwd sandboxes", async () => {
    let inFlight = 0;
    let peak = 0;
    const providerFor = (): Provider => {
      const inner = scriptedRouter().provider;
      return async function* (messages, tools, signal) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        try {
          // A real await point, so overlap is observable: a sequential pool would never exceed 1.
          await Bun.sleep(2);
          yield* inner(messages, tools, signal);
        } finally {
          inFlight--;
        }
      };
    };
    const report = await runEval(
      optsFor({ suites: ["cache-stability", "compaction-multiround", "memory-flush"], concurrency: 3 }),
      {
        targets: [targetFor("env:one")],
        createProvider: () => providerFor(),
        now: () => new Date("2026-12-09T00:00:00.000Z"),
        sandboxRoot: root,
      },
    );
    // Each suite has its own provider instance and its own sandbox, so three suites can really overlap.
    expect(peak).toBeGreaterThan(1);
    expect(report.targets).toHaveLength(1);
    expect(report.targets[0]!.suites.map((s) => s.suite)).toEqual([
      "cache-stability",
      "compaction-multiround",
      "memory-flush",
    ]);
    for (const suite of report.targets[0]!.suites) {
      expect({ suite: suite.suite, score: suite.score }).toEqual({ suite: suite.suite, score: 1 });
    }
    // No sandbox survived: every temporary root was removed in finally.
    expect(readdirSync(root).filter((n) => n.startsWith("xlr-eval-"))).toEqual([]);
  }, 60_000);

  test("createSandbox creates a private temp layout and removes it", async () => {
    const box = await createSandbox(root);
    expect(box.root.startsWith(root)).toBe(true);
    expect(readdirSync(box.root).sort()).toEqual(["home", "project"]);
    expect((await Bun.file(join(box.home, "..")).stat()).isDirectory()).toBe(true);
    await box.cleanup();
    expect(readdirSync(root).filter((n) => n === box.root.split("/").at(-1))).toEqual([]);
    // Cleanup is idempotent.
    await box.cleanup();
  });

  test("instrumentProvider counts calls, latency and usage without touching the stream", async () => {
    const usage = { prompt_tokens: 1_000, completion_tokens: 50, cached_tokens: 250 };
    const inner: Provider = async function* () {
      yield { type: "text", delta: "hello" };
      yield { type: "done", message: { role: "assistant", content: "hello" }, finishReason: "stop", usage };
    };
    const { provider, stats } = instrumentProvider(inner);
    const text: string[] = [];
    for await (const ev of provider([], [], new AbortController().signal)) if (ev.type === "text") text.push(ev.delta);
    expect(text).toEqual(["hello"]);
    expect(stats.calls).toBe(1);
    expect(stats.errors).toBe(0);
    expect(stats.promptTokens).toEqual([1_000]);
    expect(stats.cacheHitRates).toEqual([0.25]);
    expect(stats.latencies).toHaveLength(1);

    const failing: Provider = async function* () {
      throw new Error("no stream");
    };
    const { provider: bad, stats: badStats } = instrumentProvider(failing);
    await expect(async () => {
      for await (const _ of bad([], [], new AbortController().signal)) void _;
    }).toThrow(/no stream/);
    expect(badStats.errors).toBe(1);
    expect(badStats.calls).toBe(1);
  });

  test("reportJson round-trips through readEvalReport as a valid baseline", async () => {
    const router = scriptedRouter();
    const report = await runEval(optsFor({ suites: ["cache-stability"] }), {
      targets: [targetFor("env:fake-model")],
      createProvider: () => router.provider,
      now: () => new Date("2026-12-09T00:00:00.000Z"),
    });
    const path = join(root, "report.json");
    writeFileSync(path, reportJson(report));
    const loaded = await readEvalReport(path);
    expect(loaded.schemaVersion).toBe(2);
    expect(loaded.targets.map((t) => t.id)).toEqual(["env:fake-model"]);

    // Re-run with the stored report as the baseline: no regression, gates pass.
    const second = await runEval(optsFor({ suites: ["cache-stability"], baseline: path }), {
      targets: [targetFor("env:fake-model")],
      createProvider: () => router.provider,
      now: () => new Date("2026-12-09T00:00:00.000Z"),
    });
    expect(second.baseline).toBeDefined();
    expect(second.baseline!.passed).toBe(true);
    expect(second.gates.passed).toBe(true);
  }, 30_000);

  test("the real CLI entrypoint runs every suite against a fake SSE router and writes JSON + HTML", async () => {
    // A fake router: it answers with a compact summary for a distill request and with the planted facts for a probe.
    const bodies: { model?: string; messages: { role: string; content: string | null }[] }[] = [];
    const sse = (text: string, usage = true): Response => {
      const chunks = [
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
        ...(usage
          ? [
              `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1_000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 100 } } })}\n\n`,
            ]
          : []),
        "data: [DONE]\n\n",
      ];
      return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
    };
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "fake-model" }] });
        const body = (await req.json()) as { model?: string; messages: { role: string; content: string | null }[] };
        bodies.push(body);
        const system = body.messages[0]?.content ?? "";
        if (system.includes("Compress a coding session") || system.includes("Compress the EARLIER STEPS")) {
          return sse("## Goal & Invariants\n- port 9443, no dependencies\n## Durable Memory Updates\n- none");
        }
        return sse("Target port 9443; no external dependencies; priority websocket transport.");
      },
    });
    try {
      const envFile = join(root, "cli-e2e.env");
      writeFileSync(
        envFile,
        `OPENAI_BASE_URL=http://127.0.0.1:${server.port}/v1\nOPENAI_API_KEY=SECRET-CLI-KEY\nMODEL=fake-model\n`,
      );
      const out = join(root, "report.json");
      const html = join(root, "report.html");
      const script = join(import.meta.dir, "..", "scripts", "eval-context.ts");
      const runCli = async (args: string[]) => {
        const proc = Bun.spawn([process.execPath, script, ...args], {
          cwd,
          env: { HOME: home, USERPROFILE: home, NO_COLOR: "1", PATH: process.env.PATH ?? "" },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, err, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { code, stdout, err };
      };
      const first = await runCli([
        "--config",
        envFile,
        "--suite",
        "cache-stability,compaction-basic",
        "--out",
        out,
        "--html",
        html,
      ]);
      expect(first.code).toBe(0);
      expect(first.stdout).toContain("# Context eval v2");
      expect(first.stdout).not.toContain("SECRET-CLI-KEY");
      expect(first.err).not.toContain("SECRET-CLI-KEY");
      expect(bodies.length).toBeGreaterThan(0);
      expect(bodies.every((b) => b.model === "fake-model")).toBe(true);

      const json = JSON.parse(readFileSync(out, "utf8")) as EvalReport;
      expect(json.schemaVersion).toBe(2);
      expect(json.targets.map((t) => t.id)).toEqual(["env:fake-model"]);
      expect(json.targets[0]!.suites.map((s) => s.suite)).toEqual(["cache-stability", "compaction-basic"]);
      expect(json.targets[0]!.score).toBeGreaterThan(0.5);
      expect(readFileSync(out, "utf8")).not.toContain("SECRET-CLI-KEY");
      expect(readFileSync(html, "utf8")).not.toContain("SECRET-CLI-KEY");
      expect(readFileSync(html, "utf8")).toContain("<!doctype html>");

      // A baseline diff through the CLI: the same report re-run has no regression.
      const again = await runCli([
        "--config",
        envFile,
        "--suite",
        "cache-stability",
        "--baseline",
        out,
        "--fail-on-regression",
      ]);
      expect(again.code).toBe(0);
      expect(again.stdout).toContain("## Baseline diff");
      expect(again.stdout).toContain("Baseline: pass");

      // --min-score 1 passes when every check passed (cache-stability always does with this router).
      const passing = await runCli(["--config", envFile, "--suite", "cache-stability", "--min-score", "1"]);
      expect(passing.code).toBe(0);
      // --min-score 1 fails when a suite's probes cannot all pass (compaction-basic plants facts this router ignores).
      const strict = await runCli(["--config", envFile, "--suite", "compaction-basic", "--min-score", "1"]);
      expect(strict.code).toBe(1);
      expect(strict.stdout).toContain("--min-score");
      // A usage error stays exit 2 even with the fake router configured.
      const usage = await runCli(["--config", envFile, "--tolerance", "3"]);
      expect(usage.code).toBe(2);
    } finally {
      server.stop(true);
    }
  }, 60_000);
});
