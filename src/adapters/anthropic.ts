// Anthropic Messages (`POST /v1/messages`, streamed SSE). See docs/plan-native-endpoints.md §3.5.
// No provider SDK: plain fetch + the shared SSE reader. Thinking is effort-based (`adaptive` + `output_config.effort`),
// never a hardcoded budget table, so a new model works without a code edit.
import {
  MAX_TOKENS, anthropicMessagesUrl, applyExtraBody, clipSegments, emptyCall, endStreamCheck, extraSettingsHint, finalizeToolCalls, lines,
  nativeReasoningHint, openSse, ownedBodyFor, parseToolArgs, retryOf, segmentedError, transportOf,
  type Message, type ProviderConfig, type ProviderEvent, type ToolCall, type ToolSchema, type Usage,
} from "../provider.ts";
import { buildAuthHeaders } from "../providers.ts";
import { isObj, type Effort } from "../reasoning.ts";

type Block = Record<string, unknown>;
type Role = "user" | "assistant";
type Turn = { role: Role; content: Block[] };

const VALID_TOOL_ID = /^[a-zA-Z0-9_-]{1,64}$/;

// A stable, short hash so an invalid id maps to the same Anthropic id everywhere in the request (tool_use + tool_result).
function hash32(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

// Anthropic requires /^[a-zA-Z0-9_-]{1,64}$/ ids. A history replayed from another protocol may carry `call:1` or a very
// long id; mapping is deterministic per request and never mutates the stored messages.
function toolIdMapper(): (id: string) => string {
  const mapped = new Map<string, string>();
  const used = new Set<string>();
  return (id: string): string => {
    const known = mapped.get(id);
    if (known) return known;
    let out = id;
    if (!VALID_TOOL_ID.test(out) || used.has(out)) {
      const base = `toolu_${hash32(id)}`;
      out = base;
      for (let n = 0; used.has(out); n++) out = `${base}_${n}`;
    }
    used.add(out);
    mapped.set(id, out);
    return out;
  };
}

function thinkingFields(level: Effort | undefined): Record<string, unknown> {
  if (!level || level === "default") return {};
  if (level === "none") return { thinking: { type: "disabled" } };
  const effort = level === "minimal" || level === "low" ? "low"
    : level === "medium" ? "medium"
    : level === "high" ? "high"
    : "max"; // xhigh / max: the modern ceiling has no separate xhigh
  return { thinking: { type: "adaptive" }, output_config: { effort } };
}

function systemText(messages: Message[]): string {
  return messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
}

// Role merging: tool results are user messages to Anthropic, and consecutive same-role turns are merged.
function pushTurn(turns: Turn[], role: Role, content: Block[]): void {
  const last = turns.at(-1);
  if (last?.role === role) last.content.push(...content);
  else turns.push({ role, content });
}

function translate(messages: Message[], tools: ToolSchema[]): { system: string; turns: Turn[]; tools: Block[] } {
  const mapId = toolIdMapper();
  const turns: Turn[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      // Anthropic rejects an empty text block, and one carrying cache_control even as whitespace. A standalone empty turn
      // keeps its place with a space; after tool results it is dropped, because that user turn already exists.
      if (!m.content.trim()) {
        if (turns.at(-1)?.role !== "user") pushTurn(turns, "user", [{ type: "text", text: " " }]);
        continue;
      }
      pushTurn(turns, "user", [{ type: "text", text: m.content }]);
      continue;
    }
    if (m.role === "tool") {
      pushTurn(turns, "user", [{ type: "tool_result", tool_use_id: mapId(m.tool_call_id), content: m.content }]);
      continue;
    }
    if (m.role !== "assistant") continue;
    const blocks: Block[] = [];
    const native = m.native_reasoning;
    // A transcript validator passes unknown fields through untouched, so a corrupted block list is not a list to iterate.
    const nativeBlocks = Array.isArray(native?.blocks) ? native.blocks : [];
    if (native?.protocol === "anthropic") {
      for (const raw of nativeBlocks) {
        if (!isObj(raw)) continue;
        if (raw.type === "thinking") {
          // A thinking block without its signature is rejected; a future shape is kept verbatim only when it has one.
          if (typeof raw.signature === "string" && raw.signature) blocks.push({ ...raw });
        } else if (raw.type === "redacted_thinking") {
          blocks.push({ ...raw });
        }
      }
    }
    if (m.content) blocks.push({ type: "text", text: m.content });
    for (const tc of m.tool_calls ?? []) {
      blocks.push({ type: "tool_use", id: mapId(tc.id), name: tc.function.name, input: parseToolArgs(tc.function.arguments) });
    }
    if (blocks.length) pushTurn(turns, "assistant", blocks);
  }
  // A truncated history may open on an assistant turn; Anthropic requires the first turn to be `user`.
  if (turns[0]?.role === "assistant") turns.unshift({ role: "user", content: [{ type: "text", text: " " }] });
  // Breakpoint 3: the last content block of the LAST user turn. This is one cache breakpoint, after system + last tool.
  // A blank text block is not cacheable: Anthropic rejects one that carries cache_control.
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]!.role !== "user") continue;
    const content = turns[i]!.content;
    const last = content[content.length - 1];
    const blank = last?.type === "text" && typeof last.text === "string" && !last.text.trim();
    if (last && !blank) content[content.length - 1] = { ...last, cache_control: { type: "ephemeral" } };
    break;
  }
  return {
    system: systemText(messages),
    turns,
    tools: tools.map((t, i) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
      ...(i === tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    })),
  };
}

