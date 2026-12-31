// Regression & scaling tests covering the codebase audit hardening pass.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format → L3 errors/security → L4 concurrency/scale.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "../src/agent.ts";
import { type CommandCtx, runSlashCommand } from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { createContextTracker, estimateTextTokens } from "../src/context.ts";
import { connectMcpServer } from "../src/mcp.ts";
import { appendMemoryNote, readShard } from "../src/memory.ts";
import { runPrintMode } from "../src/print.ts";
import { createProvider, listModels, type Message } from "../src/provider.ts";
import { emptyStore } from "../src/providers.ts";
import { createSession, listSessions } from "../src/session.ts";
import { createTerm } from "../src/term.ts";
import { formatToolOutputForModel, gitEnv, realTargetIn } from "../src/tools/guard.ts";
import { tools } from "../src/tools/index.ts";
import { MAX_READ_FILE_BYTES } from "../src/tools/read.ts";
import { findDeleteCommand } from "../src/tools/shell.ts";

let root = "";
let cwd = "";
let home = "";
let outside = "";
let servers: ReturnType<typeof Bun.serve>[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mte-hard-")));
  cwd = join(root, "work");
  home = join(root, "home");
  outside = join(root, "outside");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(outside, { recursive: true });
  servers = [];
});

afterEach(() => {
  for (const s of servers) s.stop(true);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch {}
});

const toolByName = (name: string) => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool: ${name}`);
  return t;
};

const serveSse = (handler: (req: Request, body: any) => Response | Promise<Response>) => {
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      let body: any;
      if (req.method === "POST") {
        try {
          body = await req.json();
        } catch {
          body = undefined;
        }
      }
      return handler(req, body);
    },
  });
  servers.push(srv);
  return `http://127.0.0.1:${srv.port}`;
};

const runProvider = async (
  protocol: "chat-completions" | "anthropic" | "gemini",
  baseUrl: string,
  messages: Message[],
  extra: { reasoningEffort?: "default" | "high" | "low"; extraBody?: Record<string, unknown> } = {},
) => {
  const p = createProvider({
    baseUrl,
    apiKey: "test-key",
    model: "test-model",
    protocol,
    reasoningEffort: extra.reasoningEffort ?? "default",
    extraBody: extra.extraBody,
    maxRetries: 0,
  });
  let done: any;
  for await (const ev of p(messages, [], new AbortController().signal)) {
    if (ev.type === "done") done = ev;
  }
  return done;
};

