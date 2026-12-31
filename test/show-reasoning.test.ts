// Coordinator black-box tests for show reasoning (docs/plan-show-reasoning.md).
// L1–L4 offline tests using fake HTTP/SSE servers and temp HOME; never calls a real router.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, createAgent } from "../src/agent.ts";
import { type AssistantMessage, createProvider, type Message, type ProviderConfig } from "../src/provider.ts";
import { createReasoningStream, parseShowReasoning, routeBlock, routeInput } from "../src/ui.ts";

const USER: Message[] = [{ role: "user", content: "hi" }];
const servers: { stop(force?: boolean): void }[] = [];
const procs: { kill(): void }[] = [];
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-show-reasoning-")));
});

afterEach(() => {
  for (const p of procs.splice(0))
    try {
      p.kill();
    } catch {}
  for (const s of servers.splice(0))
    try {
      s.stop(true);
    } catch {}
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch {}
});

function serve(handler: (req: Request, n: number) => Response | Promise<Response>) {
  let hits = 0;
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) {
        return Response.json({ data: [{ id: "m1" }] });
      }
      hits++;
      return handler(req, hits);
    },
  });
  servers.push(server);
  return {
    base: `http://127.0.0.1:${server.port}/v1`,
    get hits() {
      return hits;
    },
  };
}

async function collect(cfg: ProviderConfig, signal = new AbortController().signal) {
  const provider = createProvider(cfg);
  const text: string[] = [];
  const reasoning: string[] = [];
  let message: AssistantMessage | undefined;
  for await (const ev of provider(USER, [], signal)) {
    if (ev.type === "text") text.push(ev.delta);
    else if (ev.type === "reasoning") reasoning.push(ev.delta);
    else if (ev.type === "done") message = ev.message;
  }
  return { text, reasoning, message: message! };
}

function makeEnv(base: string, extra = ""): { home: string; cwd: string; envFile: string } {
  const home = join(root, "home");
  const cwd = join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const envFile = join(root, "xlr.env");
  writeFileSync(envFile, `OPENAI_BASE_URL=${base}\nOPENAI_API_KEY=test-key-12345678\nMODEL=m1\n${extra}\n`, {
    mode: 0o600,
  });
  return { home, cwd, envFile };
}

async function runRepl(
  base: string,
  stdinText: string,
  extraEnv = "",
  procEnv: Record<string, string | undefined> = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const { home, cwd, envFile } = makeEnv(base, extraEnv);
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "index.ts"), "--config", envFile], {
    cwd,
    env: {
      ...process.env,
      HOME: home,
      NO_COLOR: "1",
      ...procEnv,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);

  let stdout = "";
  let promptCount = 0;
  let exited = false;
  const waiters: Array<{ target: number; resolve: () => void }> = [];
  const wake = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (exited || promptCount >= waiters[i]!.target) {
        waiters[i]!.resolve();
        waiters.splice(i, 1);
      }
    }
  };

  const exitedPromise = proc.exited.then((code) => {
    exited = true;
    wake();
    return code;
  });
  const stderrPromise = new Response(proc.stderr).text();

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  const readStdout = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        stdout += decoder.decode(value, { stream: true });
        promptCount = stdout.split("› ").length - 1;
        wake();
      }
      stdout += decoder.decode();
      promptCount = stdout.split("› ").length - 1;
      wake();
    } finally {
      reader.releaseLock();
    }
  })();

  const waitForPrompt = (target: number) =>
    new Promise<void>((resolve, reject) => {
      if (exited || promptCount >= target) return resolve();
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === done);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`timed out waiting for prompt #${target} (saw ${promptCount}): ${stdout}`));
      }, 10_000);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      waiters.push({ target, resolve: done });
    });

  await waitForPrompt(1);
  if (!exited) {
    const lines = stdinText.split("\n").filter((l) => l.length > 0);
    for (const line of lines) {
      if (exited) break;
      const next = promptCount + 1;
      proc.stdin.write(line + "\n");
      proc.stdin.flush();
      if (line.trim() === "/exit") {
        proc.stdin.end();
        break;
      }
      await waitForPrompt(next);
    }
  }
  try {
    proc.stdin.end();
  } catch {}

  const [, stderr, exitCode] = await Promise.all([readStdout, stderrPromise, exitedPromise]);
  return { stdout, stderr, exitCode };
}

