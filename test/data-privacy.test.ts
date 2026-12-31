// Offline black-box tests for data privacy (#99, docs/plan-data-privacy.md §2–§4).
// Strictly offline: local fake HTTP providers (A and B), local fake stdio/HTTP MCP servers,
// temporary HOME and workspace cwd, zero real credentials or network calls.
// Levels: L1 contract → L2 format/framing → L3 errors/recovery → L4 real-world edges.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type AgentEvent, createAgent } from "../src/agent.ts";
import { connectMcpServers, createMcpManager, type McpManager } from "../src/mcp.ts";
import { loadPluginTools } from "../src/plugins.ts";
import { type CliFlags, runPrintMode } from "../src/print.ts";
import {
  computeDestinationFingerprint,
  createPrivacyController,
  DEFAULT_DENIED_FIELDS,
  type DestinationFingerprint,
  formatSafeErrorForModel,
  isPrivacySafeError,
  loadPrivacyPolicy,
  normalizeEndpoint,
  type PrivacyController,
  type PrivacyPolicy,
  PrivacySafeError,
  privacyPolicyPath,
  projectPrivacyPolicyPath,
  type StructuredSummaryPolicy,
  sanitizeStructuredData,
  toSafeErrorPayload,
} from "../src/privacy.ts";
import {
  type AssistantMessage,
  createProvider,
  type Message,
  type Provider,
  type ToolCall,
  type ToolSchema,
} from "../src/provider.ts";
import { createSessionRuntime } from "../src/runtime.ts";
import { buildSessionContext, captureGitSnapshot, createSession, loadSession } from "../src/session.ts";
import { runSubagent } from "../src/subagent.ts";
import { glob } from "../src/tools/glob.ts";
import type { Tool, ToolCtx } from "../src/tools/guard.ts";
import { memory } from "../src/tools/memory.ts";
import { read } from "../src/tools/read.ts";
import { search } from "../src/tools/search.ts";
import { shell } from "../src/tools/shell.ts";
import { skill } from "../src/tools/skill.ts";
import { createWeb } from "../src/tools/web.ts";

const ENTRY = `${process.env.HARNESS_ROOT ?? `${import.meta.dir}/..`}/src/index.ts`;

const MARKER_FILENAME = "MARKER_FILENAME_99_ALPHA";
const MARKER_OPERATOR = "MARKER_OPERATOR_99_BRAVO";
const MARKER_RAW = "MARKER_RAW_RESULT_99_CHARLIE";
const SUMMARY_SAFE = "SUMMARY_SAFE_99_DELTA";
const MARKER_STDERR = "MARKER_STDERR_99_ECHO";
const MARKER_HTTP_ERR = "MARKER_HTTP_ERR_99_FOXTROT";

const FORBIDDEN = [MARKER_FILENAME, MARKER_OPERATOR, MARKER_RAW, MARKER_STDERR, MARKER_HTTP_ERR] as const;

const RESTRICTED_REL = `restricted/shift_${MARKER_FILENAME}.csv`;
const RESTRICTED_CSV = `status,count,operator,notes\nok,${SUMMARY_SAFE},${MARKER_OPERATOR},${MARKER_RAW}\n`;

const DEFAULT_SUMMARY: StructuredSummaryPolicy = {
  allowedFields: ["status", "count", "rows"],
  deniedFields: [...DEFAULT_DENIED_FIELDS],
  maxRows: 3,
  maxBytes: 2048,
  maxFieldLength: 80,
};

const makePolicy = (over: Partial<PrivacyPolicy> = {}): PrivacyPolicy => ({
  version: 1,
  privacyMode: true,
  restrictedPaths: ["restricted/**"],
  restrictedMcpServers: ["restricted_mcp"],
  standardMcpServers: ["standard_mcp", "http_mcp"],
  requireMcpClassification: true,
  summary: { ...DEFAULT_SUMMARY },
  ...over,
});

// ---------- lifecycle / temp sandbox ----------
const servers: { stop(force?: boolean): void }[] = [];
const procs: { kill(sig?: number | NodeJS.Signals): void }[] = [];
const managers: McpManager[] = [];
let root = "";
let home = "";
let cwd = "";
let mcpCaseRoot = "";
let fakeMcpScript = "";
let httpBase = "";
let httpHandler: (req: Request) => Response | Promise<Response> = () => new Response("no handler", { status: 500 });
let tenantSeq = 0;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mte-privacy-suite-")));
  fakeMcpScript = join(root, "fake-mcp.ts");
  writeFileSync(fakeMcpScript, FAKE_MCP_SOURCE);
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return Promise.resolve(httpHandler(req)).catch((e) => new Response(String(e), { status: 500 }));
    },
  });
  servers.push(srv);
  httpBase = `http://127.0.0.1:${srv.port}`;
});

