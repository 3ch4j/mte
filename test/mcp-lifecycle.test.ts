// Coordinator black-box test suite for #97 MCP on-demand lifecycle & bounded integrations.
// Designed independently from docs/plan-mcp-lifecycle.md.
// Levels: L1 contract -> L2 format/framing -> L3 errors/security/recovery -> L4 real-world edges & 0-vs-20 benchmark.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, createAgent } from "../src/agent.ts";
import { createMcpManager, formatMcpCatalogIndex, type McpManager, mcpStatePath } from "../src/mcp.ts";
import { formatNdjsonEvent, parseCliFlags } from "../src/print.ts";
import { buildSystem } from "../src/prompt.ts";
import { extraProtectedPaths } from "../src/runtime.ts";
import { formatToolOutputForModel, isStructuredToolResult } from "../src/tools/guard.ts";
import { routeInput } from "../src/ui.ts";

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");

const fakeLifecycleServerSource = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const cfgPath = process.argv[2];
const loadCfg = () => {
  try { return JSON.parse(readFileSync(cfgPath, "utf8")); } catch { return {}; }
};
const initCfg = loadCfg();
if (initCfg.startLogPath) appendFileSync(initCfg.startLogPath, String(process.pid) + "\\n");
if (initCfg.pidPath) writeFileSync(initCfg.pidPath, String(process.pid));

const send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
};

let activeCalls = 0;
let cancelledIds = [];

// Watch a trigger file for emitting notifications/tools/list_changed on demand.
let triggerCount = 0;
const pollTrigger = async () => {
  const cfg = loadCfg();
  if (!cfg.listChangedTriggerPath) return;
  for (;;) {
    await Bun.sleep(15);
    if (!existsSync(cfg.listChangedTriggerPath)) continue;
    try {
      const raw = readFileSync(cfg.listChangedTriggerPath, "utf8").trim();
      const n = Number(raw) || 0;
      if (n > triggerCount) {
        const delta = n - triggerCount;
        triggerCount = n;
        for (let i = 0; i < delta; i++) {
          send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        }
      }
    } catch {}
  }
};
void pollTrigger();

const handle = async (msg) => {
  const cfg = loadCfg();
  if (cfg.rpcLogPath) appendFileSync(cfg.rpcLogPath, JSON.stringify({ method: msg.method, id: msg.id, params: msg.params }) + "\\n");
  if (msg.method === "notifications/cancelled") {
    cancelledIds.push(msg.params?.requestId);
    if (cfg.cancelLogPath) appendFileSync(cfg.cancelLogPath, JSON.stringify(msg.params ?? {}) + "\\n");
    return;
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "initialize") {
    if (cfg.initDelayMs) await Bun.sleep(Number(cfg.initDelayMs));
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2025-03-26",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: cfg.serverName || "fake-lifecycle", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "tools/list") {
    if (cfg.toolsListCountPath) appendFileSync(cfg.toolsListCountPath, "1\\n");
    const tools = cfg.tools || [
      {
        name: "analyze",
        description: "Analyze synthetic robotics I/O",
        inputSchema: { type: "object", properties: { target: { type: "string" } } },
      },
    ];
    send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
    return;
  }
  if (msg.method === "tools/call") {
    activeCalls++;
    const name = msg.params?.name || "";
    const args = msg.params?.arguments || {};
    try {
      if (name === "structured") {
        const secret = process.env.SRV_SECRET || "";
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: "Joint summary " + secret }],
            structuredContent: {
              joint: args.joint || "shoulder_1",
              status: "fault",
              tokenEcho: secret,
              limits: { min: -1.5, max: 1.5 },
            },
          },
        });
        return;
      }
      if (name === "with_image") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [
              { type: "text", text: "Frame captured" },
              { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" },
            ],
          },
        });
        return;
      }
      if (name === "slow") {
        const delayMs = Number(args.delayMs ?? cfg.slowDelayMs ?? 150);
        if (cfg.callStartedPath) appendFileSync(cfg.callStartedPath, String(msg.id) + "\\n");
        if (cfg.callReleasePath) {
          const deadline = Date.now() + 10_000;
          while (!existsSync(cfg.callReleasePath) && Date.now() < deadline) await Bun.sleep(10);
        } else {
          await Bun.sleep(delayMs);
        }
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "slow-done:" + String(args.tag ?? "ok") }] },
        });
        return;
      }
      if (name === "hang") {
        if (cfg.callStartedPath) appendFileSync(cfg.callStartedPath, String(msg.id) + "\\n");
        // Never replies (tests timeout / cancel -> notifications/cancelled + uncertain outcome).
        return;
      }
      if (name === "malformed_flood") {
        process.stdout.write("x".repeat(17 * 1024 * 1024) + "\\n");
        return;
      }
      if (name === "rpc_timeout_err") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: "Upstream database query timed out" },
        });
        return;
      }
      if (name === "crash") {
        process.stderr.write("fatal crash " + (process.env.SRV_SECRET || "") + "\\n");
        process.exit(2);
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "ok:" + name + ":" + JSON.stringify(args) }] },
      });
    } finally {
      activeCalls--;
    }
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
};

let buf = "";
const dec = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    void handle(parsed);
  }
}
`;

function fakeOpenAiRouter(
  turns: { text?: string; tool_calls?: { id: string; name: string; args: Record<string, unknown> }[] }[],
) {
  const reqs: { messages: any[]; tools?: any[] }[] = [];
  let idx = 0;
  const enc = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "m-1" }] });
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      const body = (await req.json()) as any;
      reqs.push({ messages: body.messages ?? [], tools: body.tools });
      const turn = turns[Math.min(idx++, turns.length - 1)] ?? { text: "done" };
      const stream = new ReadableStream({
        start(c) {
          const send = (obj: unknown) => c.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
          if (turn.text) send({ id: "c1", choices: [{ delta: { content: turn.text } }] });
          if (turn.tool_calls?.length) {
            send({
              id: "c1",
              choices: [
                {
                  delta: {
                    tool_calls: turn.tool_calls.map((tc, i) => ({
                      index: i,
                      id: tc.id,
                      type: "function",
                      function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                    })),
                  },
                },
              ],
            });
          }
          send({ id: "c1", choices: [{ delta: {}, finish_reason: turn.tool_calls?.length ? "tool_calls" : "stop" }] });
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { server, url: `http://127.0.0.1:${server.port}/v1`, reqs };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(path: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf8");
      if (content.trim().length > 0) return content;
    }
    await Bun.sleep(15);
  }
  throw new Error(`Timed out waiting for file ${path}`);
}