describe("L1 contract basics", () => {
  test("chat-completions emits reasoning deltas and keeps message.content separate", async () => {
    const s = serve(
      () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "step 1. " } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "step 2." } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Answer" } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const r = await collect({ baseUrl: s.base, apiKey: "k", model: "m1" });
    expect(r.reasoning).toEqual(["step 1. ", "step 2."]);
    expect(r.text).toEqual(["Answer"]);
    expect(r.message.content).toBe("Answer");
    expect(r.message.reasoning_content).toBe("step 1. step 2.");
  });

  test("anthropic emits reasoning deltas from thinking blocks and preserves native_reasoning", async () => {
    const s = serve(
      () =>
        new Response(
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 5 } } })}\n\n` +
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "start " } })}\n\n` +
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "more" } })}\n\n` +
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-xyz" } })}\n\n` +
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } })}\n\n` +
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Done" } })}\n\n` +
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n` +
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n` +
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const r = await collect({ baseUrl: s.base, apiKey: "k", model: "claude-sonnet", protocol: "anthropic" });
    expect(r.reasoning).toEqual(["start ", "more"]);
    expect(r.text).toEqual(["Done"]);
    expect(r.message.content).toBe("Done");
    expect(r.message.native_reasoning?.protocol).toBe("anthropic");
  });

  test("responses emits reasoning deltas from reasoning_summary_text.delta", async () => {
    const s = serve(
      () =>
        new Response(
          `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, delta: "plan A" })}\n\n` +
            `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, delta: " -> B" })}\n\n` +
            `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "plan A -> B" }], encrypted_content: "enc-secret" } })}\n\n` +
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "Result" })}\n\n` +
            `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 2, output_tokens: 2 } } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const r = await collect({ baseUrl: s.base, apiKey: "k", model: "o3", protocol: "responses" });
    expect(r.reasoning).toEqual(["plan A", " -> B"]);
    expect(r.text).toEqual(["Result"]);
    expect(r.message.content).toBe("Result");
    expect(r.message.native_reasoning?.protocol).toBe("responses");
  });

  test("gemini emits reasoning deltas from thought parts and keeps text separate", async () => {
    const s = serve(
      () =>
        new Response(
          `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "pondering", thoughtSignature: "tsig" }] } }] })}\n\n` +
            `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Hello" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const r = await collect({ baseUrl: s.base, apiKey: "k", model: "gemini-2.5-pro", protocol: "gemini" });
    expect(r.reasoning).toEqual(["pondering"]);
    expect(r.text).toEqual(["Hello"]);
    expect(r.message.content).toBe("Hello");
    expect(r.message.native_reasoning?.protocol).toBe("gemini");
  });

  test("agent forwards non-empty reasoning events via onEvent", async () => {
    const events: AgentEvent[] = [];
    const agent = createAgent({
      cwd: root,
      tools: [],
      approve: async () => "yes",
      onEvent: (e) => events.push(e),
      async *provider() {
        yield { type: "reasoning", delta: "thinking..." };
        yield { type: "reasoning", delta: "" };
        yield { type: "text", delta: "final" };
        yield { type: "done", message: { role: "assistant", content: "final" }, finishReason: "stop" };
      },
    });
    await agent.prompt("go");
    const reasoningEvents = events.filter((e) => e.type === "reasoning");
    expect(reasoningEvents).toEqual([{ type: "reasoning", delta: "thinking..." }]);
  });

  test("parseShowReasoning handles truthy, falsy, and empty values", () => {
    expect(parseShowReasoning(undefined)).toBe(false);
    expect(parseShowReasoning("")).toBe(false);
    expect(parseShowReasoning("   ")).toBe(false);
    for (const v of ["0", "false", "FALSE", "off", "Off", "no", " no "]) {
      expect(parseShowReasoning(v)).toBe(false);
    }
    for (const v of ["1", "true", "TRUE", "on", "On", "yes", " YES "]) {
      expect(parseShowReasoning(v)).toBe(true);
    }
  });

  test("routeInput routes /reasoning commands and rejects multi-word prose", () => {
    expect(routeInput("/reasoning", false)).toEqual({ kind: "command", name: "reasoning", args: "" });
    expect(routeInput("/reasoning on", false)).toEqual({ kind: "command", name: "reasoning", args: "on" });
    expect(routeInput("/reasoning off", true)).toEqual({ kind: "command", name: "reasoning", args: "off" });
    expect(routeInput("/reasoning show", false)).toEqual({ kind: "command", name: "reasoning", args: "show" });
    expect(routeInput("/reasoning hide", false)).toEqual({ kind: "command", name: "reasoning", args: "hide" });
    expect(routeInput("/reasoning about this", false)).toEqual({ kind: "prompt", text: "/reasoning about this" });
    expect(routeInput("/reasoning about this", true)).toEqual({ kind: "steer", text: "/reasoning about this" });
    expect(routeBlock(["/reasoning", "second line"], false)).toEqual({
      kind: "prompt",
      text: "/reasoning\nsecond line",
    });
  });

  test("createReasoningStream renders header, 2-space indent, and flushes cleanly", () => {
    const stream = createReasoningStream({ color: false });
    expect(stream.active()).toBe(false);
    expect(stream.flush()).toBe("");
    const out1 = stream.push("first line\nsecond");
    expect(stream.active()).toBe(true);
    const out2 = stream.flush();
    expect(stream.active()).toBe(false);
    expect(out1 + out2).toBe("thinking:\n  first line\n  second\n");
  });
});

describe("L2 format and framing", () => {
  test("chat-completions deduplicates reasoning_content + reasoning + reasoning_details per chunk", async () => {
    const s = serve(
      () =>
        new Response(
          // Chunk 1: both reasoning_content and reasoning -> emit only reasoning_content
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "A", reasoning: "A" } }] })}\n\n` +
            // Chunk 2: reasoning + reasoning_details -> emit only reasoning
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning: "B", reasoning_details: [{ type: "reasoning.text", text: "B" }] } }] })}\n\n` +
            // Chunk 3: reasoning_details only (text + summary + encrypted) -> emit text + summary, skip encrypted
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    reasoning_details: [
                      { type: "reasoning.text", text: "C" },
                      { type: "reasoning.summary", summary: "D" },
                      { type: "reasoning.encrypted", data: "SECRET_BLOB" },
                    ],
                  },
                },
              ],
            })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const r = await collect({ baseUrl: s.base, apiKey: "k", model: "m1" });
    expect(r.reasoning.join("")).toBe("ABCD");
    expect(r.reasoning.join("")).not.toContain("SECRET_BLOB");
    // Replay fields still accumulated independently
    expect(r.message.reasoning_content).toBe("A");
    expect(r.message.reasoning).toBe("AB");
    expect(r.message.reasoning_details?.length).toBeGreaterThan(0);
  });

  test("responses falls back to output_item.done summary only when no deltas streamed for that item", async () => {
    const s = serve(
      () =>
        new Response(
          // Item 1: streamed via delta
          `event: response.reasoning_text.delta\ndata: ${JSON.stringify({ type: "response.reasoning_text.delta", item_id: "rs_1", output_index: 0, delta: "live" })}\n\n` +
            `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "live" }] } })}\n\n` +
            // Item 2: no deltas, only output_item.done summary with 2 parts
            `event: response.output_item.done\ndata: ${JSON.stringify({
              type: "response.output_item.done",
              output_index: 1,
              item: {
                id: "rs_2",
                type: "reasoning",
                summary: [
                  { type: "summary_text", text: "part 1" },
                  { type: "summary_text", text: "part 2" },
                ],
              },
            })}\n\n` +
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n` +
            `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed" } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const r = await collect({ baseUrl: s.base, apiKey: "k", model: "o3", protocol: "responses" });
    expect(r.reasoning).toEqual(["live", "part 1\npart 2"]);
  });

  test("multi-byte UTF-8 split across SSE chunks emits intact reasoning text", async () => {
    const full =
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "kiểm tra 🚀 xong" } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n";
    const bytes = new TextEncoder().encode(full);
    const s = serve(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              // Split right through the middle of multi-byte UTF-8 sequences
              for (let i = 0; i < bytes.length; i += 3) c.enqueue(bytes.slice(i, i + 3));
              c.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const r = await collect({ baseUrl: s.base, apiKey: "k", model: "m1" });
    expect(r.reasoning.join("")).toBe("kiểm tra 🚀 xong");
  });

  test("createReasoningStream buffers partial lines, normalizes CRLF/CR, and respects color: false / NO_COLOR", () => {
    const stream = createReasoningStream({ color: false });
    let out = "";
    out += stream.push("hel");
    out += stream.push("lo\r\nwor");
    out += stream.push("ld\rnext");
    out += stream.flush();
    expect(out).toBe("thinking:\n  hello\n  world\n  next\n");
    expect(out).not.toContain("\x1b");
  });
});

describe("L3 errors and security", () => {
  test("parseShowReasoning rejects invalid values with a clear error", () => {
    expect(() => parseShowReasoning("maybe")).toThrow(
      'SHOW_REASONING must be on/off (or true/false/1/0) (got "maybe")',
    );
    expect(() => parseShowReasoning("2")).toThrow('SHOW_REASONING must be on/off (or true/false/1/0) (got "2")');
  });

  test("createReasoningStream strips ANSI/OSC/control sequences and never opens on control-only deltas", () => {
    const stream = createReasoningStream({ color: false });
    expect(stream.push("\x1b[31m\x1b]0;pwned\x07\x00\x07")).toBe("");
    expect(stream.active()).toBe(false);
    expect(stream.flush()).toBe("");

    const out = stream.push("\x1b[31mred\x1b[0m \x1b]8;;https://evil\x07link\x1b]8;;\x07\x07ok") + stream.flush();
    expect(out).toBe("thinking:\n  red linkok\n");
    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("\x07");
  });

  test("encrypted/redacted/signature blobs are never emitted as reasoning across protocols", async () => {
    const sAnthropic = serve(
      () =>
        new Response(
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "SECRET_REDACTED" } })}\n\n` +
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "" } })}\n\n` +
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "signature_delta", signature: "SECRET_SIG" } })}\n\n` +
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n` +
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 2, content_block: { type: "text", text: "ok" } })}\n\n` +
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 2 })}\n\n` +
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n` +
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const rA = await collect({ baseUrl: sAnthropic.base, apiKey: "k", model: "claude", protocol: "anthropic" });
    expect(rA.reasoning).toEqual([]);

    const sResponses = serve(
      () =>
        new Response(
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "rs_1", type: "reasoning", encrypted_content: "SECRET_ENC" } })}\n\n` +
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n` +
            `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed" } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const rR = await collect({ baseUrl: sResponses.base, apiKey: "k", model: "o3", protocol: "responses" });
    expect(rR.reasoning).toEqual([]);

    const sGemini = serve(
      () =>
        new Response(
          `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ thought: true, thoughtSignature: "SECRET_TSIG" }, { text: "ok" }] }, finishReason: "STOP" }] })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const rG = await collect({ baseUrl: sGemini.base, apiKey: "k", model: "gemini", protocol: "gemini" });
    expect(rG.reasoning).toEqual([]);
  });

  test("invalid SHOW_REASONING in .env fails startup cleanly", async () => {
    const s = serve(() => new Response("ok"));
    const res = await runRepl(s.base, "/exit\n", "SHOW_REASONING=bogus");
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr + res.stdout).toContain("SHOW_REASONING");
  });
});