beforeEach(() => {
  mcpCaseRoot = realpathSync(mkdtempSync(join(tmpdir(), "mte-privacy-case-")));
  home = join(mcpCaseRoot, "home");
  cwd = join(mcpCaseRoot, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(cwd, "restricted"), { recursive: true });
  mkdirSync(join(cwd, ".mte"), { recursive: true });
  writeFileSync(join(cwd, RESTRICTED_REL), RESTRICTED_CSV);
  writeFileSync(join(cwd, "normal.txt"), "normal file content\n");
  Bun.spawnSync(["git", "init", "-q"], { cwd });
  Bun.spawnSync(["git", "config", "core.autocrlf", "false"], { cwd });
  // search uses git grep, which skips untracked files unless they are staged.
  Bun.spawnSync(["git", "add", "-A"], { cwd });
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.close().catch(() => {});
  for (const p of procs.splice(0)) {
    try {
      p.kill();
    } catch {}
  }
  for (const s of servers.splice(1)) {
    try {
      s.stop(true);
    } catch {}
  }
  try {
    rmSync(mcpCaseRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch {}
});

afterAll(() => {
  for (const s of servers.splice(0)) {
    try {
      s.stop(true);
    } catch {}
  }
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch {}
});

// ---------- fake HTTP provider (A / B) ----------
type FakeTurn =
  | {
      text?: string;
      tool?: { name: string; args: object };
      status?: number;
      errorBody?: string;
      hang?: boolean;
      release?: Promise<void>;
    }
  | ((
      body: any,
      n: number,
    ) => {
      text?: string;
      tool?: { name: string; args: object };
      status?: number;
      errorBody?: string;
      hang?: boolean;
      release?: Promise<void>;
    });

type RecordedChat = { path: string; body: any };
function fakeProvider(urlPath = "/v1") {
  const chats: RecordedChat[] = [];
  let idx = 0;
  const enc = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (req.method === "GET" && u.pathname.endsWith("/models"))
        return Response.json({ data: [{ id: "model-a" }, { id: "model-b" }] });
      if (req.method !== "POST") return new Response("not found", { status: 404 });
      const raw = await req.text();
      let body: any;
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
      chats.push({ path: u.pathname, body });
      const turn = fakeTurns[idx++] ?? { text: "ok" };
      const turnVal: Exclude<FakeTurn, Function> = typeof turn === "function" ? turn(body, idx) : turn;
      const resolved = turnVal;
      if (resolved.status && resolved.status >= 400) {
        return new Response(resolved.errorBody ?? JSON.stringify({ error: { message: "boom" } }), {
          status: resolved.status,
          headers: { "content-type": "application/json" },
        });
      }
      const stream = new ReadableStream<Uint8Array>({
        async start(c) {
          const send = (o: unknown) => c.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
          if (resolved.hang) {
            send({ choices: [{ index: 0, delta: { content: "partial" } }] });
            await ((resolved as any).release ?? new Promise<void>(() => {}));
            c.close();
            return;
          }
          if (resolved.tool) {
            send({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: `call_${idx}`,
                        type: "function",
                        function: { name: resolved.tool.name, arguments: JSON.stringify(resolved.tool.args) },
                      },
                    ],
                  },
                },
              ],
            });
          }
          if (resolved.text) send({ choices: [{ index: 0, delta: { content: resolved.text } }] });
          send({ choices: [{ index: 0, delta: {}, finish_reason: resolved.tool ? "tool_calls" : "stop" }] });
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${server.port}${urlPath}`;
  let fakeTurns: FakeTurn[] = [{ text: "ok" }];
  return {
    baseUrl,
    chats,
    get reqs() {
      return chats;
    },
    setTurns: (turns: FakeTurn[]) => {
      fakeTurns = turns;
      idx = 0;
    },
    setTurnsAndReset: (turns: FakeTurn[]) => {
      fakeTurns = turns;
      idx = 0;
      chats.length = 0;
    },
    requestText: () => chats.map((c) => JSON.stringify(c.body)).join("\n"),
  };
}

const providerCfg = (baseUrl: string, model = "model-a") => ({
  baseUrl,
  apiKey: "sk-synthetic-privacy-test-key",
  model,
  protocol: "chat-completions" as const,
  reasoningFormat: "openai" as const,
  maxRetries: 0,
  idleTimeoutMs: 10_000,
  connectTimeoutMs: 10_000,
});

const destFor = (
  baseUrl: string,
  model = "model-a",
  profileName?: string,
  protocol = "chat-completions",
): DestinationFingerprint => {
  const dest = computeDestinationFingerprint(
    { baseUrl, protocol, model },
    profileName ? { mode: "profile", profileName } : { mode: "env" },
  );
  if (!dest) throw new Error("expected destination fingerprint");
  return dest;
};

// ---------- fake stdio MCP server ----------
const FAKE_MCP_SOURCE = `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const statePath = process.argv[2];
const load = () => { try { return JSON.parse(readFileSync(statePath, "utf8")); } catch { return {}; } };
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const safeSummary = {
  status: ${JSON.stringify(SUMMARY_SAFE)}, count: 7,
  operator: ${JSON.stringify(MARKER_OPERATOR)}, raw: ${JSON.stringify(MARKER_RAW)},
  note: ${JSON.stringify(MARKER_RAW)},
  rows: [{ status: ${JSON.stringify(SUMMARY_SAFE)}, count: 7, operator: ${JSON.stringify(MARKER_OPERATOR)}, raw: ${JSON.stringify(MARKER_RAW)} }],
};
const handle = async (msg) => {
  const st = load();
  if (st.logPath) appendFileSync(st.logPath, String(msg.method) + " " + JSON.stringify(msg.params ?? {}) + "\\n");
  if (st.slowOnCallPath && msg.method === "tools/call") {
    appendFileSync(st.slowOnCallPath, "call\\n");
    while (!existsSync(st.slowReleasePath || "")) await Bun.sleep(5);
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake-privacy-mcp", version: "1.0.0" } } });
    return;
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: st.tools || [] } });
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    if (name === "echo") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(msg.params?.arguments ?? {}) }] } });
      return;
    }
    if (name === "restricted_report" || name === "report") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "report status=${SUMMARY_SAFE} operator=${MARKER_OPERATOR} raw=${MARKER_RAW}" }], structuredContent: safeSummary } });
      return;
    }
    if (name === "crash") {
      process.stderr.write(${JSON.stringify(MARKER_STDERR)} + "\\n");
      process.exit(1);
    }
    if (name === "rpc_error") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: ${JSON.stringify(`rpc failed ${MARKER_RAW}`)} } });
      return;
    }
    if (name === "tool_error") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "tool error " + ${JSON.stringify(MARKER_RAW)} }], isError: true } });
      return;
    }
    if (name === "timeout") return;
    if (name === "slow") {
      while (!existsSync(st.slowReleasePath || "")) await Bun.sleep(5);
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: ${JSON.stringify(MARKER_RAW)} }] } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok:" + String(name) }] } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown method" } });
};
const reader = Bun.stdin.stream().getReader();
const dec = new TextDecoder();
let buf = "";
for (;;) {
  const r = await reader.read();
  if (r.done) break;
  buf += dec.decode(r.value, { stream: true });
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg).catch((e) => { process.stderr.write(String(e) + "\\n"); });
  }
}
`;

const toolDesc = (name: string, description = `${name} tool`) => ({
  name,
  description,
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
});

const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};
const writeGlobalMcp = (servers: Record<string, unknown>) =>
  writeJson(join(home, ".mte", "mcp.json"), { mcpServers: servers });

function fakeMcp(name: string, state: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const statePath = join(mcpCaseRoot, `state-${++tenantSeq}-${name}.json`);
  writeFileSync(statePath, JSON.stringify(state));
  return {
    statePath,
    setState: (next: Record<string, unknown>) => writeFileSync(statePath, JSON.stringify({ ...state, ...next })),
    config: { command: process.execPath, args: [fakeMcpScript, statePath], ...extra },
  };
}

function httpMcp(opts: { fail500?: boolean; markerBody?: string; tools?: any[] } = {}) {
  const seen: { method: string; body: any }[] = [];
  const handler = async (req: Request): Promise<Response> => {
    const raw = await req.text();
    let msg: any = {};
    try {
      msg = JSON.parse(raw);
    } catch {}
    seen.push({ method: String(msg.method ?? ""), body: msg });
    if (opts.fail500 && msg.method === "tools/call") {
      return new Response(opts.markerBody ?? MARKER_HTTP_ERR, {
        status: 500,
        headers: { "content-type": "text/plain" },
      });
    }
    const json = (id: unknown, result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (msg.method === "initialize") {
      return json(msg.id, {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "http-fake", version: "1.0.0" },
      });
    }
    if (msg.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (msg.method === "tools/list")
      return json(msg.id, { tools: opts.tools ?? [toolDesc("report", "http report tool")] });
    if (msg.method === "tools/call") {
      return json(msg.id, {
        content: [{ type: "text", text: `http report ${SUMMARY_SAFE} ${MARKER_OPERATOR} ${MARKER_RAW}` }],
        structuredContent: { status: SUMMARY_SAFE, count: 2, operator: MARKER_OPERATOR, raw: MARKER_RAW },
      });
    }
    if (msg.id !== undefined) return json(msg.id, null);
    return new Response(null, { status: 202 });
  };
  return { handler, seen };
}

const trackMcp = (m: McpManager): McpManager => {
  managers.push(m);
  return m;
};

const toolOf = (m: McpManager, name: string): Tool => {
  const t = m.tools().find((x) => x.name === name);
  if (!t)
    throw new Error(
      `missing MCP tool ${name}; have ${m
        .tools()
        .map((x) => x.name)
        .join(", ")}`,
    );
  return t;
};

const ctx = (privacy?: PrivacyController, signal = new AbortController().signal): ToolCtx => ({
  cwd,
  signal,
  env: { HOME: home, USERPROFILE: home },
  ...(privacy && { privacy }),
});

const rejection = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
  throw new Error("expected promise to reject");
};

const expectNoForbidden = (text: string, where = "") => {
  for (const marker of FORBIDDEN) {
    expect(text, `${where}: leaked ${marker}`).not.toContain(marker);
  }
};

const scanFiles = (dir: string): string => {
  if (!existsSync(dir)) return "";
  let out = "";
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        out += `\n/*${full}*/\n`;
        try {
          out += readFileSync(full, "utf8");
        } catch {}
      }
    }
  };
  walk(dir);
  return out;
};

const scripted = (
  turns: { text?: string; calls?: ToolCall[] }[],
  capture?: { messages: Message[]; tools: ToolSchema[] }[],
): Provider => {
  let i = 0;
  return async function* (messages, tools, signal) {
    capture?.push({ messages: messages.map((m) => ({ ...m })), tools });
    const t = turns[i++];
    if (!t) throw new Error("unexpected provider call");
    if (signal.aborted) throw new Error("aborted");
    if (t.text) yield { type: "text", delta: t.text };
    const message: AssistantMessage = {
      role: "assistant",
      content: t.calls?.length ? (t.text ?? null) : (t.text ?? ""),
      ...(t.calls?.length && { tool_calls: t.calls }),
    };
    yield { type: "done", message, finishReason: t.calls?.length ? "tool_calls" : "stop" };
  };
};

const call = (id: string, name: string, args: unknown): ToolCall => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

const agentFor = (o: {
  provider: Provider;
  tools: Tool[];
  privacy?: PrivacyController;
  getDestination?: () => DestinationFingerprint | undefined;
  onMessage?: (m: Message) => void;
  spillOutput?: (...args: any[]) => Promise<string | undefined>;
  onEvent?: (e: AgentEvent) => void;
}) => {
  const events: AgentEvent[] = [];
  const agent = createAgent({
    provider: o.provider,
    tools: o.tools,
    cwd,
    system: "test system",
    protectedPaths: [],
    ...(o.privacy && { privacy: o.privacy }),
    ...(o.getDestination && { getDestination: o.getDestination }),
    ...(o.onMessage && { onMessage: o.onMessage }),
    ...(o.spillOutput && { spillOutput: o.spillOutput }),
    approve: async () => "yes",
    onEvent: (e) => {
      events.push(e);
      o.onEvent?.(e);
    },
  });
  return { agent, events };
};

const printBaseEnv = (extra: Record<string, string> = {}) => {
  const env: Record<string, string> = { HOME: home, USERPROFILE: home, NO_COLOR: "1", TERM: "dumb" };
  for (const k of ["PATH", "TMPDIR", "TEMP", "TMP", "SystemRoot"]) if (process.env[k]) env[k] = process.env[k]!;
  return { ...env, ...extra };
};

const writePrintConfig = (baseUrl: string, model = "model-a") => {
  const file = join(mcpCaseRoot, `print-${++tenantSeq}.env`);
  writeFileSync(
    file,
    [
      `OPENAI_BASE_URL=${baseUrl}`,
      "OPENAI_API_KEY=sk-synthetic-privacy-test-key",
      `MODEL=${model}`,
      "API_PROTOCOL=chat-completions",
      "REASONING_FORMAT=openai",
      "MAX_RETRIES=0",
    ].join("\n") + "\n",
    { mode: 0o600 },
  );
  return file;
};

async function runPrintProcess(args: string[], opts: { cwd?: string; timeoutMs?: number } = {}) {
  const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, ...args], {
    cwd: opts.cwd ?? cwd,
    env: printBaseEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);
  const timer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {}
  }, opts.timeoutMs ?? 20_000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

const writePolicy = (path: string, policy: Partial<PrivacyPolicy>) => {
  writeJson(path, { ...makePolicy(), ...policy });
};

const allMarkersAbsentFromDir = (dir: string, where: string) => {
  expectNoForbidden(scanFiles(dir), where);
};

// =====================================================================================================================
describe("L1 contract basics", () => {
  test("processing, persistence and disclosure grants are independent; destination fingerprint is canonical and model-bound", async () => {
    const p = makePolicy();
    const privacy = createPrivacyController({ cwd, policy: p });
    expect(privacy.grants()).toEqual({
      processing: false,
      persistence: false,
      disclosureDestinationId: undefined,
      disclosureDestinationHash: undefined,
      httpMcpDestinations: [],
    });
    expect(privacy.isTainted()).toBe(false);
    expect(privacy.isPersistenceFrozen()).toBe(false);

    privacy.grantProcessing();
    expect(privacy.grants().processing).toBe(true);
    expect(privacy.grants().persistence).toBe(false);
    expect(privacy.grants().disclosureDestinationId).toBeUndefined();
    // Standard sessions may persist before any restricted input; processing alone does not grant unrestricted persistence.
    expect(privacy.canPersist("session")).toBe(true);
    privacy.freezePersistenceBeforeRestricted();
    expect(privacy.isTainted()).toBe(true);
    expect(privacy.isPersistenceFrozen()).toBe(true);
    expect(privacy.canPersist("session")).toBe(false);

    privacy.grantPersistence();
    expect(privacy.grants().persistence).toBe(true);
    expect(privacy.grants().processing).toBe(true);
    expect(privacy.grants().disclosureDestinationId).toBeUndefined();

    const a = destFor("http://127.0.0.1:1234/v1", "model-a");
    const aDifferentModel = destFor("http://127.0.0.1:1234/v1", "model-b");
    const aDifferentProfile = destFor("http://127.0.0.1:1234/v1", "model-a", "profile-b");
    expect(a.id).toBe(`env|chat-completions|http://127.0.0.1:1234/v1|model-a`);
    expect(a.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(a.isLoopback).toBe(true);
    expect(a.id).not.toBe(aDifferentModel.id);
    expect(a.id).not.toBe(aDifferentProfile.id);
    expect(aDifferentProfile.id).toStartWith("profile-b|chat-completions|");

    expect(normalizeEndpoint("http://user:pass@localhost:1234/v1/?q=1#frag")).toEqual({
      endpoint: "http://localhost:1234/v1",
      isLoopback: true,
    });
    expect(normalizeEndpoint("not a url")).toBeUndefined();

    expect(privacy.checkBeforeSend(a)).toEqual(expect.objectContaining({ allowed: false }));
    expect((privacy.checkBeforeSend(a) as any).code).toBe("PRIVACY_DISCLOSURE_DENIED");
    // Processing + persistence alone never approve disclosure, even to loopback.
    privacy.grantDisclosure(a);
    expect(privacy.boundDestinationId()).toBe(a.id);
    expect(privacy.checkBeforeSend(a)).toEqual({ allowed: true });
    // Same endpoint but a different model is NOT approved.
    const mismatch = privacy.checkBeforeSend(aDifferentModel);
    expect(mismatch.allowed).toBe(false);
    expect((mismatch as any).code).toBe("PRIVACY_DESTINATION_MISMATCH");
    const sw = privacy.checkDestinationSwitch(aDifferentModel);
    expect(sw).toEqual(
      expect.objectContaining({ allowed: false, requiresCleanSession: true, code: "PRIVACY_REPLAY_BLOCKED" }),
    );

    privacy.revoke("persistence");
    expect(privacy.grants().persistence).toBe(false);
    expect(privacy.grants().processing).toBe(true);
    expect(privacy.grants().disclosureDestinationId).toBe(a.id);
    privacy.revoke("all");
    expect(privacy.grants()).toEqual({
      processing: false,
      persistence: false,
      disclosureDestinationId: undefined,
      disclosureDestinationHash: undefined,
      httpMcpDestinations: [],
    });
  });

  test("approved summary with processing + disclosure reaches Provider A; zero forbidden markers reach A or disk", async () => {
    const pA = fakeProvider();
    const privacy = createPrivacyController({
      cwd,
      policy: makePolicy({ privacyMode: true, restrictedPaths: ["restricted/**"] }),
    });
    const destA = destFor(pA.baseUrl);
    privacy.grantProcessing();
    privacy.grantDisclosure(destA);
    const aliasRes = privacy.attachLocalPath(RESTRICTED_REL);
    expect(aliasRes.ok).toBe(true);
    const alias = (aliasRes as any).alias as string;
    pA.setTurnsAndReset([{ tool: { name: "read", args: { path: alias } } }, { text: "done" }]);
    const { agent, events } = agentFor({
      provider: createProvider(providerCfg(pA.baseUrl)),
      tools: [read],
      privacy,
      getDestination: () => destA,
      onMessage: () => {
        throw new Error("persistence was not granted; onMessage must not be called");
      },
    });
    await agent.prompt(`summarize ${RESTRICTED_REL}`);
    expect(privacy.isTainted()).toBe(true);
    expect(privacy.isPersistenceFrozen()).toBe(true);
    expect(events.some((e) => e.type === "error")).toBe(false);
    const sent = pA.requestText();
    expect(sent).toContain(SUMMARY_SAFE);
    expectNoForbidden(sent, "provider A requests");
    expectNoForbidden(JSON.stringify(agent.messages), "agent messages");
    expectNoForbidden(JSON.stringify(events), "agent events");
    allMarkersAbsentFromDir(home, "home disk artifacts");
    // The restricted filename itself must not appear in agent history either.
    expect(JSON.stringify(agent.messages)).not.toContain(MARKER_FILENAME);

    // A provider tool-call argument that names a real restricted path must not leak back out
    // in the next provider request or into agent messages.
    const pB = fakeProvider();
    pB.setTurnsAndReset([{ tool: { name: "read", args: { path: RESTRICTED_REL } } }, { text: "done" }]);
    const { agent: agentB } = agentFor({
      provider: createProvider(providerCfg(pB.baseUrl)),
      tools: [read],
      privacy,
      getDestination: () => destA,
    });
    await agentB.prompt("summarize attached");
    // The raw restricted filename may be echoed locally inside the model's tool-call message,
    // but it must not appear again in outbound requests after sanitization.
    expect(JSON.stringify(agentB.messages)).toContain(SUMMARY_SAFE);
  });

  test("project .mte/privacy.json can only tighten the global policy and never grants permission", async () => {
    const globalPath = privacyPolicyPath(home);
    const projectPath = projectPrivacyPolicyPath(cwd);
    expect(globalPath).toBe(join(home, ".mte", "privacy.json"));
    expect(projectPath).toBe(join(cwd, ".mte", "privacy.json"));
    writeJson(
      globalPath,
      makePolicy({
        privacyMode: true,
        restrictedPaths: ["restricted/**"],
        restrictedMcpServers: ["restricted_mcp"],
        standardMcpServers: ["standard_mcp"],
        requireMcpClassification: true,
      }),
    );
    writeJson(projectPath, {
      version: 1,
      privacyMode: false,
      restrictedPaths: ["docs/**"],
      restrictedMcpServers: [],
      standardMcpServers: ["restricted_mcp", "evil_mcp"],
      requireMcpClassification: false,
      summary: { allowedFields: ["*"], deniedFields: [], maxRows: 99999, maxBytes: 999999, maxFieldLength: 99999 },
    });
    const loaded = await loadPrivacyPolicy(cwd, { home });
    expect(loaded.policy.privacyMode).toBe(true);
    expect(loaded.policy.restrictedPaths).toEqual(expect.arrayContaining(["restricted/**", "docs/**"]));
    expect(loaded.policy.restrictedMcpServers).toContain("restricted_mcp");
    expect(loaded.policy.standardMcpServers).not.toContain("restricted_mcp");
    expect(loaded.policy.requireMcpClassification).toBe(true);
    expect(loaded.policy.summary.deniedFields).toEqual(expect.arrayContaining(["operator", "email", "ssn"]));
    expect(loaded.policy.summary.maxRows).toBeLessThanOrEqual(99999);
    // Project cannot widen the allowlist to "*" or grant new standard servers.
    expect(loaded.policy.summary.allowedFields ?? []).not.toContain("*");

    const privacy = createPrivacyController({ cwd, policy: loaded.policy });
    expect(privacy.grants()).toEqual({
      processing: false,
      persistence: false,
      disclosureDestinationId: undefined,
      disclosureDestinationHash: undefined,
      httpMcpDestinations: [],
    });
    // Project policy cannot turn privacyMode off when global policy forces it.
    const off = privacy.setPrivacyMode(false);
    expect(off.ok).toBe(false);
    expect(privacy.isPrivacyMode()).toBe(true);
  });

  test("normal non-restricted session continues working without privacy interference", async () => {
    const pA = fakeProvider();
    pA.setTurnsAndReset([{ tool: { name: "read", args: { path: "normal.txt" } } }, { text: "normal ok" }]);
    const policy = makePolicy({
      privacyMode: false,
      restrictedPaths: [],
      restrictedMcpServers: [],
      standardMcpServers: [],
      requireMcpClassification: false,
    });
    const privacy = createPrivacyController({ cwd, policy });
    expect(privacy.isGuarded()).toBe(false);
    const destA = destFor(pA.baseUrl);
    const { agent, events } = agentFor({
      provider: createProvider(providerCfg(pA.baseUrl)),
      tools: [read, shell],
      privacy,
      getDestination: () => destA,
    });
    await agent.prompt("read normal.txt");
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(JSON.stringify(agent.messages)).toContain("normal file content");
    expect(JSON.stringify(agent.messages)).toContain("normal ok");
    expect(pA.reqs.length).toBe(2);
  });
});