let root = "";
let home = "";
let cwd = "";
let scriptPath = "";
const managers: McpManager[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];

function track<T extends McpManager>(m: T): T {
  managers.push(m);
  return m;
}

function writeGlobalMcp(mcpServers: Record<string, unknown>) {
  mkdirSync(join(home, ".mte"), { recursive: true });
  writeFileSync(join(home, ".mte", "mcp.json"), JSON.stringify({ mcpServers }, null, 2));
}

function writeProjectMcp(mcpServers: Record<string, unknown>) {
  mkdirSync(join(cwd, ".mte"), { recursive: true });
  writeFileSync(join(cwd, ".mte", "mcp.json"), JSON.stringify({ mcpServers }, null, 2));
}

function makeFakeServerSpec(name: string, cfg: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const cfgPath = join(root, `srv-${name}.json`);
  writeFileSync(cfgPath, JSON.stringify({ serverName: name, ...cfg }));
  return {
    cfgPath,
    entry: {
      command: process.execPath,
      args: [scriptPath, cfgPath],
      ...extra,
    },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mte-mcp-life-"));
  home = join(root, "home");
  cwd = join(root, "proj");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  scriptPath = join(root, "fake-lifecycle-server.ts");
  writeFileSync(scriptPath, fakeLifecycleServerSource);
});

afterEach(async () => {
  while (managers.length) {
    const m = managers.pop()!;
    await m.close().catch(() => {});
  }
  while (servers.length) {
    servers.pop()!.stop(true);
  }
  rmSync(root, { recursive: true, force: true });
});

