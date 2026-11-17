// Streaming OpenAI-compatible /chat/completions. See docs/architecture.md §1.

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type AssistantMessage = { role: "assistant"; content: string | null; tool_calls?: ToolCall[] };

export type Message =
  | { role: "system" | "user"; content: string }
  | AssistantMessage
  | { role: "tool"; tool_call_id: string; content: string };

export type ToolSchema = {
  type: "function";
  function: { name: string; description: string; parameters: object };
};

export type Provider = (
  messages: Message[],
  tools: ToolSchema[],
  signal: AbortSignal,
) => AsyncGenerator<{ type: "text"; delta: string } | { type: "done"; message: AssistantMessage; finishReason: string | null }>;

const clip = (s: string, n = 500) => (s.length > n ? s.slice(0, n) + "…" : s);

const DRAIN_MS = 2_000; // after the finish_reason, how long to keep reading for the usage chunk / [DONE]
const MAX_TIMER = 2 ** 31 - 1;
// <= 0 or non-finite means no timer; above setTimeout's limit it would fire at once, so clamp.
const arm = (ms: number, f: () => void) => (ms > 0 && Number.isFinite(ms) ? setTimeout(f, Math.min(ms, MAX_TIMER)) : undefined);

// Yields complete lines across network chunks; flushes the unterminated tail at EOF.
// `nextTimer` arms the stall watchdog before each read (it runs only while waiting on the network); when it fires,
// `stalled` is aborted and the stream just ends. The caller decides whether the cut-off tail is usable.
async function* lines(body: ReadableStream<Uint8Array>, nextTimer: () => Timer | undefined, stalled: AbortSignal) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const t = nextTimer();
      const r = await reader.read().catch((e) => {
        if (stalled.aborted) return { done: true as const, value: undefined };
        throw e;
      }).finally(() => clearTimeout(t));
      if (r.done) break;
      buf += decoder.decode(r.value, { stream: true });
      const parts = buf.split(/\r?\n/);
      buf = parts.pop()!;
      yield* parts;
    }
  } finally {
    reader.cancel().catch(() => {}); // stop reading on [DONE] / early exit, like `for await` + break did
  }
  buf += decoder.decode();
  if (buf) yield buf;
}

const OWNED_BODY = new Set(["model", "messages", "tools", "stream"]);

// Use baseUrl as given, except fold a trailing /chat/completions back before appending it once.
// Query string stays put; never synthesise a /v1 prefix.
function completionsUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  let p = u.pathname.replace(/\/+$/, "");
  p = p.replace(/\/chat\/completions$/, "");
  u.pathname = `${p}/chat/completions`;
  return u.toString();
}

