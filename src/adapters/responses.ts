// OpenAI Responses (`POST /v1/responses`, streamed SSE). See docs/plan-native-endpoints.md §3.6.
// Strictly stateless: `store: false` and the full `input` every turn, because xlr mutates local history (/undo, /compact,
// /resume, live transcript edits). Encrypted reasoning items are opaque and replayed only to this same protocol.
import {
  applyExtraBody,
  clipSegments,
  emptyCall,
  endStreamCheck,
  extraSettingsHint,
  finalizeToolCalls,
  lines,
  MAX_TOKENS,
  type Message,
  nativeReasoningHint,
  openSse,
  ownedBodyFor,
  type ProviderConfig,
  type ProviderEvent,
  responsesUrl,
  retryOf,
  segmentedError,
  type ToolCall,
  type ToolSchema,
  transportOf,
  type Usage,
} from "../provider.ts";
import { buildAuthHeaders } from "../providers.ts";
import { type Effort, isObj } from "../reasoning.ts";

type Item = Record<string, unknown>;

function thinkingFields(level: Effort | undefined): Record<string, unknown> {
  if (!level || level === "default") return {};
  if (level === "none") return { reasoning: { effort: "none" } };
  return { reasoning: { effort: level }, include: ["reasoning.encrypted_content"] };
}

