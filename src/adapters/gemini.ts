// Google Gemini native (`POST /v1beta/models/<model>:streamGenerateContent?alt=sse`). See docs/plan-native-endpoints.md §3.7.
// Level-based thinking (`thinkingLevel`), schema sanitizing for v1beta, and opaque thought/thoughtSignature replay.
import {
  MAX_TOKENS, applyExtraBody, clipSegments, emptyCall, endStreamCheck, extraSettingsHint, finalizeToolCalls,
  geminiStreamUrl, lines, nativeReasoningHint, openSse, ownedBodyFor, parseToolArgs, retryOf, segmentedError, transportOf,
  type Message, type ProviderConfig, type ProviderEvent, type ToolCall, type ToolSchema, type Usage,
} from "../provider.ts";
import { buildAuthHeaders } from "../providers.ts";
import { isObj, type Effort } from "../reasoning.ts";
import { isValidGeminiThoughtPart } from "../transcript.ts";

type Part = Record<string, unknown>;

function systemText(messages: Message[]): string {
  return messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
}

// Gemini v1beta rejects `$schema` and `additionalProperties` in a function schema. The caller's tool schema is never mutated.
function sanitizeGeminiSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeGeminiSchema);
  if (!isObj(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "$schema" || k === "additionalProperties") continue;
    out[k] = sanitizeGeminiSchema(v);
  }
  return out;
}

function thinkingConfig(level: Effort | undefined): Record<string, unknown> | undefined {
  if (!level || level === "default") return undefined;
  if (level === "none") return { thinkingBudget: 0 };
  const mapped = level === "minimal" ? "MINIMAL"
    : level === "low" ? "LOW"
    : level === "medium" ? "MEDIUM"
    : "HIGH"; // high / xhigh / max share the modern high level
  return { thinkingLevel: mapped, includeThoughts: true };
}

type Turn = { role: "user" | "model"; parts: Part[] };

function translate(messages: Message[], tools: ToolSchema[]): { system: string; contents: Turn[]; declarations: Part[] } {
  // A functionResponse must name the function the matching call used; the id is the only stable link in the history.
  const toolNames = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const tc of m.tool_calls ?? []) if (tc.id) toolNames.set(tc.id, tc.function.name);
  }
  const contents: Turn[] = [];
  const push = (role: Turn["role"], parts: Part[]) => {
    const last = contents.at(-1);
    if (last?.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      push("user", [{ text: m.content }]);
      continue;
    }
    if (m.role === "tool") {
      push("user", [{
        functionResponse: {
          ...(m.tool_call_id && { id: m.tool_call_id }),
          name: toolNames.get(m.tool_call_id) ?? "tool",
          response: { output: m.content },
        },
      }]);
      continue;
    }
    if (m.role !== "assistant") continue;
    const parts: Part[] = [];
    const nativeBlocks = Array.isArray(m.native_reasoning?.blocks) ? m.native_reasoning.blocks : [];
    if (m.native_reasoning?.protocol === "gemini") {
      for (const raw of nativeBlocks) if (isValidGeminiThoughtPart(raw)) parts.push({ ...raw });
    }
    if (m.content) parts.push({ text: m.content });
    for (const tc of m.tool_calls ?? []) {
      const google = isObj(tc.extra_content) && isObj(tc.extra_content.google) ? tc.extra_content.google : undefined;
      const signature = google && typeof google.thought_signature === "string" ? google.thought_signature : undefined;
      parts.push({
        functionCall: {
          ...(tc.id && { id: tc.id }),
          name: tc.function.name,
          args: parseToolArgs(tc.function.arguments),
        },
        ...(signature && { thoughtSignature: signature }),
      });
    }
    if (parts.length) push("model", parts);
  }
  if (contents[0]?.role === "model") contents.unshift({ role: "user", parts: [{ text: " " }] });
  return {
    system: systemText(messages),
    contents,
    declarations: tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      parameters: sanitizeGeminiSchema(t.function.parameters),
    })),
  };
}

const CONTENT_FILTER_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
  "MODEL_ARMOR",
]);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

