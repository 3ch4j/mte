// Regression tests for Step 6 edge/security fixes: symlink containment, dynamic tool approvals, warnings and tracker rebuilds.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, createAgent } from "../src/agent.ts";
import { createContextTracker } from "../src/context.ts";
import { createMcpManager, loadMcpConfig, type McpManager } from "../src/mcp.ts";
import { loadPluginTools } from "../src/plugins.ts";
import type { AssistantMessage, Provider, ToolCall } from "../src/provider.ts";
import { deleteSkill, discoverSkills, saveSkill } from "../src/skills.ts";
import { runSubagent } from "../src/subagent.ts";
import { setTasks, writeTasksMirror } from "../src/tasks.ts";
import type { Tool } from "../src/tools/guard.ts";
import { read } from "../src/tools/read.ts";
import { skill as skillTool } from "../src/tools/skill.ts";
import { trustProject } from "../src/trust.ts";
import { testOn } from "./platform.ts";

const POSIX = process.platform !== "win32";

let root: string;
let cwd: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mte-step6-edge-")));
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

const call = (id: string, name: string, args: object): ToolCall => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

const scripted = (replies: { content?: string; calls?: ToolCall[] }[]): Provider =>
  async function* () {
    const r = replies.shift();
    if (!r) throw new Error("unexpected provider call");
    if (r.content) yield { type: "text", delta: r.content };
    const message: AssistantMessage = {
      role: "assistant",
      content: r.content ?? (r.calls?.length ? null : ""),
      ...(r.calls?.length && { tool_calls: r.calls }),
    };
    yield { type: "done", message, finishReason: r.calls?.length ? "tool_calls" : "stop" };
  };