const makeCmdCtx = (overrides: Partial<CommandCtx> = {}): { ctx: CommandCtx; output: string[] } => {
  const output: string[] = [];
  const cfg = loadConfig({
    OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
    OPENAI_API_KEY: "test-key-12345678",
    MODEL: "m-1",
  });
  const provider = createProvider(cfg);
  const tracker = createContextTracker({ contextWindow: cfg.contextWindow, system: "sys" });
  const agent = createAgent({
    provider,
    tools,
    cwd,
    approve: async () => "yes",
    onEvent: () => {},
  });
  const base: CommandCtx = {
    cwd,
    configHome: home,
    envFile: join(home, ".env"),
    storePath: join(home, ".mte", "providers.json"),
    configOnly: false,
    color: false,
    cfg,
    provider,
    agent,
    term: undefined,
    tracker,
    modelCache: new Map(),
    mcpManager: undefined,
    mcpConfigEnv: {},
    taskBridge: { get: () => [], set: () => {} },
    protectedPaths: [
      realpathSync.native(cwd) && join(home, ".env"),
      join(home, ".mte", "providers.json"),
      join(home, ".mte", "mcp.json"),
      join(home, ".mte", "trusted.json"),
      join(cwd, ".mte", "mcp.json"),
    ],
    noModelMessage: "No model",
    getBusy: () => false,
    setBusy: () => {},
    setCmdAbort: () => {},
    getSession: () => undefined,
    setSession: () => {},
    getMode: () => "env",
    setMode: () => {},
    getStore: () => emptyStore(),
    setStore: () => {},
    getActiveProvider: () => undefined,
    setActiveProvider: () => {},
    getContextSource: () => "default",
    bumpContextGen: () => 1,
    bumpRouterGen: () => 1,
    getSoftCap: () => undefined,
    setSoftCap: () => {},
    getSystem: () => "sys",
    setSystem: () => {},
    recomputeToolsHash: () => {},
    getFingerprint: () => ({ model: cfg.model, systemHash: "s", toolsHash: "t" }),
    getPreviousSummary: () => undefined,
    setPreviousSummary: () => {},
    setTurn: () => {},
    getRetracted: () => false,
    setRetracted: () => {},
    clearPendingCheckpoint: () => {},
    getPlanMode: () => false,
    setPlanMode: () => {},
    getShowReasoning: () => false,
    setShowReasoning: () => {},
    getCurrentTasks: () => [],
    setCurrentTasks: () => {},
    getSkillList: () => [],
    getSkillWarnings: () => [],
    refreshLiveSkills: async () => {},
    getPluginState: () => ({ tools: [], files: [], warnings: [], skippedProject: false }),
    setPluginState: () => {},
    getSessionUsage: () => ({ prompt: 0, completion: 0, cached: 0, calls: 0 }),
    resetSessionUsage: () => {},
    hydrateSessionUsage: () => {},
    resetEntryId: () => {},
    print: (s) => output.push(s),
    flushText: () => {},
    flushReasoning: () => {},
    flushTools: () => {},
    refuseBusy: () => {},
    setMeter: () => {},
    autoMode: () => true,
    applyContext: () => {},
    autoContextFor: () => ({ limit: 128_000, source: "default" }),
    resolveModelContext: () => {},
    loadContextInBackground: () => {},
    loadContextForSwitch: async () => {},
    loadModels: async () => undefined,
    chooseModel: async () => {},
    saveModel: async () => undefined,
    seat: () => {},
    startSession: async () => undefined,
    liveRoot: () => undefined,
    transcriptOut: async () => {},
    refreshTranscriptSync: async () => {},
    archiveMessages: async () => {},
    entryIdFor: () => null,
    commitCompaction: async () => {},
    warnSession: () => {},
    gitLabel: (g) => g.head,
    askLine: async () => undefined,
    scrubEnv: () => {},
    startPrompt: async () => true,
    shutdown: async () => {},
  };
  return { ctx: { ...base, ...overrides }, output };
};

const gitInit = (dir: string) => {
  Bun.spawnSync(["git", "init"], { cwd: dir, stdout: "ignore", stderr: "ignore" });
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: dir });
};