function systemText(messages: Message[]): string {
  return messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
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
        if (!isObj(raw) || raw.type !== "reasoning") continue;
        const { status: _status, ...clean } = raw; // a stored item from an older turn may still carry the transient status
        input.push(clean);
      }
    }
    if (m.content)
      input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: m.content }] });
    for (const tc of m.tool_calls ?? []) {
      input.push({
        type: "function_call",
        call_id: tc.id,
        name: tc.function.name,
        arguments: tc.function.arguments.trim() ? tc.function.arguments : "{}",
      });
    }
  }
  return {
    instructions: systemText(messages),
    input,
    tools: tools.map((t) => ({
      type: "function",
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters,
    })),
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
  const thinking = thinkingFields(cfg.reasoningEffort);
  if (cfg.reasoningEffort !== "none" && isObj(thinking.reasoning) && isObj(body.reasoning)) {
    thinking.reasoning = { ...body.reasoning, ...thinking.reasoning };
  }
  if (Array.isArray(thinking.include) && Array.isArray(body.include)) {
    const merged = [...body.include];
    for (const item of thinking.include) if (!merged.includes(item)) merged.push(item);
    thinking.include = merged;
  }
  Object.assign(body, thinking);
  if (cfg.reasoningEffort === "none" && Array.isArray(body.include)) {
    const filtered = body.include.filter((item) => item !== "reasoning.encrypted_content");
    if (filtered.length > 0) body.include = filtered;
    else delete body.include;
  }
  const headers = buildAuthHeaders(cfg, { "Content-Type": "application/json" });
  const conn = await openSse({
    url: responsesUrl(cfg.baseUrl),
    headers,
    body,
    signal,
    transport: transportOf(cfg),
    hint:
      nativeReasoningHint("responses", cfg.reasoningEffort) + extraSettingsHint(cfg.extraBody, cfg.extraHeaders, owned),
    apiKey: cfg.apiKey,
    retry: retryOf(cfg),
  });

  let content = "";
  const createDeltaTracker = () => {
    const ids = new Set<string>();
    const idxIds = new Map<number, Set<string>>();
    const idIdxs = new Map<string, Set<number>>();
    const idText = new Map<string, string>();
    const idxWithoutIdBuf = new Map<number, string>();
    let anonymousBuf = "";
    const isLineBreak = (ch: string | undefined): boolean => ch === "\n" || ch === "\r";
    const matchInBuffer = (
      buf: string,
      offset: number,
      itemText: string,
      itemParts?: readonly string[],
    ): number | undefined => {
      if (buf.startsWith(itemText, offset)) {
        return offset + itemText.length;
      }
      if (itemParts && itemParts.length > 1) {
        const joined = itemParts.join("");
        if (joined && buf.startsWith(joined, offset)) {
          return offset + joined.length;
        }
        let pos = offset;
        let matchedAll = true;
        for (let i = 0; i < itemParts.length; i++) {
          const part = itemParts[i]!;
          if (i === 0) {
            if (!buf.startsWith(part, pos)) {
              matchedAll = false;
              break;
            }
            pos += part.length;
          } else {
            let scan = pos;
            let matchedPart = false;
            for (;;) {
              if (buf.startsWith(part, scan)) {
                pos = scan + part.length;
                matchedPart = true;
                break;
              }
              if (scan >= buf.length || !isLineBreak(buf[scan])) break;
              scan++;
            }
            if (!matchedPart) {
              matchedAll = false;
              break;
            }
          }
        }
        if (matchedAll && pos > offset) return pos;
      }
      return undefined;
    };
    const matchPrefixWithLeadingLineBreaks = (
      buf: string,
      itemText: string,
      itemParts?: readonly string[],
    ): number | undefined => {
      for (let offset = 0; ; offset++) {
        const end = matchInBuffer(buf, offset, itemText, itemParts);
        if (end !== undefined) return end;
        if (offset >= buf.length || !isLineBreak(buf[offset])) return undefined;
      }
    };
    const matchesWholeBuffer = (buf: string, itemText: string, itemParts?: readonly string[]): boolean => {
      if (!buf || !itemText) return false;
      const end = matchPrefixWithLeadingLineBreaks(buf, itemText, itemParts);
      if (end === undefined) return false;
      for (let i = end; i < buf.length; i++) {
        if (!isLineBreak(buf[i])) return false;
      }
      return true;
    };
    const consumeAnonymous = (itemText: string, itemParts?: readonly string[]): boolean => {
      if (!anonymousBuf || !itemText) return false;
      const end = matchPrefixWithLeadingLineBreaks(anonymousBuf, itemText, itemParts);
      if (end === undefined) return false;
      anonymousBuf = anonymousBuf.slice(end);
      return true;
    };
    const consumeIdxWithoutId = (idx: number, itemText: string, itemParts?: readonly string[]): boolean => {
      const buf = idxWithoutIdBuf.get(idx);
      if (!buf || !itemText) return false;
      const end = matchPrefixWithLeadingLineBreaks(buf, itemText, itemParts);
      if (end === undefined) return false;
      const rest = buf.slice(end);
      if (rest) idxWithoutIdBuf.set(idx, rest);
      else idxWithoutIdBuf.delete(idx);
      return true;
    };
    const consumeAnyIdxWithoutId = (itemText: string, itemParts?: readonly string[]): boolean => {
      for (const idx of [...idxWithoutIdBuf.keys()]) {
        if (consumeIdxWithoutId(idx, itemText, itemParts)) return true;
      }
      return false;
    };
    const deleteIdFromAllIdx = (id: string) => {
      const idxs = idIdxs.get(id);
      if (!idxs) return;
      for (const idx of idxs) {
        const set = idxIds.get(idx);
        if (!set) continue;
        set.delete(id);
        if (set.size === 0) idxIds.delete(idx);
      }
      idIdxs.delete(id);
    };
    const consumeMatchingIdText = (
      itemText: string,
      itemParts: readonly string[] | undefined,
      filter?: (id: string) => boolean,
    ): boolean => {
      for (const [candidateId, buf] of idText) {
        if (filter && !filter(candidateId)) continue;
        if (matchesWholeBuffer(buf, itemText, itemParts)) {
          deleteIdFromAllIdx(candidateId);
          idText.delete(candidateId);
          return true;
        }
      }
      return false;
    };
    return {
      mark(outputIndex: unknown, itemId: unknown, delta = "") {
        const hasId = typeof itemId === "string" && itemId !== "";
        const hasIdx = Number.isInteger(outputIndex);
        if (hasId) {
          ids.add(itemId);
          if (delta) idText.set(itemId, (idText.get(itemId) ?? "") + delta);
          if (hasIdx) {
            const idx = outputIndex as number;
            let set = idxIds.get(idx);
            if (!set) {
              set = new Set<string>();
              idxIds.set(idx, set);
            }
            set.add(itemId);
            let rev = idIdxs.get(itemId);
            if (!rev) {
              rev = new Set<number>();
              idIdxs.set(itemId, rev);
            }
            rev.add(idx);
          }
        } else if (hasIdx) {
          if (delta) {
            const idx = outputIndex as number;
            idxWithoutIdBuf.set(idx, (idxWithoutIdBuf.get(idx) ?? "") + delta);
          }
        } else if (delta) {
          anonymousBuf += delta;
        }
      },
      consume(outputIndex: unknown, itemId: unknown, itemText = "", itemParts?: readonly string[]): boolean {
        const hasId = typeof itemId === "string" && itemId !== "";
        const hasIdx = Number.isInteger(outputIndex);
        if (hasId) {
          if (ids.has(itemId)) {
            deleteIdFromAllIdx(itemId);
            idText.delete(itemId);
            return true;
          }
          if (hasIdx && consumeIdxWithoutId(outputIndex as number, itemText, itemParts)) {
            ids.add(itemId);
            return true;
          }
          if (!hasIdx && consumeAnyIdxWithoutId(itemText, itemParts)) {
            ids.add(itemId);
            return true;
          }
        } else if (hasIdx) {
          const idx = outputIndex as number;
          if (consumeIdxWithoutId(idx, itemText, itemParts)) return true;
          const activeAtIdx = idxIds.get(idx);
          if (activeAtIdx && activeAtIdx.size > 0) {
            for (const candidateId of activeAtIdx) {
              if (matchesWholeBuffer(idText.get(candidateId) ?? "", itemText, itemParts)) {
                deleteIdFromAllIdx(candidateId);
                idText.delete(candidateId);
                return true;
              }
            }
          }
          if (consumeMatchingIdText(itemText, itemParts, (id) => !idIdxs.has(id))) return true;
        } else {
          if (consumeAnonymous(itemText, itemParts)) return true;
          if (consumeMatchingIdText(itemText, itemParts)) return true;
          if (consumeAnyIdxWithoutId(itemText, itemParts)) return true;
          return false;
        }
        if (consumeAnonymous(itemText, itemParts)) {
          if (hasId) ids.add(itemId);
          return true;
        }
        return false;
      },
    };
  };
  const textDeltas = createDeltaTracker();
  let event = "";
  let sawData = false;
  let raw = "";
  let ended = false;
  let finishReason: string | null = null;
  let usage: Usage | undefined;
  const nativeBlocks: unknown[] = [];
  const reasoningSeen = new Set<string>();
  const reasoningDeltas = createDeltaTracker();
  const calls: ToolCall[] = [];
  const byIndex = new Map<number, ToolCall>();
  const byItemId = new Map<string, ToolCall>();
  const byCallId = new Map<string, ToolCall>();
  const itemIdOf = new WeakMap<ToolCall, string>();
  // `output_item.added` may already carry the whole call: keep it separately so the argument deltas are not appended to it.
  const initialArguments = new Map<ToolCall, string>();

  const setCallItemId = (call: ToolCall, itemId: unknown) => {
    if (typeof itemId !== "string" || !itemId) return;
    byItemId.set(itemId, call);
    if (!itemIdOf.has(call) || (call.id && itemIdOf.get(call) === call.id && itemId !== call.id)) {
      itemIdOf.set(call, itemId);
    }
  };
  const findCall = (index: unknown, itemId: unknown, callId?: unknown): ToolCall | undefined => {
    if (typeof itemId === "string" && itemId) {
      const hit = byItemId.get(itemId) ?? byCallId.get(itemId);
      if (hit) return hit;
    }
    if (typeof callId === "string" && callId) {
      const hit = byCallId.get(callId) ?? byItemId.get(callId);
      if (hit) return hit;
    }
    if (Number.isInteger(index) && byIndex.has(index as number)) {
      const candidate = byIndex.get(index as number)!;
      if (typeof callId === "string" && callId && candidate.id && candidate.id !== callId) return undefined;
      if (typeof itemId === "string" && itemId && itemIdOf.has(candidate) && itemIdOf.get(candidate) !== itemId)
        return undefined;
      return candidate;
    }
    return undefined;
  };
  const registerCall = (call: ToolCall, index: unknown, itemId: unknown): ToolCall => {
    if (!calls.includes(call)) calls.push(call);
    if (Number.isInteger(index)) byIndex.set(index as number, call);
    if (call.id) byCallId.set(call.id, call);
    setCallItemId(call, itemId);
    return call;
  };
  const slotFor = (index: unknown, itemId: unknown): ToolCall => {
    const existing = findCall(index, itemId);
    if (existing) {
      setCallItemId(existing, itemId);
      return existing;
    }
    return registerCall(emptyCall(), index, itemId);
  };

  for await (const line of lines(conn.body, () => conn.watch(ended ? conn.drainMs : conn.idleMs), conn.idle.signal)) {
    if (line === "") {
      event = "";
      continue;
    }
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
      continue;
    }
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
      throw segmentedError([
        { text: "Bad JSON in stream: ", generated: false },
        ...clipSegments(conn.redactSegments(data), 200),
      ]);
    }
    const type = event || (typeof chunk?.type === "string" ? chunk.type : "");
    event = "";
    switch (type) {
      case "response.output_text.delta": {
        const d = chunk?.delta;
        if (typeof d === "string" && d) {
          content += d;
          textDeltas.mark(chunk?.output_index, chunk?.item_id, d);
          yield { type: "text", delta: d };
        }
        break;
      }
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta": {
        const d = chunk?.delta;
        if (typeof d === "string" && d) {
          reasoningDeltas.mark(chunk?.output_index, chunk?.item_id, d);
          yield { type: "reasoning", delta: d };
        }
        break;
      }
      case "response.output_item.added": {
        const item = isObj(chunk?.item) ? chunk.item : {};
        if (item.type !== "function_call") break;
        const existing = findCall(chunk?.output_index, item.id, item.call_id);
        const call = existing ?? emptyCall();
        if (!call.id && typeof item.call_id === "string" && item.call_id) call.id = item.call_id;
        if (!call.function.name && typeof item.name === "string" && item.name) call.function.name = item.name;
        if (typeof item.arguments === "string" && item.arguments && !initialArguments.has(call)) {
          initialArguments.set(call, item.arguments);
        }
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
        if (call && !call.function.arguments && typeof chunk?.arguments === "string")
          call.function.arguments = chunk.arguments;
        break;
      }
      case "response.output_item.done": {
        const item = isObj(chunk?.item) ? chunk.item : {};
        if (item.type === "function_call") {
          const call =
            findCall(chunk?.output_index, item.id, item.call_id) ??
            registerCall(emptyCall(), chunk?.output_index, item.id);
          if (!call.id && typeof item.call_id === "string" && item.call_id) {
            call.id = item.call_id;
            byCallId.set(call.id, call);
          }
          setCallItemId(call, item.id);
          if (!call.function.name && typeof item.name === "string") call.function.name = item.name;
          // `done` is final: replace what the deltas produced. A missing/empty value falls back to the added initial below.
          if (typeof item.arguments === "string" && item.arguments) call.function.arguments = item.arguments;
        } else if (item.type === "reasoning") {
          const encrypted = typeof item.encrypted_content === "string" && item.encrypted_content !== "";
          const summary = Array.isArray(item.summary) && item.summary.length > 0;
          const hasId = typeof item.id === "string" && item.id !== "";
          if (encrypted || summary || hasId) {
            const key = hasId ? (item.id as string) : JSON.stringify(item);
            if (!reasoningSeen.has(key)) {
              reasoningSeen.add(key);
              const { status: _status, ...clean } = item; // status is transient stream state, not replay data
              nativeBlocks.push(clean);
            }
          }
          if (Array.isArray(item.summary)) {
            const parts = item.summary
              .filter((p: unknown) => isObj(p) && p.type === "summary_text" && typeof p.text === "string" && p.text)
              .map((p: any) => p.text as string);
            const summaryText = parts.join("\n");
            if (summaryText && !reasoningDeltas.consume(chunk?.output_index, item.id, summaryText, parts)) {
              yield { type: "reasoning", delta: summaryText };
            }
          }
        } else if (item.type === "message") {
          // Some routers send the whole message only in the done event: take it once, never on top of the deltas. A router
          // may also split one answer across several message items, so each done text is appended.
          const rawParts = Array.isArray(item.content) ? item.content : [];
          const parts = rawParts
            .filter((p: unknown) => isObj(p) && p.type === "output_text" && typeof p.text === "string" && p.text)
            .map((p: any) => p.text as string);
          const text = parts.join("");
          if (text && !textDeltas.consume(chunk?.output_index, item.id, text, parts)) {
            content += text;
            yield { type: "text", delta: text };
          }
        }
        break;
      }
      case "response.completed":
      case "response.incomplete": {
        const response = isObj(chunk?.response) ? chunk.response : {};
        if (response.status === "failed" || response.status === "cancelled") {
          throw segmentedError([
            { text: "Provider error: ", generated: false },
            ...clipSegments(conn.redactSegments(JSON.stringify(response.error ?? chunk))),
          ]);
        }
        if (type === "response.incomplete" || response.status === "incomplete") {
          const reason = response.incomplete_details?.reason;
          finishReason =
            reason === "max_output_tokens" ? "length" : typeof reason === "string" && reason ? reason : "length";
        } else {
          finishReason = calls.length ? "tool_calls" : "stop";
        }
        const u = response.usage;
        if (isObj(u)) {
          const prompt = finite(u.input_tokens) ? u.input_tokens : undefined;
          const completion = finite(u.output_tokens) ? u.output_tokens : undefined;
          if (prompt !== undefined && completion !== undefined) {
            const total = finite(u.total_tokens) ? u.total_tokens : undefined;
            const cached =
              isObj(u.input_tokens_details) && finite(u.input_tokens_details.cached_tokens)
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
      case "response.cancelled":
      case "error":
        throw segmentedError([
          { text: "Provider error: ", generated: false },
          ...clipSegments(conn.redactSegments(JSON.stringify(chunk?.error ?? chunk?.response?.error ?? chunk))),
        ]);
      default:
        break; // unknown event: forward compatible, never throw
    }
  }

  endStreamCheck(conn, ended, sawData, raw, "response.completed");
  // The added item's opening arguments are a fallback only: a delta or `.done` that produced the final text wins.
  for (const [call, initial] of initialArguments) if (!call.function.arguments) call.function.arguments = initial;
  const tool_calls = finalizeToolCalls(calls);
  if (finishReason === "stop" && tool_calls.length > 0) finishReason = "tool_calls";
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
