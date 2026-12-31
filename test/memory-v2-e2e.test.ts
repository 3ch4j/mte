// Black-box E2E REPL tests for Memory v2 (docs/plan-memory-v2.md §3.4, §7).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readShard } from "../src/memory.ts";

type ToolCall = { id: string; name: string; arguments: string };
type Reply = { text?: string; toolCalls?: ToolCall[] };

function fakeRouter(replies: Reply[]) {
  const bodies: { messages: { role: string; content: string | null }[] }[] = [];
  let n = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
      bodies.push((await req.json()) as { messages: { role: string; content: string | null }[] });
      const rep = replies[n++] ?? { text: "ok" };
      const chunks: string[] = [];
      if (rep.text) {
        chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: rep.text } }] })}\n\n`);
      }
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
                      { index: i, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } },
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
let root: string;
let dir: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-memory-v2-e2e-")));
  dir = join(root, "project");
  home = join(root, "home");
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  Bun.spawnSync(["git", "config", "core.autocrlf", "false"], { cwd: dir });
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
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {}
});

async function repl(url: string, extra: Record<string, string> = {}) {
  const cfg = join(root, "xlr.env");
  writeFileSync(
    cfg,
    `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=fake-model\n${Object.entries(extra)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n")}\n`,
  );
  const env: Record<string, string> = { NO_COLOR: "1", HOME: home, USERPROFILE: home, TERM: "dumb" };
  for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "index.ts"), "--config", cfg], {
    cwd: dir,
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
  for (const t0 = Date.now(); !/\n› /.test(out); await Bun.sleep(20)) {
    if (Date.now() - t0 > 15_000) throw new Error(`timed out waiting for startup prompt; out:\n${out}`);
  }
  const sendAnd = async (line: string, done: RegExp, ms = 10_000) => {
    const mark = out.length;
    proc.stdin.write(line + "\n");
    proc.stdin.flush();
    for (const t0 = Date.now(); !done.test(out.slice(mark)); await Bun.sleep(20)) {
      if (Date.now() - t0 > ms)
        throw new Error(`timed out waiting for ${done} after "${line}"; out:\n${out.slice(mark)}`);
    }
    return out.slice(mark);
  };
  return { sendAnd, stop: () => proc.kill() };
}

describe("L4 E2E Memory v2 REPL & Compaction", () => {
  test("/remember global:, /memory CRUD commands, tool auto-approval, combined prompt index, and /compact ADD/SUPERSEDE flush", async () => {
    // Session 1: /remember global: & project, /memory commands, tool calls, and /compact
    // Use CONTEXT_WINDOW=10000 + multi-turn history so /compact naturally exceeds the recent window without wholeHistory.
    const huge1 = "A".repeat(12_000);
    const huge2 = "B".repeat(12_000);
    const r1 = fakeRouter([
      // Turn 1: model saves & updates via memory tool (must be auto-approved without [y/n])
      {
        toolCalls: [
          {
            id: "c1",
            name: "memory",
            arguments: JSON.stringify({ action: "save", topic: "decisions", note: "Use legacy polling" }),
          },
        ],
      },
      {
        toolCalls: [
          { id: "c2", name: "memory", arguments: JSON.stringify({ action: "recall", query: "legacy polling" }) },
        ],
      },
      { text: "Recorded and verified." },
      // Turn 2 & Turn 3: enough history above keepRecent so /compact summarizes the older turns naturally
      { text: huge1 },
      { text: huge2 },
      // Turn 4: /compact distillation returning section 6 with ADD + SUPERSEDE
      {
        text: [
          "## Goal & Invariants",
          "- Memory v2 E2E",
          "## Decisions & Rationale",
          "- Keep streaming",
          "## Files & Symbols",
          "- src/memory.ts",
          "## Verified Facts & Dead Ends",
          "- none",
          "## Active Work & Next Step",
          "- done",
          "## Durable Memory Updates",
          "- SUPERSEDE [decisions] Use legacy polling => Use SSE streaming",
          "- ADD [global:preferences] Always run bun run typecheck",
        ].join("\n"),
      },
    ]);
    routers.push(r1);

    const s1 = await repl(r1.url, { CONTEXT_WINDOW: "10000" });
    // `/remember global: always use bun test` MUST save to global:decisions (not global:always!)
    const remGlobalDefault = await s1.sendAnd(
      "/remember global: always use bun test",
      /remembered in memory\/_global\/decisions\.md/,
    );
    expect(remGlobalDefault).toContain("memory/_global/decisions.md");

    const remGlobalTopic = await s1.sendAnd(
      "/remember global:preferences: Keep commits atomic",
      /remembered in memory\/_global\/preferences\.md/,
    );
    expect(remGlobalTopic).toContain("memory/_global/preferences.md");

    const memList = await s1.sendAnd("/memory list", /preferences/);
    expect(memList).toContain("decisions");

    const memSearch = await s1.sendAnd("/memory search atomic", /Keep commits atomic/);
    expect(memSearch).toContain("preferences");

    const memRecall = await s1.sendAnd("/memory recall bun test", /always use bun test/);
    expect(memRecall).toContain("decisions");

    // Trigger model turn using memory tool (auto-approved)
    const turnOut = await s1.sendAnd("Save and recall our transport decision", /Recorded and verified\./);
    expect(turnOut).not.toContain("[y/n]");

    // Add two large turns so /compact has older history above keepRecent
    await s1.sendAnd("dump one", /A{1000}/, 20_000);
    await s1.sendAnd("dump two", /B{1000}/, 20_000);

    // Trigger /compact -> flushes ADD + SUPERSEDE and prints concise memory status line
    const compactOut = await s1.sendAnd("/compact", /compacted:/, 15_000);
    expect(compactOut).toMatch(/memory:.*\+1 added.*~1 updated/);

    s1.stop();

    // Verify disk state after compaction flush
    expect(await readShard(dir, "decisions", { home })).toContain("Use SSE streaming");
    expect(await readShard(dir, "decisions", { home })).not.toContain("Use legacy polling");
    expect(await readShard(dir, "preferences", { home, scope: "global" })).toContain("Always run bun run typecheck");

    // Session 2: verify buildSystem() injects combined # Project Memory Index with ## Global
    const r2 = fakeRouter([{ text: "hello" }]);
    routers.push(r2);
    const s2 = await repl(r2.url);
    await s2.sendAnd("hi", /hello/);
    s2.stop();

    const sysMsg = r2.bodies[0]!.messages.find((m) => m.role === "system")!.content!;
    expect(sysMsg).toContain("# Project Memory Index");
    expect(sysMsg).toContain("`decisions`");
    expect(sysMsg).toContain("## Global");
    expect(sysMsg).toContain("`preferences`");
  }, 40_000);
});
