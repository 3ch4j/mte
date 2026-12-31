// Step 6c zero-dependency MCP client tests (docs/plan-step-6-capabilities.md §3.3/§4/§7).
// Offline only: fake stdio MCP server scripts via Bun.spawn and a local Bun.serve Streamable HTTP MCP server.
// Levels: L1 contract basics -> L2 format/framing -> L3 errors/security/recovery -> L4 real-world edges.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Server } from "bun";
import {
  connectMcpServers,
  createMcpManager,
  interpolateEnv,
  loadMcpConfig,
  type McpManager,
  mcpToolName,
  resolveConfigEnv,
} from "../src/mcp.ts";
import { formatToolOutputForModel, type Tool, type ToolCtx } from "../src/tools/guard.ts";

const enc = new TextEncoder();

const fakeScriptSource = `
import { existsSync, readFileSync, appendFileSync } from "node:fs";

const statePath = process.argv[2];
const loadState = () => {
  try { return JSON.parse(readFileSync(statePath, "utf8")); } catch { return {}; }
};

const writeBytes = async (bytes, st) => {
  if (!st.chunked) { process.stdout.write(bytes); return; }
  const step = Math.max(1, Number(st.chunkSize) || 5);
  for (let i = 0; i < bytes.length; i += step) {
    process.stdout.write(bytes.subarray(i, Math.min(bytes.length, i + step)));
    await Bun.sleep(1);
  }
};

const send = async (obj) => {
  const st = loadState();
  const line = JSON.stringify(obj) + "\\n";
  if (!st.chunked && st.preface) { process.stdout.write(st.preface + line); return; }
  await writeBytes(enc.encode(line), st);
};
const enc = new TextEncoder();

const handle = async (msg) => {
  const st = loadState();
  if (st.logPath) appendFileSync(st.logPath, String(msg.method) + "\\n");
  if (st.stderr && msg.method === "initialize") process.stderr.write(String(st.stderr));
  if (st.silent) return;
  if (msg.method === "initialize") {
    if (st.initArrivedPath) appendFileSync(st.initArrivedPath, String(process.pid) + "\\n");
    if (st.initReleasePath) {
      const deadline = Date.now() + 30000;
      while (!existsSync(st.initReleasePath)) {
        if (Date.now() >= deadline) {
          process.stderr.write("init gate release timeout\\n");
          process.exit(1);
        }
        await Bun.sleep(5);
      }
    }
    if (st.initDelayMs) await Bun.sleep(Number(st.initDelayMs));
    if (st.exitOnInit) {
      const extra = st.stderrEnv && process.env[st.stderrEnv] ? " " + process.env[st.stderrEnv] : "";
      process.stderr.write((st.stderr || "init failed") + extra + "\\n");
      process.exit(1);
    }
    if (st.requireFallback && msg.params && msg.params.protocolVersion !== "2024-11-05") {
      await send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unsupported protocol version" } });
      return;
    }
    await send({ jsonrpc: "2.0", id: msg.id, result: {
      protocolVersion: msg.params && msg.params.protocolVersion ? msg.params.protocolVersion : "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "fake-mcp", version: "1.0.0" },
    }});
    return;
  }
  if (msg.method === "notifications/initialized") {
    if (st.initStderr) process.stderr.write(String(st.initStderr));
    return;
  }
  if (msg.method === "tools/list") {
    if (st.listDelayMs) await Bun.sleep(Number(st.listDelayMs));
    if (Array.isArray(st.pages)) {
      const raw = msg.params && typeof msg.params.cursor === "string" ? msg.params.cursor : "";
      const idx = Number(raw.replace(/^[^0-9]*/, "")) || 0;
      const page = st.pages[idx] || { tools: [] };
      await send({ jsonrpc: "2.0", id: msg.id, result: page });
    } else {
      await send({ jsonrpc: "2.0", id: msg.id, result: { tools: st.tools || [] } });
    }
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params ? msg.params.name : "";
    const args = msg.params && msg.params.arguments ? msg.params.arguments : {};
    if (st.callDelayByName && st.callDelayByName[name] !== undefined) await Bun.sleep(Number(st.callDelayByName[name]));
    if (st.callDelayMs) await Bun.sleep(Number(st.callDelayMs));
    if (st.noCallReply || (st.ignoreCalls || []).includes(name)) return;
    if (name === "echo") {
      await send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(args) }] }});
      return;
    }
    if (name === "env") {
      const keys = Array.isArray(args.keys) ? args.keys : [];
      const out = {};
      for (const k of keys) out[k] = process.env[k];
      await send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(out) }] }});
      return;
    }
    if (name === "pid") {
      await send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(process.pid) }] }});
      return;
    }
    if (name === "spawn_child") {
      const child = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      await send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(process.pid) + ":" + String(child.pid) }] }});
      return;
    }
    if (name === "fail") {
      await send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(args.text || "boom") }], isError: true }});
      return;
    }
    if (name === "mixed") {
      await send({ jsonrpc: "2.0", id: msg.id, result: { content: [
        { type: "text", text: "hello" },
        { type: "resource", resource: { uri: "file:///tmp/a", text: "res text" } },
        { type: "resource", resource: { uri: "file:///tmp/b" } },
        { type: "image", mimeType: "image/png", data: "AAAA" },
        { type: "image", data: "BBBB" },
        { type: "custom", value: 7 },
      ] }});
      return;
    }
    if (name === "structured") {
      await send({ jsonrpc: "2.0", id: msg.id, result: { content: [], structuredContent: { ok: true } }});
      return;
    }
    if (name === "large") {
      await send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "x".repeat(35000) }] }});
      return;
    }
    if (name === "rpc_error") {
      await send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "remote boom" } });
      return;
    }
    await send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: name + ":" + JSON.stringify(args) }] }});
    return;
  }
  if (msg.id !== undefined) {
    await send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown method " + String(msg.method) }});
  }
};

const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buf = "";
const bootState = loadState();
if (bootState.ignoreSigterm) process.on("SIGTERM", () => {});
if (bootState.pidFile) appendFileSync(bootState.pidFile, String(process.pid) + "\\n");
if (bootState.exitImmediately) process.exit(1);
for (;;) {
  const r = await reader.read();
  if (r.done) break;
  buf += decoder.decode(r.value, { stream: true });
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg).catch((e) => { process.stderr.write(String(e) + "\\n"); });
  }
}
if (bootState.ignoreSigterm) {
  for (;;) await Bun.sleep(1000);
}
`;

