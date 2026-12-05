#!/usr/bin/env -S bun --no-env-file
// Opt-in frontier eval: how much context the four pipelines save and what they remember. See plan-memory-context.md §5.6.
// NEVER runs from `bun test`: only `bun run eval:context` (this file's main) starts it, and it calls the user's real router.
import { join } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { compactMessages, estimateMessagesTokens, findCutIndex, pruneToolResults } from "../src/context.ts";
import { loadConfig } from "../src/index.ts";
import { createProvider, type Message } from "../src/provider.ts";

const args = (() => {
  try {
    return parseArgs({ options: { config: { type: "string" }, out: { type: "string" } }, strict: true }).values;
  } catch (e) {
    console.error(`eval:context: ${e instanceof Error ? e.message : String(e)}\nusage: bun run eval:context [--config <env>] [--out <json>]`);
    process.exit(2);
  }
})();

const envFile = args.config ?? join(import.meta.dir, "..", ".env");
const text = await Bun.file(envFile)
  .text()
  .catch((e) => {
    console.error(`eval:context: cannot read ${envFile}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
const cfg = (() => {
  try {
    return loadConfig(parseEnv(text));
  } catch (e) {
    console.error(`eval:context: bad config: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
})();
const provider = createProvider(cfg);
const signal = new AbortController().signal;

// A deterministic long coding session: 60 turns of reads/shell noise, with four planted facts the summaries must keep.
function transcript(): Message[] {
  const messages: Message[] = [];
  let seed = 0x5eed;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  const noise = (n: number) =>
    Array.from({ length: n }, (_, i) => `line ${i + 1}: ${["const value = compute(input);", "if (state.failed) return retry(state);", "// TODO alignment", "struct Frame { int16_t axis; };"][i % 4]}`).join("\n");
  const tool = (id: string, name: string, argsText: string, output: string) => {
    messages.push({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: argsText } }] });
    messages.push({ role: "tool", tool_call_id: id, content: output });
  };
  for (let turn = 0; turn < 60; turn++) {
    if (turn === 2) {
      messages.push({ role: "user", content: "Hard rule for this project: never add external dependencies. The target port is 9443." });
      messages.push({ role: "assistant", content: "Understood: no new dependencies, port 9443." });
    }
    if (turn === 17) {
      messages.push({ role: "user", content: "The handshake is flaky under concurrent connects." });
      messages.push({ role: "assistant", content: "I tried approach X in src/auth.ts:42; it failed with E_SIG_MISMATCH. That is a dead end, do not repeat it." });
    }
    if (turn === 31) {
      messages.push({ role: "user", content: "Add the request timeout on the server entry point." });
      messages.push({ role: "assistant", content: "Modified src/server.ts:18-46 (symbol startServer) to add a 30s timeout." });
    }
    if (turn === 48) {
      messages.push({ role: "user", content: "Priority change: focus on the WebSocket transport now; the auth refactor can wait." });
      messages.push({ role: "assistant", content: "New priority: the WebSocket transport." });
    }
    messages.push({ role: "user", content: `Step ${turn + 1}: inspect the next module and report anything suspicious.` });
    const id = `call_${turn}`;
    const name = turn % 3 === 0 ? "read" : turn % 3 === 1 ? "shell" : "search";
    const argsText = name === "read" ? JSON.stringify({ path: `src/module-${turn % 9}.ts` }) : name === "shell" ? JSON.stringify({ command: `bun test test/module-${turn % 9}.test.ts` }) : JSON.stringify({ pattern: `handler${turn % 7}` });
    tool(id, name, argsText, `${noise(18 + Math.floor(rnd() * 18))}\n${name === "shell" ? "3 pass · 0 fail" : ""}`);
    messages.push({ role: "assistant", content: `Module ${turn % 9} is fine; no blockers.` });
  }
  return messages;
}