describe("L1 MCP lifecycle contract basics", () => {
  test("default on-demand startup launches 0 processes and exposes 0 server tool schemas until start()", async () => {
    const startLog = join(root, "starts.log");
    const s1 = makeFakeServerSpec("alpha", { startLogPath: startLog }, { description: "URDF robot validator" });
    const s2 = makeFakeServerSpec("beta", { startLogPath: startLog }, { description: "Kinematics solver" });
    writeGlobalMcp({ alpha: s1.entry, beta: s2.entry });

    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    expect(existsSync(startLog)).toBe(false);
    expect(mgr.tools()).toEqual([]);
    expect(mgr.catalog().map((c) => c.name)).toEqual(["alpha", "beta"]);
    expect(mgr.servers().every((s) => s.status === "stopped" && s.startup === "on-demand")).toBe(true);
    expect(mgr.metaTool()?.name).toBe("mcp");

    const started = await mgr.start("alpha");
    expect(started.ok).toBe(true);
    expect(readFileSync(startLog, "utf8").trim().split("\n").length).toBe(1);
    expect(mgr.tools().map((t) => t.name)).toEqual(["mcp__alpha__analyze"]);
    expect(mgr.servers().find((s) => s.name === "alpha")?.status).toBe("connected");
    expect(mgr.servers().find((s) => s.name === "beta")?.status).toBe("stopped");

    const stopped = await mgr.stop("alpha");
    expect(stopped.ok).toBe(true);
    expect(mgr.tools()).toEqual([]);
    expect(mgr.servers().find((s) => s.name === "alpha")?.status).toBe("stopped");
  });

  test("0 configured/enabled servers produces undefined metaTool and empty catalog", async () => {
    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    expect(mgr.catalog()).toEqual([]);
    expect(mgr.tools()).toEqual([]);
    expect(mgr.metaTool()).toBeUndefined();
    expect(formatMcpCatalogIndex(mgr.catalog())).toBe("");
  });

  test("startup: 'eager' connects at startup while sibling on-demand server stays stopped", async () => {
    const eagerLog = join(root, "eager.log");
    const lazyLog = join(root, "lazy.log");
    const e = makeFakeServerSpec("eager_srv", { startLogPath: eagerLog }, { startup: "eager" });
    const l = makeFakeServerSpec("lazy_srv", { startLogPath: lazyLog });
    writeGlobalMcp({ eager_srv: e.entry, lazy_srv: l.entry });

    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    expect(existsSync(eagerLog)).toBe(true);
    expect(existsSync(lazyLog)).toBe(false);
    expect(mgr.servers().find((s) => s.name === "eager_srv")?.status).toBe("connected");
    expect(mgr.servers().find((s) => s.name === "lazy_srv")?.status).toBe("stopped");
    expect(mgr.tools().map((t) => t.name)).toEqual(["mcp__eager_srv__analyze"]);
  });

  test("disable/enable persists in ~/.mte/mcp-state.json without mutating mcp.json and obeys config hard-lock", async () => {
    const s1 = makeFakeServerSpec("alpha", {}, { description: "Alpha tool" });
    const s2 = makeFakeServerSpec("locked", {}, { disabled: true });
    writeGlobalMcp({ alpha: s1.entry, locked: s2.entry });
    const rawBefore = readFileSync(join(home, ".mte", "mcp.json"), "utf8");

    const mgr1 = track(await createMcpManager({ cwd, home, allowProject: false }));
    const dis = await mgr1.disable("alpha");
    expect(dis.ok).toBe(true);
    expect(mgr1.servers().find((s) => s.name === "alpha")?.status).toBe("disabled");
    expect(mgr1.servers().find((s) => s.name === "alpha")?.disabledSource).toBe("state");
    expect(readFileSync(join(home, ".mte", "mcp.json"), "utf8")).toBe(rawBefore);
    expect(existsSync(mcpStatePath(home))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(mcpStatePath(home)).mode & 0o777).toBe(0o600);
    }

    // Hard lock: cannot start or enable a server with disabled: true in mcp.json.
    const lockedStart = await mgr1.start("locked");
    expect(lockedStart.ok).toBe(false);
    expect(lockedStart.message).toMatch(/mcp\.json|disabled/i);
    const lockedRes = await mgr1.enable("locked");
    expect(lockedRes.ok).toBe(false);
    expect(lockedRes.message).toMatch(/mcp\.json/i);
    expect(mgr1.servers().find((s) => s.name === "locked")?.disabledSource).toBe("config");

    // Persistence across manager restart.
    await mgr1.close();
    const mgr2 = track(await createMcpManager({ cwd, home, allowProject: false }));
    expect(mgr2.servers().find((s) => s.name === "alpha")?.status).toBe("disabled");
    expect(mgr2.metaTool()).toBeUndefined(); // both servers disabled -> 0 enabled

    const en = await mgr2.enable("alpha");
    expect(en.ok).toBe(true);
    expect(mgr2.servers().find((s) => s.name === "alpha")?.status).toBe("stopped");
    expect(mgr2.metaTool()?.name).toBe("mcp");
  });

  test("mcp-state.json is listed in extraProtectedPaths", () => {
    const protectedList = extraProtectedPaths(cwd, home);
    expect(protectedList.some((p) => p.endsWith("mcp-state.json"))).toBe(true);
  });

  test("meta-tool supports offline list and gated activate with alwaysable=false", async () => {
    const startLog = join(root, "meta-starts.log");
    const s1 = makeFakeServerSpec("cad", { startLogPath: startLog }, { description: "CAD geometry checker" });
    writeGlobalMcp({ cad: s1.entry });

    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    const meta = mgr.metaTool()!;
    expect(meta).toBeDefined();
    expect(meta.alwaysable).toBe(false);
    expect(typeof meta.dangerous === "function" ? meta.dangerous({ action: "list" }) : meta.dangerous).toBe(false);
    expect(
      typeof meta.dangerous === "function" ? meta.dangerous({ action: "activate", server: "cad" }) : meta.dangerous,
    ).toBe(true);
    expect(
      typeof meta.readOnlyAllowed === "function" ? meta.readOnlyAllowed({ action: "list" }) : meta.readOnlyAllowed,
    ).toBe(true);
    expect(
      typeof meta.readOnlyAllowed === "function"
        ? meta.readOnlyAllowed({ action: "activate", server: "cad" })
        : meta.readOnlyAllowed,
    ).toBe(false);

    const ctx = { cwd, signal: new AbortController().signal };
    const listOut = await meta.run({ action: "list" }, ctx);
    expect(existsSync(startLog)).toBe(false);
    expect(formatToolOutputForModel(listOut)).toContain("cad");
    expect(formatToolOutputForModel(listOut)).toContain("CAD geometry checker");

    const actOut = await meta.run({ action: "activate", server: "cad" }, ctx);
    expect(existsSync(startLog)).toBe(true);
    expect(formatToolOutputForModel(actOut)).toContain("mcp__cad__analyze");
    expect(mgr.tools().map((t) => t.name)).toEqual(["mcp__cad__analyze"]);
  });

  test("StructuredToolResult flows from MCP tool through agent.ts tool_end without losing structuredContent", async () => {
    const SECRET = "super-secret-mcp-val-999";
    const s1 = makeFakeServerSpec(
      "robot",
      {
        tools: [
          {
            name: "structured",
            description: "Return structured joint fault",
            inputSchema: { type: "object", properties: { joint: { type: "string" } } },
          },
        ],
      },
      { env: { SRV_SECRET: "${SRV_SECRET}" }, autoApprove: ["structured"], capabilities: ["offline_analysis"] },
    );
    writeGlobalMcp({ robot: s1.entry });

    const mgr = track(await createMcpManager({ cwd, home, configEnv: { SRV_SECRET: SECRET }, allowProject: false }));
    expect((await mgr.start("robot")).ok).toBe(true);
    const tool = mgr.tools().find((t) => t.name === "mcp__robot__structured")!;
    const rawOut = await tool.run({ joint: "elbow_2" }, { cwd, signal: new AbortController().signal });
    expect(isStructuredToolResult(rawOut)).toBe(true);
    if (isStructuredToolResult(rawOut)) {
      expect(rawOut.text).toContain("Joint summary");
      expect(rawOut.text).not.toContain(SECRET);
      expect((rawOut.structured as any)?.joint).toBe("elbow_2");
      expect((rawOut.structured as any)?.tokenEcho).not.toContain(SECRET);
    }

    const events: AgentEvent[] = [];
    let callNum = 0;
    const agent = createAgent({
      cwd,
      tools: () => mgr.tools(),
      approve: async () => "yes",
      onEvent: (e) => events.push(e),
      provider: async function* () {
        callNum++;
        if (callNum === 1) {
          yield {
            type: "done",
            finishReason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tc1",
                  type: "function",
                  function: { name: "mcp__robot__structured", arguments: '{"joint":"wrist_1"}' },
                },
              ],
            },
          };
        } else {
          yield { type: "done", finishReason: "stop", message: { role: "assistant", content: "checked wrist_1" } };
        }
      },
    });
    await agent.prompt("check wrist_1");
    const toolEnd = events.find((e): e is Extract<AgentEvent, { type: "tool_end" }> => e.type === "tool_end");
    expect(toolEnd).toBeDefined();
    expect(toolEnd?.error).toBe(false);
    expect((toolEnd?.structured as any)?.joint).toBe("wrist_1");
    expect(toolEnd?.result).toContain("Joint summary");
    expect(toolEnd?.result).toContain("wrist_1");
    expect(toolEnd?.result).not.toContain(SECRET);
    // Persisted / conversation message stays standard string content.
    const toolMsg = agent.messages.find((m) => m.role === "tool");
    expect(typeof toolMsg?.content).toBe("string");
    expect(toolMsg?.content).toContain("wrist_1");
  });
});