export async function* streamGemini(
  cfg: ProviderConfig,
  messages: Message[],
  tools: ToolSchema[],
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  const { system, contents, declarations } = translate(messages, tools);
  const thinking = thinkingConfig(cfg.reasoningEffort);
  const body: Record<string, unknown> = {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    ...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
    contents,
    generationConfig: { maxOutputTokens: MAX_TOKENS },
  };
  const owned = ownedBodyFor("gemini");
  applyExtraBody(body, cfg.extraBody, owned);
  // Active `/thinking` wins `thinkingConfig` even when `extraBody` replaced or nulled `generationConfig`.
  if (thinking) {
    delete body.generation_config;
    const baseGen = isObj(body.generationConfig) ? { ...body.generationConfig } : {};
    delete baseGen.thinking_config;
    body.generationConfig = { ...baseGen, thinkingConfig: thinking };
  }
  const headers = buildAuthHeaders(cfg, { "Content-Type": "application/json" });
  const conn = await openSse({
    url: geminiStreamUrl(cfg.baseUrl, cfg.model),
    headers,
    body,
    signal,
    transport: transportOf(cfg),
    hint: nativeReasoningHint("gemini", cfg.reasoningEffort) + extraSettingsHint(cfg.extraBody, cfg.extraHeaders, owned),
    apiKey: cfg.apiKey,
    retry: retryOf(cfg),
  });

  let content = "";
  let sawData = false;
  let raw = "";
  let ended = false;
  let finishReason: string | null = null;
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let totalTokens: number | undefined;
  let cachedTokens: number | undefined;
  const nativeBlocks: unknown[] = [];
  const calls: ToolCall[] = [];

  for await (const line of lines(conn.body, () => conn.watch(ended ? conn.drainMs : conn.idleMs), conn.idle.signal)) {
    if (line === "" || line.startsWith(":") || line.startsWith("event:") || line.startsWith("id:") || line.startsWith("retry:")) continue;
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
    if (chunk?.error) throw segmentedError([{ text: "Provider error: ", generated: false }, ...clipSegments(conn.redactSegments(JSON.stringify(chunk.error)))]);

    const u = chunk?.usageMetadata;
    if (isObj(u)) {
      if (finite(u.promptTokenCount)) promptTokens = u.promptTokenCount;
      const candidates = finite(u.candidatesTokenCount) ? u.candidatesTokenCount : undefined;
      const thoughts = finite(u.thoughtsTokenCount) ? u.thoughtsTokenCount : undefined;
      if (candidates !== undefined || thoughts !== undefined) completionTokens = (candidates ?? 0) + (thoughts ?? 0);
      if (finite(u.totalTokenCount)) totalTokens = u.totalTokenCount;
      if (finite(u.cachedContentTokenCount)) cachedTokens = u.cachedContentTokenCount;
    }

    const blockReason = chunk?.promptFeedback?.blockReason;
    if (typeof blockReason === "string" && blockReason && blockReason !== "BLOCK_REASON_UNSPECIFIED") {
      ended = true;
      finishReason = "content_filter";
    }

    const candidate = isObj(chunk?.candidates?.[0]) ? chunk.candidates[0] : undefined;
    if (candidate) {
      const candidateContent = isObj(candidate.content) ? candidate.content : undefined;
      const parts = Array.isArray(candidateContent?.parts) ? candidateContent.parts : [];
      for (const part of parts) {
        if (!isObj(part)) continue;
        // Thought parts are native reasoning, never UI text; emit non-empty text separately for opt-in display.
        if (part.thought === true) {
          nativeBlocks.push({ ...part });
          if (typeof part.text === "string" && part.text) yield { type: "reasoning", delta: part.text };
          continue;
        }
        if (isObj(part.functionCall)) {
          const fc = part.functionCall;
          const call = emptyCall();
          call.id = typeof fc.id === "string" ? fc.id : "";
          call.function.name = typeof fc.name === "string" ? fc.name : "";
          call.function.arguments = JSON.stringify(fc.args ?? {});
          if (typeof part.thoughtSignature === "string") {
            call.extra_content = { google: { thought_signature: part.thoughtSignature } };
          }
          calls.push(call);
          continue;
        }
        if (typeof part.text === "string") {
          if (part.text) {
            content += part.text;
            yield { type: "text", delta: part.text };
          }
          if (typeof part.thoughtSignature === "string") nativeBlocks.push({ text: "", thoughtSignature: part.thoughtSignature });
          continue;
        }
        if (typeof part.thoughtSignature === "string") nativeBlocks.push({ ...part });
      }
      const fr = candidate.finishReason;
      if (typeof fr === "string" && fr && fr !== "FINISH_REASON_UNSPECIFIED") {
        ended = true;
        finishReason = fr === "STOP" ? (calls.length ? "tool_calls" : "stop")
          : fr === "MAX_TOKENS" ? "length"
          : CONTENT_FILTER_REASONS.has(fr) ? "content_filter"
          : fr.toLowerCase();
      }
    }
  }

  endStreamCheck(conn, ended, sawData, raw, "a finishReason");
  const tool_calls = finalizeToolCalls(calls);
  if (finishReason === "stop" && tool_calls.length > 0) finishReason = "tool_calls";
  const usage: Usage | undefined = promptTokens !== undefined && completionTokens !== undefined
    ? {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      ...(totalTokens !== undefined && { total_tokens: totalTokens }),
      ...(cachedTokens !== undefined && { cached_tokens: cachedTokens }),
    }
    : undefined;
  yield {
    type: "done",
    message: {
      role: "assistant",
      content: content || (tool_calls.length ? null : ""),
      ...(tool_calls.length && { tool_calls }),
      ...(nativeBlocks.length && { native_reasoning: { protocol: "gemini" as const, blocks: nativeBlocks } }),
    },
    finishReason,
    ...(usage && { usage }),
  };
}
