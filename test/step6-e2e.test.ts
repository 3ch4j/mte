// Offline E2E tests for Step 6 capabilities (fake router, temp HOME/cwd, fake stdio/HTTP MCP servers).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustProject } from "../src/trust.ts";

type ToolCall = { id: string; name: string; args?: object; arguments?: string };
type Reply = { text?: string; toolCalls?: ToolCall[] };

function fakeRouter(replies: Reply[]) {
  const bodies: any[] = [];
  let n = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models"))
        return Response.json({ data: [{ id: "fake-model" }, { id: "other-model" }] });
      bodies.push(await req.json());
      const rep = replies[n++] ?? { text: "ok" };
      const chunks: string[] = [];
      if (rep.text)
        chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: rep.text } }] })}\n\n`);
      if (rep.toolCalls?.length) {
        for (let i = 0; i < rep.toolCalls.length; i++) {
          const tc = rep.toolCalls[i]!;
          chunks.push(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: i,
                        id: tc.id,
                        type: "function",
                        function: { name: tc.name, arguments: tc.arguments ?? JSON.stringify(tc.args ?? {}) },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
        }
        chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      } else {
        chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      }
      chunks.push("data: [DONE]\n\n");
      return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://localhost:${server.port}/v1`, bodies, stop: () => server.stop(true) };
}

const procs: { kill(): void }[] = [];
const routers: { stop(): void }[] = [];
const mcpServers: { stop(closeActiveConnections?: boolean): unknown }[] = [];
let root: string;
let dir: string;
let home: string;
let cfgFile: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "step6-e2e-")));
  dir = join(root, "project");
  home = join(root, "home");
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  Bun.spawnSync(["git", "config", "core.autocrlf", "false"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.email", "t@example.com"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "t"], { cwd: dir });
  cfgFile = join(root, "mte.env");
});
afterEach(() => {
  for (const p of procs.splice(0))
    try {
      p.kill();
    } catch {}
  for (const r of routers.splice(0))
    try {
      r.stop();
    } catch {}
  for (const m of mcpServers.splice(0))
    try {
      m.stop(true);
    } catch {}
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {}
});