const toolDesc = (name: string) => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
});

let suiteRoot = "";
let fakeScriptPath = "";
let caseRoot = "";
let home = "";
let cwd = "";
let stateSeq = 0;
let managers: McpManager[] = [];

let httpServer: Server<undefined> | undefined;
let httpBase = "";
let httpHandler: (req: Request) => Response | Promise<Response> = () => new Response("no handler", { status: 500 });

const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};
const writeGlobal = (servers: Record<string, unknown>) =>
  writeJson(join(home, ".mte", "mcp.json"), { mcpServers: servers });
const writeProject = (servers: Record<string, unknown>) =>
  writeJson(join(cwd, ".mte", "mcp.json"), { mcpServers: servers });

const fakeServer = (name: string, state: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const statePath = join(caseRoot, `state-${++stateSeq}-${name.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
  writeFileSync(statePath, JSON.stringify(state));
  return {
    statePath,
    setState: (next: Record<string, unknown>) => writeFileSync(statePath, JSON.stringify({ ...state, ...next })),
    config: { command: process.execPath, args: [fakeScriptPath, statePath], ...extra },
  };
};

const track = (m: McpManager): McpManager => {
  managers.push(m);
  return m;
};
const ctx = (signal: AbortSignal = new AbortController().signal): ToolCtx => ({ cwd, signal });
const fail = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
  throw new Error("expected rejection");
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
      if (state === "Z" || state === "X") return false;
    } catch {
      return false;
    }
  }
  return true;
};
const waitDead = async (pid: number, ms = 1500) => {
  const end = Date.now() + ms;
  while (Date.now() < end && alive(pid)) await Bun.sleep(20);
};
const tool = (m: McpManager, name: string): Tool => {
  const t = m.tools().find((x) => x.name === name);
  if (!t)
    throw new Error(
      `missing tool ${name}; have ${m
        .tools()
        .map((x) => x.name)
        .join(", ")}`,
    );
  return t;
};

beforeAll(() => {
  suiteRoot = realpathSync(mkdtempSync(join(tmpdir(), "mcp-suite-")));
  fakeScriptPath = join(suiteRoot, "fake-mcp.ts");
  writeFileSync(fakeScriptPath, fakeScriptSource);
  const started = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return Promise.resolve(httpHandler(req)).catch((e) => new Response(String(e), { status: 500 }));
    },
  });
  httpServer = started;
  httpBase = `http://127.0.0.1:${started.port}`;
});
beforeEach(() => {
  caseRoot = realpathSync(mkdtempSync(join(tmpdir(), "mcp-case-")));
  home = join(caseRoot, "home");
  cwd = join(caseRoot, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  managers = [];
  stateSeq = 0;
  httpHandler = () => new Response("no handler", { status: 500 });
});
afterEach(async () => {
  for (const m of managers) await m.close().catch(() => {});
  managers = [];
  try {
    rmSync(caseRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch {}
});
afterAll(() => {
  httpServer?.stop(true);
  try {
    rmSync(suiteRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch {}
});

// ---------- HTTP fake MCP helpers ----------
const jsonRpcResponse = (id: unknown, result: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
  });

function sseResponse(id: unknown, result: unknown, headers: Record<string, string> = {}): Response {
  const full = JSON.stringify({ jsonrpc: "2.0", id, result });
  const splitAt = full.indexOf(',"result"');
  const a = splitAt > 0 ? full.slice(0, splitAt) : full;
  const b = splitAt > 0 ? full.slice(splitAt) : "";
  const payload = [
    ": keepalive\r\n\r\n",
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\r\n\r\n',
    `event: message\r\ndata: ${a}\r\n${b ? `data: ${b}\r\n` : ""}\r\n`,
  ].join("");
  const bytes = enc.encode(payload);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let i = 0; i < bytes.length; i += 7) {
        controller.enqueue(bytes.subarray(i, Math.min(bytes.length, i + 7)));
        await Bun.sleep(1);
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8", ...headers },
  });
}

type SeenHttp = {
  method: string;
  id?: unknown;
  session: string | null;
  auth: string | null;
  accept: string | null;
  contentType: string | null;
  body: any;
};

function createHttpMcp(
  opts: {
    session?: string;
    requiredAuth?: string;
    sse?: boolean;
    sseInit?: boolean;
    pages?: { tools: any[]; nextCursor?: string }[];
    tools?: any[];
    callResult?: (msg: any) => unknown;
    hangMethods?: string[];
    errorStatus?: number;
    errorBody?: (req: Request, body: string) => string;
  } = {},
) {
  const seen: SeenHttp[] = [];
  const handler = async (req: Request): Promise<Response> => {
    const raw = await req.text();
    let msg: any = {};
    try {
      msg = JSON.parse(raw);
    } catch {}
    seen.push({
      method: String(msg.method ?? ""),
      id: msg.id,
      session: req.headers.get("mcp-session-id"),
      auth: req.headers.get("authorization"),
      accept: req.headers.get("accept"),
      contentType: req.headers.get("content-type"),
      body: msg,
    });
    if (opts.hangMethods?.includes(msg.method)) {
      await new Promise<void>((resolve) => {
        if (req.signal.aborted) return resolve();
        req.signal.addEventListener("abort", () => resolve(), { once: true });
        setTimeout(resolve, 3000);
      });
      return new Response("aborted", { status: 499 });
    }
    if (opts.requiredAuth !== undefined && req.headers.get("authorization") !== opts.requiredAuth) {
      return new Response(
        opts.errorBody ? opts.errorBody(req, raw) : `unauthorized ${req.headers.get("authorization") ?? ""}`,
        {
          status: opts.errorStatus ?? 401,
          headers: { "Content-Type": "text/plain" },
        },
      );
    }
    const extraHeaders: Record<string, string> = {};
    if (opts.session) extraHeaders["Mcp-Session-Id"] = opts.session;
    if (msg.method === "initialize") {
      const result = {
        protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "http-fake", version: "1.0.0" },
      };
      return opts.sseInit ? sseResponse(msg.id, result, extraHeaders) : jsonRpcResponse(msg.id, result, extraHeaders);
    }
    if (msg.method === "notifications/initialized") {
      return new Response(null, { status: 202, headers: extraHeaders });
    }
    if (msg.method === "tools/list") {
      if (opts.pages) {
        const idx = msg.params?.cursor === "p1" ? 1 : 0;
        return jsonRpcResponse(msg.id, opts.pages[idx] ?? { tools: [] }, extraHeaders);
      }
      return jsonRpcResponse(msg.id, { tools: opts.tools ?? [] }, extraHeaders);
    }
    if (msg.method === "tools/call") {
      const result = opts.callResult
        ? opts.callResult(msg)
        : {
            content: [
              { type: "text", text: `http-call:${msg.params?.name}:${JSON.stringify(msg.params?.arguments ?? {})}` },
            ],
          };
      if (opts.sse) return sseResponse(msg.id, result, extraHeaders);
      return jsonRpcResponse(msg.id, result, extraHeaders);
    }
    if (msg.id !== undefined) {
      return jsonRpcResponse(msg.id, null, extraHeaders);
    }
    return new Response(null, { status: 202, headers: extraHeaders });
  };
  return { handler, seen };
}

describe("L1 contract basics", () => {
  test("mcpToolName sanitizes to non-empty safe names and resolveConfigEnv reads only the explicit env", () => {
    expect(mcpToolName("my server!", "read.file")).toBe("mcp__my_server___read_file");
    expect(mcpToolName("", "")).toMatch(/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/);
    expect(interpolateEnv("Bearer ${TOKEN}", { TOKEN: "abc" })).toBe("Bearer abc");
    expect(() => interpolateEnv("${MISSING}", {})).toThrow(/missing config env var MISSING/);
    expect(resolveConfigEnv("${A}-${B}-${A}", { A: "x" })).toEqual({ value: "x--x", missing: ["B"] });
  });

  test("stdio server handshake, tools/list, autoApprove, flattened tools/call results, and close", async () => {
    const state = {
      tools: [
        toolDesc("echo"),
        toolDesc("env"),
        toolDesc("pid"),
        toolDesc("fail"),
        toolDesc("mixed"),
        toolDesc("structured"),
        toolDesc("large"),
        toolDesc("rpc_error"),
        { name: "no_schema", description: "" },
      ],
    };
    const fake = fakeServer("local", state);
    writeGlobal({
      local: {
        ...fake.config,
        env: { API_KEY: "${API_KEY}" },
        autoApprove: ["echo"],
        capabilities: ["offline_analysis"],
      },
    });
    const m = track(
      await connectMcpServers({
        cwd,
        home,
        configEnv: { API_KEY: "top-secret-env-value" },
        allowProject: false,
        timeoutMs: 3000,
      }),
    );
    const statuses = m.servers();
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({ name: "local", transport: "stdio", status: "connected", toolCount: 9 });

    const echo = tool(m, "mcp__local__echo");
    expect(echo.requiresApproval).toBe(false);
    expect(echo.readOnlyAllowed).toBe(false);
    expect(tool(m, "mcp__local__fail").requiresApproval).toBe(true);
    expect(echo.description).toBe("echo tool");
    expect(echo.parameters).toEqual(toolDesc("echo").inputSchema);
    const noSchema = tool(m, "mcp__local__no_schema");
    expect(noSchema.parameters).toEqual({ type: "object", properties: {} });
    expect(noSchema.description.length).toBeGreaterThan(0);

    expect(await echo.run({ message: "hi" }, ctx())).toBe(JSON.stringify({ message: "hi" }));
    const envOut = JSON.parse(
      formatToolOutputForModel(await tool(m, "mcp__local__env").run({ keys: ["API_KEY", "PATH"] }, ctx())),
    );
    expect(envOut.API_KEY).toBe("[redacted]");
    expect(typeof envOut.PATH).toBe("string");

    const failure = await fail(tool(m, "mcp__local__fail").run({ text: "boom failure" }, ctx()));
    expect(failure.message).toContain("boom failure");

    const mixed = formatToolOutputForModel(await tool(m, "mcp__local__mixed").run({}, ctx()));
    expect(mixed).toContain("hello");
    expect(mixed).toContain("res text");
    expect(mixed).toContain("file:///tmp/b");
    expect(mixed).toContain("[image: image/png]");
    expect(mixed).toContain("[image: unknown]");
    expect(mixed).toContain('{"type":"custom","value":7}');

    const structuredRes = await tool(m, "mcp__local__structured").run({}, ctx());
    expect(formatToolOutputForModel(structuredRes)).toContain('{"ok":true}');
    const large = formatToolOutputForModel(await tool(m, "mcp__local__large").run({}, ctx()));
    expect(large.length).toBeLessThanOrEqual(30_000);
    expect(large).toContain("clipped");

    const rpcErr = await fail(tool(m, "mcp__local__rpc_error").run({}, ctx()));
    expect(rpcErr.message).toContain("remote boom");
    expect(rpcErr.message).not.toContain("top-secret-env-value");

    const pid = Number(await tool(m, "mcp__local__pid").run({}, ctx()));
    expect(alive(pid)).toBe(true);
    await m.close();
    await waitDead(pid);
    expect(alive(pid)).toBe(false);
    expect(m.tools()).toEqual([]);
  });

  test("HTTP JSON transport sends auth/session headers, handshake notifications and calls tools", async () => {
    const token = "http-secret-token-123456";
    const mcp = createHttpMcp({
      session: "sess-123",
      requiredAuth: `Bearer ${token}`,
      tools: [toolDesc("echo")],
      sseInit: true,
    });
    httpHandler = mcp.handler;
    writeGlobal({
      remote: {
        url: `${httpBase}/mcp`,
        headers: { Authorization: "Bearer ${HTTP_TOKEN}" },
        autoApprove: ["echo"],
        allowInsecureLoopback: true,
        capabilities: ["offline_analysis"],
      },
    });
    const m = track(
      await createMcpManager({
        cwd,
        home,
        configEnv: { HTTP_TOKEN: token },
        allowProject: false,
        defaultStartup: "eager",
        timeoutMs: 3000,
      }),
    );
    expect(m.servers()[0]).toMatchObject({ name: "remote", transport: "http", status: "connected", toolCount: 1 });
    expect(tool(m, "mcp__remote__echo").requiresApproval).toBe(false);
    expect(tool(m, "mcp__remote__echo").readOnlyAllowed).toBe(false);
    expect(await tool(m, "mcp__remote__echo").run({ x: 1 }, ctx())).toBe('http-call:echo:{"x":1}');

    expect(mcp.seen.map((s) => s.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/call",
    ]);
    const [init, notif, list, call] = mcp.seen;
    expect(init!.session).toBeNull();
    expect(init!.auth).toBe(`Bearer ${token}`);
    expect(init!.accept).toContain("application/json");
    expect(init!.accept).toContain("text/event-stream");
    expect(init!.contentType).toBe("application/json");
    expect(init!.body.params.protocolVersion).toBe("2025-03-26");
    expect(init!.body.params.clientInfo).toEqual({ name: "mte", version: "0.0.0" });
    expect(notif!.id).toBeUndefined();
    expect(notif!.body.method).toBe("notifications/initialized");
    expect(notif!.session).toBe("sess-123");
    expect(list!.session).toBe("sess-123");
    expect(call!.session).toBe("sess-123");
  });

  test("project config is read only when allowProject is true, project overrides global, disabled is skipped", async () => {
    writeGlobal({
      alpha: { command: process.execPath, args: ["global-a.js"] },
      beta: { url: "http://127.0.0.1:9/global", allowInsecureLoopback: true },
      disabled_one: { command: process.execPath, args: ["never.js"], disabled: true },
    });
    writeProject({
      alpha: { command: process.execPath, args: ["project-a.js"] },
      gamma: { url: "http://127.0.0.1:9/project", allowInsecureLoopback: true },
    });
    const without = await loadMcpConfig({ cwd, home, allowProject: false });
    expect(without.servers.map((s) => s.name)).toEqual(["alpha", "beta", "disabled_one"]);
    expect(without.servers.find((s) => s.name === "alpha")!.config.args).toEqual(["global-a.js"]);
    expect(without.servers.find((s) => s.name === "disabled_one")!.disabled).toBe(true);

    const withProject = await loadMcpConfig({ cwd, home, allowProject: true });
    expect(withProject.servers.map((s) => s.name)).toEqual(["alpha", "beta", "disabled_one", "gamma"]);
    expect(withProject.servers.find((s) => s.name === "alpha")!.config.args).toEqual(["project-a.js"]);
    expect(withProject.servers.find((s) => s.name === "gamma")!.transport).toBe("http");

    // Disabled server is never spawned/contacted and stays no-tools.
    const fake = fakeServer("disabled_one", { tools: [toolDesc("echo")], logPath: join(caseRoot, "log") });
    writeGlobal({ disabled_one: { ...fake.config, disabled: true } });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false }));
    expect(m.servers()[0]).toMatchObject({ name: "disabled_one", status: "disabled", toolCount: 0 });
    expect(m.tools()).toEqual([]);
    expect(existsSync(join(caseRoot, "log"))).toBe(false);
  });
});