describe("L1 hardening & scale: contract basics", () => {
  test("Gemini adapter ignores non-array native_reasoning.blocks and merges consecutive model turns", async () => {
    let captured: any;
    const base = serveSse((_req, body) => {
      captured = body;
      const sse = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\n\n`;
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    });
    const msgs: Message[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "first", native_reasoning: { protocol: "gemini", blocks: {} as any } },
      { role: "assistant", content: "second" },
    ];
    const done = await runProvider("gemini", `${base}/v1beta`, msgs);
    expect(done.message.content).toBe("ok");
    expect(captured.contents).toEqual([
      { role: "user", parts: [{ text: "hi" }] },
      { role: "model", parts: [{ text: "first" }, { text: "second" }] },
    ]);
  });

  test("Anthropic adapter merges consecutive assistant turns and preserves extraBody.output_config alongside effort", async () => {
    let captured: any;
    const base = serveSse((_req, body) => {
      captured = body;
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "ok" } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    });
    const msgs: Message[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "part 1" },
      { role: "assistant", content: "part 2" },
    ];
    await runProvider("anthropic", `${base}/v1`, msgs, {
      reasoningEffort: "high",
      extraBody: { output_config: { format: "json", effort: "low" } },
    });
    expect(captured.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "part 1" },
          { type: "text", text: "part 2" },
        ],
      },
    ]);
    expect(captured.output_config).toEqual({ format: "json", effort: "high" });
  });

  test("read rejects directories, detects binary via 8 KiB prefix, and enforces MAX_READ_FILE_BYTES", async () => {
    const readTool = toolByName("read");
    mkdirSync(join(cwd, "subdir"), { recursive: true });
    await expect(readTool.run({ path: "subdir" }, { cwd, signal: new AbortController().signal })).rejects.toThrow(
      "not a file: subdir",
    );

    writeFileSync(join(cwd, "bin.dat"), new Uint8Array([1, 2, 0, 3]));
    await expect(readTool.run({ path: "bin.dat" }, { cwd, signal: new AbortController().signal })).rejects.toThrow(
      "binary file cannot be read as text: bin.dat (4 bytes)",
    );

    const hugePath = join(cwd, "huge.txt");
    writeFileSync(hugePath, new Uint8Array(MAX_READ_FILE_BYTES + 1).fill(65));
    await expect(readTool.run({ path: "huge.txt" }, { cwd, signal: new AbortController().signal })).rejects.toThrow(
      /file is too large to read as text/,
    );
  });

  test("realTargetIn checks allowedPaths even when allowedDirs is also provided and does not match", () => {
    const dirA = join(outside, "dirA");
    const fileB = join(outside, "fileB.json");
    mkdirSync(dirA, { recursive: true });
    writeFileSync(fileB, "[]");
    expect(realTargetIn(cwd, fileB, undefined, { allowedDirs: [dirA], allowedPaths: [fileB] })).toBe(
      realpathSync.native(fileB),
    );
  });

  test("gitEnv strips inherited GIT_* overrides and sets LC_ALL=C", () => {
    const env = gitEnv();
    expect(env.LC_ALL).toBe("C");
    expect(env.GIT_DISCOVERY_ACROSS_FILESYSTEM).toBe("1");
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GIT_COMMON_DIR).toBeUndefined();
    expect(env.GIT_INDEX_FILE).toBeUndefined();
  });

  test("runPrintMode with custom home writes sessions, .live, and memory shards strictly under o.home", async () => {
    let step = 0;
    const base = serveSse(() => {
      step++;
      const chunks =
        step === 1
          ? [
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "tc1",
                          type: "function",
                          function: {
                            name: "memory",
                            arguments: JSON.stringify({
                              action: "save",
                              topic: "decisions",
                              note: "custom-home-check",
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              },
              { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
            ]
          : [{ choices: [{ delta: { content: "saved ok" } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }];
      const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    const envFile = join(home, "mte.env");
    writeFileSync(envFile, `OPENAI_BASE_URL=${base}/v1\nOPENAI_API_KEY=sk-test-secret-999\nMODEL=m-1\n`, {
      mode: 0o600,
    });
    let stdout = "";
    let stderr = "";
    const code = await runPrintMode({
      flags: { print: true, config: envFile, positionals: ["save note"] },
      prompt: "save note",
      cwd,
      home,
      resolveConfig: async () => ({
        cfg: loadConfig({ OPENAI_BASE_URL: `${base}/v1`, OPENAI_API_KEY: "sk-test-secret-999", MODEL: "m-1" }),
        envFile,
      }),
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    });
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe("saved ok\n");
    const sessionsDir = join(home, ".mte", "sessions");
    expect(existsSync(sessionsDir)).toBe(true);
    expect(readdirSync(sessionsDir, { recursive: true }).some((p) => String(p).endsWith(".jsonl"))).toBe(true);
    expect(readdirSync(sessionsDir, { recursive: true }).some((p) => String(p).endsWith(".live"))).toBe(true);
    const shard = await readShard(cwd, "decisions", { home });
    expect(shard).toContain("custom-home-check");
  });
});

describe("L2 hardening & scale: format and framing", () => {
  test("findDeleteCommand handles comments, backslash escapes, .exe, find -exec, and nested shells", () => {
    expect(findDeleteCommand("echo hi # ; rm foo")).toBeUndefined();
    expect(findDeleteCommand('bash -c "echo rm"')).toBeUndefined();
    expect(findDeleteCommand("find . -exec echo rm {} +")).toBeUndefined();

    expect(findDeleteCommand("r\\m a")).toBe("rm");
    expect(findDeleteCommand("rm.exe a")).toBe("rm");
    expect(findDeleteCommand("C:\\bin\\rm.exe a")).toBe("rm");
    expect(findDeleteCommand("find . -name '*.tmp' -exec rm {} +")).toBe("find -exec rm");
    expect(findDeleteCommand("find . -execdir unlink {} \\;")).toBe("find -exec unlink");
    expect(findDeleteCommand('bash -c "rm a"')).toBe("rm");
    expect(findDeleteCommand('sh -c "git clean -fd"')).toBe("git clean");
    expect(findDeleteCommand("cmd /c del a")).toBe("del");
  });

  test("MCP HTTP transport merges lowercase headers case-insensitively", async () => {
    let seenContentType: string | null = null;
    let seenAccept: string | null = null;
    const base = serveSse((req, body) => {
      if (body?.method === "initialize") {
        seenContentType = req.headers.get("content-type");
        seenAccept = req.headers.get("accept");
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "s", version: "1" } },
        });
      }
      if (body?.method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: body?.id, result: { tools: [] } });
    });
    const conn = await connectMcpServer(
      "ci-hdr",
      {
        url: `${base}/mcp`,
        headers: { "content-type": "application/json; charset=utf-8", accept: "application/json" },
        allowInsecureLoopback: true,
      },
      { cwd },
    );
    await conn.close();
    expect(seenContentType as string | null).toBe("application/json; charset=utf-8");
    expect(seenAccept as string | null).toBe("application/json");
  });

  test("MCP stdio transport responds to server-initiated ping requests", async () => {
    const script = join(cwd, "ping-server.ts");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "pinger", version: "1" } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 999, method: "ping" }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "check", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
  } else if (msg.id === 999) {
    globalThis.__pong = msg;
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(globalThis.__pong ?? null) }] } }) + "\\n");
  }
});
`,
    );
    const conn = await connectMcpServer("pinger", { command: process.execPath, args: [script] }, { cwd });
    try {
      const out = formatToolOutputForModel(await conn.tools[0]!.run({}, { cwd, signal: new AbortController().signal }));
      expect(JSON.parse(out)).toEqual({ jsonrpc: "2.0", id: 999, result: {} });
    } finally {
      await conn.close();
    }
  });

  test("estimateTextTokens matches reference loop and ContextTracker preserves usage/fingerprint rules", () => {
    const refEstimate = (text: string) => {
      if (!text) return 0;
      let ascii = 0,
        other = 0,
        symbols = 0;
      for (const ch of text) {
        const cp = ch.codePointAt(0)!;
        if (cp >= 128) {
          other++;
          continue;
        }
        ascii++;
        if (cp > 32 && !(cp >= 48 && cp <= 57) && !(cp >= 65 && cp <= 90) && !(cp >= 97 && cp <= 122)) symbols++;
      }
      return Math.ceil(ascii / (ascii > 0 && symbols / ascii > 0.12 ? 3.2 : 4)) + Math.ceil(other / 1.8);
    };
    const samples = [
      "",
      "Hello world, this is plain ASCII prose.",
      "const fn = (a: number, b: number) => ({ a, b, ok: a === b });",
      "Xin chào Việt Nam 🚀 日本語テスト \uD800",
    ];
    for (const s of samples) expect(estimateTextTokens(s)).toBe(refEstimate(s));

    const tracker = createContextTracker({ contextWindow: 100_000, system: "sys" });
    const msgs: Message[] = [{ role: "user", content: "hi" }];
    tracker.recordUsage({ prompt_tokens: 500, completion_tokens: 50, cached_tokens: 250 }, msgs, {
      model: "m1",
      systemHash: "s1",
      toolsHash: "t1",
    });
    expect(tracker.status(msgs, { model: "m1", systemHash: "s1", toolsHash: "t1" })).toMatchObject({
      used: 550,
      source: "usage",
      cachedTokens: 250,
      cacheHitRate: 0.5,
    });
    expect(tracker.status(msgs, { model: "m2", systemHash: "s1", toolsHash: "t1" }).source).toBe("estimate");
    expect(
      tracker.status([{ role: "user", content: "changed" }], { model: "m1", systemHash: "s1", toolsHash: "t1" }).source,
    ).toBe("estimate");
  });
});

describe("L3 hardening & scale: errors and security", () => {
  test("/export refuses protected paths including .mte/mcp.json", async () => {
    const mcpPath = join(cwd, ".mte", "mcp.json");
    mkdirSync(join(cwd, ".mte"), { recursive: true });
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: {} }));
    const { ctx, output } = makeCmdCtx({
      protectedPaths: [
        join(home, ".env"),
        join(home, ".mte", "providers.json"),
        join(home, ".mte", "mcp.json"),
        join(home, ".mte", "trusted.json"),
        realpathSync.native(mcpPath),
      ],
    });
    ctx.agent.replaceMessages([{ role: "user", content: "hi" }]);
    await runSlashCommand("export", ".mte/mcp.json", ctx);
    expect(output.join("")).toContain("export failed: path is protected");
  });

  test("/skills list marks newly added built-in command names like status and diff", async () => {
    const { ctx, output } = makeCmdCtx({
      getSkillList: () => [
        {
          name: "status",
          description: "custom status",
          scope: "project",
          kind: "file",
          entryPath: "/x",
          dirPath: "/y",
          files: [],
        },
        {
          name: "diff",
          description: "custom diff",
          scope: "project",
          kind: "file",
          entryPath: "/x2",
          dirPath: "/y",
          files: [],
        },
      ],
    });
    await runSlashCommand("skills", "list", ctx);
    const out = output.join("");
    expect(out).toContain("status [project]: custom status (use /skill status)");
    expect(out).toContain("diff [project]: custom diff (use /skill diff)");
  });

  test("/status displays native protocol in thinking line instead of chat reasoningFormat", async () => {
    const { ctx, output } = makeCmdCtx();
    ctx.cfg.protocol = "anthropic";
    ctx.cfg.reasoningFormat = "openai";
    ctx.cfg.reasoningEffort = "high";
    await runSlashCommand("status", "", ctx);
    const out = output.join("");
    expect(out).toContain("thinking: anthropic · high");
    expect(out).not.toContain("thinking: openai");
  });

  test("/compact archives pre-compaction messages before replacing history", async () => {
    let archived: Message[] | undefined;
    const base = serveSse(() => {
      const text =
        "## Goal & Invariants\n- short\n## Decisions & Rationale\n- none\n## Files & Symbols\n- none\n## Verified Facts & Dead Ends\n- none\n## Active Work & Next Step\n- none\n## Durable Memory Updates\n- none";
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    });
    const cfg = loadConfig({
      OPENAI_BASE_URL: `${base}/v1`,
      OPENAI_API_KEY: "sk-test-00000000",
      MODEL: "m-1",
      CONTEXT_WINDOW: "4000",
    });
    const { ctx, output } = makeCmdCtx({
      cfg,
      provider: createProvider(cfg),
      archiveMessages: async (msgs) => {
        archived = [...msgs];
      },
    });
    const longHistory: Message[] = [];
    for (let i = 0; i < 12; i++) {
      longHistory.push({ role: "user", content: `turn ${i} ${"x".repeat(400)}` });
      longHistory.push({ role: "assistant", content: `reply ${i} ${"y".repeat(400)}` });
    }
    ctx.agent.replaceMessages(longHistory);
    await runSlashCommand("compact", "", ctx);
    expect(archived?.length).toBe(longHistory.length);
    expect(output.join("")).toContain("compacted:");
  });

  test("listModels with a 1-char API key does not corrupt 'invalid JSON' error messages", async () => {
    const base = serveSse(() => new Response("not-json", { status: 200 }));
    await expect(listModels({ baseUrl: `${base}/v1`, apiKey: "a" })).rejects.toThrow("invalid JSON");
  });

  test("glob and search ignore hostile inherited GIT_DIR", async () => {
    gitInit(outside);
    writeFileSync(join(outside, ".gitignore"), "secret.txt\n");
    writeFileSync(join(cwd, "secret.txt"), "needle\n");
    const prev = process.env.GIT_DIR;
    process.env.GIT_DIR = join(outside, ".git");
    try {
      const globOut = await toolByName("glob").run({ pattern: "**/*" }, { cwd, signal: new AbortController().signal });
      const searchOut = await toolByName("search").run(
        { pattern: "needle" },
        { cwd, signal: new AbortController().signal },
      );
      expect(globOut).toContain("secret.txt");
      expect(searchOut).toContain("secret.txt:1:needle");
    } finally {
      if (prev === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prev;
    }
  });
});