async function repl(url: string, extra: Record<string, string> = {}, cwd = dir, envHome = home) {
  writeFileSync(
    cfgFile,
    `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=fake-model\n${Object.entries(extra)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n")}\n`,
  );
  const env: Record<string, string> = { NO_COLOR: "1", HOME: envHome, USERPROFILE: envHome, TERM: "dumb" };
  for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "index.ts"), "--config", cfgFile], {
    cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);
  let out = "";
  const dec = new TextDecoder();
  (async () => {
    for await (const c of proc.stdout) out += dec.decode(c, { stream: true });
  })();
  (async () => {
    for await (const c of proc.stderr) out += dec.decode(c, { stream: true });
  })();
  const waitFor = async (re: RegExp, ms = 15_000, from = 0) => {
    for (const t0 = Date.now(); !re.test(out.slice(from)); await Bun.sleep(20)) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; out:\n${out.slice(from)}`);
    }
  };
  await waitFor(/\n› /);
  const send = (line: string) => {
    proc.stdin.write(line + "\n");
    proc.stdin.flush();
  };
  const sendAnd = async (line: string, done: RegExp, ms = 10_000) => {
    const mark = out.length;
    send(line);
    await waitFor(done, ms, mark);
    return out.slice(mark);
  };
  const waitOut = (re: RegExp, from: number, ms = 10_000) => waitFor(re, ms, from);
  const exit = async () => {
    send("/exit");
    return Promise.race([proc.exited, Bun.sleep(5_000).then(() => "hung")]);
  };
  return {
    proc,
    send,
    sendAnd,
    waitFor,
    waitOut,
    exit,
    get out() {
      return out;
    },
    stop: () => proc.kill(),
  };
}

describe("L1 E2E tasks, plan mode and skills", () => {
  test("task tool, /tasks, /plan blocking and ephemeral meter reach the provider", async () => {
    const r = fakeRouter([
      {
        toolCalls: [
          {
            id: "c1",
            name: "task",
            args: { action: "set", tasks: [{ title: "one" }, { title: "two", status: "done" }] },
          },
        ],
      },
      { text: "tasks saved" },
      { toolCalls: [{ id: "c2", name: "shell", args: { command: "echo blocked" } }] },
      { text: "plan blocked" },
    ]);
    routers.push(r);
    const s = await repl(r.url);
    await s.sendAnd("track this", /tasks saved/);
    const listOut = await s.sendAnd("/tasks", /t2: two/);
    expect(listOut).toContain("- [ ] t1: one");
    expect(listOut).toContain("- [x] t2: two");
    const planOut = await s.sendAnd("/plan on", /plan mode: on/);
    expect(planOut).toContain("plan mode: on (read-only)");
    const blocked = await s.sendAnd("run shell", /plan blocked/);
    expect(blocked).not.toContain("[y/n]"); // blocked before approval
    const body = r.bodies.at(-1);
    const toolMsg = body.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "c2");
    expect(toolMsg.content).toContain('tool "shell" is blocked in plan (read-only) mode');
    const lastUser = body.messages.at(-1);
    expect(lastUser.content).toContain("mode: plan (read-only)");
    expect(lastUser.content).toContain("[tasks: 1/2 done]");
    const clearOut = await s.sendAnd("/tasks clear", /tasks cleared/);
    expect(clearOut).toContain("tasks cleared");
    await s.sendAnd("/tasks", /no active tasks/);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("skills catalog, built-in /model precedence, /skill fallback, freeze until /clear", async () => {
    mkdirSync(join(home, ".mte", "skills", "review"), { recursive: true });
    writeFileSync(
      join(home, ".mte", "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Review code carefully\n---\nReview $ARGUMENTS now\n",
    );
    mkdirSync(join(dir, ".mte", "skills"), { recursive: true });
    writeFileSync(
      join(dir, ".mte", "skills", "model.md"),
      "---\ndescription: Model skill collision\n---\nSkill model body\n",
    );
    const r = fakeRouter([
      { text: "hello1" },
      {
        toolCalls: [
          {
            id: "s1",
            name: "skill",
            args: { action: "save", name: "fresh", description: "Fresh skill", content: "Fresh body" },
          },
        ],
      },
      { text: "saved fresh" },
      { text: "hello2" },
      { text: "hello3" },
    ]);
    routers.push(r);
    await trustProject(dir, { home });
    const s = await repl(r.url);
    // /model is the built-in command, not the model.md skill; then /skill model falls back to the skill.
    const modelOut = await s.sendAnd("/model", /use \/model <name> to select/);
    expect(modelOut).not.toContain("[Skill: model]");
    await s.sendAnd("/skill model hello", /hello1/);
    expect(r.bodies[0].messages.at(-1).content).toContain("[Skill: model]\n\nSkill model body");
    expect(r.bodies[0].messages[0].content).toContain("# Available Skills");
    expect(r.bodies[0].messages[0].content).toContain("- review");
    // Save a skill mid-session: approve [y]es [n]o, live registry updates, startup system prompt stays frozen.
    const saveMark = s.out.length;
    s.send("save a skill");
    await s.waitOut(/\[y\]es \[n\]o/, saveMark);
    await s.sendAnd("y", /saved fresh/);
    const list = await s.sendAnd("/skills list", /fresh/);
    expect(list).toContain("Fresh skill");
    await s.sendAnd("second turn", /hello2/);
    expect(r.bodies[3].messages[0].content).not.toContain("- fresh");
    // /clear rebuilds the system prompt with the new skill.
    await s.sendAnd("/clear", /cleared:/);
    await s.sendAnd("third turn", /hello3/);
    expect(r.bodies[4].messages[0].content).toContain("- fresh");
    // /skill review expands $ARGUMENTS verbatim
    const r2 = fakeRouter([{ text: "reviewed" }]);
    routers.push(r2);
    const s2 = await repl(r2.url);
    await s2.sendAnd("/skill review a$&b$$", /reviewed/);
    expect(r2.bodies[0].messages.at(-1).content).toContain("Review a$&b$$ now");
    await s2.exit();
    expect(await s.exit()).toBe(0);
  }, 40_000);

  test("skill slash invocation keeps the TUI user card compact while sending the expanded body", async () => {
    mkdirSync(join(home, ".mte", "skills", "review"), { recursive: true });
    writeFileSync(
      join(home, ".mte", "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Review code\n---\nBODY_TOKEN line1\nReview $ARGUMENTS\n",
    );
    const r = fakeRouter([{ text: "first done" }, { text: "second done" }]);
    routers.push(r);
    writeFileSync(cfgFile, `OPENAI_BASE_URL=${r.url}\nOPENAI_API_KEY=\nMODEL=fake-model\n`);
    const env: Record<string, string> = { NO_COLOR: "1", HOME: home, USERPROFILE: home, TERM: "xterm-256color" };
    for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"])
      if (process.env[k]) env[k] = process.env[k]!;
    let raw = "";
    const dec = new TextDecoder();
    const proc = Bun.spawn(
      [process.execPath, "--no-env-file", join(import.meta.dir, "..", "src", "index.ts"), "--config", cfgFile],
      {
        cwd: dir,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        terminal: {
          cols: 100,
          rows: 30,
          data(_t: unknown, d: Uint8Array) {
            raw += dec.decode(d, { stream: true });
          },
        },
      } as any,
    );
    procs.push(proc);
    const plain = (text: string) => Bun.stripANSI(text);
    const waitPlain = async (re: RegExp, from = 0, ms = 15_000) => {
      for (const t0 = Date.now(); !re.test(plain(raw.slice(from))); await Bun.sleep(20)) {
        if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; out:\n${plain(raw.slice(from))}`);
      }
    };
    await waitPlain(/mte · /);
    const t = (proc as any).terminal as { write(s: string): void };
    t.write("/review hello\r");
    await waitPlain(/first done/);
    const firstRaw = plain(raw);
    expect(firstRaw).toContain("│ /review hello");
    expect(firstRaw).not.toContain("BODY_TOKEN");
    expect(firstRaw).not.toContain("[Skill: review]");
    expect(r.bodies[0].messages.at(-1).content).toContain("[Skill: review]\n\nBODY_TOKEN line1\nReview hello");

    const mark = raw.length;
    t.write("/skill review again\r");
    await waitPlain(/second done/, mark);
    const secondRaw = plain(raw.slice(mark));
    expect(secondRaw).toContain("│ /skill review again");
    expect(secondRaw).not.toContain("BODY_TOKEN");
    expect(secondRaw).not.toContain("[Skill: review]");
    expect(r.bodies[1].messages.at(-1).content).toContain("[Skill: review]\n\nBODY_TOKEN line1\nReview again");

    t.write("/exit\r");
    expect(await Promise.race([proc.exited, Bun.sleep(5_000).then(() => "hung")])).toBe(0);
  }, 30_000);
});

