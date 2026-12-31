// Reasoning/thinking: the request body fragment, the streaming merge, and the replay rules.
// Pure: no I/O, no provider state. See docs/plan-reasoning.md §6-§7.

export const FORMATS = ["openai", "deepseek", "openrouter"] as const;
export type Format = (typeof FORMATS)[number];
export const DEFAULT_FORMAT: Format = "openai";
export const LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Level = (typeof LEVELS)[number];
// "default" is not a level a gateway understands: it means "send no field at all".
export const EFFORTS = ["default", ...LEVELS] as const;
export type Effort = (typeof EFFORTS)[number];

export const isFormat = (s: string): s is Format => (FORMATS as readonly string[]).includes(s);
export const isEffort = (s: string): s is Effort => (EFFORTS as readonly string[]).includes(s);

export type Detail = Record<string, unknown>;
// The message fields the replay and placeholder rules read; the agent's own message type satisfies it structurally.
type Replayable = {
  role: string;
  tool_calls?: object[];
  reasoning?: string;
  reasoning_content?: string;
  reasoning_details?: object[];
  native_reasoning?: unknown;
};

export const isObj = (v: unknown): v is Detail => typeof v === "object" && v !== null && !Array.isArray(v);
// A missing field is absent, null or "": none is an identity or a signature, and none blocks a later real value.
const absent = (v: unknown) => v == null || v === "";

// The fields one request adds for the current level. Undefined means "send nothing" (level unset or `default`), which
// leaves the model to decide, and lets a future EXTRA_BODY own those keys instead.
export function bodyFor(format: Format, level: Effort | undefined): Record<string, unknown> | undefined {
  if (!level || level === "default") return undefined;
  if (format === "openai") return { reasoning_effort: level };
  if (format === "openrouter") return { reasoning: { effort: level } };
  // DeepSeek: `thinking.type` is the toggle the route reads first; `reasoning_effort: "none"` alone is not enough.
  return level === "none"
    ? { thinking: { type: "disabled" } }
    : { reasoning_effort: level, thinking: { type: "enabled" } };
}

function fill(to: Detail, from: Detail, key: string) {
  if (absent(to[key]) && !absent(from[key])) to[key] = from[key];
}

// `out[k] = v` with a parsed `__proto__` key would hit the prototype setter and vanish; every write is an own property.
const setOwn = (o: Detail, k: string, v: unknown) =>
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });

// Same rule as fill(), applied at every depth: a value already set is never replaced, a missing one is taken from `later`.
export function mergeExtraContent(
  first: Record<string, unknown>,
  later: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...first };
  for (const [k, v] of Object.entries(later)) {
    const cur = Object.hasOwn(out, k) ? out[k] : undefined;
    if (isObj(cur) && isObj(v)) setOwn(out, k, mergeExtraContent(cur, v));
    else if (absent(cur) && !absent(v)) setOwn(out, k, v);
  }
  return out;
}

const BODY: Record<string, string> = {
  "reasoning.text": "text",
  "reasoning.summary": "summary",
  "reasoning.encrypted": "data",
};
const encryptedRepeat = new WeakMap<Detail, { baseLen: number; matched: number }>();

// Two ids are the same when their JSON is the same, which is also how canonicalKey identifies them.
const sameId = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function continues(last: Detail | undefined, frag: Detail): last is Detail {
  if (!last || last.type !== frag.type) return false;
  const closesOpenText = frag.type === "reasoning.text" && absent(frag.text) && !absent(frag.signature);
  if (!closesOpenText && !absent(last.id) && !absent(frag.id) && !sameId(last.id, frag.id)) return false;
  if (frag.type === "reasoning.text") return absent(last.signature); // open until a signature closes it
  if (frag.type === "reasoning.encrypted") return !absent(frag.id) && sameId(last.id, frag.id); // same blob only
  return frag.type === "reasoning.summary";
}

