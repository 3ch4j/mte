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

// Yields complete lines across network chunks; flushes the unterminated tail at EOF.
// onIdle fires if no bytes arrive for idleMs (the timer runs only while waiting on the network, not while the consumer works).
async function* lines(body: ReadableStream<Uint8Array>, idleMs: number, onIdle: () => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const t = setTimeout(onIdle, idleMs);
      const r = await reader.read().finally(() => clearTimeout(t));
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

export function createProvider(cfg: { baseUrl: string; apiKey: string; model: string; idleTimeoutMs?: number }): Provider {
  const idleMs = cfg.idleTimeoutMs ?? 120_000;
  return async function* (messages, tools, signal) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    const body = {
      model: cfg.model,
      messages,
      ...(tools.length && { tools }), // some routers reject `tools: []`
      stream: true,
      stream_options: { include_usage: true },
    };
    // Stalled network: abort our own fetch. A user abort still comes through `signal`.
    let idled = false;
    const idle = new AbortController();
    const onIdle = () => ((idled = true), idle.abort());
    const idleError = () => new Error(`Stream idle: no data for ${idleMs}ms (stalled, timed out)`);
    const connect = setTimeout(onIdle, idleMs);
    const res = await fetch(`${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, idle.signal]),
    }).catch((e) => {
      throw idled ? idleError() : e;
    }).finally(() => clearTimeout(connect));
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${clip(await res.text())}`);

    let content = "";
    const calls: ToolCall[] = []; // indexed by delta index; may be sparse
    let ended = false; // saw [DONE] or a finish_reason; otherwise the stream was cut off
    let finishReason: string | null = null; // last non-empty finish_reason; null if the router only sent [DONE]
    let sawData = false;
    let raw = ""; // non-SSE lines, kept for the error when the body isn't SSE at all
    try {
    for await (const line of lines(res.body!, idleMs, onIdle)) {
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
    } catch (e) {
      // Some routers never send [DONE] or close after the finish_reason: that silence is a normal end.
      if (!idled) throw e;
      if (!ended) throw idleError();
    }

    if (!ended) {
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
