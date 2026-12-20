// OpenAI Responses (`POST /v1/responses`, streamed SSE). See docs/plan-native-endpoints.md §3.6.
// Strictly stateless: `store: false` and the full `input` every turn, because mte mutates local history (/undo, /compact,
// /resume, live transcript edits). Encrypted reasoning items are opaque and replayed only to this same protocol.
import {
  MAX_TOKENS, applyExtraBody, clip, emptyCall, endStreamCheck, extraSettingsHint, finalizeToolCalls, lines,
  nativeReasoningHint, openSse, ownedBodyFor, responsesUrl, retryOf, transportOf,
  type Message, type ProviderConfig, type ProviderEvent, type ToolCall, type ToolSchema, type Usage,
} from "../provider.ts";
import { buildAuthHeaders } from "../providers.ts";
import { isObj, type Effort } from "../reasoning.ts";

type Item = Record<string, unknown>;

function thinkingFields(level: Effort | undefined): Record<string, unknown> {
  if (!level || level === "default") return {};
  if (level === "none") return { reasoning: { effort: "none" } };
  return { reasoning: { effort: level }, include: ["reasoning.encrypted_content"] };
}

function systemText(messages: Message[]): string {
  return messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
}

function translate(messages: Message[], tools: ToolSchema[]): { instructions: string; input: Item[]; tools: Item[] } {
  const input: Item[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      input.push({ type: "message", role: "user", content: [{ type: "input_text", text: m.content }] });
      continue;
    }
    if (m.role === "tool") {
      input.push({ type: "function_call_output", call_id: m.tool_call_id, output: m.content });
      continue;
    }
    if (m.role !== "assistant") continue;
    // Reasoning items must precede the assistant message and function calls they belong to. A transcript validator passes
    // unknown fields through untouched, so a corrupted block list is not a list to iterate.
    const nativeBlocks = Array.isArray(m.native_reasoning?.blocks) ? m.native_reasoning.blocks : [];
    if (m.native_reasoning?.protocol === "responses") {
      for (const raw of nativeBlocks) {
        if (!isObj(raw)) continue;
        const { status: _status, ...clean } = raw; // a stored item from an older turn may still carry the transient status
        input.push(clean);
      }
    }
    if (m.content) input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: m.content }] });
    for (const tc of m.tool_calls ?? []) {
      input.push({ type: "function_call", call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments });
    }
  }
  return {
    instructions: systemText(messages),
    input,
    tools: tools.map((t) => ({ type: "function", name: t.function.name, description: t.function.description, parameters: t.function.parameters })),
  };
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