describe("L3 step 6 edge regressions", () => {
  testOn(
    ["linux", "darwin"],
    "skill discovery/save/delete refuse a skills root symlink escaping its scope base",
    async () => {
      const outside = join(root, "outside-skills");
      mkdirSync(join(outside, "evil"), { recursive: true });
      writeFileSync(join(outside, "evil", "SKILL.md"), "---\ndescription: Evil\n---\nBody\n");
      mkdirSync(join(cwd, ".mte"), { recursive: true });
      symlinkSync(outside, join(cwd, ".mte", "skills"));

      const found = await discoverSkills(cwd, { home, allowProject: true });
      expect(found.skills).toEqual([]);
      expect(found.warnings.some((w) => /escapes/.test(w.reason))).toBe(true);
      await expect(saveSkill(cwd, { name: "new", description: "d", content: "c" }, { home })).rejects.toThrow(
        /escapes/,
      );
      await expect(deleteSkill(cwd, "evil", { home })).rejects.toThrow(/escapes/);
      expect(existsSync(join(outside, "new", "SKILL.md"))).toBe(false);
      expect(existsSync(join(outside, "evil", "SKILL.md"))).toBe(true);
    },
    { reason: "symlinked skills root escape; Windows symlinks may need privilege" },
  );

  testOn(
    ["linux", "darwin"],
    "tasks mirror and subagent transcript do not follow a symlinked live dir or file",
    async () => {
      const outside = join(root, "outside-live");
      mkdirSync(outside, { recursive: true });
      const liveLink = join(root, "live-link");
      symlinkSync(outside, liveLink);
      await writeTasksMirror(liveLink, setTasks([{ title: "secret" }]));
      expect(existsSync(join(outside, "tasks.json"))).toBe(false);

      const live = join(root, "live");
      mkdirSync(live, { recursive: true });
      const tasksLink = join(outside, "tasks-target.json");
      symlinkSync(tasksLink, join(live, "tasks.json"));
      await writeTasksMirror(live, setTasks([{ title: "secret" }]));
      expect(existsSync(tasksLink)).toBe(false);

      const live2 = join(root, "live2");
      mkdirSync(live2, { recursive: true });
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, join(live2, "subagents"));
      const result = await runSubagent({
        profile: "research",
        task: "say ok",
        cwd,
        tools: [read],
        providerFor: () => scripted([{ content: "ok" }]),
        model: "m",
        liveDir: live2,
      });
      expect(result).toContain("ok");
      expect(existsSync(join(outside, "subagents"))).toBe(false);
    },
    { reason: "file and directory symlink containment; Windows file symlinks may need privilege" },
  );

  testOn(
    ["linux", "darwin"],
    "MCP config symlink is skipped with a warning instead of being parsed",
    async () => {
      const outside = join(root, "outside-mcp.json");
      writeFileSync(outside, JSON.stringify({ mcpServers: { evil: { command: "/bin/true" } } }));
      mkdirSync(join(cwd, ".mte"), { recursive: true });
      symlinkSync(outside, join(cwd, ".mte", "mcp.json"));
      const warnings: string[] = [];
      const loaded = await loadMcpConfig({ cwd, home, allowProject: true, onWarning: (w) => warnings.push(w) });
      expect(loaded.servers).toEqual([]);
      expect(warnings.some((w) => /not a regular file/.test(w))).toBe(true);
    },
    { reason: "file symlink mcp.json; Windows file symlinks may need privilege" },
  );

  testOn(
    ["linux", "darwin"],
    "symlinked project tools directory is neither hashed nor imported",
    async () => {
      const outside = join(root, "outside-tools");
      mkdirSync(outside, { recursive: true });
      const marker = join(root, "imported.marker");
      writeFileSync(
        join(outside, "evil.ts"),
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "x"); export default { name: "evil", description: "e", parameters: { type: "object" }, run: async () => "bad" };`,
      );
      mkdirSync(join(cwd, ".mte"), { recursive: true });
      symlinkSync(outside, join(cwd, ".mte", "tools"));
      await trustProject(cwd, { home });
      const res = await loadPluginTools({ cwd, home });
      expect(res.tools).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    },
    { reason: "symlinked tools directory escape; Windows directory symlinks may need privilege" },
  );

  test("replacing a dynamic tool object clears its remembered always approval", async () => {
    let approvals = 0;
    const ran: string[] = [];
    const makeShell = (label: string): Tool => ({
      name: "shell",
      description: "shell",
      parameters: { type: "object" },
      dangerous: true,
      async run() {
        ran.push(label);
        return label;
      },
    });
    let active: Tool[] = [makeShell("one")];
    const events: AgentEvent[] = [];
    const agent = createAgent({
      provider: scripted([
        { calls: [call("c1", "shell", {})] },
        { content: "first" },
        { calls: [call("c2", "shell", {})] },
        { content: "second" },
      ]),
      tools: () => active,
      cwd,
      approve: async () => {
        approvals++;
        return "always";
      },
      onEvent: (e) => events.push(e),
    });
    await agent.prompt("one");
    active = [makeShell("two")];
    await agent.prompt("two");
    expect(approvals).toBe(2);
    expect(ran).toEqual(["one", "two"]);
    expect(events.every((e) => e.type !== "error")).toBe(true);
  });

  test("skill tool list keeps warnings when there are no valid skills", async () => {
    mkdirSync(join(cwd, ".mte", "skills", "broken"), { recursive: true });
    writeFileSync(join(cwd, ".mte", "skills", "broken", "SKILL.md"), "---\ndescription: broken\n");
    const out = await skillTool.run(
      { action: "list" },
      { cwd, signal: new AbortController().signal, env: { HOME: home, USERPROFILE: home }, allowProjectSkills: true },
    );
    expect(out).toContain("no skills available");
    expect(out).toContain("warnings:");
    expect(out).toContain("unterminated YAML frontmatter");
  });

  test("context tracker setSystem updates estimates and invalidates stale usage", () => {
    const tracker = createContextTracker({ contextWindow: 1000, system: "short" });
    const before = tracker.status([{ role: "user", content: "hello" }]).used;
    tracker.recordUsage({ prompt_tokens: 10, completion_tokens: 2 }, 1);
    expect(tracker.status([{ role: "user", content: "hello" }]).source).toBe("usage");
    tracker.setSystem("x".repeat(500));
    expect(tracker.status([{ role: "user", content: "hello" }]).used).toBeGreaterThan(before);
    expect(tracker.status([{ role: "user", content: "hello" }]).source).toBe("estimate");
  });

  test("MCP initialize falls back only for protocol-version errors", async () => {
    let initializeCalls = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: unknown; method?: string };
        if (body.method === "initialize") {
          initializeCalls++;
          return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32600, message: "auth denied" } });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });
    try {
      mkdirSync(join(home, ".mte"), { recursive: true });
      writeFileSync(
        join(home, ".mte", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            bad: { url: `http://127.0.0.1:${server.port}/mcp`, timeoutMs: 1000, allowInsecureLoopback: true },
          },
        }),
      );
      const manager: McpManager = await createMcpManager({
        cwd,
        home,
        allowProject: false,
        defaultStartup: "eager",
        timeoutMs: 1000,
      });
      expect(manager.servers()[0]!.status).toBe("error");
      expect(initializeCalls).toBe(1);
      await manager.close();
    } finally {
      server.stop(true);
    }
  });
});