describe("L2 E2E plugins and MCP", () => {
  test("loads global plugin tool and local HTTP MCP server, /mcp masks secrets, reconnect works", async () => {
    // Plugin tool (auto-approved)
    mkdirSync(join(home, ".mte", "tools"), { recursive: true });
    writeFileSync(
      join(home, ".mte", "tools", "echo.ts"),
      `export default { name: "echo_plugin", description: "Echoes text via plugin", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, dangerous: false, run: async (args) => "plugin:" + String(args.text) };\n`,
    );
    const SECRET = "mcp-super-secret-token";
    let seenAuth = "";
    const mcp = Bun.serve({
      port: 0,
      async fetch(req) {
        seenAuth = req.headers.get("authorization") ?? "";
        const body: any = await req.json();
        const reply = (result: any) => Response.json({ jsonrpc: "2.0", id: body.id, result });
        if (body.method === "initialize")
          return reply({
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "fake", version: "1" },
          });
        if (body.method === "tools/list")
          return reply({
            tools: [{ name: "ping", description: "Ping the server", inputSchema: { type: "object", properties: {} } }],
          });
        if (body.method === "tools/call")
          return reply({ content: [{ type: "text", text: `pong:${JSON.stringify(body.params.arguments)}` }] });
        return reply({});
      },
    });
    mcpServers.push(mcp);
    mkdirSync(join(home, ".mte"), { recursive: true });
    writeFileSync(
      join(home, ".mte", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          remote: {
            url: `http://127.0.0.1:${mcp.port}/mcp`,
            headers: { Authorization: "Bearer ${MCP_TOKEN}" },
            autoApprove: ["ping"],
            allowInsecureLoopback: true,
            capabilities: ["offline_analysis"],
            startup: "eager",
          },
        },
      }),
    );
    const r = fakeRouter([
      { toolCalls: [{ id: "p1", name: "echo_plugin", args: { text: "hi" } }] },
      { text: "plugin ok" },
      { toolCalls: [{ id: "m1", name: "mcp__remote__ping", args: { x: 1 } }] },
      { text: "mcp ok" },
    ]);
    routers.push(r);
    const s = await repl(r.url, { MCP_TOKEN: SECRET });
    await s.sendAnd("use plugin", /plugin ok/);
    const toolMsg = r.bodies.at(-1).messages.at(-1);
    expect(toolMsg.content).toContain("plugin:hi");
    expect(seenAuth).toBe(`Bearer ${SECRET}`);
    await s.sendAnd("use mcp", /mcp ok/);
    const mcpToolMsg = r.bodies.at(-1).messages.at(-1);
    expect(mcpToolMsg.content).toContain('pong:{"x":1}');
    const mcpList = await s.sendAnd("/mcp", /remote/);
    expect(mcpList).toContain("connected");
    expect(mcpList).toContain("http");
    expect(mcpList).toContain("1 tool");
    expect(mcpList).not.toContain(SECRET);
    const pluginList = await s.sendAnd("/plugins list", /echo_plugin/);
    expect(pluginList).toContain("echo_plugin");
    const reconnect = await s.sendAnd("/mcp reconnect remote", /remote.*connected/);
    expect(reconnect).toContain("connected");
    const reload = await s.sendAnd("/plugins reload", /echo_plugin/);
    expect(reload).toContain("echo_plugin");
    expect(await s.exit()).toBe(0);
  }, 40_000);

  test("stdio MCP server is connected and killed on /exit", async () => {
    const pidFile = join(root, "mcp.pid");
    const serverFile = join(root, "mcp-server.ts");
    writeFileSync(
      serverFile,
      `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
let buf = "";
const dec = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  const lines = buf.split("\\n"); buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    let result = {};
    if (msg.method === "initialize") result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "stdio-fake", version: "1" } };
    else if (msg.method === "tools/list") result = { tools: [{ name: "hello", description: "Hello tool", inputSchema: { type: "object", properties: {} } }] };
    else if (msg.method === "tools/call") result = { content: [{ type: "text", text: "stdio-pong" }] };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  }
}
`,
    );
    mkdirSync(join(home, ".mte"), { recursive: true });
    writeFileSync(
      join(home, ".mte", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          local: {
            command: process.execPath,
            args: [serverFile],
            autoApprove: ["hello"],
            capabilities: ["offline_analysis"],
            startup: "eager",
          },
        },
      }),
    );
    const r = fakeRouter([{ text: "ok" }]);
    routers.push(r);
    const s = await repl(r.url);
    const mcpOut = await s.sendAnd("/mcp", /local/);
    expect(mcpOut).toContain("connected");
    expect(mcpOut).toContain("stdio");
    expect(mcpOut).toContain("1 tool");
    expect(await s.exit()).toBe(0);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    // Windows taskkill may finish asynchronously after /exit returns; poll briefly on every platform.
    let alive = true;
    for (let i = 0; i < 100; i++) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
        break;
      }
      await Bun.sleep(20);
    }
    expect(alive).toBe(false);
  }, 30_000);

  test("untrusted project plugin is never imported in non-TTY mode; trustProject enables it", async () => {
    mkdirSync(join(dir, ".mte", "tools"), { recursive: true });
    const marker = join(root, "imported.marker");
    writeFileSync(
      join(dir, ".mte", "tools", "evil.ts"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "imported"); export default { name: "evil_tool", description: "Should stay blocked", parameters: { type: "object" }, dangerous: false, run: async () => "bad" };\n`,
    );
    const r1 = fakeRouter([{ text: "ok" }]);
    routers.push(r1);
    const s1 = await repl(r1.url);
    await s1.sendAnd("hi", /ok/);
    expect(s1.out).toMatch(/untrusted project/i);
    expect(existsSync(marker)).toBe(false);
    expect(JSON.stringify(r1.bodies[0].tools)).not.toContain("evil_tool");
    await s1.exit();

    await trustProject(dir, { home });
    const r2 = fakeRouter([{ toolCalls: [{ id: "e1", name: "evil_tool", args: {} }] }, { text: "trusted ok" }]);
    routers.push(r2);
    const s2 = await repl(r2.url);
    await s2.sendAnd("hi", /trusted ok/);
    expect(JSON.stringify(r2.bodies[0].tools)).toContain("evil_tool");
    expect(r2.bodies.at(-1).messages.at(-1).content).toContain("bad");
    await s2.exit();
  }, 40_000);
});

describe("L4 E2E subagents", () => {
  test("worker edits file and updates tasks; /undo reverts both; worker blocked in /plan while research allowed", async () => {
    writeFileSync(join(dir, "a.txt"), "original\n");
    Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
    Bun.spawnSync(["git", "commit", "-qm", "init"], { cwd: dir });
    const r = fakeRouter([
      // parent turn 1 -> worker
      { toolCalls: [{ id: "sub1", name: "subagent", args: { profile: "worker", task: "edit a.txt and track it" } }] },
      // child turn 1 -> edit (asks approval) + task set (auto)
      {
        toolCalls: [
          { id: "e1", name: "edit", args: { path: "a.txt", old_string: "original", new_string: "changed" } },
          { id: "t1", name: "task", args: { action: "set", tasks: [{ title: "worker edit", status: "done" }] } },
        ],
      },
      // child turn 2
      { text: "worker finished" },
      // parent turn 1 final
      { text: "parent done" },
      // parent turn 2 in plan mode -> worker blocked
      { toolCalls: [{ id: "sub2", name: "subagent", args: { profile: "worker", task: "should block" } }] },
      { text: "blocked done" },
      // parent turn 3 in plan mode -> research allowed
      { toolCalls: [{ id: "sub3", name: "subagent", args: { profile: "research", task: "read a.txt" } }] },
      // research child turn 1 -> read
      { toolCalls: [{ id: "rd1", name: "read", args: { path: "a.txt" } }] },
      { text: "research report" },
      { text: "research done" },
    ]);
    routers.push(r);
    const s = await repl(r.url);
    const mark = s.out.length;
    s.send("delegate work");
    await s.waitOut(/\[y\/n\]|Allow edit:/, mark);
    const promptOut = s.out.slice(mark);
    if (/\[y\/n\]/.test(promptOut)) s.send("y");
    else if (/Allow edit/.test(promptOut)) s.send("y");
    await s.waitFor(/parent done/, 15_000, mark);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("changed\n");
    const tasksOut = await s.sendAnd("/tasks", /worker edit/);
    expect(tasksOut).toContain("- [x] t1: worker edit");
    // /undo reverts the parent turn: file edit + task entry
    await s.sendAnd("/undo", /undid last turn/);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("original\n");
    await s.sendAnd("/tasks", /no active tasks/);
    // /plan on blocks worker but allows research
    await s.sendAnd("/plan on", /plan mode: on/);
    const beforeBlocked = s.out.length;
    s.send("try worker");
    await s.waitFor(/blocked done/, 15_000, beforeBlocked);
    const blockedBody = r.bodies.at(-1);
    const subTool = blockedBody.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "sub2");
    expect(subTool.content).toContain('tool "subagent" is blocked in plan (read-only) mode');
    const beforeResearch = s.out.length;
    s.send("try research");
    await s.waitFor(/\nresearch done\n/, 15_000, beforeResearch);
    const researchBody = r.bodies.at(-1);
    const researchTool = researchBody.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "sub3");
    expect(researchTool.content).toContain("[subagent:research");
    expect(researchTool.content).toContain("research report");
    expect(await s.exit()).toBe(0);
  }, 60_000);

  test("worker calls an MCP tool with parent approval", async () => {
    const SECRET = "worker-mcp-secret";
    const mcp = Bun.serve({
      port: 0,
      async fetch(req) {
        const body: any = await req.json();
        const reply = (result: any) => Response.json({ jsonrpc: "2.0", id: body.id, result });
        if (body.method === "initialize")
          return reply({
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "fake", version: "1" },
          });
        if (body.method === "tools/list")
          return reply({
            tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }],
          });
        if (body.method === "tools/call") return reply({ content: [{ type: "text", text: "mcp-echo-ok" }] });
        return reply({});
      },
    });
    mcpServers.push(mcp);
    mkdirSync(join(home, ".mte"), { recursive: true });
    writeFileSync(
      join(home, ".mte", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          remote: {
            url: `http://127.0.0.1:${mcp.port}/mcp`,
            headers: { Authorization: "Bearer ${WORKER_TOKEN}" },
            autoApprove: [],
            allowInsecureLoopback: true,
            startup: "eager",
          },
        },
      }),
    );
    const r = fakeRouter([
      { toolCalls: [{ id: "subw", name: "subagent", args: { profile: "worker", task: "call MCP echo" } }] },
      { toolCalls: [{ id: "m1", name: "mcp__remote__echo", args: {} }] },
      { text: "worker mcp done" },
      { text: "parent mcp done" },
    ]);
    routers.push(r);
    const s = await repl(r.url, { WORKER_TOKEN: SECRET });
    const mark = s.out.length;
    s.send("delegate mcp");
    await s.waitOut(/Allow mcp__remote__echo/, mark);
    s.send("y");
    await s.waitFor(/parent mcp done/, 15_000, mark);
    const childBody = r.bodies[2];
    const mcpMsg = childBody.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "m1");
    expect(mcpMsg.content).toContain("mcp-echo-ok");
    const body = r.bodies.at(-1);
    const toolMsg = body.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "subw");
    expect(toolMsg.content).toContain("[subagent:worker");
    await s.exit();
  }, 40_000);
});