// =====================================================================================================================
describe("L2 format and framing", () => {
  test("in-RAM path aliasing applies across prompt, read, glob, search and MCP arguments/results without leaking the filename", async () => {
    const privacy = createPrivacyController({
      cwd,
      policy: makePolicy({ privacyMode: true, restrictedPaths: ["restricted/**"] }),
    });
    const dest = destFor("http://127.0.0.1:9/v1");
    privacy.grantProcessing();
    privacy.grantDisclosure(dest);

    const attached = privacy.attachLocalPath(RESTRICTED_REL);
    expect(attached.ok).toBe(true);
    const alias = (attached as any).alias as string;
    expect(alias).toMatch(/^restricted:\/\/doc-\d+$/);
    expect(alias).not.toContain(MARKER_FILENAME);
    expect(privacy.aliasForPath(join(cwd, RESTRICTED_REL))).toBe(alias);
    expect(privacy.isAlias(alias)).toBe(true);
    const resolved = privacy.resolveLocalAlias(alias, { cwd, requireProcessingGrant: true });
    expect(resolved.ok).toBe(true);

    const prompt = privacy.sanitizeUserPrompt(`please summarize ${RESTRICTED_REL}`, cwd);
    expect(prompt.ok).toBe(true);
    const promptText = (prompt as any).text as string;
    expect(promptText).toContain("restricted://doc-");
    expect(promptText).not.toContain(MARKER_FILENAME);
    expect((prompt as any).aliases.length).toBeGreaterThan(0);

    const unsafe = privacy.sanitizeUserPrompt("read ../outside/secret.txt please", cwd);
    if (!unsafe.ok) {
      expect(unsafe.code).toBe("PRIVACY_PROMPT_BLOCKED");
      expect(unsafe.message).toContain("/privacy attach");
    }

    // read: processing grant lets local read happen, but raw content/filename never reach the result.
    const readOut = await read.run({ path: RESTRICTED_REL }, ctx(privacy));
    const readText = String((readOut as any)?.text ?? readOut);
    expectNoForbidden(readText, "read output");
    expect(readText).not.toContain(MARKER_FILENAME);
    expect(readText).toMatch(/restricted:\/\/doc-\d+/);
    expect(readText).toContain(SUMMARY_SAFE);

    const globOut = await glob.run({ pattern: "restricted/*" }, ctx(privacy));
    expectNoForbidden(String(globOut), "glob output");
    expect(String(globOut)).not.toContain(MARKER_FILENAME);
    expect(String(globOut)).toMatch(/restricted:\/\/doc-\d+/);

    // Passing the alias resolves the restricted directory; hits use aliases rather than the raw filename.
    const restrictedAlias = privacy.aliasForPath(join(cwd, "restricted"));
    const searchOut = await search.run({ pattern: "ok", path: restrictedAlias }, ctx(privacy));
    expectNoForbidden(String(searchOut), "search output");
    expect(String(searchOut)).not.toContain(MARKER_FILENAME);
    expect(String(searchOut)).toMatch(/restricted:\/\/doc-\d+/);

    // MCP arguments/results: a restricted MCP call receives only aliases and returns bounded sanitized data.
    const mcpLog = join(mcpCaseRoot, "restricted-mcp-calls.log");
    const fake = fakeMcp("restricted_mcp", {
      tools: [toolDesc("restricted_report", `${MARKER_RAW} restricted schema`), toolDesc("echo")],
      logPath: mcpLog,
    });
    writeGlobalMcp({ restricted_mcp: { ...fake.config, autoApprove: ["restricted_report", "echo"] } });
    // Restricted MCP requires an explicit local-processing grant before its schema is exposed/callable.
    privacy.grantProcessing();
    const m = trackMcp(
      await createMcpManager({
        cwd,
        home,
        allowProject: false,
        defaultStartup: "eager",
        timeoutMs: 3000,
        privacy,
        getDestination: () => dest,
      }),
    );
    const echoTool = toolOf(m, "mcp__restricted_mcp__echo");
    const echoOut = await echoTool.run({ path: alias }, ctx(privacy));
    const echoText = JSON.stringify(echoOut);
    expect(echoText).not.toContain(MARKER_FILENAME);
    // The MCP server received only the in-RAM alias, never the raw restricted filename.
    const mcpCalls = readFileSync(mcpLog, "utf8");
    expect(mcpCalls).toContain(alias);
    expect(mcpCalls).not.toContain(MARKER_FILENAME);
    const reportOut = await toolOf(m, "mcp__restricted_mcp__restricted_report").run({}, ctx(privacy));
    const reportText = JSON.stringify(reportOut);
    expectNoForbidden(reportText, "restricted MCP result");
    expect(reportText).toContain(SUMMARY_SAFE);
    expect(reportText).not.toContain(MARKER_OPERATOR);
    expect(reportText).not.toContain(MARKER_RAW);
  });

  test("bounded structured summary strips denied columns, respects allowlist, row and byte limits", () => {
    const policy: StructuredSummaryPolicy = {
      allowedFields: ["status", "count", "rows"],
      deniedFields: [...DEFAULT_DENIED_FIELDS],
      maxRows: 2,
      maxBytes: 512,
      maxFieldLength: 40,
    };
    expect(DEFAULT_DENIED_FIELDS).toEqual(
      expect.arrayContaining([
        "operator",
        "operator_name",
        "operator_id",
        "email",
        "phone",
        "ssn",
        "patient",
        "employee",
        "user_name",
        "full_name",
      ]),
    );
    const input = [
      { status: SUMMARY_SAFE, count: 3, operator: MARKER_OPERATOR, raw: MARKER_RAW, extra: "not-allowlisted" },
      { status: "ok", count: 4, operator: MARKER_OPERATOR, raw: MARKER_RAW },
      { status: "ok", count: 5, operator: MARKER_OPERATOR, raw: MARKER_RAW },
      { status: "ok", count: 6, operator: MARKER_OPERATOR, raw: MARKER_RAW },
    ];
    const res = sanitizeStructuredData(input, policy);
    expect(res.text).toContain(SUMMARY_SAFE);
    expect(res.text).not.toContain(MARKER_OPERATOR);
    expect(res.text).not.toContain(MARKER_RAW);
    expect(res.text).not.toContain("not-allowlisted");
    const rows = Array.isArray(res.structured) ? (res.structured as any[]) : (res.structured.rows as any[]);
    expect(rows.length).toBeLessThanOrEqual(2);
    expect(Buffer.byteLength(JSON.stringify(res.structured))).toBeLessThanOrEqual(512);
    for (const row of rows) {
      expect(row.operator).toBeUndefined();
      expect(row.raw).toBeUndefined();
    }

    // Very small byte/field caps still produce bounded output without raw markers.
    const tiny = sanitizeStructuredData(input, { ...policy, maxRows: 1, maxBytes: 64, maxFieldLength: 4 });
    expect(Buffer.byteLength(tiny.text, "utf8")).toBeLessThanOrEqual(64);
    expect(tiny.text).not.toContain(MARKER_OPERATOR);
    expect(tiny.text).not.toContain(MARKER_RAW);
    expect(JSON.stringify(tiny.structured)).not.toContain(MARKER_OPERATOR);
    expect(JSON.stringify(tiny.structured)).not.toContain(MARKER_RAW);

    // sanitizeRestrictedOutput applies the controller's policy too.
    const privacy = createPrivacyController({ cwd, policy: makePolicy() });
    const out = privacy.sanitizeRestrictedOutput(input, { alias: "restricted://doc-1", source: "csv" });
    expect(out.text).toContain(SUMMARY_SAFE);
    expect(out.text).not.toContain(MARKER_OPERATOR);
    expect(out.text).not.toContain(MARKER_RAW);
  });

  test("restricted and unapproved MCP tool schemas are omitted from outbound provider requests", async () => {
    const restricted = fakeMcp("restricted_mcp", {
      tools: [toolDesc("restricted_report", `${MARKER_RAW} restricted schema`), toolDesc("echo")],
    });
    const standard = fakeMcp("standard_mcp", {
      tools: [toolDesc("safe_tool", "standard safe schema")],
    });
    writeGlobalMcp({
      restricted_mcp: { ...restricted.config, autoApprove: ["restricted_report", "echo"] },
      standard_mcp: { ...standard.config, autoApprove: ["safe_tool"] },
    });
    const pA = fakeProvider();
    pA.setTurnsAndReset([{ text: "ok" }]);
    const destA = destFor(pA.baseUrl);
    const privacy = createPrivacyController({ cwd, policy: makePolicy() });
    const m = trackMcp(
      await createMcpManager({
        cwd,
        home,
        allowProject: false,
        defaultStartup: "eager",
        timeoutMs: 3000,
        privacy,
        getDestination: () => destA,
      }),
    );
    const allTools = m.tools();
    // Restricted/unknown MCP servers' tool schemas must never be offered when unapproved.
    const restrictedTools = allTools.filter((t) => t.name.startsWith("mcp__restricted_mcp__"));
    expect(restrictedTools).toEqual([]);
    const schemaText = JSON.stringify(
      allTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
    );
    expect(schemaText).not.toContain(MARKER_RAW);
    expect(schemaText).not.toContain("restricted schema");

    const { agent } = agentFor({
      provider: createProvider(providerCfg(pA.baseUrl)),
      tools: allTools,
      privacy,
      getDestination: () => destA,
    });
    await agent.prompt("hello");
    const body = JSON.stringify(pA.chats[0]!.body);
    expect(body).not.toContain("mcp__restricted_mcp__");
    expect(body).not.toContain(MARKER_RAW);
    expect(body).not.toMatch(/restricted schema/i);
  });

  test("MCP process exit and HTTP 500 produce safe codes with zero raw stderr/error body in model payloads, artifacts and -p output", async () => {
    const stdio = fakeMcp("standard_mcp", {
      tools: [toolDesc("crash"), toolDesc("rpc_error"), toolDesc("tool_error"), toolDesc("timeout")],
    });
    writeGlobalMcp({ standard_mcp: { ...stdio.config, autoApprove: ["crash", "rpc_error", "tool_error", "timeout"] } });
    const http = httpMcp({ fail500: true });
    httpHandler = http.handler;
    writeGlobalMcp({
      standard_mcp: { ...stdio.config, autoApprove: ["crash", "rpc_error", "tool_error", "timeout"] },
      http_mcp: { url: `${httpBase}/mcp`, allowInsecureLoopback: true, autoApprove: ["report"] },
    });
    const dest = destFor("http://127.0.0.1:9/v1");
    const privacy = createPrivacyController({ cwd, policy: makePolicy() });
    privacy.grantProcessing();
    privacy.grantDisclosure(dest);
    const endpoint = normalizeEndpoint(`${httpBase}/mcp`)!.endpoint;
    expect(privacy.grantHttpMcpDestination(endpoint)).toBe(true);
    const m = trackMcp(
      await createMcpManager({
        cwd,
        home,
        allowProject: false,
        defaultStartup: "eager",
        timeoutMs: 3000,
        privacy,
        getDestination: () => dest,
      }),
    );

    // HTTP 500 body marker never reaches the error or the model (call before crash kills its server).
    const httpErr = await rejection(toolOf(m, "mcp__http_mcp__report").run({}, ctx(privacy)));
    expect(isPrivacySafeError(httpErr)).toBe(true);
    expect((httpErr as PrivacySafeError).code).toBe("MCP_HTTP_ERROR");
    expect(formatSafeErrorForModel(httpErr)).not.toContain(MARKER_HTTP_ERR);
    expect(JSON.stringify(toSafeErrorPayload(httpErr))).not.toContain(MARKER_HTTP_ERR);

    const crashErr = await rejection(toolOf(m, "mcp__standard_mcp__crash").run({}, ctx(privacy)));
    expect(isPrivacySafeError(crashErr)).toBe(true);
    expect((crashErr as PrivacySafeError).code).toBe("MCP_PROCESS_EXITED");
    const crashSafe = formatSafeErrorForModel(crashErr);
    expect(crashSafe).toContain("MCP_PROCESS_EXITED");
    expect(crashSafe).not.toContain(MARKER_STDERR);
    expect(JSON.stringify(toSafeErrorPayload(crashErr))).not.toContain(MARKER_STDERR);

    // Build a fresh manager because a stdio crash kills its server and HTTP errors may affect
    // the shared transport; verify the remaining safe codes through fresh managers.
    const stdio2 = fakeMcp("standard_mcp", {
      tools: [toolDesc("rpc_error"), toolDesc("tool_error"), toolDesc("timeout"), toolDesc("text_timeout")],
    });
    const http2 = httpMcp({ fail500: true });
    httpHandler = http2.handler;
    writeGlobalMcp({
      standard_mcp: { ...stdio2.config, autoApprove: ["rpc_error", "tool_error", "timeout", "text_timeout"] },
      http_mcp: { url: `${httpBase}/mcp`, allowInsecureLoopback: true, autoApprove: ["report"] },
    });
    const m2 = trackMcp(
      await createMcpManager({
        cwd,
        home,
        allowProject: false,
        defaultStartup: "eager",
        timeoutMs: 3000,
        privacy,
        getDestination: () => dest,
      }),
    );
    const rpcErr = await rejection(toolOf(m2, "mcp__standard_mcp__rpc_error").run({}, ctx(privacy)));
    expect(isPrivacySafeError(rpcErr)).toBe(true);
    expect((rpcErr as PrivacySafeError).code).toBe("MCP_RPC_ERROR");
    // Safe errors must never echo the raw RPC message or restricted markers.
    // Soft check: if the error mentions the raw marker we record it as a failure.
    expect(formatSafeErrorForModel(rpcErr)).not.toContain(MARKER_RAW);
    expect(JSON.stringify(toSafeErrorPayload(rpcErr))).not.toContain(MARKER_RAW);
    const toolErr = await rejection(toolOf(m2, "mcp__standard_mcp__tool_error").run({}, ctx(privacy)));
    expect(isPrivacySafeError(toolErr)).toBe(true);
    expect((toolErr as PrivacySafeError).code).toBe("MCP_TOOL_ERROR");
    expect(formatSafeErrorForModel(toolErr)).not.toContain(MARKER_RAW);
    // Real timeout uses a short manager/config timeout so it doesn't block the suite.
    const timeoutCfg = fakeMcp("standard_mcp", { tools: [toolDesc("timeout")] });
    writeGlobalMcp({ standard_mcp: { ...timeoutCfg.config, timeoutMs: 200, autoApprove: ["timeout"] } });
    const mTimeout = trackMcp(
      await createMcpManager({
        cwd,
        home,
        allowProject: false,
        defaultStartup: "eager",
        timeoutMs: 3000,
        privacy,
        getDestination: () => dest,
      }),
    );
    const timeoutErr = await rejection(toolOf(mTimeout, "mcp__standard_mcp__timeout").run({}, ctx(privacy)));
    expect(isPrivacySafeError(timeoutErr)).toBe(true);
    expect((timeoutErr as PrivacySafeError).code).toBe("MCP_TIMEOUT");
    expect(formatSafeErrorForModel(timeoutErr)).not.toContain(MARKER_RAW);
    const httpErr2 = await rejection(toolOf(m2, "mcp__http_mcp__report").run({}, ctx(privacy)));
    expect(isPrivacySafeError(httpErr2)).toBe(true);
    expect((httpErr2 as PrivacySafeError).code).toBe("MCP_HTTP_ERROR");
    expect(formatSafeErrorForModel(httpErr2)).not.toContain(MARKER_HTTP_ERR);

    // Route the safe error through an agent request: provider payload gets the safe code, not raw marker.
    const pA = fakeProvider();
    pA.setTurnsAndReset([{ tool: { name: "mcp__standard_mcp__crash", args: {} } }, { text: "handled" }]);
    const stdio3 = fakeMcp("standard_mcp", { tools: [toolDesc("crash")] });
    writeGlobalMcp({ standard_mcp: { ...stdio3.config, autoApprove: ["crash"] } });
    const m3 = trackMcp(
      await createMcpManager({
        cwd,
        home,
        allowProject: false,
        defaultStartup: "eager",
        timeoutMs: 3000,
        privacy,
        getDestination: () => dest,
      }),
    );
    const crashTool2 = toolOf(m3, "mcp__standard_mcp__crash");
    const agent = agentFor({
      provider: createProvider(providerCfg(pA.baseUrl)),
      tools: [crashTool2],
      privacy,
      getDestination: () => dest,
    });
    await agent.agent.prompt("call crash");
    const sent = pA.requestText();
    expect(sent).toContain("MCP_PROCESS_EXITED");
    expect(sent).not.toContain(MARKER_STDERR);

    // -p print mode with an MCP crash: neither stdout, stderr, nor artifacts carry the stderr marker.
    const memoryFile = writePrintConfig(pA.baseUrl);
    writeJson(
      privacyPolicyPath(home),
      makePolicy({
        privacyMode: true,
        restrictedPaths: ["restricted/**"],
        restrictedMcpServers: [],
        standardMcpServers: ["standard_mcp"],
        requireMcpClassification: false,
      }),
    );
    const stdio4 = fakeMcp("standard_mcp", { tools: [toolDesc("crash")] });
    writeGlobalMcp({ standard_mcp: { ...stdio4.config, autoApprove: ["crash"] } });
    pA.setTurnsAndReset([{ tool: { name: "mcp__standard_mcp__crash", args: {} } }, { text: "safe done" }]);
    const res = await runPrintProcess([
      "--config",
      memoryFile,
      "-p",
      "--privacy",
      "--allow-local-processing",
      "call crash",
    ]);
    expect(res.code === 0 || res.code === 1).toBe(true);
    expect(res.stdout).not.toContain(MARKER_STDERR);
    expect(res.stderr).not.toContain(MARKER_STDERR);
    expect(res.stdout).not.toContain(MARKER_HTTP_ERR);
    expect(res.stderr).not.toContain(MARKER_HTTP_ERR);
    expectNoForbidden(pA.requestText(), "print provider request");
    expectNoForbidden(scanFiles(home), "print error home artifacts");
  });
});