// OpenRouter streams the array in pieces, and its `index` is useless as a key: it is usually 0 for every fragment, and a
// signature-only fragment may carry no `index`/`id` at all. So the sequence is rebuilt from the fragment TYPES: a text block
// stays open until a signature closes it, a summary keeps appending, and an encrypted blob only continues on the same id.
// A fragment with a different `id` starts a new block, for every type except a signature-only text fragment, which always
// closes the open text block whatever id it carries (the block keeps its first id). A missing/empty `id` never triggers that
// split, while an encrypted blob still continues only on the same real id.
// `incoming` is untrusted router data: a non-array (or non-object items) is ignored instead of being echoed back.
export function mergeReasoningDetails(acc: Detail[], incoming: unknown): void {
  if (!Array.isArray(incoming)) return;
  for (const raw of incoming) {
    if (!isObj(raw)) continue;
    const frag: Detail = { ...raw };
    const last = acc.at(-1);
    const key = BODY[String(frag.type)];
    if (!key || !continues(last, frag)) {
      acc.push(frag);
      continue;
    } // new block, or unknown type untouched
    // A router may repeat the whole encrypted blob in a later chunk (twice in one array, or replayed in the same pieces:
    // A,B,A,B -> AB). Track partial prefix matches so full repeats roll back instead of doubling the signature, while
    // mismatched continuations (A,B,A,C -> ABAC) and incomplete prefixes (A,B,A -> ABA) stay appended verbatim.
    if (key === "data") {
      if (typeof frag.data === "string" && frag.data.length > 0) {
        const cur = typeof last.data === "string" ? last.data : "";
        if (cur.length === 0) {
          last.data = frag.data;
        } else {
          const state = encryptedRepeat.get(last);
          if (state) {
            const base = cur.slice(0, state.baseLen);
            if (base.startsWith(frag.data, state.matched)) {
              const nextMatched = state.matched + frag.data.length;
              if (nextMatched === state.baseLen) {
                last.data = base;
                encryptedRepeat.delete(last);
              } else {
                last.data = cur + frag.data;
                state.matched = nextMatched;
              }
            } else {
              encryptedRepeat.delete(last);
              if (frag.data !== cur) {
                last.data = cur + frag.data;
                if (frag.data.length < cur.length && cur.startsWith(frag.data)) {
                  encryptedRepeat.set(last, { baseLen: cur.length, matched: frag.data.length });
                }
              }
            }
          } else if (frag.data !== cur) {
            last.data = cur + frag.data;
            if (frag.data.length < cur.length && cur.startsWith(frag.data)) {
              encryptedRepeat.set(last, { baseLen: cur.length, matched: frag.data.length });
            }
          }
        }
      }
    } else if (typeof frag[key] === "string") {
      last[key] = (typeof last[key] === "string" ? last[key] : "") + frag[key];
    }
    for (const k of ["signature", "format", "id"]) fill(last, frag, k);
  }
}

// The non-streaming message numbers its details 0..n-1 with no gaps; the streamed merge must land on the same sequence.
// Call it after the merge, and again after any filter/dedupe (the replay sanitize) so the numbers stay dense.
export function renumberDetails(details: Detail[]): Detail[] {
  for (let i = 0; i < details.length; i++) details[i]!.index = i;
  return details;
}

// OpenRouter's default when a text detail carries no `format`; both signed formats below refuse an unsigned text block.
const DEFAULT_REASONING_FORMAT = "anthropic-claude-v1";
const SIGNED_FORMATS = new Set([DEFAULT_REASONING_FORMAT, "google-gemini-v1"]);

// Text from Claude/Gemini is only replayable with its signature; without one OpenRouter answers 400. A null/undefined/empty
// `format` is treated as Claude (the SDK's default), while any other format (incl. "unknown") is left alone.
function keepForReplay(d: Detail): boolean {
  if (d.type !== "reasoning.text") return true;
  const format = absent(d.format) ? DEFAULT_REASONING_FORMAT : d.format;
  if (typeof format !== "string" || !SIGNED_FORMATS.has(format)) return true;
  return typeof d.signature === "string" && d.signature.length > 0;
}

// The canonical identity of a detail, used to drop repeats that appear in more than one message of the history.
function canonicalKey(d: Detail): string | undefined {
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const id: unknown =
    d.type === "reasoning.summary"
      ? str(d.summary)
      : d.type === "reasoning.encrypted"
        ? absent(d.id)
          ? str(d.data)
          : d.id
        : d.type === "reasoning.text"
          ? (str(d.signature) ?? str(d.text)) // prefer signature so identical text across turns keeps each signed block
          : undefined;
  return id === undefined ? undefined : JSON.stringify([d.type, id]); // an unknown type has no identity, so it is dropped
}

// Outbound-only replay sanitize: the raw streamed array must not be echoed as-is. Runs in every format — the format decides
// only the body shape and the DeepSeek placeholder. Returns NEW messages; the agent's history is never touched. Rules come
// from the SDK's convert-to-openrouter-chat-messages.ts.
export function sanitizeReasoningForReplay<M extends Replayable>(messages: M[]): M[] {
  const seen = new Set<string>();
  return messages.map((m) => {
    // Native reasoning is another protocol's opaque wire data: it must never leak into a chat-completions body. It is
    // replayed only by its own adapter, and a mid-session /providers switch simply drops it here.
    const base =
      "native_reasoning" in m
        ? (() => {
            const { native_reasoning: _native, ...rest } = m;
            return rest as M;
          })()
        : m;
    if (!("reasoning_details" in base)) return base; // string-only message (vLLM, a provider that never sends the array): leave it
    const out = { ...base };
    if (!Array.isArray(base.reasoning_details)) {
      delete out.reasoning_details; // a string/object here is a router bug: echo nothing rather than a shape that 500s
      return out;
    }
    const cleaned: Detail[] = [];
    for (const raw of base.reasoning_details) {
      if (!isObj(raw) || !keepForReplay(raw)) continue;
      const key = canonicalKey(raw);
      if (key === undefined || seen.has(key)) continue;
      seen.add(key);
      cleaned.push({ ...raw });
    }
    out.reasoning_details = renumberDetails(cleaned);
    // An unsigned string would replay as an unsigned thinking block (Claude 400) once
    // its signed details were all filtered out. A router-sent [] filtered nothing.
    if (base.reasoning_details.length && !cleaned.length) delete out.reasoning;
    return out;
  });
}

