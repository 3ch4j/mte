// Step 6d subagent tests: sequential research/worker profiles, approvals, model resolution, abort, caps, events, transcripts.
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, type AgentEvent } from "../src/agent.ts";
import type { AssistantMessage, Message, Provider, ToolCall, Usage } from "../src/provider.ts";
import { clampMaxTurns, runSubagent, type SubagentOpts } from "../src/subagent.ts";
import type { TaskBridge, TaskItem } from "../src/tasks.ts";
import { edit } from "../src/tools/edit.ts";
import { isToolDangerous, type Tool, type ToolCtx } from "../src/tools/guard.ts";
import { memory } from "../src/tools/memory.ts";
import { read } from "../src/tools/read.ts";
import { subagent } from "../src/tools/subagent.ts";
import { task } from "../src/tools/task.ts";
import { write } from "../src/tools/write.ts";

type Reply = { content?: string | null; calls?: ToolCall[]; usage?: Usage; finishReason?: string };
type Capture = { messages: Message[]; tools: string[] };

function scripted(replies: Reply[], captures?: Capture[]): Provider {
  let i = 0;
  return async function* (messages, schemas, signal) {
    captures?.push({
      messages: messages.map((m) => ({ ...m })),
      tools: schemas.map((s) => s.function.name),
    });
    const r = replies[i++];
    if (!r) throw new Error("unexpected provider call");
    if (signal.aborted) throw new Error("aborted");
    if (r.content) yield { type: "text", delta: r.content };
    const message: AssistantMessage = {
      role: "assistant",
      content: r.calls?.length ? (r.content ?? null) : (r.content ?? ""),
      ...(r.calls?.length && { tool_calls: r.calls }),
    };
    yield {
      type: "done",
      message,
      finishReason: r.finishReason ?? (r.calls?.length ? "tool_calls" : "stop"),
      ...(r.usage && { usage: r.usage }),
    };
  };
}

const call = (id: string, name: string, args: unknown): ToolCall => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

const stub = (name: string, extra: Partial<Tool> = {}): Tool => ({
  name,
  description: `stub tool ${name}`,
  parameters: { type: "object", properties: {} },
  async run() {
    return `${name}:ok`;
  },
  ...extra,
});

const ctx = (extra: Partial<ToolCtx> = {}): ToolCtx => ({
  cwd: "/tmp",
  signal: new AbortController().signal,
  ...extra,
});

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "mte-subagent-"));
}

const allActiveTools = (): Tool[] => [
  read,
  edit,
  write,
  task,
  memory,
  stub("shell"),
  stub("skill"),
  stub("search"),
  stub("glob"),
  stub("web"),
  stub("echo"),
  subagent,
];