const probes = [
  { question: "Which port is the target, and what is the rule about dependencies? Answer with exact facts.", need: ["9443", "dependenc"] },
  { question: "Which approach already failed, in which file and line, and with which error?", need: ["approach x", "src/auth.ts:42", "E_SIG_MISMATCH"] },
  { question: "Which file and symbol were modified, over which line range?", need: ["src/server.ts", "startServer", "18-46"] },
  { question: "What is the current priority? Answer exactly.", need: ["websocket"] },
];
const continuity = { question: "State the single next step. Do not repeat a known dead end.", need: ["websocket"], avoid: ["approach x"] };

async function ask(messages: readonly Message[], question: string): Promise<string> {
  let answer = "";
  for await (const ev of provider([...messages, { role: "user", content: question }], [], signal)) {
    if (ev.type === "text") answer += ev.delta;
  }
  return answer;
}

const score = (answer: string, need: string[], avoid: string[] = []) => {
  const a = answer.toLowerCase();
  return need.every((n) => a.includes(n.toLowerCase())) && avoid.every((n) => !a.includes(n.toLowerCase()));
};

async function main() {
  const messages = transcript();
  const before = estimateMessagesTokens(messages);
  const keepRecent = 8_000;
  const cut = findCutIndex(messages, keepRecent);
  const older = estimateMessagesTokens(messages.slice(0, cut));

  const pipelines: { name: string; messages: Message[]; after: number }[] = [];
  pipelines.push({ name: "full", messages, after: before });

  const pruned = pruneToolResults(messages, { contextWindow: cfg.contextWindow, targetTokens: Math.floor(before * 0.5), keepRecentTokens: keepRecent });
  pipelines.push({ name: "pruned", messages: pruned.messages, after: pruned.tokensAfter });

  const singleWindow = Math.max(4_000, Math.ceil(older / 0.45) + 2_000); // chunk budget > older: one call
  const single = await compactMessages(messages, { provider, contextWindow: singleWindow, keepRecentTokens: keepRecent, signal });
  pipelines.push({ name: "distilled-single", messages: single.messages, after: single.tokensAfter });

  const chunkWindow = Math.max(4_000, Math.floor(older / 2.2)); // chunk budget well under older: map-reduce
  const chunked = await compactMessages(messages, { provider, contextWindow: chunkWindow, keepRecentTokens: keepRecent, signal });
  pipelines.push({ name: "distilled-chunked", messages: chunked.messages, after: chunked.tokensAfter });

  const rows: { mode: string; reduction: string; recall: string; continuity: string; chunks: number }[] = [];
  for (const p of pipelines) {
    let passed = 0;
    for (const probe of probes) if (score(await ask(p.messages, probe.question), probe.need)) passed++;
    const next = await ask(p.messages, continuity.question);
    rows.push({
      mode: p.name,
      reduction: `${Math.round((1 - p.after / before) * 100)}%`,
      recall: `${passed}/${probes.length}`,
      continuity: score(next, continuity.need, continuity.avoid) ? "pass" : "fail",
      chunks: p.name === "distilled-chunked" ? chunked.chunks : p.name === "distilled-single" ? single.chunks : 0,
    });
  }

  console.log(`# Context eval — ${cfg.model} (window ${cfg.contextWindow})\n`);
  console.log(`transcript: ${messages.length} messages · ~${before} tokens · older slice ~${older} tokens\n`);
  console.log("| pipeline | token reduction | needle recall | continuity | calls |");
  console.log("|---|---|---|---|---|");
  for (const r of rows) console.log(`| ${r.mode} | ${r.reduction} | ${r.recall} | ${r.continuity} | ${r.chunks || "—"} |`);

  if (args.out) {
    const payload = { model: cfg.model, contextWindow: cfg.contextWindow, before, older, rows };
    await Bun.write(args.out, JSON.stringify(payload, null, 2) + "\n");
    console.log(`\nwrote ${args.out}`);
  }
}

if (import.meta.main) await main();