const STOP_REASON: Record<string, string> = {
  end_turn: "stop",
  tool_use: "tool_calls",
  max_tokens: "length",
  refusal: "content_filter",
  model_context_window_exceeded: "length",
};
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

export async function* streamAnthropic(
  cfg: ProviderConfig,
  messages: Message[],
  tools: ToolSchema[],
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  const { system, turns, tools: mappedTools } = translate(messages, tools);
  const body: Record<string, unknown> = {
    model: cfg.model,
    stream: true,
    max_tokens: MAX_TOKENS,
    ...(system.trim() ? { system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] } : {}),
    ...(mappedTools.length ? { tools: mappedTools } : {}),
    messages: turns,
  };
  const owned = ownedBodyFor("anthropic");
  applyExtraBody(body, cfg.extraBody, owned);
  const thinking = thinkingFields(cfg.reasoningEffort);
  if (isObj(thinking.output_config) && isObj(body.output_config)) {
    thinking.output_config = { ...body.output_config, ...thinking.output_config };
  }
  Object.assign(body, thinking);
  if (cfg.reasoningEffort === "none" && isObj(body.output_config) && "effort" in body.output_config) {
    const { effort: _drop, ...rest } = body.output_config;
    if (Object.keys(rest).length > 0) body.output_config = rest;
    else delete body.output_config;
  }
  const headers = buildAuthHeaders(cfg, { "Content-Type": "application/json", "anthropic-version": "2023-06-01" });
  const conn = await openSse({
    url: anthropicMessagesUrl(cfg.baseUrl),
    headers,
    body,
    signal,
    transport: transportOf(cfg),
    hint: nativeReasoningHint("anthropic", cfg.reasoningEffort) + extraSettingsHint(cfg.extraBody, cfg.extraHeaders, owned),
    apiKey: cfg.apiKey,
    retry: retryOf(cfg),
  });

  let content = "";
  let event = "";
  let sawData = false;
  let raw = "";
  let ended = false;
  let finishReason: string | null = null;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cacheRead: number | undefined;
  let cacheCreate: number | undefined;
  const nativeBlocks: unknown[] = [];
  const calls: ToolCall[] = [];
  type Slot = {
    type: string;
    start: Block;
    text: string;
    thinking: string;
    signature: string;
    id: string;
    name: string;
    arguments: string;
  };
  const slots = new Map<number, Slot>();

  const finishSlot = (slot: Slot): void => {
    if (slot.type === "tool_use") {
      const call = emptyCall();
      call.id = slot.id;
      call.function.name = slot.name;
      // A zero-argument tool call may stream no input_json_delta at all (or only empty deltas). Keep the stored arguments
      // valid JSON so a later protocol switch to responses/chat-completions replays "{}" and not "". A proxy that omits
      // content_block_stop still leaves the initial `input` in the start block: fall back to it.
      const initial = isObj(slot.start.input) && Object.keys(slot.start.input).length ? JSON.stringify(slot.start.input) : "{}";
      call.function.arguments = slot.arguments || initial;
      calls.push(call);
    } else if (slot.type === "thinking") {
      if (slot.signature) nativeBlocks.push({ ...slot.start, type: "thinking", thinking: slot.thinking, signature: slot.signature });
    } else if (slot.type === "redacted_thinking") {
      nativeBlocks.push({ ...slot.start, type: "redacted_thinking" });
    }
  };

  const absorbUsage = (u: unknown): void => {
    if (!isObj(u)) return;
    if (finite(u.input_tokens)) inputTokens = u.input_tokens;
    if (finite(u.output_tokens)) outputTokens = u.output_tokens;
    if (finite(u.cache_read_input_tokens)) cacheRead = u.cache_read_input_tokens;
    if (finite(u.cache_creation_input_tokens)) cacheCreate = u.cache_creation_input_tokens;
  };

  for await (const line of lines(conn.body, () => conn.watch(ended ? conn.drainMs : conn.idleMs), conn.idle.signal)) {
    if (line === "") { event = ""; continue; }
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) { event = line.slice(6).trim(); continue; }
    if (!line.startsWith("data:")) {
      if (!sawData && raw.length < 200) raw += line + "\n";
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
      if (conn.idle.signal.aborted) break;
      throw segmentedError([{ text: "Bad JSON in stream: ", generated: false }, ...clipSegments(conn.redactSegments(data), 200)]);
    }
    const type = event || (typeof chunk?.type === "string" ? chunk.type : "");
    event = "";
    if (chunk?.type === "error" || type === "error") {
      throw segmentedError([{ text: "Provider error: ", generated: false }, ...clipSegments(conn.redactSegments(JSON.stringify(chunk?.error ?? chunk)))]);
    }
    switch (type) {
      case "message_start":
        absorbUsage(chunk?.message?.usage);
        break;
      case "content_block_start": {
        const index = Number.isInteger(chunk?.index) ? chunk.index : 0;
        const start = isObj(chunk?.content_block) ? chunk.content_block : {};
        const blockType = typeof start.type === "string" ? start.type : "unknown";
        const slot: Slot = {
          type: blockType,
          start,
          text: typeof start.text === "string" ? start.text : "",
          thinking: typeof start.thinking === "string" ? start.thinking : "",
          signature: typeof start.signature === "string" ? start.signature : "",
          id: typeof start.id === "string" ? start.id : "",
          name: typeof start.name === "string" ? start.name : "",
          arguments: "",
        };
        const prev = slots.get(index);
        if (prev) finishSlot(prev);
        slots.set(index, slot);
        // A proxy that sends the first text in the start block is still handled; real Anthropic sends "".
        if (blockType === "text" && slot.text) {
          content += slot.text;
          yield { type: "text", delta: slot.text };
        } else if (blockType === "thinking" && slot.thinking) {
          yield { type: "reasoning", delta: slot.thinking };
        }
        break;
      }
      case "content_block_delta": {
        const slot = slots.get(Number.isInteger(chunk?.index) ? chunk.index : 0);
        if (!slot) break; // unknown/future block: ignore gracefully
        const d = chunk?.delta;
        if (!isObj(d)) break;
        if (slot.type === "text" && d.type === "text_delta" && typeof d.text === "string") {
          slot.text += d.text;
          if (d.text) {
            content += d.text;
            yield { type: "text", delta: d.text };
          }
        } else if (slot.type === "tool_use" && d.type === "input_json_delta" && typeof d.partial_json === "string") {
          slot.arguments += d.partial_json;
        } else if (slot.type === "thinking" && d.type === "thinking_delta" && typeof d.thinking === "string") {
          slot.thinking += d.thinking;
          if (d.thinking) yield { type: "reasoning", delta: d.thinking };
        } else if (slot.type === "thinking" && d.type === "signature_delta" && typeof d.signature === "string") {
          slot.signature += d.signature;
        }
        break;
      }
      case "content_block_stop": {
        const index = Number.isInteger(chunk?.index) ? chunk.index : 0;
        const slot = slots.get(index);
        if (!slot) break;
        slots.delete(index);
        finishSlot(slot);
        break;
      }
      case "message_delta": {
        const reason = chunk?.delta?.stop_reason;
        if (typeof reason === "string" && reason) finishReason = STOP_REASON[reason] ?? reason;
        absorbUsage(chunk?.usage);
        break;
      }
      case "message_stop":
        ended = true;
        break;
      default:
        break; // ping / unknown event: forward compatible, never throw
    }
  }

  endStreamCheck(conn, ended, sawData, raw, "message_stop");

  // A proxy may omit content_block_stop: flush the open signed thinking blocks and a tool_use's initial input before done.
  for (const [, slot] of [...slots.entries()].sort(([a], [b]) => a - b)) finishSlot(slot);
  slots.clear();

  const tool_calls = finalizeToolCalls(calls);
  if (finishReason === "stop" && tool_calls.length > 0) finishReason = "tool_calls";
  const prompt = inputTokens === undefined ? undefined : inputTokens + (cacheCreate ?? 0) + (cacheRead ?? 0);
  const completion = outputTokens;
  const usage: Usage | undefined = prompt !== undefined && completion !== undefined
    ? {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      ...(cacheRead !== undefined && { cached_tokens: cacheRead }),
    }
    : undefined;
  yield {
    type: "done",
    message: {
      role: "assistant",
      content: content || (tool_calls.length ? null : ""),
      ...(tool_calls.length && { tool_calls }),
      ...(nativeBlocks.length && { native_reasoning: { protocol: "anthropic" as const, blocks: nativeBlocks } }),
    },
    finishReason,
    ...(usage && { usage }),
  };
}
