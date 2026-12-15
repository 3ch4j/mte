// Offline tests for Step 6a (tasks & /plan seams) written from docs/plan-step-6-capabilities.md §3.1/§4/§7.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, type AgentEvent, type Approval } from "../src/agent.ts";
import type { AssistantMessage, Message, Provider, ToolCall } from "../src/provider.ts";
import { createSession, loadSession } from "../src/session.ts";
import {
  MAX_NOTE_CHARS, MAX_TASKS, MAX_TITLE_CHARS, clearTasks, countTasks, formatTaskList, formatTasksForContext, setTasks,
  updateTask, validateTaskList, writeTasksMirror, type TaskBridge,
} from "../src/tasks.ts";
import { isToolDangerous, type Tool } from "../src/tools/guard.ts";
import { task as taskTool } from "../src/tools/task.ts";

let root: string;
let cwd: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "step6-tasks-")));
  cwd = join(root, "project");
  home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
});
afterEach(() => {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
});

const ctx = (bridge?: TaskBridge) => ({ cwd, signal: new AbortController().signal, tasks: bridge });
const fail = (p: Promise<unknown>) => p.then(() => { throw new Error("expected rejection"); }, (e: Error) => e);
const call = (id: string, name: string, args: object): ToolCall => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
function scripted(replies: { content?: string; calls?: ToolCall[] }[]): Provider {
  return async function* (messages) {
    const r = replies.shift();
    if (!r) throw new Error("unexpected provider call");
    if (r.content) yield { type: "text", delta: r.content };
    const message: AssistantMessage = { role: "assistant", content: r.content ?? (r.calls?.length ? null : ""), ...(r.calls?.length && { tool_calls: r.calls }) };
    yield { type: "done", message, finishReason: r.calls?.length ? "tool_calls" : "stop" };
  };
}
const roles = (m: readonly Message[]) => m.map((x) => x.role);