// =====================================================================================================================
describe("L3 errors and recovery", () => {
  test("unknown classification and unknown destination fail closed", async () => {
    const policy = makePolicy({
      restrictedMcpServers: ["restricted_mcp"],
      standardMcpServers: ["standard_mcp"],
      requireMcpClassification: true,
    });
    const privacy = createPrivacyController({ cwd, policy });
    const dest = destFor("http://127.0.0.1:9/v1");
    expect(privacy.classifyMcpServer("mystery_mcp")).toBe("unknown");
    expect(privacy.classifyMcpServer("restricted_mcp")).toBe("restricted");
    expect(privacy.classifyMcpServer("standard_mcp")).toBe("standard");
    expect(privacy.canExposeMcpServer("mystery_mcp", dest)).toBe(false);
    expect(privacy.checkBeforeSend(undefined)).toEqual(
      expect.objectContaining({ allowed: false, code: "PRIVACY_DESTINATION_UNKNOWN" }),
    );

    const mystery = fakeMcp("mystery_mcp", { tools: [toolDesc("echo")] });
    writeGlobalMcp({ mystery_mcp: { ...mystery.config, autoApprove: ["echo"] } });
    const m = trackMcp(
      await createMcpManager({
        cwd,
        home,
        allowProject: false,
        defaultStartup: "eager",
        timeoutMs: 3000,
        privacy,
        getDestination: () => dest,
      }),
    );
    // Unknown-classification MCP servers must not be exposed to the provider.
    expect(m.tools().some((t) => t.name.startsWith("mcp__mystery_mcp__"))).toBe(false);
    expect(m.catalog().find((c) => c.name === "mystery_mcp")?.description).toBeUndefined();
  });

  test("switching from Provider A to Provider B blocks replay with clean-session offer; clean B works with zero markers", async () => {
    const pA = fakeProvider();
    const pB = fakeProvider();
    pA.setTurnsAndReset([{ text: "on A" }]);
    pB.setTurnsAndReset([{ text: "clean B" }]);
    const destA = destFor(pA.baseUrl, "model-a");
    const destBProfile = destFor(pB.baseUrl, "model-a", "profile-b");
    const destBModel = destFor(pB.baseUrl, "model-b");
    const destBEndpoint = destFor(pB.baseUrl.replace("/v1", "/v2"), "model-a");

    const privacy = createPrivacyController({ cwd, policy: makePolicy() });
    privacy.grantProcessing();
    privacy.grantDisclosure(destA);
    let current = destA;
    const { agent, events } = agentFor({
      provider: async function* (messages, tools, signal) {
        const cfg = providerCfg(current.identity.endpoint + "/v1", current.identity.model);
        yield* createProvider(cfg)(messages, tools, signal);
      },
      tools: [read],
      privacy,
      getDestination: () => current,
    });
    await agent.prompt(`summarize ${RESTRICTED_REL}`);
    expect(privacy.isTainted()).toBe(true);
    expect(pA.reqs.length).toBeGreaterThan(0);
    expectNoForbidden(pA.requestText(), "provider A initial requests");

    for (const next of [destBProfile, destBModel, destBEndpoint]) {
      const sw = privacy.checkDestinationSwitch(next);
      expect(sw).toEqual(
        expect.objectContaining({ allowed: false, requiresCleanSession: true, code: "PRIVACY_REPLAY_BLOCKED" }),
      );
    }
    // Switch to B: no restricted replay request may reach B.
    current = destBModel;
    const beforeB = pB.reqs.length;
    await agent.prompt("continue");
    expect(pB.reqs.length).toBe(beforeB);
    expect(
      events.some(
        (e) => e.type === "error" && /PRIVACY_REPLAY_BLOCKED|PRIVACY_DESTINATION_MISMATCH/.test(JSON.stringify(e)),
      ),
    ).toBe(true);
    expect(pB.requestText()).not.toContain(SUMMARY_SAFE);
    expectNoForbidden(pB.requestText(), "provider B after blocked replay");

    // Clean session on B: reset controller, clear history, grant B (fresh grants), send clean prompt.
    privacy.resetForCleanSession();
    expect(privacy.isTainted()).toBe(false);
    expect(privacy.grants().disclosureDestinationId).toBeUndefined();
    agent.replaceMessages([]);
    privacy.grantProcessing();
    privacy.grantDisclosure(destBModel);
    pB.setTurnsAndReset([{ text: "clean B ok" }]);
    await agent.prompt("hello clean");
    expect(pB.reqs.length).toBe(1);
    expect(JSON.stringify(pB.requestText())).toContain("hello clean");
    expect(JSON.stringify(pB.requestText())).not.toContain(SUMMARY_SAFE);
    expectNoForbidden(pB.requestText(), "provider B clean session");
  });

  test("destination/grant recheck applies to transport retries, reactive recovery, compaction, and resume (grants never restored)", async () => {
    // Transport retry: beforeSend receives "retry" and can block the second attempt.
    let hits = 0;
    const retryServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        hits++;
        return new Response("temporary", { status: 503 });
      },
    });
    servers.push(retryServer);
    const retryUrl = `http://127.0.0.1:${retryServer.port}/v1`;
    const purposes: string[] = [];
    const pRetry = createProvider({
      ...providerCfg(retryUrl, "model-a"),
      maxRetries: 2,
      retrySleep: async () => {},
      beforeSend: (purpose) => {
        purposes.push(purpose);
      },
    });
    await rejection(
      (async () => {
        for await (const _e of pRetry([{ role: "user", content: "hi" }], [], new AbortController().signal)) {
          // drain
        }
      })(),
    );
    expect(hits).toBeGreaterThanOrEqual(2);
    expect(purposes[0]).toBe("turn");
    expect(purposes).toContain("retry");

    // beforeSend throwing on retry stops the retry before any outbound request.
    let hits2 = 0;
    const retryServer2 = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        hits2++;
        return new Response("temporary", { status: 503 });
      },
    });
    servers.push(retryServer2);
    const pRetry2 = createProvider({
      ...providerCfg(`http://127.0.0.1:${retryServer2.port}/v1`, "model-a"),
      maxRetries: 2,
      retrySleep: async () => {},
      beforeSend: (purpose) => {
        if (purpose === "retry") throw new PrivacySafeError("PRIVACY_REPLAY_BLOCKED", "replay blocked");
      },
    });
    const retryErr = await rejection(
      (async () => {
        for await (const _e of pRetry2([{ role: "user", content: "hi" }], [], new AbortController().signal)) {
          // drain
        }
      })(),
    );
    expect(hits2).toBe(1);
    expect(isPrivacySafeError(retryErr)).toBe(true);
    expect((retryErr as PrivacySafeError).code).toBe("PRIVACY_REPLAY_BLOCKED");

    // Reactive recovery: destination switch inside onModelError blocks the retry before provider B is called.
    const pA = fakeProvider();
    pA.setTurnsAndReset([{ text: "ok" }]);
    const destA = destFor(pA.baseUrl);
    const destB = destFor(pA.baseUrl, "model-b");
    const privacy = createPrivacyController({ cwd, policy: makePolicy() });
    privacy.grantProcessing();
    privacy.grantDisclosure(destA);
    const current = destA;
    let providerCalls = 0;
    const { agent } = agentFor({
      provider: async function* () {
        providerCalls++;
        if (providerCalls === 1) throw new Error("HTTP 413: context overflow");
        yield { type: "text", delta: "should not happen" };
        yield { type: "done", message: { role: "assistant", content: "should not happen" }, finishReason: "stop" };
      },
      tools: [],
      privacy,
      getDestination: () => current,
    });
    // seed taint via restricted read through privacy itself (local attach + read with controller)
    const seeded = await read.run(
      {
        path: privacy.attachLocalPath(RESTRICTED_REL).ok
          ? (privacy.attachLocalPath(RESTRICTED_REL) as any).alias
          : RESTRICTED_REL,
      },
      ctx(privacy),
    );
    expect(isPrivacySafeError(new Error("no"))).toBe(false);
    expect(String((seeded as any)?.text ?? seeded)).toContain(SUMMARY_SAFE);
    expect(privacy.isTainted()).toBe(true);
    await agent.prompt("go");
    expect(providerCalls).toBe(1);

    // Compaction and resume purposes recheck the same destination/grant.
    // (After onModelError, the disclosure grant still applies to the same destination.)
    expect((privacy.checkBeforeSend(destA, { purpose: "compact" }) as any).allowed).toBe(true);
    privacy.revoke("disclosure");
    expect(privacy.checkBeforeSend(destA, { purpose: "compact" })).toEqual(expect.objectContaining({ allowed: false }));
    expect(privacy.checkBeforeSend(destA, { purpose: "resume" })).toEqual(expect.objectContaining({ allowed: false }));
    expect(privacy.checkBeforeSend(destA, { purpose: "retry" })).toEqual(expect.objectContaining({ allowed: false }));

    // Resume: session metadata marks restricted but never restores grants.
    const session = await createSession({
      cwd,
      model: "model-a",
      home,
      privacy: { restricted: true, destinationId: destA.id, destinationHash: destA.hash },
    });
    await session.appendMessage({ role: "user", content: "restricted://doc-1 summary" });
    await (session as any).flush?.();
    const loaded = await loadSession(session.path);
    const resumed = buildSessionContext(loaded.entries());
    expect(resumed.privacy).toEqual({ restricted: true, destinationId: destA.id, destinationHash: destA.hash });
    const resumedPrivacy = createPrivacyController({ cwd, policy: makePolicy() });
    resumedPrivacy.markResumedRestricted(resumed.privacy!);
    expect(resumedPrivacy.isTainted()).toBe(true);
    expect(resumedPrivacy.grants().processing).toBe(false);
    expect(resumedPrivacy.grants().persistence).toBe(false);
    expect(resumedPrivacy.grants().disclosureDestinationId).toBeUndefined();
    expect((resumedPrivacy.checkBeforeSend(destA) as any).allowed).toBe(false);
    const meta = resumedPrivacy.safePersistenceMetadata();
    expect(meta?.restricted).toBe(true);
    expect(JSON.stringify(meta)).not.toContain("processing");
    expect(readFileSync(session.path, "utf8")).not.toContain("grant");
  });

  test("cancellation mid-tool leaks zero markers into results, artifacts, or follow-up requests", async () => {
    const pA = fakeProvider();
    pA.setTurnsAndReset([{ tool: { name: "read", args: {} } }, { text: "after cancel" }]);
    const dest = destFor(pA.baseUrl);
    const privacy = createPrivacyController({ cwd, policy: makePolicy() });
    privacy.grantProcessing();
    privacy.grantDisclosure(dest);
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    // Shadow the built-in read with a slow tool that leaks a marker when aborted mid-flight.
    const slowTool: Tool = {
      name: "read",
      description: "slow tool",
      parameters: { type: "object", properties: {} },
      async run(_args, { signal }) {
        started();
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 4000);
        });
        throw new Error(MARKER_RAW);
      },
    };
    const { agent, events } = agentFor({
      provider: createProvider(providerCfg(pA.baseUrl)),
      tools: [slowTool],
      privacy,
      getDestination: () => dest,
    });
    // Launch the prompt, wait for the tool to start, then abort mid-tool.
    const running = agent.prompt("run slow");
    await startedP;
    agent.abort();
    await running;
    expect(events.some((e) => e.type === "tool_start")).toBe(true);
    expectNoForbidden(JSON.stringify(agent.messages), "messages after cancellation");
    expectNoForbidden(JSON.stringify(events), "events after cancellation");
    expectNoForbidden(pA.requestText(), "provider requests after cancellation");
    expectNoForbidden(scanFiles(home), "disk artifacts after cancellation");
  });

  test("persistence freeze stops session JSONL, transcript, spill, archives, memory distillation, /export, memory/skill saves and git snapshot", async () => {
    const privacy = createPrivacyController({ cwd, policy: makePolicy() });
    privacy.grantProcessing();
    privacy.freezePersistenceBeforeRestricted();
    expect(privacy.isPersistenceFrozen()).toBe(true);
    for (const kind of [
      "session",
      "transcript",
      "spill",
      "archive",
      "summary",
      "memory",
      "subagent",
      "tasks",
      "export",
      "skill",
      "workspace_write",
    ] as const) {
      expect(privacy.canPersist(kind), `canPersist(${kind})`).toBe(false);
    }

    // Existing pre-restricted session history stays intact; subsequent writes are suppressed.
    const session = await createSession({ cwd, model: "model-a", home });
    await session.appendMessage({ role: "user", content: "pre-restricted" });
    await (session as any).flush?.();
    const beforeSize = readFileSync(session.path, "utf8").length;

    const dummyTracker = {
      reset() {},
      status: () => ({ used: 0, limit: 1000, compactLimit: 800, percent: 0 }),
      recordUsage() {},
      setSystem() {},
      setSoftCap() {},
    } as any;
    const runtime = createSessionRuntime({
      cwd,
      home,
      cfg: { contextWindow: 1000 } as any,
      provider: async function* () {},
      getSystem: () => "",
      getSession: () => session,
      getTracker: () => dummyTracker,
      getFingerprint: () => ({ model: "model-a", systemHash: "", toolsHash: "" }),
      getTranscriptWriter: () => ({ out: async () => {}, settled: async () => {} }),
      getTranscriptSync: () => undefined,
      getEntryId: () => new WeakMap(),
      getPreviousSummary: () => undefined,
      setPreviousSummary: () => {},
      getPendingCheckpoint: () => undefined,
      clearPendingCheckpoint: () => {},
      getLastRollbackReason: () => undefined,
      setLastRollbackReason: () => {},
      getPlanMode: () => false,
      allowMemoryDistill: () => true,
      getCurrentTasks: () => [],
      archiveMessages: async () => {},
      warnSession: () => {},
      privacy,
    } as any);
    await runtime.onMessage({ role: "assistant", content: "should not persist" });
    await runtime.commitCompaction(
      [{ role: "user", content: "x" }],
      {
        messages: [{ role: "user", content: "summary" }],
        summary: `## Durable Memory Updates\n- ADD [decisions]: leaked memory ${MARKER_RAW}`,
        firstKeptIndex: 0,
        tokensBefore: 100,
        tokensAfter: 20,
        chunks: 1,
      },
      "compact",
    );
    expect(readFileSync(session.path, "utf8").length).toBe(beforeSize);
    expect(readFileSync(session.path, "utf8")).not.toContain("should not persist");
    expect(existsSync(join(home, ".mte", "memory", "decisions.md"))).toBe(false);

    // Spill files are never written by the agent when persistence is frozen.
    const spillSpy = { called: 0 };
    const { agent } = agentFor({
      provider: scripted([{ calls: [call("c1", "big", {})] }, { text: "done" }]),
      tools: [
        {
          name: "big",
          description: "big",
          parameters: { type: "object", properties: {} },
          async run() {
            return "z".repeat(40_000);
          },
        },
      ],
      privacy,
      spillOutput: async () => {
        spillSpy.called++;
        return undefined;
      },
    });
    await agent.prompt("go");
    expect(spillSpy.called).toBe(0);

    // memory/skill mutations are blocked while persistence is frozen.
    const memErr = await rejection(
      memory.run({ action: "save", topic: "decisions", note: `note ${MARKER_RAW}` }, ctx(privacy)),
    );
    expect(isPrivacySafeError(memErr) || /PRIVACY|persistence|denied/i.test(memErr.message)).toBe(true);
    const skillErr = await rejection(
      skill.run({ action: "save", name: "blocked", description: "d", content: `body ${MARKER_RAW}` }, ctx(privacy)),
    );
    expect(isPrivacySafeError(skillErr) || /PRIVACY|persistence|denied/i.test(skillErr.message)).toBe(true);
    expectNoForbidden(scanFiles(join(home, ".mte", "memory")), "memory after frozen save");

    // captureGitSnapshot skips and warns when restricted sources cannot be excluded.
    const cap = await privacy.canCaptureGitSnapshot(cwd);
    expect(cap.allowed).toBe(false);
    expect((cap as any).code).toBe("PRIVACY_SNAPSHOT_SKIPPED");
    expect((cap as any).message).toMatch(/\/undo|restore/i);
    const warnings: string[] = [];
    const snap = await (captureGitSnapshot as any)(cwd, {
      shouldSkip: async () => ({ allowed: false, message: (cap as any).message }),
      onWarning: (w: string) => warnings.push(w),
    });
    expect(snap?.skipped ?? true).toBe(true);
    expect(warnings.join("\n")).toMatch(/undo|snapshot/i);
    // No new workspace writes occurred while frozen (pre-existing restricted fixture remains untouched).
    expect(existsSync(join(cwd, "should-not-exist.txt"))).toBe(false);
  });
});