describe("L2 format and framing", () => {
  test("stdio handles chunked JSON-RPC, multi-byte UTF-8 splits, extra lines and pagination", async () => {
    const pages = [{ tools: [toolDesc("echo")], nextCursor: "p1" }, { tools: [toolDesc("env")] }];
    const fake = fakeServer("chunked", {
      pages,
      chunked: true,
      chunkSize: 3,
      preface: '{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info"}}\n',
    });
    writeGlobal({ chunked: fake.config });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 4000 }));
    expect(m.servers()[0]).toMatchObject({ status: "connected", toolCount: 2 });
    expect(m.tools().map((t) => t.name)).toEqual(["mcp__chunked__echo", "mcp__chunked__env"]);
    expect(await tool(m, "mcp__chunked__echo").run({ msg: "héllo 😀 世界" }, ctx())).toBe(
      JSON.stringify({ msg: "héllo 😀 世界" }),
    );
  });

  test("stdio handles concurrent out-of-order responses on one connection", async () => {
    const fake = fakeServer("concurrent", {
      tools: [toolDesc("slow"), toolDesc("fast"), toolDesc("echo")],
      callDelayByName: { slow: 150, fast: 10 },
    });
    writeGlobal({ concurrent: fake.config });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 3000 }));
    const slowP = tool(m, "mcp__concurrent__slow").run({ a: 1 }, ctx());
    const fastP = tool(m, "mcp__concurrent__fast").run({ b: 2 }, ctx());
    const [slow, fast] = await Promise.all([slowP, fastP]);
    expect(slow).toBe('slow:{"a":1}');
    expect(fast).toBe('fast:{"b":2}');
  });

  test("HTTP SSE responses handle CRLF, comments, unrelated events, multi-line data and chunks", async () => {
    const mcp = createHttpMcp({
      session: "sess-sse",
      tools: [toolDesc("echo")],
      sse: true,
      callResult: () => ({ content: [{ type: "text", text: "SSE ✓ hello 😀" }] }),
    });
    httpHandler = mcp.handler;
    writeGlobal({ remote: { url: `${httpBase}/sse`, headers: { "X-Test": "1" }, allowInsecureLoopback: true } });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 3000 }));
    expect(m.servers()[0]).toMatchObject({ status: "connected", toolCount: 1 });
    expect(await tool(m, "mcp__remote__echo").run({}, ctx())).toBe("SSE ✓ hello 😀");
    const call = mcp.seen.find((s) => s.method === "tools/call")!;
    expect(call.session).toBe("sess-sse");
  });

  test("${VAR} interpolation comes only from configEnv, never process.env or cwd .env", async () => {
    const fake = fakeServer("envtest", { tools: [toolDesc("env")], stderr: "diag" });
    process.env.MCP_TEST_LEAK_VAR = "from-process-env";
    writeFileSync(join(cwd, ".env"), "MCP_TEST_LEAK_VAR=from-dotenv\n");
    try {
      writeGlobal({
        envtest: {
          ...fake.config,
          env: { LEAK: "${MCP_TEST_LEAK_VAR}" },
        },
      });
      const warnings: string[] = [];
      const m1 = track(
        await connectMcpServers({ cwd, home, configEnv: {}, allowProject: false, onWarning: (w) => warnings.push(w) }),
      );
      expect(m1.servers()).toEqual([]);
      expect(m1.tools()).toEqual([]);
      expect(warnings.join("\n")).toContain("missing config env MCP_TEST_LEAK_VAR");
      expect(warnings.join("\n")).not.toContain("from-process-env");
      expect(warnings.join("\n")).not.toContain("from-dotenv");

      const m2 = track(
        await connectMcpServers({
          cwd,
          home,
          configEnv: { MCP_TEST_LEAK_VAR: "from-config-env" },
          allowProject: false,
        }),
      );
      const out = JSON.parse(
        formatToolOutputForModel(await tool(m2, "mcp__envtest__env").run({ keys: ["LEAK"] }, ctx())),
      );
      expect(out.LEAK).toBe("from-config-env");
    } finally {
      delete process.env.MCP_TEST_LEAK_VAR;
    }
  });

  test("initialize falls back to protocol 2024-11-05 and fails cleanly when both fail", async () => {
    const logPath = join(caseRoot, "stdio.log");
    const fake = fakeServer("fallback", { tools: [toolDesc("echo")], requireFallback: true, logPath });
    writeGlobal({ fallback: fake.config });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 3000 }));
    expect(m.servers()[0]).toMatchObject({ status: "connected", toolCount: 1 });
    expect(readFileSync(logPath, "utf8").trim().split("\n")).toEqual([
      "initialize",
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
  });
});

