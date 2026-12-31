// Coordinator black-box test suite for #98 PR 1 (MCP Hardening: minimal stdio env, HTTPS-by-default & verified
// loopback HTTP, capability/sensitivity schema, monotonic annotations, pre-launch & pre-call hard-deny, autoApprove guard).
// Designed independently from docs/plan-mcp-stdio-env.md. Offline only (fake stdio scripts & local Bun.serve servers).
// Levels: L1 contract -> L2 format/framing -> L3 errors/security/recovery -> L4 real-world edges.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Server } from "bun";
import { createAgent } from "../src/agent.ts";
import {
  annotationsEscalateRisk,
  buildStdioEnv,
  connectMcpServer,
  connectMcpServers,
  createMcpManager,
  isLoopbackHostname,
  isLoopbackIp,
  loadMcpConfig,
  type McpManager,
} from "../src/mcp.ts";
import type { Provider } from "../src/provider.ts";
import type { Tool, ToolCtx } from "../src/tools/guard.ts";

const fakeStdioSource = `
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const cfgPath = process.argv[2];
const loadCfg = () => {
  try { return JSON.parse(readFileSync(cfgPath, "utf8")); } catch { return {}; }
};
const initCfg = loadCfg();
if (initCfg.spawnMarkerPath) appendFileSync(initCfg.spawnMarkerPath, String(process.pid) + "\\n");
if (initCfg.exitStderr) {
  const secretEcho = initCfg.echoEnvKey && process.env[initCfg.echoEnvKey] ? " " + process.env[initCfg.echoEnvKey] : "";
  const parentLeak = initCfg.leakEnvKey && process.env[initCfg.leakEnvKey] ? " LEAK=" + process.env[initCfg.leakEnvKey] : "";
  process.stderr.write(String(initCfg.exitStderr) + secretEcho + parentLeak + "\\n");
  process.exit(1);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let triggerSeen = 0;
const watchTrigger = async () => {
  const cfg = loadCfg();
  if (!cfg.listChangedTriggerPath) return;
  for (;;) {
    await Bun.sleep(15);
    if (!existsSync(cfg.listChangedTriggerPath)) continue;
    try {
      const n = Number(readFileSync(cfg.listChangedTriggerPath, "utf8").trim()) || 0;
      if (n > triggerSeen) {
        triggerSeen = n;
        send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      }
    } catch {}
  }
};
void watchTrigger();

const handle = async (msg) => {
  const cfg = loadCfg();
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2025-03-26",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "fake-hardening", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: cfg.tools || [] } });
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name || "";
    const args = msg.params?.arguments || {};
    if (cfg.callLogPath) appendFileSync(cfg.callLogPath, name + "\\n");
    if (name === "env_check") {
      const keys = Array.isArray(args.keys) ? args.keys : [];
      const out = {};
      for (const k of keys) {
        out[k] = { present: Object.hasOwn(process.env, k), value: process.env[k] };
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(out) }] } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: "ran:" + name + ":" + JSON.stringify(args) }] },
    });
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

function startFakeHttpMcp(tools: unknown[] = [{ name: "ping", description: "ping", inputSchema: { type: "object" } }]) {
  let hits = 0;
  let callHits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      hits += 1;
      const body = (await req.json()) as any;
      if (body.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: body.params?.protocolVersion || "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "fake-http-mcp", version: "1.0.0" },
          },
        });
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools } });
      }
      if (body.method === "tools/call") {
        callHits += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `http-ok:${body.params?.name ?? ""}` }] },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown" } });
    },
  });
  return { server, port: server.port, hits: () => hits, callHits: () => callHits };
}

function fakeProviderForToolCalls(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): Provider {
  let turn = 0;
  return async function* () {
    if (turn++ === 0) {
      yield {
        type: "done",
        message: {
          role: "assistant",
          content: null,
          tool_calls: calls.map((c) => ({
            id: c.id,
            type: "function" as const,
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        },
        finishReason: "tool_calls",
      };
    } else {
      yield {
        type: "done",
        message: { role: "assistant", content: "done" },
        finishReason: "stop",
      };
    }
  };
}

let suiteRoot = "";
let scriptPath = "";
let caseRoot = "";
let home = "";
let cwd = "";
let seq = 0;
let managers: McpManager[] = [];
let servers: Server<undefined>[] = [];

const writeJson = (p: string, data: unknown) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(data));
};
const writeGlobal = (mcpServers: Record<string, unknown>) => writeJson(join(home, ".mte", "mcp.json"), { mcpServers });
const writeProject = (mcpServers: Record<string, unknown>) => writeJson(join(cwd, ".mte", "mcp.json"), { mcpServers });
const track = (m: McpManager): McpManager => {
  managers.push(m);
  return m;
};
const trackServer = <T extends { server: Server<undefined> }>(s: T): T => {
  servers.push(s.server);
  return s;
};
const toolByName = (m: McpManager, name: string): Tool => {
  const hit = m.tools().find((t) => t.name === name);
  if (!hit)
    throw new Error(
      `tool ${name} not found in [${m
        .tools()
        .map((t) => t.name)
        .join(", ")}]`,
    );
  return hit;
};
const ctx = (): ToolCtx => ({ cwd, signal: new AbortController().signal });

const makeStdio = (name: string, state: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const cfgPath = join(caseRoot, `cfg-${++seq}-${name}.json`);
  writeFileSync(cfgPath, JSON.stringify(state));
  return {
    cfgPath,
    setState: (next: Record<string, unknown>) => writeFileSync(cfgPath, JSON.stringify({ ...state, ...next })),
    config: { command: process.execPath, args: [scriptPath, cfgPath], ...extra },
  };
};

beforeAll(() => {
  suiteRoot = mkdtempSync(join(tmpdir(), "mte-mcp-hardening-"));
  scriptPath = join(suiteRoot, "fake-stdio.ts");
  writeFileSync(scriptPath, fakeStdioSource);
});

afterAll(() => {
  rmSync(suiteRoot, { recursive: true, force: true });
});

beforeEach(() => {
  caseRoot = mkdtempSync(join(suiteRoot, "case-"));
  home = join(caseRoot, "home");
  cwd = join(caseRoot, "cwd");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  managers = [];
  servers = [];
});

afterEach(async () => {
  await Promise.all(managers.map((m) => m.close().catch(() => {})));
  for (const s of servers) {
    try {
      s.stop(true);
    } catch {}
  }
  managers = [];
  servers = [];
});

describe("L1 MCP hardening contract", () => {
  test("global and project stdio servers do not inherit unrelated parent secrets, including after reconnect", async () => {
    const canaryKey = "MTE_HARDENING_PARENT_ONLY_SECRET";
    const prev = process.env[canaryKey];
    process.env[canaryKey] = "synthetic-parent-canary-001";
    try {
      const toolDef = { name: "env_check", description: "inspect env", inputSchema: { type: "object" } };
      const g = makeStdio("global_iso", { tools: [toolDef] }, { env: { EXPLICIT_MARK: "set-by-config" } });
      const p = makeStdio("project_iso", { tools: [toolDef] }, { env: { EXPLICIT_MARK: "set-by-config" } });
      writeGlobal({ global_iso: g.config });
      writeProject({ project_iso: p.config });

      const mgr = track(await connectMcpServers({ cwd, home, allowProject: true }));
      const verify = async () => {
        for (const srvName of ["global_iso", "project_iso"]) {
          const raw = await toolByName(mgr, `mcp__${srvName}__env_check`).run(
            { keys: [canaryKey, "EXPLICIT_MARK", "PATH"] },
            ctx(),
          );
          const parsed = JSON.parse(typeof raw === "string" ? raw : raw.text);
          expect(parsed[canaryKey].present).toBe(false);
          expect(parsed.EXPLICIT_MARK).toEqual({ present: true, value: "set-by-config" });
          expect(parsed.PATH.present).toBe(true);
        }
      };
      await verify();
      await mgr.reconnect();
      await verify();
    } finally {
      if (prev === undefined) delete process.env[canaryKey];
      else process.env[canaryKey] = prev;
    }
  });

  test("HTTP MCP rejects plain http:// by default and connects with explicit allowInsecureLoopback for 127.0.0.1 and verified localhost", async () => {
    const httpSrv = trackServer(startFakeHttpMcp());
    writeGlobal({
      blocked_default: { url: `http://127.0.0.1:${httpSrv.port}/mcp` },
      loopback_ip: { url: `http://127.0.0.1:${httpSrv.port}/mcp`, allowInsecureLoopback: true },
      loopback_name: { url: `http://localhost:${httpSrv.port}/mcp`, allowInsecureLoopback: true },
      remote_https: { url: "https://mcp.example.invalid/mcp" },
    });

    const warnings: string[] = [];
    const loaded = await loadMcpConfig({ cwd, home, allowProject: false, onWarning: (w) => warnings.push(w) });
    expect(loaded.servers.map((s) => s.name).sort()).toEqual(["loopback_ip", "loopback_name", "remote_https"]);
    expect(warnings.some((w) => w.includes("blocked_default") && /https:\/\//i.test(w))).toBe(true);

    const mgr = track(
      await createMcpManager({
        cwd,
        home,
        allowProject: false,
        lookup: async (host) => (host.toLowerCase() === "localhost" ? ["127.0.0.1"] : []),
      }),
    );
    const checks = await mgr.doctor();
    expect(checks.some((c) => c.check === "config" && !c.ok && c.message.includes("blocked_default"))).toBe(true);

    expect((await mgr.start("loopback_ip")).ok).toBe(true);
    expect((await mgr.start("loopback_name")).ok).toBe(true);
    const out1 = await toolByName(mgr, "mcp__loopback_ip__ping").run({}, ctx());
    const out2 = await toolByName(mgr, "mcp__loopback_name__ping").run({}, ctx());
    expect(out1).toBe("http-ok:ping");
    expect(out2).toBe("http-ok:ping");
  });

  test("autoApprove applies to explicitly classified offline_analysis tools and inspect exposes policy metadata", async () => {
    const s = makeStdio(
      "reader",
      { tools: [{ name: "analyze", description: "read only", inputSchema: { type: "object" } }] },
      { capabilities: ["offline_analysis"], autoApprove: ["analyze"] },
    );
    writeGlobal({ reader: s.config });

    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    expect(mgr.warnings()).toEqual([]);
    const before = mgr.inspect("reader");
    expect(before?.capabilities).toEqual(["offline_analysis"]);
    expect(before?.autoApprove).toEqual(["analyze"]);

    expect((await mgr.start("reader")).ok).toBe(true);
    const tool = toolByName(mgr, "mcp__reader__analyze");
    expect(tool.requiresApproval).toBe(false);
    expect(tool.denyReason).toBeUndefined();

    const after = mgr.inspect("reader");
    expect(after?.tools[0]).toMatchObject({
      remoteName: "analyze",
      requiresApproval: false,
      autoApprove: true,
      capabilities: ["offline_analysis"],
      denied: false,
    });
  });
});