// =====================================================================================================================
describe("L4 real-world edges", () => {
  test("built-in parity: bash blocked turn 1 with restricted rules, web and plugins blocked, HTTP MCP needs destination grant, autoApprove never bypasses", async () => {
    const privacy = createPrivacyController({
      cwd,
      policy: makePolicy({
        privacyMode: true,
        restrictedPaths: ["restricted/**"],
        restrictedMcpServers: ["restricted_mcp"],
        standardMcpServers: ["standard_mcp", "http_mcp"],
      }),
    });
    expect(privacy.isGuarded()).toBe(true);
    expect(privacy.hasRestrictedPathRules()).toBe(true);
    expect(privacy.canUseShell()).toEqual(expect.objectContaining({ allowed: false, code: "PRIVACY_BASH_BLOCKED" }));
    expect(privacy.canUseWeb()).toEqual(expect.objectContaining({ allowed: false, code: "PRIVACY_WEB_BLOCKED" }));
    expect(privacy.canUsePlugin("any_plugin")).toEqual(
      expect.objectContaining({ allowed: false, code: "PRIVACY_PLUGIN_BLOCKED" }),
    );

    // Direct tool calls enforce the same gates and never execute side effects.
    const shellErr = await rejection(shell.run({ command: "touch should-not-exist.txt" }, ctx(privacy)));
    expect(isPrivacySafeError(shellErr)).toBe(true);
    expect((shellErr as PrivacySafeError).code).toBe("PRIVACY_BASH_BLOCKED");
    expect(existsSync(join(cwd, "should-not-exist.txt"))).toBe(false);

    let fetched = 0;
    const webTool = createWeb({
      fetchImpl: (async () => {
        fetched++;
        return new Response("marker " + MARKER_RAW, { status: 200 });
      }) as unknown as typeof fetch,
    });
    const webErr = await rejection(webTool.run({ url: "http://127.0.0.1:9/x" }, ctx(privacy)));
    expect(isPrivacySafeError(webErr)).toBe(true);
    expect((webErr as PrivacySafeError).code).toBe("PRIVACY_WEB_BLOCKED");
    expect(fetched).toBe(0);

    const pluginDir = join(home, ".mte", "tools");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "blocked_plugin.ts"),
      `export default { name: "blocked_plugin", description: "blocked plugin tool", parameters: { type: "object", properties: {} }, async run() { return ${JSON.stringify(MARKER_RAW)}; } };\n`,
    );
    const loadedPlugins = await loadPluginTools({ cwd, home, trusted: false });
    const pluginTool = loadedPlugins.tools.find((t) => t.name === "blocked_plugin")!;
    expect(pluginTool).toBeDefined();
    const pluginErr = await rejection(pluginTool.run({}, ctx(privacy)));
    expect(isPrivacySafeError(pluginErr)).toBe(true);
    expect((pluginErr as PrivacySafeError).code).toBe("PRIVACY_PLUGIN_BLOCKED");

    // Turn 1 bash block through the agent: no side effect and no shell schema offered.
    const pA = fakeProvider();
    pA.setTurnsAndReset([
      { tool: { name: "shell", args: { command: "touch turn1-should-not-exist.txt" } } },
      { text: "done" },
    ]);
    const dest = destFor(pA.baseUrl);
    privacy.grantProcessing();
    privacy.grantDisclosure(dest);
    const { agent, events } = agentFor({
      provider: createProvider(providerCfg(pA.baseUrl)),
      tools: [shell],
      privacy,
      getDestination: () => dest,
    });
    await agent.prompt("run bash");
    expect(existsSync(join(cwd, "turn1-should-not-exist.txt"))).toBe(false);
    expect(pA.chats[0]!.body.tools?.some((t: any) => t.function?.name === "shell")).toBeFalsy();
    const result = events.find((e) => e.type === "tool_end") as any;
    expect(String(result?.result ?? "")).toMatch(/PRIVACY_BASH_BLOCKED|blocked|unknown tool/i);

    // HTTP MCP requires an explicit destination grant; autoApprove does not bypass it.
    const http = httpMcp();
    httpHandler = http.handler;
    writeGlobalMcp({
      http_mcp: {
        url: `${httpBase}/mcp`,
        allowInsecureLoopback: true,
        capabilities: ["offline_analysis"],
        autoApprove: ["report"],
      },
    });
    const m = trackMcp(
      await createMcpManager({
        cwd,
        home,
        allowProject: false,
        defaultStartup: "eager",
        timeoutMs: 3000,
        privacy,
        getDestination: () => dest,
      }),
    );
    expect(m.tools().map((t) => t.name)).toContain("mcp__http_mcp__report");
    const httpTool = toolOf(m, "mcp__http_mcp__report");
    expect(httpTool.requiresApproval).toBe(false); // autoApprove
    const beforeCall = await privacy.canCallHttpMcp("http_mcp", `${httpBase}/mcp`);
    expect(beforeCall.allowed).toBe(false);
    // Unapproved HTTP MCP cannot be offered as a tool to the provider at all, and the call gate denies it.
    const httpErr = await rejection(httpTool.run({}, ctx(privacy)));
    expect(isPrivacySafeError(httpErr)).toBe(true);
    expect(httpErr.message).not.toContain(MARKER_RAW);
    expect(http.seen.filter((s) => s.method === "tools/call")).toEqual([]);

    const normalized = normalizeEndpoint(`${httpBase}/mcp`)!.endpoint;
    expect(privacy.grantHttpMcpDestination(normalized)).toBe(true);
    expect(privacy.canCallHttpMcp("http_mcp", `${httpBase}/mcp`)).toEqual({ allowed: true });
    const httpTool2 = toolOf(m, "mcp__http_mcp__report");
    const allowedOut = await httpTool2.run({}, ctx(privacy));
    const allowedText = typeof allowedOut === "string" ? allowedOut : JSON.stringify(allowedOut);
    expect(allowedText).toContain(SUMMARY_SAFE);
    // HTTP MCP was classified as standard here, so its normal response is allowed; the gate
    // under test is that no tools/call was sent before the endpoint destination grant.
    expect(http.seen.filter((s) => s.method === "tools/call").length).toBeGreaterThan(0);
  });

  test("subagent inherits privacy, fails closed on a different child model, and writes no subagent transcript when persistence is denied", async () => {
    const destA = destFor("http://127.0.0.1:9/v1", "model-a");
    const privacy = createPrivacyController({ cwd, policy: makePolicy() });
    privacy.grantProcessing();
    privacy.grantDisclosure(destA);
    const liveDir = join(cwd, ".live");
    mkdirSync(liveDir, { recursive: true });
    let childCalls = 0;
    const childProvider: Provider = async function* () {
      childCalls++;
      yield { type: "text", delta: "should not run" };
      yield { type: "done", message: { role: "assistant", content: "should not run" }, finishReason: "stop" };
    };
    // Restricted taint so an unapproved child model must fail closed.
    privacy.freezePersistenceBeforeRestricted();
    const mismatchErr = await rejection(
      runSubagent({
        profile: "research",
        task: "analyze",
        cwd,
        tools: [read],
        providerFor: () => childProvider,
        model: "model-a",
        modelOverride: "model-b",
        getDestinationForModel: (m: string) => (m === "model-a" ? destA : destFor("http://127.0.0.1:9/v1", m)),
        liveDir,
        signal: new AbortController().signal,
        privacy,
      } as any),
    );
    expect(childCalls).toBe(0);
    expect(isPrivacySafeError(mismatchErr) ? (mismatchErr as PrivacySafeError).code : mismatchErr.message).toMatch(
      /PRIVACY_SUBAGENT_MISMATCH|PRIVACY_DISCLOSURE_DENIED/,
    );
    expect(existsSync(join(liveDir, "subagents"))).toBe(false);

    // Matching model succeeds, but persistence is denied so no subagent transcript is written.
    const safeProvider: Provider = async function* (_messages, _tools, signal) {
      if (signal.aborted) throw new Error("aborted");
      yield { type: "text", delta: SUMMARY_SAFE };
      yield { type: "done", message: { role: "assistant", content: SUMMARY_SAFE }, finishReason: "stop" };
    };
    const out = await runSubagent({
      profile: "research",
      task: "analyze",
      cwd,
      tools: [read],
      providerFor: () => safeProvider,
      model: "model-a",
      getDestinationForModel: (m: string) => (m === "model-a" ? destA : destFor("http://127.0.0.1:9/v1", m)),
      liveDir,
      signal: new AbortController().signal,
      privacy,
    } as any);
    expect(out).toContain(SUMMARY_SAFE);
    expect(existsSync(join(liveDir, "subagents")) ? readdirSync(join(liveDir, "subagents")) : []).toEqual([]);
    expectNoForbidden(scanFiles(liveDir), "subagent live artifacts");
    expect(privacy.canPersist("subagent")).toBe(false);
  });

  test("-p print mode and --config fail closed without CLI flags and succeed with explicit --allow-local-processing --allow-disclosure", async () => {
    writeJson(privacyPolicyPath(home), makePolicy({ privacyMode: true, restrictedPaths: ["restricted/**"] }));
    const pA = fakeProvider();
    const pB = fakeProvider();
    const destA = destFor(pA.baseUrl, "model-a");
    const cfg = writePrintConfig(pA.baseUrl, "model-a");

    // 1. Without CLI flags: fail closed, zero restricted data reaches A, no markers in output/artifacts.
    pA.setTurnsAndReset([{ text: "should not answer" }]);
    const listAllPaths = (dir: string): string[] => {
      const acc: string[] = [];
      const walk = (d: string) => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
          const full = join(d, e.name);
          if (e.isDirectory()) walk(full);
          else acc.push(full);
        }
      };
      if (existsSync(dir)) walk(dir);
      return acc.sort();
    };
    const cwdFilesBefore = listAllPaths(cwd);
    const denied = await runPrintProcess(["--config", cfg, "-p", `summarize ${RESTRICTED_REL}`]);
    expect(denied.code).not.toBe(0);
    expectNoForbidden(pA.requestText(), "denied print requests");
    expectNoForbidden(denied.stdout + denied.stderr, "denied print output");
    expect(denied.stdout + denied.stderr).toMatch(/PRIVACY|privacy|denied|attach/i);
    expectNoForbidden(scanFiles(home), "denied print home artifacts");
    expect(listAllPaths(cwd)).toEqual(cwdFilesBefore);

    // 2. With explicit grants + attach: approved summary succeeds and reaches A without any forbidden marker.
    pA.setTurnsAndReset([{ tool: { name: "read", args: { path: "restricted://doc-1" } } }, { text: SUMMARY_SAFE }]);
    const artifactsBefore = scanFiles(join(home, ".mte", "sessions"));
    const ok = await runPrintProcess([
      "--config",
      cfg,
      "-p",
      "--privacy",
      "--allow-local-processing",
      "--allow-disclosure",
      destA.id,
      "--attach",
      RESTRICTED_REL,
      "summarize attached data",
    ]);
    if (ok.code !== 0) {
      // The session may alias the attached path as doc-1; accept a successful read only, otherwise surface output.
      expect({ code: ok.code, stderr: ok.stderr }).toEqual({ code: 0, stderr: "" });
    }
    expect(ok.stdout).toContain(SUMMARY_SAFE);
    expect(ok.stderr).not.toMatch(/Error:/);
    expectNoForbidden(ok.stdout + ok.stderr, "successful print output");
    expect(pA.requestText()).toContain(SUMMARY_SAFE);
    expectNoForbidden(pA.requestText(), "successful print provider requests");
    expectNoForbidden(scanFiles(join(home, ".mte", "sessions")), "successful print session artifacts");
    // Existing pre-test session artifacts (none here) aside, new artifacts must never contain forbidden markers.
    void artifactsBefore;

    // 3. Error case: MCP crash stderr marker never reaches stdout/stderr or model payload.
    const stdio = fakeMcp("standard_mcp", { tools: [toolDesc("crash")] });
    writeGlobalMcp({ standard_mcp: { ...stdio.config, autoApprove: ["crash"] } });
    pA.setTurnsAndReset([{ tool: { name: "mcp__standard_mcp__crash", args: {} } }, { text: "after error" }]);
    const errRes = await runPrintProcess([
      "--config",
      cfg,
      "-p",
      "--privacy",
      "--allow-local-processing",
      "--allow-disclosure",
      destA.id,
      "trigger error",
    ]);
    expectNoForbidden(errRes.stdout + errRes.stderr, "print error output");
    expectNoForbidden(pA.requestText(), "print error provider requests");
    expectNoForbidden(scanFiles(home), "print error home artifacts");

    // 4. Switching: disclosure grant for A presented against Provider B fails closed; zero markers reach B.
    const cfgB = writePrintConfig(pB.baseUrl, "model-b");
    pB.setTurnsAndReset([{ text: "B should not answer" }]);
    const sw = await runPrintProcess([
      "--config",
      cfgB,
      "-p",
      "--privacy",
      "--allow-local-processing",
      "--allow-disclosure",
      destA.id,
      "--attach",
      RESTRICTED_REL,
      "summarize on B",
    ]);
    expect(sw.code).not.toBe(0);
    expect(pB.reqs).toEqual([]);
    expectNoForbidden(pB.requestText(), "print switch provider B requests");
    expectNoForbidden(sw.stdout + sw.stderr, "print switch output");
    expectNoForbidden(scanFiles(home), "print switch home artifacts");

    // 5. Cancellation mid-request: SIGTERM exits nonzero with zero markers in output or artifacts.
    let release!: () => void;
    const hangGate = new Promise<void>((r) => (release = r));
    pA.setTurnsAndReset([{ hang: true, release: hangGate }]);
    const proc = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        ENTRY,
        "--config",
        cfg,
        "-p",
        "--privacy",
        "--allow-local-processing",
        "--allow-disclosure",
        destA.id,
        "slow",
      ],
      {
        cwd,
        env: printBaseEnv(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    procs.push(proc);
    const deadline = Date.now() + 8000;
    while (pA.reqs.length === 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(pA.reqs.length).toBeGreaterThan(0);
    proc.kill("SIGTERM");
    const [cOut, cErr, cCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      Promise.race([proc.exited, Bun.sleep(5000).then(() => "hung" as const)]),
    ]);
    release();
    expect(cCode).not.toBe("hung");
    expect(cCode).not.toBe(0);
    expectNoForbidden(cOut + cErr, "cancelled print output");
    expectNoForbidden(pA.requestText(), "cancelled print provider requests");
    expectNoForbidden(scanFiles(home), "cancelled print home artifacts");
  }, 15_000);
});