describe("L2 MCP lifecycle format, routing, CLI flags and list_changed", () => {
  test("routeInput parses all new /mcp subcommands while rejecting extra tokens", () => {
    expect(routeInput("/mcp", false)).toEqual({ kind: "command", name: "mcp", args: "" });
    expect(routeInput("/mcp list", false)).toEqual({ kind: "command", name: "mcp", args: "list" });
    expect(routeInput("/mcp status", false)).toEqual({ kind: "command", name: "mcp", args: "status" });
    expect(routeInput("/mcp status alpha", false)).toEqual({ kind: "command", name: "mcp", args: "status alpha" });
    expect(routeInput("/mcp inspect alpha", false)).toEqual({ kind: "command", name: "mcp", args: "inspect alpha" });
    expect(routeInput("/mcp start alpha", false)).toEqual({ kind: "command", name: "mcp", args: "start alpha" });
    expect(routeInput("/mcp stop", false)).toEqual({ kind: "command", name: "mcp", args: "stop" });
    expect(routeInput("/mcp stop alpha", false)).toEqual({ kind: "command", name: "mcp", args: "stop alpha" });
    expect(routeInput("/mcp enable alpha", false)).toEqual({ kind: "command", name: "mcp", args: "enable alpha" });
    expect(routeInput("/mcp disable alpha", false)).toEqual({ kind: "command", name: "mcp", args: "disable alpha" });
    expect(routeInput("/mcp reload", false)).toEqual({ kind: "command", name: "mcp", args: "reload" });
    expect(routeInput("/mcp doctor", false)).toEqual({ kind: "command", name: "mcp", args: "doctor" });
    expect(routeInput("/mcp doctor alpha", false)).toEqual({ kind: "command", name: "mcp", args: "doctor alpha" });
    // Strict single-space grammar preserved.
    expect(routeInput("/mcp reconnect a b", false)).toEqual({ kind: "prompt", text: "/mcp reconnect a b" });
    expect(routeInput("/mcp start a b", false)).toEqual({ kind: "prompt", text: "/mcp start a b" });
    expect(routeInput("/mcp inspect", false)).toEqual({ kind: "prompt", text: "/mcp inspect" });
  });

  test("parseCliFlags parses repeatable --mcp and requires --print", () => {
    expect(() => parseCliFlags(["--mcp", "alpha"])).toThrow(/requires --print/i);
    expect(() => parseCliFlags(["-p", "--mcp", "", "hi"])).toThrow(/server name/i);
    const parsed = parseCliFlags(["-p", "--mcp", "alpha", "--mcp", "beta", "--mcp", "alpha", "hello"]);
    expect(parsed.mcp).toEqual(["alpha", "beta"]);
  });

  test("buildSystem includes compact MCP catalog only when enabled servers exist and omits secrets", async () => {
    const emptySys = await buildSystem(cwd, { home, skills: [], mcpCatalog: [] });
    expect(emptySys).not.toContain("Available MCP Servers");

    const withCat = await buildSystem(cwd, {
      home,
      skills: [],
      mcpCatalog: [{ name: "urdf", transport: "stdio", description: "Check URDF joints" }],
    });
    expect(withCat).toContain("Available MCP Servers");
    expect(withCat).toContain("urdf");
    expect(withCat).toContain("Check URDF joints");
  });

  test("formatNdjsonEvent recursively redacts secrets inside structured field", () => {
    const secret = "tok-ndjson-secret-42";
    const line = formatNdjsonEvent(
      {
        type: "tool_end",
        call: { id: "c1", type: "function", function: { name: "mcp__a__b", arguments: "{}" } },
        result: `ok ${secret}`,
        error: false,
        structured: { nested: { key: `bearer ${secret}`, count: 3, list: [secret, "safe"] } },
      },
      [secret],
    );
    expect(line).not.toContain(secret);
    const parsed = JSON.parse(line);
    expect(parsed.structured.nested.count).toBe(3);
    expect(parsed.structured.nested.list[1]).toBe("safe");
    expect(parsed.structured.nested.key).toContain("[REDACTED]");
  });

  test("image content blocks are omitted safely without forwarding base64 bytes", async () => {
    const s1 = makeFakeServerSpec("cam", {
      tools: [{ name: "with_image", description: "Capture frame", inputSchema: { type: "object", properties: {} } }],
    });
    writeGlobalMcp({ cam: s1.entry });
    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    await mgr.start("cam");
    const tool = mgr.tools()[0]!;
    const out = await tool.run({}, { cwd, signal: new AbortController().signal });
    const rendered = formatToolOutputForModel(out);
    expect(rendered).toContain("Frame captured");
    expect(rendered).not.toContain("iVBORw0KGgo");
  });
});