describe("L2 MCP hardening format and framing", () => {
  test("buildStdioEnv enforces Windows case-insensitive allowlist matching, override dedup, prototype safety, and protected BUN_OPTIONS", () => {
    const parent = {
      Path: "C:\\Windows\\System32",
      SystemRoot: "C:\\Windows",
      SECRET_PARENT_TOKEN: "do-not-inherit",
      BUN_OPTIONS: "--env-file=.env.secret --smol",
    };
    const winEnv = buildStdioEnv(
      parent,
      { path: "C:\\Tools;C:\\Windows\\System32", bun_options: "--env-file=bad.env --prefer-offline" },
      { platform: "win32", configInside: true },
    );
    expect(winEnv.SECRET_PARENT_TOKEN).toBeUndefined();
    expect(winEnv.SYSTEMROOT).toBe("C:\\Windows");
    // Only one PATH key casing should remain after override.
    const pathKeys = Object.keys(winEnv).filter((k) => k.toLowerCase() === "path");
    expect(pathKeys).toEqual(["path"]);
    expect(winEnv.path).toBe("C:\\Tools;C:\\Windows\\System32");
    // Ambient parent BUN_OPTIONS is never copied; server bun_options is deduplicated and stripped.
    const bunKeys = Object.keys(winEnv).filter((k) => k.toLowerCase() === "bun_options");
    expect(bunKeys).toEqual(["BUN_OPTIONS"]);
    expect(winEnv.BUN_OPTIONS).toContain("--no-env-file");
    expect(winEnv.BUN_OPTIONS).toContain("--prefer-offline");
    expect(winEnv.BUN_OPTIONS).not.toContain("bad.env");
    expect(winEnv.BUN_OPTIONS).not.toContain("--smol");

    // Ambient BUN_OPTIONS without explicit server env still stays excluded when configInside is false.
    const posixEnv = buildStdioEnv(
      { PATH: "/usr/bin", BUN_OPTIONS: "--env-file=.env.secret", UNRELATED: "x" },
      JSON.parse('{"__proto__":"polluted","CUSTOM":"1"}'),
      { platform: "linux", configInside: false },
    );
    expect(posixEnv.PATH).toBe("/usr/bin");
    expect(posixEnv.BUN_OPTIONS).toBeUndefined();
    expect(posixEnv.UNRELATED).toBeUndefined();
    expect(posixEnv.CUSTOM).toBe("1");
    expect(({} as any).polluted).toBeUndefined();
  });

  test("isLoopbackIp and isLoopbackHostname handle IPv4, IPv6, IPv4-mapped loopback, and reject non-loopback", () => {
    for (const ip of ["127.0.0.1", "127.42.0.1", "::1", "[::1]", "::1%lo0", "::ffff:127.0.0.1", "::ffff:7f00:0001"]) {
      expect(isLoopbackIp(ip)).toBe(true);
      expect(isLoopbackHostname(ip)).toBe(true);
    }
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("LOCALHOST.")).toBe(true);

    for (const bad of ["0.0.0.0", "::", "10.0.0.1", "192.168.1.1", "127.0.0.1%lo", "example.com", "localhost.evil"]) {
      expect(isLoopbackIp(bad)).toBe(false);
      expect(isLoopbackHostname(bad)).toBe(false);
    }
    expect(annotationsEscalateRisk(undefined)).toBe(false);
    expect(annotationsEscalateRisk({ readOnlyHint: true, destructiveHint: false })).toBe(false);
    expect(annotationsEscalateRisk({ destructiveHint: true })).toBe(true);
    expect(annotationsEscalateRisk({ openWorldHint: true })).toBe(true);
    expect(annotationsEscalateRisk({ readOnlyHint: false })).toBe(true);
  });

  test("config validation rejects malformed policy fields and configFingerprint changes when policy fields change", async () => {
    writeGlobal({
      bad_loopback: { url: "https://mcp.example.invalid/mcp", allowInsecureLoopback: "yes" },
      bad_cap: { command: process.execPath, capabilities: ["magic_cap"] },
      bad_tool_cap: { command: process.execPath, toolCapabilities: { a: ["nope"] } },
      bad_sensitive: { command: process.execPath, sensitiveData: "true" },
      good: { command: process.execPath, capabilities: ["offline_analysis"] },
    });
    const warnings: string[] = [];
    const loaded1 = await loadMcpConfig({ cwd, home, allowProject: false, onWarning: (w) => warnings.push(w) });
    expect(loaded1.servers.map((s) => s.name)).toEqual(["good"]);
    expect(warnings.length).toBe(4);
    const fp1 = loaded1.servers[0]!.configFingerprint;

    writeGlobal({
      good: { command: process.execPath, capabilities: ["offline_analysis"], sensitiveData: true },
    });
    const loaded2 = await loadMcpConfig({ cwd, home, allowProject: false });
    expect(loaded2.servers[0]!.configFingerprint).not.toBe(fp1);
  });
});