export function createProvider(cfg: {
  baseUrl: string;
  apiKey: string;
  model: string;
  idleTimeoutMs?: number;
  connectTimeoutMs?: number;
  extraHeaders?: Record<string, string>;
  extraBody?: Record<string, unknown>;
}): Provider {
  const idleMs = cfg.idleTimeoutMs ?? 120_000; // max silence mid-stream
  const connectMs = cfg.connectTimeoutMs ?? idleMs; // max wait for the response headers (slow prefill)
  const drainMs = idleMs > 0 ? Math.min(DRAIN_MS, idleMs) : DRAIN_MS;
  return async function* (messages, tools, signal) {
    // Headers.set is case-insensitive, so an extra header replaces a default (e.g. `authorization` replaces Bearer).
    const headers = new Headers({ "Content-Type": "application/json" });
    if (cfg.apiKey) headers.set("Authorization", `Bearer ${cfg.apiKey}`);
    for (const [k, v] of Object.entries(cfg.extraHeaders ?? {})) headers.set(k, v);

    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      ...(tools.length && { tools }), // some routers reject `tools: []`
      stream: true,
      stream_options: { include_usage: true },
    };
    for (const [k, v] of Object.entries(cfg.extraBody ?? {})) {
      if (OWNED_BODY.has(k)) continue; // harness owns these, even against a straight createProvider call
      if (v === null) delete body[k]; // null drops a default field (e.g. stream_options)
      else body[k] = v;
    }
    // Stalled network: abort our own fetch. A user abort still comes through `signal`.
    const idle = new AbortController();
    const idleError = (ms: number) => new Error(`Stream idle: no data for ${ms}ms (stalled, timed out)`);
    const watch = (ms: number) => arm(ms, () => idle.abort());
    const connect = watch(connectMs);
    const res = await fetch(completionsUrl(cfg.baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, idle.signal]),
    }).catch((e) => {
      throw idle.signal.aborted ? idleError(connectMs) : e;
    }).finally(() => clearTimeout(connect));
    if (!res.ok) {
      const t = watch(idleMs); // an error body that never ends must not hang the run either
      const text = await res.text().catch((e) => {
        if (idle.signal.aborted) return "(error body stalled or unreadable)"; // only our own stall is mapped; a user abort must surface as one
        throw e;
      }).finally(() => clearTimeout(t));
      throw new Error(`HTTP ${res.status}: ${clip(text)}`);
    }
    if (!res.body) throw new Error("Stream closed with no data");

    let content = "";
    const calls: ToolCall[] = []; // indexed by delta index; may be sparse
    let ended = false; // saw [DONE] or a finish_reason; otherwise the stream was cut off
    let finishReason: string | null = null; // last non-empty finish_reason; null if the router only sent [DONE]
    let sawData = false;
    let raw = ""; // non-SSE lines, kept for the error when the body isn't SSE at all
    for await (const line of lines(res.body, () => watch(ended ? drainMs : idleMs), idle.signal)) {
      if (!line.startsWith("data:")) {
        // comments (`:`) and other SSE fields are framing, not a sign the body isn't SSE
        if (!sawData && !/^(:|event:|id:|retry:)/.test(line) && raw.length < 200) raw += line + "\n";
        continue;
      }
      const data = line.slice(5).trim();
      if (!data) continue;
      sawData = true;
      if (data === "[DONE]") {
        ended = true;
        break;
      }

      let chunk: any;
      try {
        chunk = JSON.parse(data);
      } catch {
        if (idle.signal.aborted) break; // the stall cut this last line short: not a router bug
        throw new Error(`Bad JSON in stream: ${clip(data, 200)}`);
      }
      if (chunk?.error) throw new Error(`Provider error: ${clip(JSON.stringify(chunk.error))}`);

      const choice = chunk?.choices?.[0]; // usage-only chunks have no choices
      if (choice?.finish_reason) {
        ended = true;
        finishReason = choice.finish_reason;
      }
      const delta = choice?.delta;
      if (!delta) continue;
      if (delta.content) {
        content += delta.content;
        yield { type: "text", delta: delta.content };
      }
      for (const t of delta.tool_calls ?? []) {
        // shortcut: missing `index` is treated as 0, so a router that omits it for parallel calls would merge them; upgrade if one shows up
        const call = (calls[t.index ?? 0] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
        if (t.id) call.id = t.id;
        if (t.function?.name) call.function.name = t.function.name; // routers repeat the name: overwrite
        if (t.function?.arguments) call.function.arguments += t.function.arguments;
      }
    }

    // A stall after the finish_reason is a normal end (some routers never send [DONE] or close); before it, an error.
    if (!ended) {
      if (idle.signal.aborted) throw idleError(idleMs);
      if (sawData) throw new Error("Stream ended before [DONE] or a finish_reason (cut off)");
      const text = raw.trim();
      throw new Error(text ? `Response is not an SSE stream: ${clip(text, 200)}` : "Stream closed with no data");
    }

    const tool_calls = calls.filter(Boolean);
    // an empty tool_call_id makes the next request get rejected; only empty ids are replaced, with unique ones
    // (dashes dropped: OpenAI/Azure reject ids over 40 chars)
    for (const c of tool_calls) c.id ||= `call_${crypto.randomUUID().replaceAll("-", "")}`;
    yield {
      type: "done",
      message: {
        role: "assistant",
        content: content || (tool_calls.length ? null : ""),
        ...(tool_calls.length && { tool_calls }),
      },
      finishReason,
    };
  };
}