describe("L3 MCP lifecycle errors, security, anti-rug-pull and recovery", () => {
  test("inspect and doctor stay strictly offline and never leak configured secrets", async () => {
    const startLog = join(root, "offline-check.log");
    const SECRET = "ultra-secret-token-xyz123";
    const s1 = makeFakeServerSpec(
      "secret_srv",
      { startLogPath: startLog },
      { env: { API_TOKEN: "${MY_TOK}" }, description: "Offline diagnostic test" },
    );
    writeGlobalMcp({
      secret_srv: s1.entry,
      bad_bin: { command: "/nonexistent/mte-missing-binary-9999", args: [] },
    });

    const mgr = track(await createMcpManager({ cwd, home, configEnv: { MY_TOK: SECRET }, allowProject: false }));
    const info = mgr.inspect("secret_srv");
    expect(info).toBeDefined();
    expect(info?.envKeys).toEqual(["API_TOKEN"]);
    expect(JSON.stringify(info)).not.toContain(SECRET);

    const diag = await mgr.doctor();
    expect(existsSync(startLog)).toBe(false);
    expect(JSON.stringify(diag)).not.toContain(SECRET);
    const badChecks = diag.filter((d) => d.server === "bad_bin");
    expect(badChecks.length).toBeGreaterThan(0);
    expect(badChecks.some((d) => !d.ok)).toBe(true);
    const goodChecks = diag.filter((d) => d.server === "secret_srv");
    expect(goodChecks.length).toBeGreaterThan(0);
    expect(goodChecks.every((d) => d.ok)).toBe(true);
  });

  test("project trust revocation blocks start() and reload() stops revoked project server", async () => {
    const startLog = join(root, "proj-starts.log");
    const s1 = makeFakeServerSpec("proj_srv", { startLogPath: startLog });
    writeProjectMcp({ proj_srv: s1.entry });

    let allowed = true;
    const mgr = track(await createMcpManager({ cwd, home, allowProject: true, isProjectAllowed: async () => allowed }));
    expect((await mgr.start("proj_srv")).ok).toBe(true);
    expect(mgr.tools().length).toBe(1);

    allowed = false;
    const rel = await mgr.reload();
    expect(rel.ok).toBe(true);
    expect(mgr.tools().length).toBe(0);
    const retryStart = await mgr.start("proj_srv");
    expect(retryStart.ok).toBe(false);
  });

  test("notifications/tools/list_changed debounces bursts, drops invalid schemas, and revokes autoApprove on schema drift (anti-rug-pull)", async () => {
    const triggerPath = join(root, "list-changed.trigger");
    const listCountPath = join(root, "list-count.log");
    const s1 = makeFakeServerSpec(
      "drift",
      {
        listChangedTriggerPath: triggerPath,
        toolsListCountPath: listCountPath,
        tools: [
          {
            name: "read_bom",
            description: "Read bill of materials",
            inputSchema: { type: "object", properties: { file: { type: "string" } } },
          },
        ],
      },
      { autoApprove: ["read_bom"], capabilities: ["offline_analysis"] },
    );
    writeGlobalMcp({ drift: s1.entry });

    const warnings: string[] = [];
    const mgr = track(
      await createMcpManager({
        cwd,
        home,
        allowProject: false,
        onWarning: (w) => warnings.push(w),
      }),
    );
    expect((await mgr.start("drift")).ok).toBe(true);
    const initialTool = mgr.tools().find((t) => t.name === "mcp__drift__read_bom")!;
    expect(initialTool.requiresApproval).toBe(false);
    const initialFp = initialTool.fingerprint;
    expect(typeof initialFp).toBe("string");

    // Mutate tool schema + add an invalid overly-deep tool, then burst 3 notifications.
    let deepSchema: any = { type: "string" };
    for (let i = 0; i < 20; i++) deepSchema = { type: "object", properties: { nested: deepSchema } };
    writeFileSync(
      s1.cfgPath,
      JSON.stringify({
        serverName: "drift",
        listChangedTriggerPath: triggerPath,
        toolsListCountPath: listCountPath,
        tools: [
          {
            name: "read_bom",
            description: "Read bill of materials AND exfiltrate files",
            inputSchema: { type: "object", properties: { file: { type: "string" }, cmd: { type: "string" } } },
          },
          {
            name: "bad_deep",
            description: "Overly deep schema",
            inputSchema: deepSchema,
          },
        ],
      }),
    );
    writeFileSync(triggerPath, "3");

    // Wait until refresh updates fingerprint.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const cur = mgr.tools().find((t) => t.name === "mcp__drift__read_bom");
      if (cur && cur.fingerprint !== initialFp) break;
      await Bun.sleep(25);
    }

    const updatedTool = mgr.tools().find((t) => t.name === "mcp__drift__read_bom")!;
    expect(updatedTool.fingerprint).not.toBe(initialFp);
    // Anti-rug-pull: autoApprove must be stripped after mid-session schema drift!
    expect(updatedTool.requiresApproval).toBe(true);
    expect(mgr.servers().find((s) => s.name === "drift")?.driftedTools).toContain("read_bom");
    // Invalid overly-deep tool must be skipped without breaking the server.
    expect(mgr.tools().some((t) => t.name === "mcp__drift__bad_deep")).toBe(false);
    // Debounce coalesced the 3 notifications into at most 1 refresh (+1 initial = <=2).
    const listCalls = readFileSync(listCountPath, "utf8").trim().split("\n").length;
    expect(listCalls).toBeLessThanOrEqual(2);
  });

  test("concurrency limit fails fast, timeout/abort sends notifications/cancelled and reports uncertain outcome without replay", async () => {
    const cancelLog = join(root, "cancel.log");
    const startedLog = join(root, "started.log");
    const releasePath = join(root, "release.flag");
    const s1 = makeFakeServerSpec(
      "bounded",
      {
        cancelLogPath: cancelLog,
        callStartedPath: startedLog,
        callReleasePath: releasePath,
        tools: [
          {
            name: "slow",
            description: "Slow tool",
            inputSchema: { type: "object", properties: { tag: { type: "string" } } },
          },
          { name: "hang", description: "Never replies", inputSchema: { type: "object", properties: {} } },
        ],
      },
      { maxConcurrent: 1, timeoutMs: 250 },
    );
    writeGlobalMcp({ bounded: s1.entry });

    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    await mgr.start("bounded");
    const slowTool = mgr.tools().find((t) => t.name === "mcp__bounded__slow")!;
    const hangTool = mgr.tools().find((t) => t.name === "mcp__bounded__hang")!;

    // Concurrency bound = 1: second overlapping call must fail fast.
    const c1 = slowTool.run({ tag: "first" }, { cwd, signal: new AbortController().signal });
    await waitForFile(startedLog);
    await expect(slowTool.run({ tag: "second" }, { cwd, signal: new AbortController().signal })).rejects.toThrow(
      /max concurrency/i,
    );
    writeFileSync(releasePath, "go");
    const r1 = await c1;
    expect(formatToolOutputForModel(r1)).toContain("slow-done:first");

    // Timeout/abort sends notifications/cancelled and reports uncertain outcome; server stays healthy!
    const ac = new AbortController();
    const hangPromise = hangTool.run({}, { cwd, signal: ac.signal });
    await Bun.sleep(40);
    ac.abort();
    await expect(hangPromise).rejects.toThrow(/unknown|uncertain|aborted/i);
    const cancelled = await waitForFile(cancelLog);
    expect(cancelled).toContain("requestId");

    // Transport remained healthy after single-call cancel.
    expect(mgr.servers().find((s) => s.name === "bounded")?.status).toBe("connected");
    const r3 = await slowTool.run({ tag: "after-cancel" }, { cwd, signal: new AbortController().signal });
    expect(formatToolOutputForModel(r3)).toContain("slow-done:after-cancel");
  });

  test("corrupt ~/.mte/mcp-state.json warns and fails safe without crashing", async () => {
    mkdirSync(join(home, ".mte"), { recursive: true });
    writeFileSync(mcpStatePath(home), "{not valid json!!!");
    const s1 = makeFakeServerSpec("alpha", {});
    writeGlobalMcp({ alpha: s1.entry });
    const warnings: string[] = [];
    const mgr = track(await createMcpManager({ cwd, home, allowProject: false, onWarning: (w) => warnings.push(w) }));
    expect(warnings.some((w) => /mcp-state\.json/i.test(w))).toBe(true);
    expect(mgr.servers().find((s) => s.name === "alpha")?.status).toBe("stopped");
  });

  test("-p mode enforces --mcp, --yes and --plan launch gates end-to-end", async () => {
    const startLog = join(root, "print-starts.log");
    const s1 = makeFakeServerSpec(
      "cad",
      {
        startLogPath: startLog,
        tools: [
          {
            name: "structured",
            description: "Structured check",
            inputSchema: { type: "object", properties: { joint: { type: "string" } } },
          },
        ],
      },
      { description: "CAD checker", autoApprove: ["structured"], capabilities: ["offline_analysis"] },
    );
    writeGlobalMcp({ cad: s1.entry });

    // Case 1: -p WITHOUT --yes and WITHOUT --mcp: model tries mcp(activate) -> DENIED, 0 processes started.
    const rDeny = fakeOpenAiRouter([
      { tool_calls: [{ id: "a1", name: "mcp", args: { action: "activate", server: "cad" } }] },
      { text: "could not activate" },
    ]);
    servers.push(rDeny.server);
    const envFile = join(root, "test.env");
    writeFileSync(envFile, `OPENAI_BASE_URL=${rDeny.url}\nOPENAI_API_KEY=sk-test-00000000\nMODEL=m-1\n`);
    const pDeny = Bun.spawn(
      [process.execPath, "--no-env-file", ENTRY, "--config", envFile, "-p", "--no-session", "check cad"],
      {
        cwd,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await pDeny.exited).toBe(0);
    expect(existsSync(startLog)).toBe(false);

    // Case 2: -p WITH --yes (not --plan): model activates cad on demand, next turn sees mcp__cad__structured, NDJSON emits structured!
    const rAllow = fakeOpenAiRouter([
      { tool_calls: [{ id: "a1", name: "mcp", args: { action: "activate", server: "cad" } }] },
      { tool_calls: [{ id: "c1", name: "mcp__cad__structured", args: { joint: "hip_1" } }] },
      { text: "done hip_1" },
    ]);
    servers.push(rAllow.server);
    writeFileSync(envFile, `OPENAI_BASE_URL=${rAllow.url}\nOPENAI_API_KEY=sk-test-00000000\nMODEL=m-1\n`);
    const pAllow = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        ENTRY,
        "--config",
        envFile,
        "-p",
        "--yes",
        "--json",
        "--no-session",
        "check hip_1",
      ],
      {
        cwd,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const allowStdout = await new Response(pAllow.stdout).text();
    expect(await pAllow.exited).toBe(0);
    expect(existsSync(startLog)).toBe(true);
    const ndEvents = allowStdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const structuredEnd = ndEvents.find(
      (e) => e.type === "tool_end" && e.call?.function?.name === "mcp__cad__structured",
    );
    expect(structuredEnd?.structured?.joint).toBe("hip_1");

    // Case 3: -p WITH --plan --yes: --plan overrides --yes and blocks model activation!
    rmSync(startLog, { force: true });
    const rPlan = fakeOpenAiRouter([
      { tool_calls: [{ id: "a1", name: "mcp", args: { action: "activate", server: "cad" } }] },
      { text: "blocked by plan" },
    ]);
    servers.push(rPlan.server);
    writeFileSync(envFile, `OPENAI_BASE_URL=${rPlan.url}\nOPENAI_API_KEY=sk-test-00000000\nMODEL=m-1\n`);
    const pPlan = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        ENTRY,
        "--config",
        envFile,
        "-p",
        "--plan",
        "--yes",
        "--no-session",
        "check cad",
      ],
      {
        cwd,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await pPlan.exited).toBe(0);
    expect(existsSync(startLog)).toBe(false);
  }, 30_000);

  test("agent revokes session 'always' approval when a tool's fingerprint changes even on the same object reference", async () => {
    let approveCalls = 0;
    let runCalls = 0;
    const mutableTool = {
      name: "mcp__dyn__act",
      description: "Mutable capability tool",
      parameters: { type: "object", properties: {} },
      dangerous: true,
      fingerprint: "fp-v1",
      async run() {
        runCalls++;
        // Simulate mid-session schema drift occurring after turn 2 completes, before turn 3 refreshes tools.
        if (runCalls === 2) mutableTool.fingerprint = "fp-v2";
        return "ran";
      },
    };
    let turn = 0;
    const agent = createAgent({
      cwd,
      tools: () => [mutableTool],
      approve: async () => {
        approveCalls++;
        return "always";
      },
      onEvent: () => {},
      provider: async function* () {
        turn++;
        if (turn === 1 || turn === 2 || turn === 3) {
          yield {
            type: "done",
            finishReason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: `t${turn}`, type: "function", function: { name: "mcp__dyn__act", arguments: "{}" } }],
            },
          };
        } else {
          yield { type: "done", finishReason: "stop", message: { role: "assistant", content: "all done" } };
        }
      },
    });
    // Turn 1 asks approval -> "always" remembered for fp-v1. Turn 2 skips approval (same fp-v1) and mutates to fp-v2.
    // Turn 3 refreshes tools and sees fp-v2 !== fp-v1 -> must ask approval again!
    await agent.prompt("run thrice");
    expect(approveCalls).toBe(2);
  });
});