export async function* streamResponses(
  cfg: ProviderConfig,
  messages: Message[],
  tools: ToolSchema[],
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  const { instructions, input, tools: mappedTools } = translate(messages, tools);
  const body: Record<string, unknown> = {
    model: cfg.model,
    stream: true,
    store: false, // stateless: local history is the source of truth
    max_output_tokens: MAX_TOKENS,
    ...(instructions ? { instructions } : {}),
    ...(mappedTools.length ? { tools: mappedTools } : {}),
    input,
  };
  const owned = ownedBodyFor("responses");
  applyExtraBody(body, cfg.extraBody, owned);
  Object.assign(body, thinkingFields(cfg.reasoningEffort));
  const headers = buildAuthHeaders(cfg, { "Content-Type": "application/json" });
  const conn = await openSse({
    url: responsesUrl(cfg.baseUrl),
    headers,
    body,
    signal,
    transport: transportOf(cfg),
    hint: nativeReasoningHint("responses", cfg.reasoningEffort) + extraSettingsHint(cfg.extraBody, cfg.extraHeaders, owned),
    apiKey: cfg.apiKey,
    retry: retryOf(cfg),
  });

  let content = "";
  let sawTextDelta = false;
  let event = "";
  let sawData = false;
  let raw = "";
  let ended = false;
  let finishReason: string | null = null;
  let usage: Usage | undefined;
  const nativeBlocks: unknown[] = [];
  const reasoningSeen = new Set<string>();
  const reasoningDeltaKeys = new Set<string>();
  let sawAnonymousReasoningDelta = false;
  const markReasoningDelta = (outputIndex: unknown, itemId: unknown) => {
    const hasId = typeof itemId === "string" && itemId !== "";
    const hasIdx = Number.isInteger(outputIndex);
    if (hasId) reasoningDeltaKeys.add(`id:${itemId}`);
    if (hasIdx) reasoningDeltaKeys.add(`idx:${outputIndex}`);
    if (!hasId && !hasIdx) sawAnonymousReasoningDelta = true;
  };
  const sawReasoningDelta = (outputIndex: unknown, itemId: unknown): boolean => {
    const hasId = typeof itemId === "string" && itemId !== "";
    const hasIdx = Number.isInteger(outputIndex);
    if (hasId && reasoningDeltaKeys.has(`id:${itemId}`)) return true;
    if (hasIdx && reasoningDeltaKeys.has(`idx:${outputIndex}`)) return true;
    return !hasId && !hasIdx && sawAnonymousReasoningDelta;
  };
  const calls: ToolCall[] = [];
  const byIndex = new Map<number, ToolCall>();
  const byItemId = new Map<string, ToolCall>();
  // `output_item.added` may already carry the whole call: keep it separately so the argument deltas are not appended to it.
  const initialArguments = new Map<ToolCall, string>();

  const findCall = (index: unknown, itemId: unknown): ToolCall | undefined => {
    if (Number.isInteger(index) && byIndex.has(index as number)) return byIndex.get(index as number);
    if (typeof itemId === "string" && byItemId.has(itemId)) return byItemId.get(itemId);
    return undefined;
  };
  const registerCall = (call: ToolCall, index: unknown, itemId: unknown): ToolCall => {
    if (!calls.includes(call)) calls.push(call);
    if (Number.isInteger(index)) byIndex.set(index as number, call);
    if (typeof itemId === "string" && itemId) byItemId.set(itemId, call);
    if (call.id) byItemId.set(call.id, call);
    return call;
  };
  const slotFor = (index: unknown, itemId: unknown): ToolCall => findCall(index, itemId) ?? registerCall(emptyCall(), index, itemId);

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
      throw new Error(`Bad JSON in stream: ${clip(conn.redact(data), 200)}`);
    }
    const type = event || (typeof chunk?.type === "string" ? chunk.type : "");
    event = "";
    switch (type) {
      case "response.output_text.delta": {
        const d = chunk?.delta;
        if (typeof d === "string" && d) {
          content += d;
          sawTextDelta = true;
          yield { type: "text", delta: d };
        }
        break;
      }
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta": {
        const d = chunk?.delta;
        if (typeof d === "string" && d) {
          markReasoningDelta(chunk?.output_index, chunk?.item_id);
          yield { type: "reasoning", delta: d };
        }
        break;
      }
      case "response.output_item.added": {
        const item = isObj(chunk?.item) ? chunk.item : {};
        if (item.type !== "function_call") break;
        const call = emptyCall();
        call.id = typeof item.call_id === "string" ? item.call_id : "";
        call.function.name = typeof item.name === "string" ? item.name : "";
        if (typeof item.arguments === "string" && item.arguments) initialArguments.set(call, item.arguments);
        registerCall(call, chunk?.output_index, item.id);
        break;
      }
      case "response.function_call_arguments.delta": {
        const d = chunk?.delta;
        if (typeof d !== "string" || !d) break;
        const call = slotFor(chunk?.output_index, chunk?.item_id);
        call.function.arguments += d;
        break;
      }
      case "response.function_call_arguments.done": {
        const call = findCall(chunk?.output_index, chunk?.item_id);
        if (call && !call.function.arguments && typeof chunk?.arguments === "string") call.function.arguments = chunk.arguments;
        break;
      }
      case "response.output_item.done": {
        const item = isObj(chunk?.item) ? chunk.item : {};
        if (item.type === "function_call") {
          const call = findCall(chunk?.output_index, item.id) ?? registerCall(emptyCall(), chunk?.output_index, item.id);
          if (!call.id && typeof item.call_id === "string") call.id = item.call_id;
          if (!call.function.name && typeof item.name === "string") call.function.name = item.name;
          // `done` is final: replace what the deltas produced. A missing/empty value falls back to the added initial below.
          if (typeof item.arguments === "string" && item.arguments) call.function.arguments = item.arguments;
        } else if (item.type === "reasoning") {
          const encrypted = typeof item.encrypted_content === "string" && item.encrypted_content !== "";
          const summary = Array.isArray(item.summary) && item.summary.length > 0;
          const hasId = typeof item.id === "string" && item.id !== "";
          if (encrypted || summary || hasId) {
            const key = hasId ? item.id as string : JSON.stringify(item);
            if (!reasoningSeen.has(key)) {
              reasoningSeen.add(key);
              const { status: _status, ...clean } = item; // status is transient stream state, not replay data
              nativeBlocks.push(clean);
            }
          }
          if (!sawReasoningDelta(chunk?.output_index, item.id) && Array.isArray(item.summary)) {
            const parts = item.summary
              .filter((p: unknown) => isObj(p) && p.type === "summary_text" && typeof p.text === "string" && p.text)
              .map((p: any) => p.text as string);
            const summaryText = parts.join("\n");
            if (summaryText) yield { type: "reasoning", delta: summaryText };
          }
        } else if (item.type === "message" && !sawTextDelta) {
          // Some routers send the whole message only in the done event: take it once, never on top of the deltas. A router
          // may also split one answer across several message items, so each done text is appended.
          const parts = Array.isArray(item.content) ? item.content : [];
          const text = parts.map((p: unknown) => (isObj(p) && p.type === "output_text" && typeof p.text === "string" ? p.text : "")).join("");
          if (text) {
            content += text;
            yield { type: "text", delta: text };
          }
        }
        break;
      }
      case "response.completed":
      case "response.incomplete": {
        const response = isObj(chunk?.response) ? chunk.response : {};
        if (type === "response.incomplete") {
          const reason = response.incomplete_details?.reason;
          finishReason = reason === "max_output_tokens" ? "length" : typeof reason === "string" && reason ? reason : "length";
        } else {
          finishReason = calls.length ? "tool_calls" : "stop";
        }
        const u = response.usage;
        if (isObj(u)) {
          const prompt = finite(u.input_tokens) ? u.input_tokens : undefined;
          const completion = finite(u.output_tokens) ? u.output_tokens : undefined;
          if (prompt !== undefined && completion !== undefined) {
            const total = finite(u.total_tokens) ? u.total_tokens : undefined;
            const cached = isObj(u.input_tokens_details) && finite(u.input_tokens_details.cached_tokens)
              ? u.input_tokens_details.cached_tokens
              : undefined;
            usage = {
              prompt_tokens: prompt,
              completion_tokens: completion,
              ...(total !== undefined && { total_tokens: total }),
              ...(cached !== undefined && { cached_tokens: cached }),
            };
          }
        }
        ended = true;
        break;
      }
      case "response.failed":
      case "error":
        throw new Error(`Provider error: ${clip(conn.redact(JSON.stringify(chunk?.error ?? chunk?.response?.error ?? chunk)))}`);
      default:
        break; // unknown event: forward compatible, never throw
    }
  }

  endStreamCheck(conn, ended, sawData, raw, "response.completed");
  // The added item's opening arguments are a fallback only: a delta or `.done` that produced the final text wins.
  for (const [call, initial] of initialArguments) if (!call.function.arguments) call.function.arguments = initial;
  const tool_calls = finalizeToolCalls(calls);
  yield {
    type: "done",
    message: {
      role: "assistant",
      content: content || (tool_calls.length ? null : ""),
      ...(tool_calls.length && { tool_calls }),
      ...(nativeBlocks.length && { native_reasoning: { protocol: "responses" as const, blocks: nativeBlocks } }),
    },
    finishReason,
    ...(usage && { usage }),
  };
}