describe("L1 contract basics", () => {
  test("setTasks assigns t1..tN, normalizes whitespace, defaults status pending, and skips supplied ids", () => {
    const tasks = setTasks([
      { title: "  first\nline  " },
      { id: "t1", title: "explicit", status: "in_progress", note: "n\r\nx" },
      { id: "custom_1", title: "third", status: "done" },
      { title: "fourth", status: "blocked" },
    ]);
    expect(tasks).toEqual([
      { id: "t2", title: "first line", status: "pending" },
      { id: "t1", title: "explicit", status: "in_progress", note: "n x" },
      { id: "custom_1", title: "third", status: "done" },
      { id: "t3", title: "fourth", status: "blocked" },
    ]);
    expect(clearTasks()).toEqual([]);
    expect(countTasks(tasks)).toEqual({ total: 4, pending: 1, in_progress: 1, done: 1, blocked: 1 });
  });

  test("formatTaskList and formatTasksForContext", () => {
    expect(formatTaskList([])).toBe("no active tasks");
    expect(formatTasksForContext([])).toBeUndefined();
    const tasks = setTasks([{ id: "a", title: "A", status: "done", note: "ok" }, { id: "b", title: "B", status: "blocked" }]);
    expect(formatTaskList(tasks)).toBe("- [x] a: A — ok\n- [!] b: B");
    expect(formatTasksForContext(tasks)).toBe("[tasks: 1/2 done]\n- [x] a: A — ok\n- [!] b: B");
  });

  test("updateTask updates/clears one task preserving order and rejects unknown id/empty patch", () => {
    const tasks = setTasks([{ id: "a", title: "A", note: "old" }, { id: "b", title: "B" }]);
    const next = updateTask(tasks, { id: "a", status: "done", note: null });
    expect(next).toEqual([{ id: "a", title: "A", status: "done" }, { id: "b", title: "B", status: "pending" }]);
    expect(tasks[0]!.note).toBe("old"); // pure
    expect(updateTask(tasks, { id: "a", note: "" })[0]!.note).toBeUndefined();
    expect(() => updateTask(tasks, { id: "zzz", status: "done" })).toThrow('unknown task id "zzz"');
    expect(() => updateTask(tasks, { id: "a" })).toThrow("update requires at least one of: status, title, note");
  });

  test("task tool set/update/clear uses ctx.tasks and returns documented text", async () => {
    let current = setTasks([]);
    const bridge: TaskBridge = { get: () => current, set: (n) => { current = n; } };
    const setOut = await taskTool.run({ action: "set", tasks: [{ title: "one" }, { title: "two", status: "done" }] }, ctx(bridge));
    expect(setOut).toBe("tasks updated (2 total, 1 done)\n- [ ] t1: one\n- [x] t2: two");
    const upOut = await taskTool.run({ action: "update", id: "t1", status: "in_progress", note: "now" }, ctx(bridge));
    expect(upOut).toBe("task t1 updated\n- [~] t1: one — now\n- [x] t2: two");
    expect(await taskTool.run({ action: "clear" }, ctx(bridge))).toBe("tasks cleared");
    expect(current).toEqual([]);
    expect(taskTool.dangerous).toBeFalsy();
  });

  test("readOnlyMode blocks dangerous tools fail-closed before approve/tool and keeps paired results", async () => {
    let approvals = 0;
    let ran = 0;
    const shell: Tool = {
      name: "shell", description: "shell", parameters: { type: "object" }, dangerous: true,
      async run() { ran++; return "ran"; },
    };
    const events: AgentEvent[] = [];
    const agent = createAgent({
      provider: scripted([{ calls: [call("c1", "shell", { command: "echo hi" })] }, { content: "done" }]),
      tools: [shell], cwd, readOnlyMode: () => true,
      approve: async () => { approvals++; return "always"; }, onEvent: (e) => events.push(e),
    });
    await agent.prompt("go");
    expect(approvals).toBe(0);
    expect(ran).toBe(0);
    const toolMsg = agent.messages.find((m) => m.role === "tool") as Extract<Message, { role: "tool" }>;
    expect(toolMsg.tool_call_id).toBe("c1");
    expect(toolMsg.content).toContain('Error: tool "shell" is blocked in plan (read-only) mode. Tell the user when ready to exit /plan mode.');
    expect(roles(agent.messages)).toEqual(["user", "assistant", "tool", "assistant"]);
  });

  test("session persists tasks entries and activeTasks survives load/resume/undo-like head moves", async () => {
    const s = await createSession({ cwd, model: "m", home });
    const before = s.leafId();
    await s.appendMessage({ role: "user", content: "hi" });
    const tasks = setTasks([{ title: "persist me", status: "done" }]);
    await s.appendTasks(tasks);
    const loaded = await loadSession(s.path);
    expect(loaded.activeTasks()).toEqual(tasks);
    const rebuilt = await loadSession(s.path);
    await rebuilt.moveHead(before, "undo");
    expect(rebuilt.activeTasks()).toEqual([]);
  });

  test("writeTasksMirror writes atomic 0o600 JSON with version and tasks", async () => {
    const live = join(root, "live");
    const tasks = setTasks([{ id: "a", title: "A", status: "in_progress" }]);
    await writeTasksMirror(live, tasks, new Date("2026-12-15T00:00:00.000Z"));
    const data = JSON.parse(readFileSync(join(live, "tasks.json"), "utf8"));
    expect(data).toEqual({ version: 1, updatedAt: "2026-12-15T00:00:00.000Z", tasks });
    if (process.platform !== "win32") expect(statSync(join(live, "tasks.json")).mode & 0o777).toBe(0o600);
  });
});