// The one turn that owes DeepSeek the placeholder: an assistant message that called a tool and has no `reasoning_content`
// (`""` counts as missing too).
const needsPlaceholder = (m: Replayable) =>
  m.role === "assistant" && !!m.tool_calls?.length && absent(m.reasoning_content);

// DeepSeek with thinking on rejects a tool-call turn that has no `reasoning_content`, and it rejects "" as well: a single
// space is the placeholder that route accepts. History is not modified; this only shapes the request body.
export function withDeepSeekPlaceholders<M extends Replayable>(messages: M[]): M[] {
  return messages.map((m) => (needsPlaceholder(m) ? { ...m, reasoning_content: " " } : m));
}

// Whether THIS request really carries the placeholder xlr inserted, which is what the 400 hint may name. Tools alone
// insert nothing, and neither does a tool-call turn that already has its own `reasoning_content`.
export function insertsPlaceholder<M extends Replayable>(
  messages: M[],
  format: Format,
  level: Effort | undefined,
  hasTools: boolean,
): boolean {
  return format === "deepseek" && hasTools && level !== "none" && messages.some(needsPlaceholder);
}

// History shaping: the replay sanitize runs in every format, then DeepSeek inserts the placeholder at every level except
// `none` (including `default`/unset) whenever tools are in play (plan §7.4). The agent's history is never modified.
export function outboundMessages<M extends Replayable>(
  messages: M[],
  format: Format,
  level: Effort | undefined,
  hasTools: boolean,
): M[] {
  const out = sanitizeReasoningForReplay(messages);
  return insertsPlaceholder(out, format, level, hasTools) ? withDeepSeekPlaceholders(out) : out;
}

// Fallback for strict routers that reject echoed `reasoning`/`reasoning_content` strings with HTTP 400/422.
// Leaves `reasoning_details` and `tool_calls` intact and never mutates the caller's messages.
export function stripReasoningStrings<M extends Replayable>(messages: M[]): { messages: M[]; stripped: boolean } {
  let stripped = false;
  const out = messages.map((m) => {
    if (!("reasoning" in m) && !("reasoning_content" in m)) return m;
    const next = { ...m };
    if ("reasoning" in next) {
      delete next.reasoning;
      stripped = true;
    }
    if ("reasoning_content" in next) {
      delete next.reasoning_content;
      stripped = true;
    }
    return next;
  });
  return { messages: out, stripped };
}

export function sentReasoningParamsOf(body: Record<string, unknown>): string[] {
  const params: string[] = [];
  if (body.reasoning !== undefined) params.push("reasoning");
  if (body.thinking !== undefined) params.push("thinking");
  if (body.reasoning_effort !== undefined) params.push("reasoning_effort");
  if (isObj(body.output_config) && body.output_config.effort !== undefined) params.push("output_config");
  if (Array.isArray(body.include) && body.include.includes("reasoning.encrypted_content")) {
    params.push("reasoning.encrypted_content");
  }
  if (isObj(body.generationConfig) && body.generationConfig.thinkingConfig !== undefined) {
    params.push("thinkingConfig");
  }
  return params;
}

const EFFORT_PARAM_WORDS =
  /\beffort\b|\breasoning_effort\b|\boutput_config\b|\bbudget_tokens\b|\bthinking_budget\b|\bthinking_level\b|\bthinkingLevel\b|\bthinkingBudget\b/i;
const REQUEST_REASONING_KEYS =
  /\breasoning\.(?:effort|max_tokens|exclude|enabled)\b|\bthinking\.(?:type|budget_tokens)\b|\bthinkingConfig\b|\bthinking_config\b|\bincludeThoughts\b|\binclude_thoughts\b/i;