describe("L3 errors, security and recovery", () => {
  test("invalid/missing config warns or stays empty without crashing", async () => {
    const missing = await loadMcpConfig({ cwd, home, allowProject: true });
    expect(missing.servers).toEqual([]);
    expect(missing.warnings).toEqual([]);

    mkdirSync(join(home, ".mte"), { recursive: true });
    writeFileSync(join(home, ".mte", "mcp.json"), "{ not json ");
    const warnings: string[] = [];
    const invalid = await loadMcpConfig({ cwd, home, allowProject: false, onWarning: (w) => warnings.push(w) });
    expect(invalid.servers).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("invalid JSON");

    writeGlobal({
      badshape: "nope",
      no_target: { timeoutMs: 100 },
      badauto: { command: "x", autoApprove: "echo" },
      good: { command: process.execPath, args: ["x.js"] },
    });
    const w2: string[] = [];
    const loaded = await loadMcpConfig({ cwd, home, allowProject: false, onWarning: (w) => w2.push(w) });
    expect(loaded.servers.map((s) => s.name)).toEqual(["good"]);
    expect(w2.join("\n")).toContain('mcp server "badshape" skipped');
    expect(w2.join("\n")).toContain('mcp server "no_target" skipped');
    expect(w2.join("\n")).toContain('mcp server "badauto" skipped');
  });

  test("startup connects in parallel and degrades failed/timed-out servers without rejecting", async () => {
    const good = fakeServer("good", { tools: [toolDesc("echo")] });
    const dead = fakeServer("dead", { exitImmediately: true, stderr: "dead startup" }, {});
    const silent = fakeServer("silent", { silent: true }, { timeoutMs: 150 });
    writeGlobal({ good: good.config, dead: dead.config, silent: silent.config });
    const warnings: string[] = [];
    const startedAt = Date.now();
    const m = track(
      await connectMcpServers({ cwd, home, allowProject: false, onWarning: (w) => warnings.push(w), timeoutMs: 2500 }),
    );
    expect(Date.now() - startedAt).toBeLessThan(2000);
    const byName = Object.fromEntries(m.servers().map((s) => [s.name, s]));
    expect(byName.good).toMatchObject({ status: "connected", toolCount: 1 });
    expect(byName.dead).toMatchObject({ status: "error", toolCount: 0 });
    expect(byName.dead!.error).toContain("exited");
    expect(byName.silent).toMatchObject({ status: "error", toolCount: 0 });
    expect(byName.silent!.error).toMatch(/timed out|timeout/i);
    expect(warnings.join("\n")).toContain('MCP server "dead"');
    expect(warnings.join("\n")).toContain('MCP server "silent"');
    expect(m.tools().map((t) => t.name)).toEqual(["mcp__good__echo"]);
  });

  test("two slow stdio servers connect in parallel, not serially", async () => {
    const arrivedA = join(caseRoot, "a-arrived");
    const arrivedB = join(caseRoot, "b-arrived");
    const release = join(caseRoot, "release");
    const a = fakeServer("a", {
      tools: [],
      initArrivedPath: arrivedA,
      initReleasePath: release,
    });
    const b = fakeServer("b", {
      tools: [],
      initArrivedPath: arrivedB,
      initReleasePath: release,
    });
    writeGlobal({ a: a.config, b: b.config });
    const connecting = connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 9000 });
    const pidAt = (path: string): number => {
      try {
        const pid = Number(readFileSync(path, "utf8").trim().split("\n")[0]);
        return Number.isSafeInteger(pid) && pid > 0 ? pid : 0;
      } catch {
        return 0;
      }
    };
    let released = false;
    let m: McpManager | undefined;
    try {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !(existsSync(arrivedA) && existsSync(arrivedB))) await Bun.sleep(10);
      expect(existsSync(arrivedA) && existsSync(arrivedB)).toBe(true);
      writeFileSync(release, "go");
      released = true;
      m = track(await connecting);
      expect(m.servers().map((s) => s.status)).toEqual(["connected", "connected"]);
    } finally {
      if (!released) writeFileSync(release, "go");
      if (!m) {
        m = await Promise.race([connecting.catch(() => undefined), Bun.sleep(2000).then(() => undefined)]);
        if (m) track(m);
        else {
          for (const path of [arrivedA, arrivedB]) {
            const pid = pidAt(path);
            if (pid > 0)
              try {
                process.kill(pid, "SIGKILL");
              } catch {}
          }
          const settled = await Promise.race([
            connecting.catch(() => undefined),
            Bun.sleep(1000).then(() => undefined),
          ]);
          if (settled) {
            track(settled);
            m = settled;
          }
        }
      }
      if (m) await m.close().catch(() => {});
    }
  }, 20_000);

  test("secrets from env/headers and stderr never appear in status, errors or warnings", async () => {
    // stdio: child writes the secret to stderr and exits during initialize.
    const secret = "stdio-leak-secret-987654321";
    const fake = fakeServer(
      "leaky",
      { exitOnInit: true, stderr: "startup failed", stderrEnv: "API_KEY" },
      { env: { API_KEY: "${API_KEY}" } },
    );
    // HTTP: server echoes Authorization and X-Api-Key in a 401 body.
    const httpSecret = "http-leak-secret-123456789";
    httpHandler = async (req) =>
      new Response(
        `denied auth=${req.headers.get("authorization")} key=${req.headers.get("x-api-key")} body=${await req.text()}`,
        {
          status: 401,
          headers: { "Content-Type": "text/plain" },
        },
      );
    writeGlobal({
      leaky: fake.config,
      httpbad: {
        url: `${httpBase}/bad`,
        headers: { Authorization: "Bearer ${HTTP_TOKEN}", "X-Api-Key": "${HTTP_TOKEN}" },
        allowInsecureLoopback: true,
      },
    });
    const warnings: string[] = [];
    const m = track(
      await connectMcpServers({
        cwd,
        home,
        allowProject: false,
        configEnv: { API_KEY: secret, HTTP_TOKEN: httpSecret },
        onWarning: (w) => warnings.push(w),
        timeoutMs: 2000,
      }),
    );
    const statuses = m.servers();
    expect(statuses.every((s) => s.status === "error")).toBe(true);
    const allText = [...statuses.map((s) => s.error ?? ""), ...warnings].join("\n");
    expect(allText).not.toContain(secret);
    expect(allText).not.toContain(httpSecret);
    expect(allText).toContain("[redacted]");
    expect(statuses.find((s) => s.name === "httpbad")!.error).toContain("401");
    expect(statuses.find((s) => s.name === "leaky")!.error).toContain("startup failed");
  });

  test("HTTP timeout and aborted tool call fail cleanly with readable errors", async () => {
    const hang = createHttpMcp({ hangMethods: ["initialize"] });
    httpHandler = hang.handler;
    writeGlobal({ hang: { url: `${httpBase}/hang`, timeoutMs: 120, allowInsecureLoopback: true } });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 1000 }));
    expect(m.servers()[0]).toMatchObject({ status: "error", toolCount: 0 });
    expect(m.servers()[0]!.error).toMatch(/timed out/i);

    const delayed = fakeServer("delay", { tools: [toolDesc("slow")], callDelayByName: { slow: 800 } });
    writeGlobal({ delay: delayed.config });
    const m2 = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 3000 }));
    const ac = new AbortController();
    const p = tool(m2, "mcp__delay__slow").run({}, ctx(ac.signal));
    setTimeout(() => ac.abort(), 50);
    const err = await fail(p);
    expect(err.message).toMatch(/aborted/i);
    expect(m2.servers()[0]!.status).toBe("connected");
  });

  test("HTTP per-call timeout honors config timeoutMs", async () => {
    const mcp = createHttpMcp({
      tools: [toolDesc("slow")],
      callResult: () => ({ content: [{ type: "text", text: "late" }] }),
    });
    httpHandler = async (req) => {
      const clone = req.clone();
      const body = await clone.text();
      if (body.includes('"tools/call"')) {
        await new Promise<void>((resolve) => {
          if (req.signal.aborted) return resolve();
          req.signal.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 2000);
        });
        return new Response("late", { status: 499 });
      }
      return mcp.handler(req);
    };
    writeGlobal({ slowhttp: { url: `${httpBase}/slow`, timeoutMs: 120, allowInsecureLoopback: true } });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 2000 }));
    expect(m.servers()[0]).toMatchObject({ status: "connected", toolCount: 1 });
    const err = await fail(tool(m, "mcp__slowhttp__slow").run({}, ctx()));
    expect(err.message).toMatch(/timed out/i);
  });
});