describe("L2 format and framing", () => {
  test("setTasks rejects > max and validates limits with exact messages", () => {
    expect(() => setTasks("x" as any)).toThrow("tasks must be an array");
    expect(() => setTasks(Array.from({ length: MAX_TASKS + 1 }, (_, i) => ({ title: `t${i}` })))).toThrow(`too many tasks (max ${MAX_TASKS})`);
    expect(() => setTasks([{ title: "  \n " }])).toThrow("task at index 0: title must be a non-empty string");
    expect(() => setTasks([{ title: "x".repeat(MAX_TITLE_CHARS + 1) }])).toThrow(`task at index 0: title exceeds ${MAX_TITLE_CHARS} chars`);
    expect(() => setTasks([{ title: "ok", note: "x".repeat(MAX_NOTE_CHARS + 1) }])).toThrow(`task at index 0: note exceeds ${MAX_NOTE_CHARS} chars`);
    expect(() => setTasks([{ title: "ok", status: "nope" as any }])).toThrow('invalid task status "nope" (must be pending, in_progress, done, or blocked)');
    expect(() => setTasks([{ id: "t1", title: "a" }, { id: "t1", title: "b" }])).toThrow('duplicate task id "t1"');
  });

  test("update validation mirrors set, note null/empty clears, title/status validated", () => {
    const t = setTasks([{ id: "a", title: "A" }]);
    expect(() => updateTask(t, { id: "a", title: "" })).toThrow("title must be a non-empty string");
    expect(() => updateTask(t, { id: "a", title: "x".repeat(201) })).toThrow("title exceeds 200 chars");
    expect(() => updateTask(t, { id: "a", status: "bad" as any })).toThrow('invalid task status "bad"');
    expect(updateTask(t, { id: "a", title: "B\nC" })[0]!.title).toBe("B C");
  });

  test("validateTaskList accepts good arrays and rejects corrupt entries", () => {
    const good = setTasks([{ id: "a", title: "A", note: "n" }]);
    expect(validateTaskList(good)).toEqual(good);
    expect(validateTaskList([])).toEqual([]);
    expect(validateTaskList({})).toBeUndefined();
    expect(validateTaskList([{ id: "bad id", title: "A", status: "pending" }])).toBeUndefined();
    expect(validateTaskList([{ id: "a", title: "", status: "pending" }])).toBeUndefined();
    expect(validateTaskList([{ id: "a", title: "A", status: "mystery" }])).toBeUndefined();
    expect(validateTaskList(Array.from({ length: 31 }, (_, i) => ({ id: `t${i}`, title: "x", status: "pending" })))).toBeUndefined();
  });

  test("task tool argument errors match contract", async () => {
    const bridge: TaskBridge = { get: () => [], set: () => {} };
    expect((await fail(taskTool.run({}, ctx(bridge)))).message).toBe('argument "action" must be one of: set, update, clear');
    expect((await fail(taskTool.run({ action: "bogus" }, ctx(bridge)))).message).toBe('argument "action" must be one of: set, update, clear');
    expect((await fail(taskTool.run({ action: "set" }, ctx(bridge)))).message).toBe('argument "tasks" is required and must be an array');
    expect((await fail(taskTool.run({ action: "update", status: "done" }, ctx(bridge)))).message).toBe('argument "id" is required and must be a string');
    expect((await fail(taskTool.run({ action: "clear" }, ctx()))).message).toBe("task store is not available in this context");
  });

  test("ephemeral meter hook receives task/plan additions without mutating messages", async () => {
    const sent: Message[][] = [];
    const provider: Provider = async function* (messages) {
      sent.push(messages);
      yield { type: "done", message: { role: "assistant", content: "ok" }, finishReason: "stop" };
    };
    const agent = createAgent({
      provider, tools: [], cwd,
      formatContextMeter: () => "[context: 1/9] · mode: plan (read-only)\n[tasks: 1/1 done]\n- [x] t1: done",
      approve: async () => "yes", onEvent: () => {},
    });
    await agent.prompt("hi");
    expect((sent[0]!.at(-1) as any).content).toContain("mode: plan (read-only)");
    expect(agent.messages[0]!.content).toBe("hi");
  });
});

describe("L3 errors, security and recovery", () => {
  test("corrupt tasks JSONL entry is skipped by activeTasks, previous valid one survives", async () => {
    const s = await createSession({ cwd, model: "m", home });
    const good = setTasks([{ title: "good" }]);
    await s.appendTasks(good);
    // Append a corrupt line manually inside the active lineage via a raw file edit is not needed: load a crafted file.
    const line = JSON.stringify({ id: "bad-entry", parentId: s.leafId(), ts: new Date().toISOString(), type: "tasks", tasks: [{ id: "bad id", title: "x", status: "pending" }] });
    writeFileSync(s.path, readFileSync(s.path, "utf8") + line + "\n");
    const loaded = await loadSession(s.path);
    expect(loaded.activeTasks()).toEqual(good);
  });

  test("writeTasksMirror is best-effort when live dir is unwritable", async () => {
    const file = join(root, "not-a-dir");
    writeFileSync(file, "x");
    await expect(writeTasksMirror(file, setTasks([{ title: "x" }]))).resolves.toBeUndefined();
  });

  test("plan mode still blocks after a dangerous tool was approved with always", async () => {
    let always = false;
    let ran = 0;
    const write: Tool = {
      name: "write", description: "write", parameters: { type: "object" }, dangerous: true,
      async run() { ran++; return "wrote"; },
    };
    const events: AgentEvent[] = [];
    const agent = createAgent({
      provider: scripted([
        { calls: [call("c1", "write", { path: "x", content: "1" })] },
        { calls: [call("c2", "write", { path: "x", content: "2" })] },
        { content: "ok" },
      ]),
      tools: [write], cwd,
      readOnlyMode: () => always,
      approve: async () => { always = true; return "yes"; },
      onEvent: (e) => events.push(e),
    });
    await agent.prompt("first");
    expect(ran).toBe(1);
    const second = agent.messages.filter((m) => m.role === "tool").at(-1) as Extract<Message, { role: "tool" }>;
    expect(second.tool_call_id).toBe("c2");
    expect(second.content).toContain("blocked in plan (read-only) mode");
  });

  test("conditional dangerous is evaluated per call and fails closed on throw", () => {
    const cond: Tool = { name: "x", description: "x", parameters: {}, dangerous: (args) => args?.profile === "worker", async run() { return ""; } };
    expect(isToolDangerous(cond, { profile: "research" })).toBe(false);
    expect(isToolDangerous(cond, { profile: "worker" })).toBe(true);
    const broken: Tool = { name: "y", description: "y", parameters: {}, dangerous: () => { throw new Error("boom"); }, async run() { return ""; } };
    expect(isToolDangerous(broken, {})).toBe(true);
  });
});