describe("L4 real-world edges", () => {
  test("default hides reasoning; SHOW_REASONING=1 shows it cleanly before answer text", async () => {
    const s = serve(
      () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "check files\nplan fix" } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "All fixed." }, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        ),
    );

    const hidden = await runRepl(s.base, "hello\n/exit\n");
    expect(hidden.exitCode).toBe(0);
    expect(hidden.stdout).toContain("All fixed.");
    expect(hidden.stdout).not.toContain("check files");
    expect(hidden.stdout).not.toContain("thinking:");

    const shown = await runRepl(s.base, "hello\n/exit\n", "SHOW_REASONING=1");
    expect(shown.exitCode).toBe(0);
    expect(shown.stdout).toContain("thinking:\n  check files\n  plan fix\n");
    expect(shown.stdout).toContain("All fixed.");
    expect(shown.stdout.indexOf("plan fix")).toBeLessThan(shown.stdout.indexOf("All fixed."));
  });

  test("live /reasoning on, off, toggle, and invalid option in REPL", async () => {
    const s = serve(
      (_req, n) =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: `thought-${n}` } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `reply-${n}` }, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        ),
    );

    const res = await runRepl(
      s.base,
      ["/reasoning bogus", "/reasoning on", "turn 1", "/reasoning off", "turn 2", "/reasoning", "turn 3", "/exit"].join(
        "\n",
      ) + "\n",
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('reasoning: unknown option "bogus" (use on|off|show|hide)');
    expect(res.stdout).toContain("reasoning: shown");
    expect(res.stdout).toContain("reasoning: hidden");
    expect(res.stdout).toContain("thought-1");
    expect(res.stdout).toContain("reply-1");
    expect(res.stdout).not.toContain("thought-2");
    expect(res.stdout).toContain("reply-2");
    expect(res.stdout).toContain("thought-3");
    expect(res.stdout).toContain("reply-3");
  });

  test("reasoning before tool call and before final answer has no line collisions", async () => {
    const s = serve((_req, n) => {
      if (n === 1) {
        return new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "need to read readme" } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "glob", arguments: '{"pattern":"*"}' } }] }, finish_reason: "tool_calls" }] })}\n\n` +
            "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "got files" } }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Summary done." }, finish_reason: "stop" }] })}\n\n` +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    });

    const res = await runRepl(s.base, "inspect\n/exit\n", "SHOW_REASONING=on");
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("thinking:\n  need to read readme\n");
    expect(res.stdout).toContain("thinking:\n  got files\n");
    expect(res.stdout).toContain("Summary done.");
    expect(res.stdout.indexOf("need to read readme")).toBeLessThan(res.stdout.indexOf("got files"));
    expect(res.stdout.indexOf("got files")).toBeLessThan(res.stdout.indexOf("Summary done."));
  });
});