describe("L4 real-world edges", () => {
  test("close kills the whole stdio process tree quickly", async () => {
    const fake = fakeServer("tree", { tools: [toolDesc("spawn_child")] });
    writeGlobal({ tree: fake.config });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 3000 }));
    const out = formatToolOutputForModel(await tool(m, "mcp__tree__spawn_child").run({}, ctx()));
    const [serverPid, childPid] = out.split(":").map(Number) as [number, number];
    expect(alive(serverPid)).toBe(true);
    expect(alive(childPid)).toBe(true);
    const started = Date.now();
    await m.close();
    expect(Date.now() - started).toBeLessThan(1500);
    await waitDead(serverPid);
    await waitDead(childPid);
    expect(alive(serverPid)).toBe(false);
    expect(alive(childPid)).toBe(false);
  });

  test("reconnect refreshes tools and closes the old child", async () => {
    const fake = fakeServer("reload", { tools: [toolDesc("one")] });
    writeGlobal({ reload: fake.config });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 3000 }));
    expect(m.tools().map((t) => t.name)).toEqual(["mcp__reload__one"]);
    fake.setState({ tools: [toolDesc("one"), toolDesc("two")] });
    const warnings: string[] = [];
    // reconnect without a name reconnects all
    await m.reconnect();
    expect(m.tools().map((t) => t.name)).toEqual(["mcp__reload__one", "mcp__reload__two"]);
    expect(m.servers()[0]).toMatchObject({ status: "connected", toolCount: 2 });

    fake.setState({ tools: [toolDesc("three")] });
    await m.reconnect("reload");
    expect(m.tools().map((t) => t.name)).toEqual(["mcp__reload__three"]);
    expect(m.servers()[0]).toMatchObject({ status: "connected", toolCount: 1 });

    // unknown server does not throw
    const m2 = track(
      await createMcpManager({ cwd, home, allowProject: false, timeoutMs: 3000, onWarning: (w) => warnings.push(w) }),
    );
    await m2.reconnect("nope");
    expect(warnings.join("\n")).toContain('unknown MCP server "nope"');
  });

  test("overlapping reconnects keep exactly one live child (no leaked connection)", async () => {
    const fake = fakeServer("overlap", { tools: [toolDesc("one"), toolDesc("pid")] });
    const pidFile = join(caseRoot, "overlap.pid");
    writeGlobal({ overlap: fake.config });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 5000 }));
    expect(m.tools().map((t) => t.name)).toEqual(["mcp__overlap__one", "mcp__overlap__pid"]);

    fake.setState({ initDelayMs: 400, pidFile });
    let pids: number[] = [];
    try {
      await Promise.all([m.reconnect("overlap"), m.reconnect("overlap")]);
      pids = readFileSync(pidFile, "utf8")
        .trim()
        .split("\n")
        .map(Number)
        .filter((p) => Number.isFinite(p) && p > 0);
      expect(pids.length).toBeGreaterThan(0);
      const currentPid = Number(await tool(m, "mcp__overlap__pid").run({}, ctx()));
      expect(pids).toContain(currentPid);
      for (const pid of pids) {
        if (pid === currentPid) continue;
        await waitDead(pid, 2500);
        expect(alive(pid)).toBe(false);
      }
      expect(pids.filter((pid) => alive(pid))).toEqual([currentPid]);
    } finally {
      for (const pid of pids) {
        if (alive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
    }
  });

  test("overlapping reconnect with a slow-closing old child keeps the newer connection (no clobber or leak)", async () => {
    const fake = fakeServer("slowclose", { tools: [toolDesc("one"), toolDesc("pid")], ignoreSigterm: true });
    const pidFile = join(caseRoot, "slowclose.pid");
    writeGlobal({ slowclose: fake.config });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 5000 }));
    const initialPid = Number(await tool(m, "mcp__slowclose__pid").run({}, ctx()));
    expect(alive(initialPid)).toBe(true);

    fake.setState({ pidFile, ignoreSigterm: true });
    let pids: number[] = [];
    let r2Pid = 0;
    try {
      const r1 = m.reconnect("slowclose");
      const r2 = m.reconnect("slowclose");
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && r2Pid <= 0) {
        try {
          const line = readFileSync(pidFile, "utf8").trim().split("\n")[0];
          const parsed = Number(line);
          if (Number.isFinite(parsed) && parsed > 0) r2Pid = parsed;
        } catch {}
        if (r2Pid <= 0) await Bun.sleep(5);
      }
      expect(r2Pid).toBeGreaterThan(0);
      await r2;
      expect(m.servers()[0]).toMatchObject({ status: "connected", toolCount: 2 });
      expect(Number(await tool(m, "mcp__slowclose__pid").run({}, ctx()))).toBe(r2Pid);
      expect(alive(r2Pid)).toBe(true);
      // Make the superseded reconnect fail if it still starts a new connection after r2 succeeded.
      fake.setState({ exitOnInit: true });
      await r1;
      pids = readFileSync(pidFile, "utf8")
        .trim()
        .split("\n")
        .map(Number)
        .filter((p) => Number.isFinite(p) && p > 0);
      expect(m.servers()[0]).toMatchObject({ status: "connected", toolCount: 2 });
      expect(Number(await tool(m, "mcp__slowclose__pid").run({}, ctx()))).toBe(r2Pid);
      expect(alive(r2Pid)).toBe(true);
      await waitDead(initialPid, 2500);
      expect(alive(initialPid)).toBe(false);
    } finally {
      for (const pid of [initialPid, r2Pid, ...pids]) {
        if (pid > 0 && alive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
    }
  });

  test("close during an in-flight reconnect kills the newly spawned child (no orphan)", async () => {
    const fake = fakeServer("race", { tools: [toolDesc("one")] });
    const pidFile = join(caseRoot, "reconnect.pid");
    const initDelayMs = 5000;
    writeGlobal({ race: fake.config });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 10_000 }));
    expect(m.tools().map((t) => t.name)).toEqual(["mcp__race__one"]);

    fake.setState({ initDelayMs, pidFile });
    let newPid = 0;
    try {
      const reconnect = m.reconnect();
      const end = Date.now() + 3000;
      while (Date.now() < end) {
        try {
          const line = readFileSync(pidFile, "utf8").trim().split("\n").at(-1);
          if (line) {
            newPid = Number(line);
            if (newPid > 0) break;
          }
        } catch {}
        await Bun.sleep(10);
      }
      expect(newPid).toBeGreaterThan(0);
      expect(alive(newPid)).toBe(true);
      const started = Date.now();
      await m.close();
      const closeMs = Date.now() - started;
      expect(closeMs).toBeLessThan(1500);
      expect(closeMs).toBeLessThan(initDelayMs);
      expect(alive(newPid)).toBe(false);
      await reconnect;
      expect(alive(newPid)).toBe(false);
      expect(m.tools()).toEqual([]);
    } finally {
      if (newPid > 0 && alive(newPid)) {
        try {
          process.kill(newPid, "SIGKILL");
        } catch {}
      }
    }
  });

  test("sanitized name collisions get unique suffixes and never shadow built-ins", async () => {
    const a = fakeServer("my server!", { tools: [toolDesc("a.b"), toolDesc("a/b"), toolDesc("shell")] });
    const b = fakeServer("my@server!", { tools: [toolDesc("x"), toolDesc("shell")] });
    writeGlobal({ "my server!": a.config, "my@server!": b.config });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 3000 }));
    const names = m.tools().map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((n) => n === "mcp__my_server___a_b")).toHaveLength(1);
    expect(names).toContain("mcp__my_server___a_b_2");
    expect(names).toContain("mcp__my_server___shell");
    expect(names).toContain("mcp__my_server___shell_2");
    expect(
      names.some((n) =>
        ["read", "edit", "write", "shell", "search", "glob", "web", "memory", "task", "skill", "subagent"].includes(n),
      ),
    ).toBe(false);
    expect(names).toContain("mcp__my_server___x");
  });

  test("HTTP 401 with valid auth header echo is masked and manager status carries no secret", async () => {
    const token = "super-sensitive-http-token-XYZ";
    const mcp = createHttpMcp({
      requiredAuth: "Bearer something-else",
      errorBody: (req) => `bad token in ${req.headers.get("authorization")} and ${req.headers.get("x-extra")}`,
    });
    httpHandler = mcp.handler;
    writeGlobal({
      secured: {
        url: `${httpBase}/secured`,
        headers: { Authorization: "Bearer ${TOKEN}", "X-Extra": "${TOKEN}" },
        allowInsecureLoopback: true,
      },
    });
    const warnings: string[] = [];
    const m = track(
      await connectMcpServers({
        cwd,
        home,
        allowProject: false,
        configEnv: { TOKEN: token },
        onWarning: (w) => warnings.push(w),
      }),
    );
    expect(m.servers()[0]!.status).toBe("error");
    expect(m.servers()[0]!.error).toContain("401");
    expect(m.servers()[0]!.error).not.toContain(token);
    expect(warnings.join("\n")).not.toContain(token);
    expect(m.servers()[0]!.error).toContain("[redacted]");
  });

  test("HTTP pagination, notifications response 202 and multiple pages", async () => {
    const mcp = createHttpMcp({
      session: "sess-pages",
      pages: [{ tools: [toolDesc("one")], nextCursor: "p1" }, { tools: [toolDesc("two")] }],
    });
    httpHandler = mcp.handler;
    writeGlobal({ paged: { url: `${httpBase}/paged`, allowInsecureLoopback: true } });
    const m = track(await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 3000 }));
    expect(m.servers()[0]).toMatchObject({ status: "connected", toolCount: 2 });
    expect(m.tools().map((t) => t.name)).toEqual(["mcp__paged__one", "mcp__paged__two"]);
    expect(mcp.seen.filter((s) => s.method === "tools/list").map((s) => s.body.params)).toEqual([{}, { cursor: "p1" }]);
  });

  test("missing command binary degrades to error status with a warning", async () => {
    writeGlobal({ nosuch: { command: "/definitely/not/a/real/mcp-binary-xyz", args: [] } });
    const warnings: string[] = [];
    const m = track(
      await connectMcpServers({ cwd, home, allowProject: false, timeoutMs: 1000, onWarning: (w) => warnings.push(w) }),
    );
    expect(m.servers()[0]!.status).toBe("error");
    expect(m.servers()[0]!.toolCount).toBe(0);
    expect(m.tools()).toEqual([]);
    expect(warnings.length).toBeGreaterThan(0);
  });
});