describe("L4 real-world edges", () => {
  test("dynamic tools registry is refreshed between turns without recreating the agent", async () => {
    let tools: Tool[] = [{ name: "one", description: "one", parameters: { type: "object" }, async run() { return "1"; } }];
    const seen: string[][] = [];
    const provider: Provider = async function* (_messages, schemas) {
      seen.push(schemas.map((s) => s.function.name));
      const last = (provider as any).n = ((provider as any).n ?? 0) + 1;
      if (last === 1) yield { type: "done", message: { role: "assistant", content: `got ${seen.length}` }, finishReason: "stop" };
      else yield { type: "done", message: { role: "assistant", content: "ok" }, finishReason: "stop" };
    };
    const agent = createAgent({ provider, tools: () => tools, cwd, approve: async () => "yes", onEvent: () => {} });
    await agent.prompt("a");
    tools = [...tools, { name: "two", description: "two", parameters: { type: "object" }, async run() { return "2"; } }];
    await agent.prompt("b");
    expect(seen).toEqual([["one"], ["one", "two"]]);
  });

  test("only user-approved always bypass is remembered for the tool name; readOnly gate beats it", async () => {
    const events: AgentEvent[] = [];
    let plan = false;
    let approvals: Approval[] = ["always"];
    const shell: Tool = { name: "shell", description: "shell", parameters: {}, dangerous: true, async run() { return "ok"; } };
    const agent = createAgent({
      provider: scripted([{ calls: [call("c1", "shell", {})] }, { calls: [call("c2", "shell", {})] }, { content: "done" }]),
      tools: [shell], cwd, readOnlyMode: () => plan,
      approve: async () => approvals.shift() ?? "no",
      onEvent: (e) => events.push(e),
    });
    await agent.prompt("go");
    expect(agent.messages.filter((m) => m.role === "tool").map((m) => m.content)).toEqual(["ok", "ok"]);
    plan = true;
    const events2: AgentEvent[] = [];
    const agent2 = createAgent({
      provider: scripted([{ calls: [call("c3", "shell", {})] }, { content: "done" }]),
      tools: [shell], cwd, readOnlyMode: () => plan, approve: async () => "always", onEvent: (e) => events2.push(e),
    });
    // always is per agent instance; verify approval is not even called in plan mode.
    let asked = 0;
    const agent3 = createAgent({
      provider: scripted([{ calls: [call("c4", "shell", {})] }, { content: "done" }]),
      tools: [shell], cwd, readOnlyMode: () => true, approve: async () => { asked++; return "always"; }, onEvent: () => {},
    });
    await agent3.prompt("go");
    expect(asked).toBe(0);
  });

  test("source tasks round-trip through onMessage/onEvent and mirrored tasks.json", async () => {
    const live = join(root, "sess.live");
    let current = setTasks([]);
    const events: AgentEvent[] = [];
    const bridge: TaskBridge = {
      get: () => current,
      async set(next) { current = next; await writeTasksMirror(live, next); events.push({ type: "tasks", tasks: next }); },
    };
    const agent = createAgent({
      provider: scripted([
        { calls: [call("c1", "task", { action: "set", tasks: [{ title: "one" }, { title: "two", status: "done" }] })] },
        { content: "done" },
      ]),
      tools: [taskTool], cwd, tasks: bridge, approve: async () => "yes", onEvent: (e) => events.push(e),
    });
    await agent.prompt("plan");
    expect(current.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(JSON.parse(readFileSync(join(live, "tasks.json"), "utf8")).tasks).toEqual(current);
    expect(events.some((e) => e.type === "tasks")).toBe(true);
  });
});