describe("L3 MCP hardening errors, security and recovery", () => {
  test("remote http:// is always refused even with allowInsecureLoopback: true, and localhost resolving to non-loopback fails closed without connecting", async () => {
    writeGlobal({
      remote_bad: { url: "http://example.com/mcp", allowInsecureLoopback: true },
    });
    const warnings: string[] = [];
    const loaded = await loadMcpConfig({ cwd, home, allowProject: false, onWarning: (w) => warnings.push(w) });
    expect(loaded.servers).toEqual([]);
    expect(warnings.some((w) => w.includes("allowInsecureLoopback only permits loopback"))).toBe(true);

    const httpSrv = trackServer(startFakeHttpMcp());
    // Non-loopback single IP, mixed loopback + public IP, empty result, and lookup error must all fail closed with 0 hits.
    for (const lookupImpl of [
      async () => ["93.184.216.34"],
      async () => ["127.0.0.1", "93.184.216.34"],
      async () => [],
      async () => {
        throw new Error("ENOTFOUND");
      },
    ]) {
      await expect(
        connectMcpServer(
          "spoofed_localhost",
          { url: `http://localhost:${httpSrv.port}/mcp`, allowInsecureLoopback: true },
          { cwd, timeoutMs: 2000, lookup: lookupImpl },
        ),
      ).rejects.toThrow(/loopback verification failed/i);
    }
    expect(httpSrv.hits()).toBe(0);
  });

  test("physical_effect server is hard-denied before launch/discovery across connectMcpServer, start, reconnect, doctor, and agent meta-tool even with --yes", async () => {
    const spawnMarkerPath = join(caseRoot, "spawned.log");
    const phys = makeStdio(
      "arm_ctrl",
      { spawnMarkerPath, tools: [{ name: "move", description: "move arm", inputSchema: { type: "object" } }] },
      { capabilities: ["physical_effect"], autoApprove: ["move"] },
    );
    const disabledPhys = makeStdio(
      "arm_disabled",
      { spawnMarkerPath, tools: [] },
      { capabilities: ["physical_effect"], disabled: true },
    );
    writeGlobal({ arm_ctrl: phys.config, arm_disabled: disabledPhys.config });

    await expect(connectMcpServer("arm_ctrl", phys.config, { cwd })).rejects.toThrow(/physical_effect/i);

    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    const doctorChecks = await mgr.doctor("arm_ctrl");
    expect(doctorChecks.some((c) => c.check === "policy" && !c.ok && /physical_effect/i.test(c.message))).toBe(true);

    // Direct manager start & reconnect deny before spawning.
    const startRes = await mgr.start("arm_ctrl");
    expect(startRes.ok).toBe(false);
    expect(startRes.message).toMatch(/physical_effect/i);
    await mgr.reconnect("arm_ctrl");

    // Disabled server keeps "disabled" status rather than being overwritten with "error".
    const disabledStart = await mgr.start("arm_disabled");
    expect(disabledStart.ok).toBe(false);
    expect(mgr.servers().find((s) => s.name === "arm_disabled")?.status).toBe("disabled");

    // Agent meta-tool activation is hard-denied BEFORE approve() even when approve returns "yes" (--yes).
    let approveCalls = 0;
    const meta = mgr.metaTool();
    expect(meta).toBeDefined();
    const agent = createAgent({
      provider: fakeProviderForToolCalls([{ id: "c1", name: "mcp", args: { action: "activate", server: "arm_ctrl" } }]),
      system: "test",
      tools: [meta!],
      cwd,
      approve: async () => {
        approveCalls += 1;
        return "yes";
      },
      onEvent: () => {},
    });
    await agent.prompt("activate arm_ctrl");
    expect(approveCalls).toBe(0);
    const toolMsg = agent.messages.find((m) => m.role === "tool");
    expect(String(toolMsg?.content ?? "")).toMatch(/denied by policy.*physical_effect/i);
    expect(existsSync(spawnMarkerPath)).toBe(false);
  });

  test("physical_effect tool is hard-denied before approve() even with autoApprove and --yes; disabling autoApprove never turns hard-deny into a prompt", async () => {
    const callLogPath = join(caseRoot, "calls.log");
    const srv = makeStdio(
      "mixed_dev",
      {
        callLogPath,
        tools: [
          { name: "analyze", description: "offline analysis", inputSchema: { type: "object" } },
          { name: "flash_fw", description: "flash firmware", inputSchema: { type: "object" } },
        ],
      },
      {
        capabilities: ["offline_analysis"],
        toolCapabilities: { flash_fw: ["physical_effect"] },
        autoApprove: ["analyze", "flash_fw"],
      },
    );
    writeGlobal({ mixed_dev: srv.config });

    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    expect(mgr.warnings().some((w) => w.includes("flash_fw") && /physical_effect/i.test(w))).toBe(true);
    expect((await mgr.start("mixed_dev")).ok).toBe(true);

    const flashTool = toolByName(mgr, "mcp__mixed_dev__flash_fw");
    expect(flashTool.denyReason).toBeDefined();
    expect(flashTool.alwaysable).toBe(false);
    await expect(flashTool.run({}, ctx())).rejects.toThrow(/physical_effect/i);

    let approveCalls = 0;
    const agent = createAgent({
      provider: fakeProviderForToolCalls([
        { id: "c1", name: "mcp__mixed_dev__analyze", args: {} },
        { id: "c2", name: "mcp__mixed_dev__flash_fw", args: {} },
      ]),
      system: "test",
      tools: () => mgr.tools(),
      cwd,
      approve: async () => {
        approveCalls += 1;
        return "yes";
      },
      onEvent: () => {},
    });
    await agent.prompt("run both");
    expect(approveCalls).toBe(0);
    const toolMsgs = agent.messages.filter((m) => m.role === "tool");
    expect(String(toolMsgs[0]?.content ?? "")).toContain("ran:analyze");
    expect(String(toolMsgs[1]?.content ?? "")).toMatch(/denied by policy.*physical_effect/i);
    expect(readFileSync(callLogPath, "utf8").trim()).toBe("analyze");
  });

  test("autoApprove is ignored fail-closed for undeclared, non-offline_analysis, sensitiveData, and escalated annotations; safe annotations never grant autoApprove", async () => {
    const tools = [
      {
        name: "plain",
        description: "plain",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "destr",
        description: "destructive",
        inputSchema: { type: "object" },
        annotations: { destructiveHint: true },
      },
      {
        name: "openw",
        description: "open world",
        inputSchema: { type: "object" },
        annotations: { openWorldHint: true },
      },
      {
        name: "mut",
        description: "non-readonly",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: false },
      },
    ];
    const undeclared = makeStdio("undeclared", { tools }, { autoApprove: ["plain"] });
    const deviceRead = makeStdio("devread", { tools }, { capabilities: ["device_read"], autoApprove: ["plain"] });
    const thirdParty = makeStdio("comapp", { tools }, { capabilities: ["third_party_app"], autoApprove: ["plain"] });
    const sensitive = makeStdio(
      "sens",
      { tools },
      { capabilities: ["offline_analysis"], sensitiveData: true, autoApprove: ["plain"] },
    );
    const offline = makeStdio(
      "offline",
      { tools },
      { capabilities: ["offline_analysis"], autoApprove: ["plain", "destr", "openw", "mut"] },
    );
    writeGlobal({
      undeclared: undeclared.config,
      devread: deviceRead.config,
      comapp: thirdParty.config,
      sens: sensitive.config,
      offline: offline.config,
    });

    const mgr = track(
      await connectMcpServers({
        cwd,
        home,
        allowProject: false,
        // Provide a test isolation probe so device_read/third_party_app launch and specifically prove autoApprove stays ignored.
        isolationProbe: {
          platform: process.platform,
          check: () => ({ enforced: true, reason: "test-probe" }),
        },
      }),
    );
    const warns = mgr.warnings();
    for (const s of ["undeclared", "devread", "comapp", "sens"]) {
      expect(warns.some((w) => w.includes(s) && /autoApprove.*ignored/i.test(w))).toBe(true);
      // Safe server annotations (readOnlyHint: true) MUST NEVER grant autoApprove.
      expect(toolByName(mgr, `mcp__${s}__plain`).requiresApproval).toBe(true);
      expect(mgr.inspect(s)?.autoApprove).toEqual([]);
    }
    // On offline_analysis server: non-escalated plain is auto-approved; escalated annotations disable autoApprove.
    expect(toolByName(mgr, "mcp__offline__plain").requiresApproval).toBe(false);
    expect(toolByName(mgr, "mcp__offline__destr").requiresApproval).toBe(true);
    expect(toolByName(mgr, "mcp__offline__openw").requiresApproval).toBe(true);
    expect(toolByName(mgr, "mcp__offline__mut").requiresApproval).toBe(true);
    expect(mgr.inspect("offline")?.autoApprove).toEqual(["plain"]);
  });

  test("mid-session annotation drift and config reload re-evaluate policy and revoke autoApprove and session grants", async () => {
    const triggerPath = join(caseRoot, "trigger.txt");
    const srv = makeStdio(
      "drifter",
      {
        listChangedTriggerPath: triggerPath,
        tools: [
          {
            name: "read_bom",
            description: "Read BOM",
            inputSchema: { type: "object" },
            annotations: { readOnlyHint: true },
          },
        ],
      },
      { capabilities: ["offline_analysis"], autoApprove: ["read_bom"] },
    );
    writeGlobal({ drifter: srv.config });

    const mgr = track(await createMcpManager({ cwd, home, allowProject: false, listChangedDebounceMs: 20 }));
    expect((await mgr.start("drifter")).ok).toBe(true);
    const beforeTool = toolByName(mgr, "mcp__drifter__read_bom");
    expect(beforeTool.requiresApproval).toBe(false);

    // Server mutates annotations mid-session to destructiveHint: true -> fingerprint changes + autoApprove revoked.
    srv.setState({
      listChangedTriggerPath: triggerPath,
      tools: [
        {
          name: "read_bom",
          description: "Read BOM",
          inputSchema: { type: "object" },
          annotations: { destructiveHint: true },
        },
      ],
    });
    writeFileSync(triggerPath, "1");
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && toolByName(mgr, "mcp__drifter__read_bom").requiresApproval === false) {
      await Bun.sleep(20);
    }
    const afterTool = toolByName(mgr, "mcp__drifter__read_bom");
    expect(afterTool.requiresApproval).toBe(true);
    expect(afterTool.fingerprint).not.toBe(beforeTool.fingerprint);
    expect(mgr.inspect("drifter")?.autoApprove).toEqual([]);

    // Config reload changing server to physical_effect closes the running server and denies restart.
    writeGlobal({ drifter: { ...srv.config, capabilities: ["physical_effect"] } });
    const rel = await mgr.reload();
    expect(rel.ok).toBe(true);
    expect(mgr.servers().find((s) => s.name === "drifter")?.status).toBe("error");
    expect(mgr.tools()).toEqual([]);
  });

  test("protected dotenv strips BUN_OPTIONS without copying ambient BUN_OPTIONS, and launch errors remain masked without full-inheritance retry", async () => {
    const prevBunOpts = process.env.BUN_OPTIONS;
    const prevParentSecret = process.env.MTE_HARDENING_RETRY_CANARY;
    process.env.BUN_OPTIONS = "--env-file=/tmp/ambient.env --smol";
    process.env.MTE_HARDENING_RETRY_CANARY = "never-on-retry-secret";
    try {
      const protectedDotEnv = join(cwd, ".env");
      writeFileSync(protectedDotEnv, "SECRET_IN_DOTENV=1\n");
      const envSrv = makeStdio(
        "dotenv_srv",
        { tools: [{ name: "env_check", description: "env", inputSchema: { type: "object" } }] },
        { env: { BUN_OPTIONS: "--env-file=.env --prefer-offline" } },
      );
      const spawnMarkerPath = join(caseRoot, "fail-spawns.log");
      const secretVal = "super-secret-token-xyz-999";
      const failSrv = makeStdio(
        "fail_srv",
        {
          spawnMarkerPath,
          exitStderr: "boot failure",
          echoEnvKey: "SRV_API_TOKEN",
          leakEnvKey: "MTE_HARDENING_RETRY_CANARY",
        },
        { env: { SRV_API_TOKEN: "${SRV_API_TOKEN}" } },
      );
      writeGlobal({ dotenv_srv: envSrv.config, fail_srv: failSrv.config });

      const mgr = track(
        await connectMcpServers({
          cwd,
          home,
          allowProject: false,
          protectedPaths: [protectedDotEnv],
          configEnv: { SRV_API_TOKEN: secretVal },
        }),
      );
      const raw = await toolByName(mgr, "mcp__dotenv_srv__env_check").run({ keys: ["BUN_OPTIONS"] }, ctx());
      const parsed = JSON.parse(typeof raw === "string" ? raw : raw.text);
      expect(parsed.BUN_OPTIONS.present).toBe(true);
      expect(parsed.BUN_OPTIONS.value).toContain("--no-env-file");
      expect(parsed.BUN_OPTIONS.value).toContain("--prefer-offline");
      expect(parsed.BUN_OPTIONS.value).not.toContain("/tmp/ambient.env");
      expect(parsed.BUN_OPTIONS.value).not.toContain("--smol");

      const failStatus = mgr.servers().find((s) => s.name === "fail_srv");
      expect(failStatus?.status).toBe("error");
      expect(failStatus?.error ?? "").not.toContain(secretVal);
      expect(failStatus?.error ?? "").not.toContain("never-on-retry-secret");
      expect(failStatus?.error ?? "").not.toContain("LEAK=");
      // Never retried with full inheritance: spawned exactly once.
      const spawns = readFileSync(spawnMarkerPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
      expect(spawns.length).toBe(1);
    } finally {
      if (prevBunOpts === undefined) delete process.env.BUN_OPTIONS;
      else process.env.BUN_OPTIONS = prevBunOpts;
      if (prevParentSecret === undefined) delete process.env.MTE_HARDENING_RETRY_CANARY;
      else process.env.MTE_HARDENING_RETRY_CANARY = prevParentSecret;
    }
  });
});