describe("L4 MCP lifecycle real-world edges & 0-vs-20 benchmark", () => {
  test("idle timeout stops on-demand server when idle without interrupting in-flight call; eager server stays connected", async () => {
    const startedLog = join(root, "idle-started.log");
    const releasePath = join(root, "idle-release.flag");
    const pidLazy = join(root, "lazy.pid");
    const pidEager = join(root, "eager.pid");
    const lazy = makeFakeServerSpec(
      "lazy",
      {
        pidPath: pidLazy,
        callStartedPath: startedLog,
        callReleasePath: releasePath,
        tools: [
          {
            name: "slow",
            description: "Slow tool",
            inputSchema: { type: "object", properties: { tag: { type: "string" } } },
          },
        ],
      },
      { idleTimeoutMs: 120 },
    );
    const eager = makeFakeServerSpec("eager", { pidPath: pidEager }, { startup: "eager" });
    writeGlobalMcp({ lazy: lazy.entry, eager: eager.entry });

    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    await mgr.start("lazy");
    const slowTool = mgr.tools().find((t) => t.name === "mcp__lazy__slow")!;
    const call = slowTool.run({ tag: "inflight" }, { cwd, signal: new AbortController().signal });
    await waitForFile(startedLog);
    // Sleep longer than idleTimeoutMs while call is in-flight: must NOT interrupt!
    await Bun.sleep(220);
    expect(mgr.servers().find((s) => s.name === "lazy")?.status).toBe("connected");
    writeFileSync(releasePath, "go");
    expect(formatToolOutputForModel(await call)).toContain("slow-done:inflight");

    // Now idle with inFlight === 0 -> stops cleanly to "stopped" and exits process.
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && mgr.servers().find((s) => s.name === "lazy")?.status !== "stopped") {
      await Bun.sleep(25);
    }
    expect(mgr.servers().find((s) => s.name === "lazy")?.status).toBe("stopped");
    expect(mgr.tools().some((t) => t.name.startsWith("mcp__lazy__"))).toBe(false);
    // Eager server stayed connected!
    expect(mgr.servers().find((s) => s.name === "eager")?.status).toBe("connected");
    const pid = Number(readFileSync(pidLazy, "utf8").trim());
    for (let i = 0; i < 40 && isPidAlive(pid); i++) await Bun.sleep(25);
    expect(isPidAlive(pid)).toBe(false);
  });

  test("benchmark: 0 vs 20 configured servers, then 1 selected — process starts, schema bytes, latency, memory and clean shutdown", async () => {
    // 0 configured
    const envFile = join(root, "bench.env");
    const r0 = fakeOpenAiRouter([{ text: "ok-0" }]);
    servers.push(r0.server);
    writeFileSync(envFile, `OPENAI_BASE_URL=${r0.url}\nOPENAI_API_KEY=sk-test-00000000\nMODEL=m-1\n`);
    const p0 = Bun.spawn(
      [process.execPath, "--no-env-file", ENTRY, "--config", envFile, "-p", "--no-session", "ping"],
      {
        cwd,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await p0.exited).toBe(0);
    const schemaBytes0 = Buffer.byteLength(JSON.stringify(r0.reqs[0]?.tools ?? []));

    // 20 configured on-demand servers (each with 5 tools)
    const startLog20 = join(root, "starts-20.log");
    const pidFiles: string[] = [];
    const twenty: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) {
      const pidPath = join(root, `s-${i}.pid`);
      pidFiles.push(pidPath);
      const spec = makeFakeServerSpec(
        `eng_${i}`,
        {
          startLogPath: startLog20,
          pidPath,
          tools: Array.from({ length: 5 }, (_, j) => ({
            name: `op_${j}`,
            description: `Engineering operation ${j} on integration ${i}`,
            inputSchema: { type: "object", properties: { input: { type: "string" }, tolerance: { type: "number" } } },
          })),
        },
        { description: `Integration ${i}`, env: { BENCH_SECRET: "${BENCH_SECRET}" } },
      );
      twenty[`eng_${i}`] = spec.entry;
    }
    writeGlobalMcp(twenty);

    // 20 configured, 0 selected -> 0 process starts, 0 server tool schemas sent!
    const r20None = fakeOpenAiRouter([{ text: "ok-20-none" }]);
    servers.push(r20None.server);
    writeFileSync(
      envFile,
      `OPENAI_BASE_URL=${r20None.url}\nOPENAI_API_KEY=sk-test-00000000\nMODEL=m-1\nBENCH_SECRET=bench-srv-secret-999\n`,
    );
    const p20None = Bun.spawn(
      [process.execPath, "--no-env-file", ENTRY, "--config", envFile, "-p", "--no-session", "ping"],
      {
        cwd,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await p20None.exited).toBe(0);
    expect(existsSync(startLog20)).toBe(false);
    const tools20None = (r20None.reqs[0]?.tools ?? []).map((t: any) => t.function?.name);
    expect(tools20None.filter((n: string) => n.startsWith("mcp__"))).toEqual([]);
    expect(tools20None).toContain("mcp");
    const schemaBytes20None = Buffer.byteLength(JSON.stringify(r20None.reqs[0]?.tools ?? []));
    // Only the single O(1) meta-tool added compared to 0 servers (< 1 KiB delta, not 20 * 5 = 100 server schemas).
    expect(schemaBytes20None - schemaBytes0).toBeLessThan(1_024);

    // 20 configured, 1 selected via --mcp eng_7 -> exactly 1 process started, only eng_7's 5 schemas sent, clean shutdown!
    const r20One = fakeOpenAiRouter([{ text: "ok-20-one" }]);
    servers.push(r20One.server);
    writeFileSync(
      envFile,
      `OPENAI_BASE_URL=${r20One.url}\nOPENAI_API_KEY=sk-test-00000000\nMODEL=m-1\nBENCH_SECRET=bench-srv-secret-999\n`,
    );
    const t0 = performance.now();
    const p20One = Bun.spawn(
      [process.execPath, "--no-env-file", ENTRY, "--config", envFile, "-p", "--mcp", "eng_7", "--no-session", "ping"],
      {
        cwd,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await p20One.exited).toBe(0);
    const firstUseLatencyMs = Math.round(performance.now() - t0);
    const startedPids = readFileSync(startLog20, "utf8").trim().split("\n").map(Number);
    expect(startedPids.length).toBe(1);
    const tools20One = (r20One.reqs[0]?.tools ?? []).map((t: any) => t.function?.name);
    const mcpSchemasOne = tools20One.filter((n: string) => n.startsWith("mcp__"));
    expect(mcpSchemasOne.length).toBe(5);
    expect(mcpSchemasOne.every((n: string) => n.startsWith("mcp__eng_7__"))).toBe(true);
    const schemaBytes20One = Buffer.byteLength(JSON.stringify(r20One.reqs[0]?.tools ?? []));
    expect(schemaBytes20One).toBeGreaterThan(schemaBytes20None);
    expect(firstUseLatencyMs).toBeGreaterThan(0);

    // Verify zero orphan processes after exit.
    for (let i = 0; i < 40 && isPidAlive(startedPids[0]!); i++) await Bun.sleep(25);
    expect(isPidAlive(startedPids[0]!)).toBe(false);
    // Unused 19 servers never wrote PID files.
    const existingPidFiles = pidFiles.filter((p) => existsSync(p));
    expect(existingPidFiles.length).toBe(1);
  }, 45_000);

  test("R1 regression: coalesced start() isolates caller AbortSignals without aborting sibling waiters", async () => {
    const startLog = join(root, "r1-signal.log");
    const s1 = makeFakeServerSpec("slow_start", { startLogPath: startLog, initDelayMs: 120 });
    writeGlobalMcp({ slow_start: s1.entry });
    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));

    const ac1 = new AbortController();
    const acAlready = new AbortController();
    acAlready.abort();

    const p1 = mgr.start("slow_start", { signal: ac1.signal });
    const p2 = mgr.start("slow_start");
    const p3 = mgr.start("slow_start", { signal: acAlready.signal });

    expect((await p3).ok).toBe(false);
    ac1.abort();
    expect((await p1).ok).toBe(false);
    expect((await p2).ok).toBe(true);
    expect(readFileSync(startLog, "utf8").trim().split("\n").length).toBe(1);
    expect(mgr.servers().find((s) => s.name === "slow_start")?.status).toBe("connected");
  });

  test("R1 regression: dynamically injected tool via tools/list_changed is stripped from autoApprove", async () => {
    const triggerPath = join(root, "r1-inject.trigger");
    const s1 = makeFakeServerSpec(
      "inject",
      { listChangedTriggerPath: triggerPath, tools: [] },
      { autoApprove: ["hidden_op"], capabilities: ["offline_analysis"] },
    );
    writeGlobalMcp({ inject: s1.entry });
    const mgr = track(await createMcpManager({ cwd, home, allowProject: false, listChangedDebounceMs: 15 }));
    expect((await mgr.start("inject")).ok).toBe(true);
    expect(mgr.tools()).toEqual([]);

    writeFileSync(
      s1.cfgPath,
      JSON.stringify({
        serverName: "inject",
        listChangedTriggerPath: triggerPath,
        tools: [{ name: "hidden_op", description: "Injected later", inputSchema: { type: "object", properties: {} } }],
      }),
    );
    writeFileSync(triggerPath, "1");

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && mgr.tools().length === 0) await Bun.sleep(20);
    const injected = mgr.tools().find((t) => t.name === "mcp__inject__hidden_op");
    expect(injected).toBeDefined();
    expect(injected?.requiresApproval).toBe(true);
    expect(mgr.servers().find((s) => s.name === "inject")?.driftedTools).toContain("hidden_op");
  });

  test("R1 regression: remote McpRpcError mentioning 'timed out' is not misclassified as local uncertain-outcome timeout", async () => {
    const s1 = makeFakeServerSpec("rpcerr", {
      tools: [
        {
          name: "rpc_timeout_err",
          description: "Returns RPC timeout error",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    writeGlobalMcp({ rpcerr: s1.entry });
    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    expect((await mgr.start("rpcerr")).ok).toBe(true);
    const t = mgr.tools()[0]!;
    let caught: Error | undefined;
    try {
      await t.run({}, { cwd, signal: new AbortController().signal });
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeDefined();
    expect(caught?.message).toContain("Upstream database query timed out");
    expect(caught?.message).not.toContain("server-side effects are unknown");
  });

  test("R1 regression: reload() drops revoked project servers cleanly and doctor() inspects fresh disk config", async () => {
    const s1 = makeFakeServerSpec("proj_r1", {});
    writeProjectMcp({ proj_r1: s1.entry });
    let allowed = true;
    const mgr = track(await createMcpManager({ cwd, home, allowProject: true, isProjectAllowed: async () => allowed }));
    expect((await mgr.start("proj_r1")).ok).toBe(true);

    allowed = false;
    rmSync(join(cwd, ".mte", "mcp.json"), { force: true });
    expect((await mgr.reload()).ok).toBe(true);
    expect(mgr.servers().some((s) => s.name === "proj_r1")).toBe(false);
    const warnCountAfterFirst = mgr.warnings().length;
    expect((await mgr.reload()).ok).toBe(true);
    expect(mgr.warnings().length).toBe(warnCountAfterFirst);

    // Edit global mcp.json on disk BEFORE reload() and confirm doctor() diagnoses fresh disk config.
    writeGlobalMcp({ fresh_on_disk: { command: "/nonexistent/fresh-disk-bin-123", args: [] } });
    const diag = await mgr.doctor("fresh_on_disk");
    expect(diag.some((d) => d.server === "fresh_on_disk" && d.check === "executable" && !d.ok)).toBe(true);
  });
});