const REASONING_SUMMARY_KEY = /\breasoning\.summary\b/i;
const SUMMARY_REPLAY_CUES =
  /(?:^|[^a-z0-9])(?:reasoning_details|messages|assistant|signature|block|blocks|item|items|redacted_thinking)(?=$|[^a-z0-9])|"type"\s*:\s*"reasoning\.summary"|\btype\s+["']?reasoning\.summary\b|\bblock\s+type\b/i;
const REASONING_ENCRYPTED_CONTENT_KEY = /\breasoning\.encrypted_content\b/i;
const INPUT_REPLAY_REF =
  /\binput(?:\[\d+\]|\.\d+|\s+items?\b)|\bin\s+input\b|["']loc["']\s*:\s*[[(]\s*(?:["']body["']\s*,\s*)?["']input["']/i;
const CONTENTS_REPLAY_REF =
  /\bcontents(?:\[\d+\]|\.\d+)\b|\bin\s+contents\b|["']loc["']\s*:\s*[[(]\s*(?:["']body["']\s*,\s*)?["']contents["']/i;
const ENCRYPTED_REPLAY_WORDS =
  /(?:^|[^a-z0-9])(?:messages|assistant|decrypt|decrypted|signature|block|blocks|item|items|redacted_thinking)(?=$|[^a-z0-9])/i;
const ENCRYPTED_REPLAY_CUES = (text: string): boolean =>
  ENCRYPTED_REPLAY_WORDS.test(text) || INPUT_REPLAY_REF.test(text);
const PYDANTIC_TOP_LEVEL_REASONING_LOC =
  /["']loc["']\s*:\s*[[(]\s*(?:["']body["']\s*,\s*)?["'](?:reasoning|thinking)["']/i;
const REPLAY_CONTEXT_WORDS =
  /(?:^|[^a-z0-9])(?:messages|assistant|reasoning_content|reasoning_details|thought_signature|thoughtSignature|signature|block|blocks|item|items|decrypt|decrypted|redacted_thinking)(?=$|[^a-z0-9])|(?:^|[^a-z0-9_.])(?<!reasoning\.)encrypted_content(?=$|[^a-z0-9_])/i;
const hasReplayContextCue = (text: string): boolean =>
  REPLAY_CONTEXT_WORDS.test(text) || INPUT_REPLAY_REF.test(text) || CONTENTS_REPLAY_REF.test(text);
const TOP_LEVEL_PARAM_PHRASE =
  /\b(?:unknown|unrecognized|unsupported|unexpected|invalid)\s+(?:request\s+)?(?:parameter|argument|option|property)\b|\bunrecognized\s+request\s+argument\b|\badditional\s+properties\s+are\s+not\s+allowed\b|\bextra\s+inputs\s+are\s+not\s+permitted\b|\b(?:parameter|request\s+argument)\s+['"`]?(?:reasoning|thinking)['"`]?\b/i;
const BARE_REASONING_OR_THINKING = /(?:^|[^a-z0-9_])(?:reasoning|thinking)(?=$|[^a-z0-9_])/i;
const FIELD_REJECT_PHRASE = /\b(?:unknown|unrecognized|unsupported|unexpected|invalid)\s+field\b/i;
const BARE_THINKING = /(?:^|[^a-z0-9_])thinking(?=$|[^a-z0-9_])/i;
const PARAM_REJECT_PHRASE =
  /\b(?:unsupported|unknown|unexpected|unrecognized|not allowed|not supported|invalid|extra|additional|cannot|disabled)\b/i;
const SENT_PARAM_PATTERNS: Record<string, RegExp> = {
  reasoning: /(?:^|[^a-z0-9_])reasoning(?=$|[^a-z0-9_])/i,
  thinking: /(?:^|[^a-z0-9_])thinking(?=$|[^a-z0-9_])/i,
  reasoning_effort: /\breasoning_effort\b/i,
  output_config: /\boutput_config\b/i,
  "reasoning.encrypted_content": /\breasoning\.encrypted_content\b/i,
  thinkingConfig: /\bthinkingConfig\b|\bthinking_config\b/i,
};

export function isRequestReasoningParamError(text: string, sentParams?: readonly string[]): boolean {
  if (
    EFFORT_PARAM_WORDS.test(text) ||
    REQUEST_REASONING_KEYS.test(text) ||
    PYDANTIC_TOP_LEVEL_REASONING_LOC.test(text) ||
    (REASONING_SUMMARY_KEY.test(text) && !SUMMARY_REPLAY_CUES.test(text)) ||
    (REASONING_ENCRYPTED_CONTENT_KEY.test(text) && !ENCRYPTED_REPLAY_CUES(text)) ||
    (TOP_LEVEL_PARAM_PHRASE.test(text) && BARE_REASONING_OR_THINKING.test(text) && !hasReplayContextCue(text)) ||
    (FIELD_REJECT_PHRASE.test(text) && BARE_THINKING.test(text) && !hasReplayContextCue(text))
  ) {
    return true;
  }
  if (sentParams?.length && !hasReplayContextCue(text) && PARAM_REJECT_PHRASE.test(text)) {
    for (const param of sentParams) {
      const pattern = SENT_PARAM_PATTERNS[param];
      if (pattern && pattern.test(text)) return true;
    }
  }
  return false;
}