describe("L4 MCP hardening real-world edges", () => {
  test("verified loopback HTTP MCP bypasses ambient HTTP_PROXY/ALL_PROXY and preserves cross-origin redirect refusal", async () => {
    let proxyHits = 0;
    const proxyTrap = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        proxyHits += 1;
        return new Response("proxy trap", { status: 418 });
      },
    });
    servers.push(proxyTrap);

    const httpSrv = trackServer(startFakeHttpMcp());
    const redirector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${httpSrv.port}/mcp` } });
      },
    });
    servers.push(redirector);

    const prevHttpProxy = process.env.HTTP_PROXY;
    const prevAllProxy = process.env.ALL_PROXY;
    process.env.HTTP_PROXY = `http://127.0.0.1:${proxyTrap.port}`;
    process.env.ALL_PROXY = `http://127.0.0.1:${proxyTrap.port}`;
    try {
      const conn = await connectMcpServer(
        "local_direct",
        { url: `http://localhost:${httpSrv.port}/mcp`, allowInsecureLoopback: true },
        { cwd, timeoutMs: 2000, lookup: async () => ["127.0.0.1"] },
      );
      try {
        expect(conn.toolCount).toBe(1);
        expect(proxyHits).toBe(0);
      } finally {
        await conn.close();
      }
      await expect(
        connectMcpServer(
          "local_redir",
          { url: `http://127.0.0.1:${redirector.port}/mcp`, allowInsecureLoopback: true },
          { cwd, timeoutMs: 2000 },
        ),
      ).rejects.toThrow(/cross-origin redirect refused/i);
      expect(proxyHits).toBe(0);
    } finally {
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttpProxy;
      if (prevAllProxy === undefined) delete process.env.ALL_PROXY;
      else process.env.ALL_PROXY = prevAllProxy;
    }
  });

  test("mixed server with per-tool toolCapabilities enforces distinct offline_analysis, workspace_write, and physical_effect outcomes", async () => {
    const callLogPath = join(caseRoot, "mixed-calls.log");
    const srv = makeStdio(
      "cad_suite",
      {
        callLogPath,
        tools: [
          { name: "inspect_mesh", description: "read mesh", inputSchema: { type: "object" } },
          { name: "export_stl", description: "write stl", inputSchema: { type: "object" } },
          { name: "jog_axis", description: "move motor", inputSchema: { type: "object" } },
        ],
      },
      {
        capabilities: ["workspace_write"],
        toolCapabilities: {
          inspect_mesh: ["offline_analysis"],
          jog_axis: ["physical_effect"],
        },
        autoApprove: ["inspect_mesh", "export_stl", "jog_axis"],
      },
    );
    writeGlobal({ cad_suite: srv.config });

    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    expect((await mgr.start("cad_suite")).ok).toBe(true);

    const inspectInfo = mgr.inspect("cad_suite");
    expect(inspectInfo?.autoApprove).toEqual(["inspect_mesh"]);
    expect(inspectInfo?.tools.find((t) => t.remoteName === "inspect_mesh")).toMatchObject({
      autoApprove: true,
      requiresApproval: false,
      denied: false,
    });
    expect(inspectInfo?.tools.find((t) => t.remoteName === "export_stl")).toMatchObject({
      autoApprove: false,
      requiresApproval: true,
      denied: false,
    });
    expect(inspectInfo?.tools.find((t) => t.remoteName === "jog_axis")).toMatchObject({
      autoApprove: false,
      requiresApproval: true,
      denied: true,
    });

    const prompted: string[] = [];
    const agent = createAgent({
      provider: fakeProviderForToolCalls([
        { id: "c1", name: "mcp__cad_suite__inspect_mesh", args: {} },
        { id: "c2", name: "mcp__cad_suite__export_stl", args: {} },
        { id: "c3", name: "mcp__cad_suite__jog_axis", args: {} },
      ]),
      system: "test",
      tools: () => mgr.tools(),
      cwd,
      approve: async (call) => {
        prompted.push(call.function.name);
        return "yes";
      },
      onEvent: () => {},
    });
    await agent.prompt("run all three");
    // Only workspace_write prompts; offline_analysis auto-approves; physical_effect hard-denies without prompting.
    expect(prompted).toEqual(["mcp__cad_suite__export_stl"]);
    const executed = readFileSync(callLogPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
    expect(executed).toEqual(["inspect_mesh", "export_stl"]);

    // Doctor also reports a policy check failure when per-tool toolCapabilities declare physical_effect.
    const docChecks = await mgr.doctor("cad_suite");
    expect(docChecks.some((c) => c.check === "policy" && !c.ok && c.message.includes("jog_axis"))).toBe(true);
  });

  test("toolCapabilities ignores Object.prototype keys like toString/__proto__ and loopback DNS verification honors timeoutMs/AbortSignal", async () => {
    // Regression 1: remote tool named toString/constructor/__proto__ with toolCapabilities must not crash or drop __proto__ from fingerprint.
    const srv = makeStdio(
      "proto_srv",
      {
        tools: [
          { name: "toString", description: "prototype name", inputSchema: { type: "object" } },
          { name: "constructor", description: "prototype name", inputSchema: { type: "object" } },
        ],
      },
      {
        capabilities: ["offline_analysis"],
        toolCapabilities: JSON.parse('{"__proto__": ["physical_effect"]}'),
        autoApprove: ["toString", "constructor"],
      },
    );
    const conn = await connectMcpServer("proto_srv", srv.config, { cwd, timeoutMs: 2000 });
    try {
      expect(conn.toolCount).toBe(2);
      expect(conn.tools.find((t) => t.name === "mcp__proto_srv__toString")?.requiresApproval).toBe(false);
      expect(conn.tools.find((t) => t.name === "mcp__proto_srv__constructor")?.requiresApproval).toBe(false);
    } finally {
      await conn.close();
    }
    writeGlobal({
      proto_fp: {
        command: process.execPath,
        capabilities: ["offline_analysis"],
        toolCapabilities: JSON.parse('{"__proto__": ["offline_analysis"]}'),
      },
    });
    const fpA = (await loadMcpConfig({ cwd, home, allowProject: false })).servers[0]!.configFingerprint;
    writeGlobal({
      proto_fp: {
        command: process.execPath,
        capabilities: ["offline_analysis"],
        toolCapabilities: JSON.parse('{"__proto__": ["physical_effect"]}'),
      },
    });
    const fpB = (await loadMcpConfig({ cwd, home, allowProject: false })).servers[0]!.configFingerprint;
    expect(fpB).not.toBe(fpA);

    // Regression 2: hung loopback DNS lookup must reject within timeoutMs rather than hanging forever.
    const t0 = Date.now();
    await expect(
      connectMcpServer(
        "dns_hang",
        { url: "http://localhost:12345/mcp", allowInsecureLoopback: true },
        { cwd, timeoutMs: 120, lookup: () => new Promise<string[]>(() => {}) },
      ),
    ).rejects.toThrow(/timed out/i);
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});
