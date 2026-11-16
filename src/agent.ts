// Agent loop. See docs/architecture.md §2–3. Never prints: everything goes through onEvent.
import type { AssistantMessage, Message, Provider, ToolCall } from "./provider.ts";
import { clip, type Tool } from "./tools/index.ts";

export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_end"; call: ToolCall; result: string; error: boolean }
  | { type: "user"; text: string; via: "prompt" | "steer" | "follow_up" }
  | { type: "error"; error: unknown }
  | { type: "end" };

const SKIPPED = "skipped: user sent a new message";
const ABORTED = Symbol("aborted");
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Settles with p, or with `fallback` as soon as the signal aborts. p keeps running detached: some work (a tool on a FIFO,
// a UI prompt) never looks at the signal, and the run must still end.
function orAbort<T, F>(signal: AbortSignal, p: Promise<T>, fallback: F): Promise<T | F> {
  return new Promise((resolve, reject) => {
    const abort = () => resolve(fallback);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function createAgent(o: {
  provider: Provider;
  tools: Tool[];
  cwd: string;
  system?: string;
  maxTurns?: number;
  approve(call: ToolCall, tool: Tool, signal: AbortSignal): Promise<"yes" | "no" | "always">;
  onEvent(e: AgentEvent): void;
}) {
  const messages: Message[] = [];
  const maxTurns = o.maxTurns ?? 50;
  const byName = new Map(o.tools.map((t) => [t.name, t]));
  const schemas = o.tools.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.parameters } }));
  const always = new Set<string>(); // dangerous tools the user approved for the whole session
  const steers: string[] = [];
  const followUps: string[] = [];
  let running: AbortController | undefined;

  // A throw mid-round (a UI bug in onEvent, a tool misbehaving) must not leave tool_calls without results:
  // every router rejects such a history, and the session would be dead for good.
  const backfill = () => {
    const i = messages.findLastIndex((m) => m.role === "assistant");
    const calls = (messages[i] as AssistantMessage | undefined)?.tool_calls ?? [];
    for (const c of calls.slice(messages.length - 1 - i)) messages.push({ role: "tool", tool_call_id: c.id, content: "Error: the run failed before this call finished" });
  };

  const error = (e: unknown) => o.onEvent({ type: "error", error: e });
  const addUser = (text: string, via: "prompt" | "steer" | "follow_up") => {
    messages.push({ role: "user", content: text });
    o.onEvent({ type: "user", text, via });
  };

  // One tool call -> [result, isError]. Never throws: every failure becomes a result the model can read.
  async function execute(c: ToolCall, signal: AbortSignal): Promise<[string, boolean]> {
    const tool = byName.get(c.function.name);
    if (!tool) return [`Error: unknown tool "${c.function.name}"`, true];
    let args: unknown;
    try {
      args = c.function.arguments.trim() ? JSON.parse(c.function.arguments) : {};
    } catch (e) {
      return [`Error: arguments are not valid JSON (${errText(e)}). Send the call again with valid JSON.`, true];
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) return ["Error: arguments must be a JSON object", true];
    if (tool.dangerous && !always.has(tool.name)) {
      let answer: "yes" | "no" | "always";
      try {
        // Ctrl+C at the prompt: the UI gets the signal to tear it down, and the wait ends with the run even if it never answers.
        answer = await orAbort(signal, o.approve(c, tool, signal), "no" as const);
      } catch (e) {
        // a UI that cancels its prompt because of Ctrl+C is not an approval failure
        return signal.aborted ? ["aborted", true] : [`Error: could not ask for approval: ${errText(e)}`, true]; // UI closed, stdin EOF...
      }
      if (signal.aborted) return ["aborted", true];
      if (answer === "always") always.add(tool.name);
      else if (answer !== "yes") return ["Error: denied: the user declined to run this tool", true];
    }
    o.onEvent({ type: "tool_start", call: c });
    try {
      const out = await orAbort<unknown, typeof ABORTED>(signal, tool.run(args, { cwd: o.cwd, signal }), ABORTED);
      return out === ABORTED ? ["aborted", true] : [String(out ?? ""), false]; // a non-string result must not break clip()
    } catch (e) {
      return [signal.aborted ? "aborted" : `Error: ${errText(e)}`, true];
    }
  }

  async function loop(signal: AbortSignal) {
    for (let turn = 0; ; turn++) {
      if (turn >= maxTurns) return error(new Error(`stopped after ${maxTurns} turns (maxTurns reached)`));

      let reply: AssistantMessage | undefined;
      let finishReason: string | null = null;
      const sent: Message[] = o.system ? [{ role: "system", content: o.system }, ...messages] : [...messages];
      for await (const ev of o.provider(sent, schemas, signal)) {
        if (ev.type === "text") o.onEvent(ev);
        else ({ message: reply, finishReason } = ev);
      }
      if (signal.aborted) return; // nothing partial is kept
      if (!reply) throw new Error("provider ended without a reply");

      const calls = reply.tool_calls ?? [];
      const cutOff = finishReason === "length" || finishReason === "content_filter";
      if (cutOff) error(new Error(`reply ended early: finish_reason "${finishReason}" (length limit or content filter)`));
      const empty = !reply.content && !calls.length;
      if (empty && !cutOff) error(new Error("empty reply from the model"));
      if (!empty) messages.push(reply); // never store an empty assistant message

      // Exactly one result per call, in order, before anything else is appended.
      for (const c of calls) {
        let result = "";
        let isError = true;
        if (signal.aborted) result = "aborted";
        else if (steers.length) result = SKIPPED;
        else [result, isError] = await execute(c, signal);
        const content = clip(result) || "(no output)";
        messages.push({ role: "tool", tool_call_id: c.id, content });
        o.onEvent({ type: "tool_end", call: c, result: content, error: isError });
      }
      if (signal.aborted) return;

      if (steers.length) {
        for (const s of steers.splice(0)) addUser(s, "steer"); // all queued steers at once, in order
      } else if (!calls.length) {
        const next = followUps.shift(); // only when the agent would stop, one at a time
        if (next === undefined) return;
        addUser(next, "follow_up");
      }
    }
  }

  return {
    messages,
    async prompt(text: string) {
      if (running) throw new Error("agent is busy: a run is already in progress");
      const ctl = (running = new AbortController());
      try {
        addUser(text, "prompt");
        await loop(ctl.signal);
      } catch (e) {
        backfill();
        if (!ctl.signal.aborted) error(e); // a user abort is not an error
      } finally {
        steers.length = followUps.length = 0;
        running = undefined;
        o.onEvent({ type: "end" });
      }
    },
    steer(text: string) {
      if (running) steers.push(text);
    },
    followUp(text: string) {
      if (running) followUps.push(text);
    },
    abort() {
      running?.abort(); // the run's finally drops the queued steers and follow-ups
    },
  };
}