describe("L4 hardening & scale: concurrency and large-scale edges", () => {
  test("concurrent appendMemoryNote calls serialize cleanly and deduplicate multi-line CRLF notes", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => appendMemoryNote(cwd, "decisions", `note-${i}`, { home })),
    );
    expect(results.every((r) => r.added)).toBe(true);
    const text = await readShard(cwd, "decisions", { home });
    for (let i = 0; i < 12; i++) expect(text).toContain(`note-${i}`);

    const first = await appendMemoryNote(cwd, "decisions", "line one\r\nline two", { home });
    const dup = await appendMemoryNote(cwd, "decisions", "line one\nline two", { home });
    expect(first.added).toBe(true);
    expect(dup.added).toBe(false);
    expect(dup.reason).toBe("duplicate");
  });

  test("createTerm close() removes its process exit listener", () => {
    const before = process.listenerCount("exit");
    const origSetRaw = process.stdin.setRawMode;
    const origWrite = process.stdout.write;
    process.stdin.setRawMode = (() => process.stdin) as typeof process.stdin.setRawMode;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      const t = createTerm({ model: "m-1", cwd, onCtrlC: () => {}, onExit: () => {} });
      expect(process.listenerCount("exit")).toBe(before + 1);
      t.close();
      expect(process.listenerCount("exit")).toBe(before);
    } finally {
      process.stdin.setRawMode = origSetRaw;
      process.stdout.write = origWrite;
    }
  });

  test("listSessions loads 25 sessions concurrently and returns exact newest-first order", async () => {
    const created: string[] = [];
    for (let i = 0; i < 25; i++) {
      const now = new Date(2026, 0, 1, 0, 0, i);
      const s = await createSession({ cwd, home, model: "m-1", now });
      created.push(s.id);
    }
    const list = await listSessions(cwd, { home });
    expect(list.length).toBe(25);
    expect(list.map((s) => s.id)).toEqual([...created].reverse());
  });

  test("/diff caps output cleanly at 64 KB and ignores inherited GIT_DIR", async () => {
    gitInit(cwd);
    const big = join(cwd, "big.txt");
    writeFileSync(big, "a\n");
    Bun.spawnSync(["git", "add", "big.txt"], { cwd });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd, stdout: "ignore", stderr: "ignore" });
    writeFileSync(big, "b".repeat(120 * 1024) + "\n");
    const prev = process.env.GIT_DIR;
    process.env.GIT_DIR = join(outside, "nonexistent.git");
    try {
      const { ctx, output } = makeCmdCtx();
      await runSlashCommand("diff", "", ctx);
      const out = output.join("");
      expect(out).toContain("diff truncated at 64 KB");
      expect(out.length).toBeLessThan(70 * 1024);
    } finally {
      if (prev === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prev;
    }
  });

  test("MCP stdio fast-exit captures stderr and oversized stdout line fails cleanly", async () => {
    const crashScript = join(cwd, "crash-mcp.ts");
    writeFileSync(crashScript, `console.error("fatal boom reason"); process.exit(2);\n`);
    await expect(
      connectMcpServer("crash", { command: process.execPath, args: [crashScript] }, { cwd, timeoutMs: 2_000 }),
    ).rejects.toThrow("fatal boom reason");

    const floodScript = join(cwd, "flood-mcp.ts");
    writeFileSync(
      floodScript,
      `
const chunk = Buffer.alloc(1024 * 1024, 120);
for (let i = 0; i < 18; i++) process.stdout.write(chunk);
`,
    );
    await expect(
      connectMcpServer("flood", { command: process.execPath, args: [floodScript] }, { cwd, timeoutMs: 5_000 }),
    ).rejects.toThrow(/exceeded max line length/);
  });
});
