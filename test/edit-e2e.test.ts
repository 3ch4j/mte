// Coordinator-owned end-to-end check for the edit tool: the real harness process (line mode) against a fake SSE router, same rig as
// test/pr10-e2e.test.ts. Proves the whole path model → approval → tool → tool result → next request.
// Implementer: don't edit or delete these on your own; raise disagreements with the coordinator.
// HARNESS_ROOT=<worktree> runs it against another checkout (originally the hidden e2e of the two-agent comparison, plan §15).
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withoutMeter } from "./meter.ts";

setDefaultTimeout(30_000);

const ROOT = process.env.HARNESS_ROOT ?? `${import.meta.dir}/..`;
const ENTRY = `${ROOT}/src/index.ts`;

type Reply = { texts?: string[]; tool?: { name: string; args: object } };
function fakeRouter(replies: Reply[]) {
  let n = 0;
  const bodies: any[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      // flex-context: xlr asks for the router's model list in the background; this fake is a chat-only router.
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
      bodies.push(await req.json());
      const rep = replies[n++] ?? { texts: ["no more scripted replies"] };
      const chunks: string[] = [];
      const d = (o: object) => chunks.push(`data: ${JSON.stringify(o)}\n\n`);
      for (const t of rep.texts ?? []) d({ choices: [{ index: 0, delta: { content: t } }] });
      if (rep.tool) {
        // arguments split across chunks, as real routers stream them
        const a = JSON.stringify(rep.tool.args),
          cut = Math.floor(a.length / 2);
        d({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${n}`,
                    type: "function",
                    function: { name: rep.tool.name, arguments: a.slice(0, cut) },
                  },
                ],
              },
            },
          ],
        });
        d({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: a.slice(cut) } }] } }] });
      }
      d({ choices: [{ index: 0, delta: {}, finish_reason: rep.tool ? "tool_calls" : "stop" }] });
      chunks.push("data: [DONE]\n\n");
      return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://localhost:${server.port}/v1`, bodies, stop: () => server.stop(true) };
}

let dir: string, cfgDir: string, isoHome: string, stop: (() => void) | undefined;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "e2e-edit-")));
  cfgDir = realpathSync(mkdtempSync(join(tmpdir(), "e2e-cfg-")));
  isoHome = realpathSync(mkdtempSync(join(tmpdir(), "e2e-home-")));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
});
afterEach(() => {
  stop?.();
  for (const d of [dir, cfgDir, isoHome])
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
});

async function session(replies: Reply[], answers: string[]) {
  const r = fakeRouter(replies);
  stop = r.stop;
  const cfg = join(cfgDir, ".env");
  writeFileSync(cfg, `OPENAI_BASE_URL=${r.url}\nOPENAI_API_KEY=\nMODEL=fake-model\n`);
  const env: Record<string, string> = { TERM: "xterm-256color", HOME: isoHome, USERPROFILE: isoHome };
  for (const k of ["PATH", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
  const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--config", cfg], {
    cwd: dir,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let out = "";
  const dec = new TextDecoder();
  (async () => {
    for await (const c of proc.stdout) out += dec.decode(c, { stream: true });
  })();
  const wait = async (s: string) => {
    for (const t0 = Date.now(); !out.includes(s); await Bun.sleep(25))
      if (Date.now() - t0 > 10_000) throw new Error(`no ${JSON.stringify(s)} in:\n${out}`);
  };
  proc.stdin.write("go\n");
  const count = (s: string) => out.split(s).length - 1;
  for (const [i, a] of answers.entries()) {
    for (const t0 = Date.now(); count("Allow edit:") <= i; await Bun.sleep(25))
      if (Date.now() - t0 > 10_000) throw new Error(`no question ${i + 1} in:\n${out}`);
    proc.stdin.write(a + "\n");
  }
  await wait("done");
  proc.stdin.end();
  await proc.exited;
  const toolMsgs = r.bodies
    .at(-1)
    .messages.filter((m: any) => m.role === "tool")
    .map((m: any) => withoutMeter(m.content));
  return { out, toolMsgs, bodies: r.bodies };
}

describe("L4 real-world edges (e2e): edit through the real harness", () => {
  test("approve: block shown, file edited, tool result is edited <path>, edit is offered to the model", async () => {
    writeFileSync(join(dir, "app.ts"), "const count = 1;\nconsole.log(count);\n");
    const { out, toolMsgs, bodies } = await session(
      [
        {
          tool: {
            name: "edit",
            args: { path: "app.ts", old_string: "const count = 1;", new_string: "const count = 2;" },
          },
        },
        { texts: ["done"] },
      ],
      ["y"],
    );
    expect(bodies[0].tools.map((t: any) => t.function.name)).toContain("edit");
    expect(out).toContain("APPROVE EDIT  app.ts\n");
    expect(out).toContain("- const count = 1;");
    expect(out).toContain("+ const count = 2;");
    expect(out).toContain("Allow edit: app.ts?  [y]es [n]o ");
    expect(out).not.toContain("[a]lways");
    expect(readFileSync(join(dir, "app.ts"), "utf8")).toBe("const count = 2;\nconsole.log(count);\n");
    expect(toolMsgs).toEqual(["edited app.ts"]);
  });

  test("deny: file untouched, the model is told it was denied", async () => {
    writeFileSync(join(dir, "app.ts"), "x = 1\n");
    const { toolMsgs } = await session(
      [{ tool: { name: "edit", args: { path: "app.ts", old_string: "1", new_string: "2" } } }, { texts: ["done"] }],
      ["n"],
    );
    expect(readFileSync(join(dir, "app.ts"), "utf8")).toBe("x = 1\n");
    expect(toolMsgs.length).toBe(1);
    expect(toolMsgs[0]).not.toBe("edited app.ts");
  });

  test("a failing edit becomes a tool result with the exact message, and the loop goes on", async () => {
    writeFileSync(join(dir, "app.ts"), "a\na\n");
    const { toolMsgs } = await session(
      [
        { tool: { name: "edit", args: { path: "app.ts", old_string: "a", new_string: "b" } } },
        { tool: { name: "edit", args: { path: "app.ts", old_string: "a\na\n", new_string: "b\n" } } },
        { texts: ["done"] },
      ],
      ["y", "y"],
    );
    expect(toolMsgs[0]).toContain(
      "old_string matches more than once in app.ts; include more surrounding text to make it unique",
    );
    expect(toolMsgs[1]).toBe("edited app.ts");
    expect(readFileSync(join(dir, "app.ts"), "utf8")).toBe("b\n");
  });
});