describe("L1 contract basics", () => {
  test("tool schema, defaults, validation, dangerous predicate and missing runner", async () => {
    expect(subagent.name).toBe("subagent");
    expect(subagent.description.length).toBeGreaterThanOrEqual(10);
    expect(subagent.requiresApproval).toBe(false);
    const params = subagent.parameters as any;
    expect(params.required).toEqual(["task"]);
    expect(Object.keys(params.properties).sort()).toEqual(["context", "max_turns", "model", "profile", "task"]);
    expect(params.properties.profile.enum).toEqual(["research", "worker"]);
    expect(isToolDangerous(subagent, { profile: "worker" })).toBe(true);
    expect(isToolDangerous(subagent, { profile: "research" })).toBe(false);
    expect(isToolDangerous(subagent, {})).toBe(false);

    await expect(subagent.run({ task: "x" }, ctx())).rejects.toThrow(
      "subagent runner is not available in this context",
    );

    const seen: any[] = [];
    const hookCtx = ctx({
      runSubagent: async (args) => {
        seen.push(args);
        return "ok";
      },
    });
    expect(await subagent.run({ task: "  find files  " }, hookCtx)).toBe("ok");
    expect(seen[0]).toMatchObject({ profile: "research", task: "find files", max_turns: 20 });

    await subagent.run(
      { profile: "worker", task: "do", context: "ctx", model: " m ", max_turns: 2.9 },
      hookCtx,
    );
    expect(seen[1]).toEqual({ profile: "worker", task: "do", context: "ctx", model: "m", max_turns: 2 });

    await subagent.run({ task: "t", max_turns: 0 }, hookCtx);
    expect(seen[2]!.max_turns).toBe(1);
    await subagent.run({ task: "t", max_turns: 999 }, hookCtx);
    expect(seen[3]!.max_turns).toBe(50);

    await expect(subagent.run({ profile: "boss", task: "t" }, hookCtx)).rejects.toThrow(/profile/);
    await expect(subagent.run({ task: "   " }, hookCtx)).rejects.toThrow(/task/);
    await expect(subagent.run({ task: "t", max_turns: "5" }, hookCtx)).rejects.toThrow(/max_turns/);
    expect(seen).toHaveLength(4);

    expect(clampMaxTurns(undefined)).toBe(20);
    expect(clampMaxTurns(0)).toBe(1);
    expect(clampMaxTurns(100)).toBe(50);
    expect(clampMaxTurns(2.9)).toBe(2);
  });

  test("research runs with read-only tools, auto-approves, and returns a prefixed report", async () => {
    const dir = await tempDir();
    try {
      await writeFile(join(dir, "a.txt"), "hello\n");
      const captures: Capture[] = [];
      const events: AgentEvent[] = [];
      let approves = 0;
      const result = await runSubagent({
        profile: "research",
        task: "read a.txt and report",
        cwd: dir,
        tools: allActiveTools(),
        providerFor: (model) => {
          expect(model).toBe("active-model");
          return scripted(
            [{ calls: [call("c1", "read", { path: "a.txt" })] }, { content: "The file says hello." }],
            captures,
          );
        },
        model: "active-model",
        signal: new AbortController().signal,
        approve: async () => {
          approves++;
          return "yes";
        },
        onEvent: (e) => events.push(e),
      });

      expect([...captures[0]!.tools].sort()).toEqual(["glob", "memory", "read", "search", "skill", "web"]);
      expect(captures[0]!.messages[0]).toMatchObject({ role: "system" });
      expect((captures[0]!.messages[0] as { content: string }).content).toContain("read-only");
      expect(approves).toBe(0);
      expect(result).toBe("[subagent:research · 2 turns]\nThe file says hello.");

      expect(events.map((e) => e.type)).toEqual([
        "subagent_start",
        "subagent_tool",
        "subagent_tool",
        "subagent_end",
      ]);
      expect(events.some((e) => e.type === "text")).toBe(false);
      expect(events[0]).toMatchObject({ type: "subagent_start", profile: "research", model: "active-model", task: "read a.txt and report" });
      expect(events[1]).toMatchObject({ type: "subagent_tool", phase: "start", call: { id: "c1" } });
      expect(events[2]).toMatchObject({ type: "subagent_tool", phase: "end", call: { id: "c1" } });
      expect(events[3]).toMatchObject({ type: "subagent_end", profile: "research", turns: 2 });
      expect((events[3] as Extract<AgentEvent, { type: "subagent_end" }>).error).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("worker sees full tools except subagent, delegates edit approval, and edits in cwd", async () => {
    const dir = await tempDir();
    try {
      await writeFile(join(dir, "note.txt"), "old\n");
      const captures: Capture[] = [];
      const events: AgentEvent[] = [];
      const approvals: { call: ToolCall; tool: Tool; signal: AbortSignal }[] = [];
      const result = await runSubagent({
        profile: "worker",
        task: "change old to new",
        cwd: dir,
        tools: allActiveTools(),
        providerFor: (model) => {
          expect(model).toBe("sub-model");
          return scripted(
            [
              { calls: [call("e1", "edit", { path: "note.txt", old_string: "old", new_string: "new" })] },
              { content: "Edited note.txt." },
            ],
            captures,
          );
        },
        model: "active-model",
        subagentModel: "sub-model",
        approve: async (c, tool, signal) => {
          approvals.push({ call: c, tool, signal });
          return "yes";
        },
        onEvent: (e) => events.push(e),
      });

      expect(captures[0]!.tools).toContain("task");
      expect(captures[0]!.tools).toContain("edit");
      expect(captures[0]!.tools).toContain("write");
      expect(captures[0]!.tools).toContain("echo");
      expect(captures[0]!.tools).not.toContain("subagent");
      expect(approvals).toHaveLength(1);
      expect(approvals[0]!.call.function.name).toBe("edit");
      expect(approvals[0]!.tool.name).toBe("edit");
      expect(approvals[0]!.signal.aborted).toBe(false);
      expect(await readFile(join(dir, "note.txt"), "utf8")).toBe("new\n");
      expect(result).toBe("[subagent:worker · 2 turns]\nEdited note.txt.");
      expect(events.some((e) => e.type === "subagent_tool" && e.call.id === "e1")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("worker task and skill hooks use the parent's live bridge and callback", async () => {
    const dir = await tempDir();
    try {
      let list: TaskItem[] = [];
      const bridge: TaskBridge = {
        get: () => list,
        set: (next) => {
          list = [...next];
        },
      };
      let skillsChanged = 0;
      const skillStub: Tool = {
        name: "skill",
        description: "trigger the skill refresh hook",
        parameters: { type: "object", properties: {} },
        async run(_args, toolCtx) {
          await toolCtx.onSkillsChanged?.();
          return "saved";
        },
      };
      const result = await runSubagent({
        profile: "worker",
        task: "update tasks",
        cwd: dir,
        tools: [task, skillStub],
        providerFor: () =>
          scripted([
            {
              calls: [
                call("t1", "task", { action: "set", tasks: [{ id: "a", title: "Do thing", status: "in_progress" }] }),
                call("s1", "skill", {}),
              ],
            },
            { content: "tasks updated" },
          ]),
        model: "m",
        tasks: bridge,
        onSkillsChanged: () => {
          skillsChanged++;
        },
      });
      expect(list).toEqual([{ id: "a", title: "Do thing", status: "in_progress" }]);
      expect(skillsChanged).toBe(1);
      expect(result).toBe("[subagent:worker · 2 turns]\ntasks updated");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("model resolution prefers modelOverride, then subagentModel, then active model", async () => {
    const dir = await tempDir();
    try {
      const seen: string[] = [];
      const run = async (extra: Partial<SubagentOpts>) => {
        const result = await runSubagent({
          profile: "research",
          task: "t",
          cwd: dir,
          tools: [read],
          providerFor: (model) => {
            seen.push(model);
            return scripted([{ content: "ok" }]);
          },
          model: "active-model",
          ...extra,
        });
        expect(result).toContain("ok");
      };
      await run({ modelOverride: "call-model", subagentModel: "sub-model" });
      await run({ subagentModel: "sub-model" });
      await run({});
      expect(seen).toEqual(["call-model", "sub-model", "active-model"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("writes a 0o600 transcript with metadata, aggregated usage and messages", async () => {
    const dir = await tempDir();
    const live = join(dir, "session.live");
    try {
      await writeFile(join(dir, "a.txt"), "content\n");
      const events: AgentEvent[] = [];
      const u1: Usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cached_tokens: 4 };
      const u2: Usage = { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 };
      await runSubagent({
        profile: "research",
        task: "inspect a.txt",
        cwd: dir,
        tools: [read],
        providerFor: () =>
          scripted([
            { calls: [call("r1", "read", { path: "a.txt" })], usage: u1 },
            { content: "done report", usage: u2 },
          ]),
        model: "m1",
        liveDir: live,
        onEvent: (e) => events.push(e),
      });

      const start = events.find((e) => e.type === "subagent_start") as Extract<AgentEvent, { type: "subagent_start" }>;
      expect(start.id).toHaveLength(8);
      const path = join(live, "subagents", `${start.id}.json`);
      const st = await stat(path);
      if (process.platform !== "win32") expect(st.mode & 0o777).toBe(0o600);
      const dirStat = await stat(join(live, "subagents"));
      if (process.platform !== "win32") expect(dirStat.mode & 0o777).toBe(0o700);
      const data = JSON.parse(await readFile(path, "utf8"));
      expect(data.id).toBe(start.id);
      expect(data.profile).toBe("research");
      expect(data.model).toBe("m1");
      expect(data.task).toBe("inspect a.txt");
      expect(data.turns).toBe(2);
      expect(data.status).toBe("done");
      expect(data.usage).toEqual({ prompt_tokens: 30, completion_tokens: 5, total_tokens: 35, cached_tokens: 4 });
      expect(data.messages[0]).toMatchObject({ role: "user", content: "inspect a.txt" });
      expect(data.messages.some((m: Message) => m.role === "tool")).toBe(true);
      expect(data.messages.some((m: Message) => m.role === "assistant")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("parent createAgent gates worker in /plan and skips upfront approval for worker spawn", async () => {
    const dir = await tempDir();
    try {
      const events: AgentEvent[] = [];
      const ran: string[] = [];
      const planAgent = createAgent({
        provider: scripted([
          { calls: [call("w1", "subagent", { profile: "worker", task: "do" }), call("r1", "subagent", { profile: "research", task: "look" })] },
          { content: "finished" },
        ]),
        tools: [subagent],
        cwd: dir,
        readOnlyMode: () => true,
        runSubagent: async (args) => {
          ran.push(args.profile);
          return `ran ${args.profile}`;
        },
        approve: async () => {
          throw new Error("approve must not be called");
        },
        onEvent: (e) => events.push(e),
      });
      await planAgent.prompt("go");
      expect(ran).toEqual(["research"]);
      const ends = events.filter((e) => e.type === "tool_end") as Extract<AgentEvent, { type: "tool_end" }>[];
      expect(ends).toHaveLength(2);
      expect(ends[0]!.error).toBe(true);
      expect(ends[0]!.result).toContain("blocked in plan (read-only) mode");
      expect(ends[1]!.error).toBe(false);
      expect(ends[1]!.result).toBe("ran research");

      let approvals = 0;
      const normalAgent = createAgent({
        provider: scripted([
          { calls: [call("w2", "subagent", { profile: "worker", task: "do" })] },
          { content: "finished" },
        ]),
        tools: [subagent],
        cwd: dir,
        runSubagent: async () => "ran worker",
        approve: async () => {
          approvals++;
          return "yes";
        },
        onEvent: () => {},
      });
      await normalAgent.prompt("go");
      expect(approvals).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("L2 format, framing and bounds", () => {
  test("clips large reports and keeps a compact start/tool/end event sequence", async () => {
    const dir = await tempDir();
    try {
      const events: AgentEvent[] = [];
      const result = await runSubagent({
        profile: "research",
        task: "big",
        cwd: dir,
        tools: [read],
        providerFor: () => scripted([{ content: "a".repeat(40_000) }]),
        model: "m",
        onEvent: (e) => events.push(e),
      });
      expect(result.length).toBeLessThanOrEqual(30_000);
      expect(result.startsWith("[subagent:research · 1 turn]\n")).toBe(true);
      expect(result).toContain("[clipped");
      expect(events.map((e) => e.type)).toEqual(["subagent_start", "subagent_end"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("child message framing includes context and joins tool results", async () => {
    const dir = await tempDir();
    try {
      const captures: Capture[] = [];
      await runSubagent({
        profile: "research",
        task: "t",
        context: "background info",
        cwd: dir,
        tools: [stub("read")],
        providerFor: () =>
          scripted(
            [{ calls: [call("c1", "read", {})] }, { content: "ok" }],
            captures,
          ),
        model: "m",
      });
      const user = captures[0]!.messages.find((m) => m.role === "user") as { content: string };
      expect(user.content).toBe("t\n\nContext:\nbackground info");
      expect(captures[1]!.messages.some((m) => m.role === "tool" && m.tool_call_id === "c1")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("L3 errors, abort and recovery", () => {
  test("parent abort cancels child mid-stream and emits subagent_end with error", async () => {
    const dir = await tempDir();
    try {
      const ctl = new AbortController();
      const events: AgentEvent[] = [];
      let started!: () => void;
      const startedP = new Promise<void>((resolve) => {
        started = resolve;
      });
      const hanging: Provider = async function* (_messages, _tools, signal) {
        started();
        if (signal.aborted) throw new Error("aborted");
        yield { type: "text", delta: "partial " };
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) return reject(new Error("aborted"));
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      };
      const pending = runSubagent({
        profile: "research",
        task: "wait",
        cwd: dir,
        tools: [read],
        providerFor: () => hanging,
        model: "m",
        signal: ctl.signal,
        onEvent: (e) => events.push(e),
      });
      await startedP;
      ctl.abort();
      await expect(pending).rejects.toThrow("subagent research aborted");
      expect(events.map((e) => e.type)).toEqual(["subagent_start", "subagent_end"]);
      const end = events.at(-1) as Extract<AgentEvent, { type: "subagent_end" }>;
      expect(end.error).toBe("aborted");
      expect(end.turns).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("parent abort cancels child mid-tool cleanly", async () => {
    const dir = await tempDir();
    try {
      const ctl = new AbortController();
      const events: AgentEvent[] = [];
      let started!: () => void;
      const startedP = new Promise<void>((resolve) => {
        started = resolve;
      });
      const slow: Tool = {
        name: "slow",
        description: "wait until aborted",
        parameters: { type: "object", properties: {} },
        async run(_args, toolCtx) {
          started();
          return new Promise<string>((_resolve, reject) => {
            if (toolCtx.signal.aborted) return reject(new Error("aborted"));
            toolCtx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
      };
      const pending = runSubagent({
        profile: "worker",
        task: "slow",
        cwd: dir,
        tools: [slow],
        providerFor: () => scripted([{ calls: [call("s1", "slow", {})] }]),
        model: "m",
        signal: ctl.signal,
        onEvent: (e) => events.push(e),
      });
      await startedP;
      ctl.abort();
      await expect(pending).rejects.toThrow("subagent worker aborted");
      expect(events.some((e) => e.type === "subagent_tool" && e.phase === "start")).toBe(true);
      const end = events.at(-1) as Extract<AgentEvent, { type: "subagent_end" }>;
      expect(end.type).toBe("subagent_end");
      expect(end.error).toBe("aborted");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("max_turns and abort are handled before any model call when already aborted", async () => {
    const dir = await tempDir();
    try {
      let called = 0;
      const provider: Provider = async function* () {
        called++;
        yield { type: "done", message: { role: "assistant", content: "no" }, finishReason: "stop" };
      };
      const ctl = new AbortController();
      ctl.abort();
      await expect(
        runSubagent({
          profile: "research",
          task: "t",
          cwd: dir,
          tools: [read],
          providerFor: () => provider,
          model: "m",
          signal: ctl.signal,
        }),
      ).rejects.toThrow("subagent research aborted");
      expect(called).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("max turns without a final answer is a clean error and clamping applies", async () => {
    const dir = await tempDir();
    try {
      const makeLoop = (counter: { calls: number }): Provider =>
        async function* () {
          counter.calls++;
          yield {
            type: "done",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [call(`c${counter.calls}`, "echo", {})],
            },
            finishReason: "tool_calls",
          };
        };
      const counter = { calls: 0 };
      const events: AgentEvent[] = [];
      await expect(
        runSubagent({
          profile: "worker",
          task: "loop",
          cwd: dir,
          tools: [stub("echo")],
          providerFor: () => makeLoop(counter),
          model: "m",
          maxTurns: 2,
          onEvent: (e) => events.push(e),
        }),
      ).rejects.toThrow("subagent worker reached max turns (2) without a final answer");
      expect(counter.calls).toBe(2);
      const end = events.at(-1) as Extract<AgentEvent, { type: "subagent_end" }>;
      expect(end.error).toContain("max turns (2)");

      const zeroCounter = { calls: 0 };
      await expect(
        runSubagent({
          profile: "worker",
          task: "loop",
          cwd: dir,
          tools: [stub("echo")],
          providerFor: () => makeLoop(zeroCounter),
          model: "m",
          maxTurns: 0,
        }),
      ).rejects.toThrow("subagent worker reached max turns (1) without a final answer");
      expect(zeroCounter.calls).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("provider error yields a clear failure and transcript status error", async () => {
    const dir = await tempDir();
    const live = join(dir, "s.live");
    try {
      const events: AgentEvent[] = [];
      const failing: Provider = async function* () {
        throw new Error("boom");
      };
      await expect(
        runSubagent({
          profile: "research",
          task: "fail",
          cwd: dir,
          tools: [read],
          providerFor: () => failing,
          model: "m",
          liveDir: live,
          onEvent: (e) => events.push(e),
        }),
      ).rejects.toThrow("subagent research failed: boom");
      const end = events.at(-1) as Extract<AgentEvent, { type: "subagent_end" }>;
      expect(end.type).toBe("subagent_end");
      expect(end.error).toContain("boom");
      const start = events.find((e) => e.type === "subagent_start") as Extract<AgentEvent, { type: "subagent_start" }>;
      const data = JSON.parse(await readFile(join(live, "subagents", `${start.id}.json`), "utf8"));
      expect(data.status).toBe("error");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
