// Live editable transcript (plan-editable-transcript §3.1): a plain JSON Message[] in `<session>.live/transcript.json`, strict
// protocol validation, and an automatic rollback to `<session>.live/transcript.last_good.json` when an edit breaks the protocol.
// Leaf module: provider types and node builtins only.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "./provider.ts";
import { isObj } from "./reasoning.ts";
import { assertSafeLiveDir, writePrivateFile } from "./tools/guard.ts";

export type TranscriptValidation = { ok: true; messages: Message[] } | { ok: false; reason: string };

const invalid = (i: number, why: string): TranscriptValidation => ({ ok: false, reason: `message[${i}]: ${why}` });
const nonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

const ALLOWED_GEMINI_THOUGHT_KEYS = new Set(["thought", "text", "thoughtSignature", "thought_signature"]);

export function isValidGeminiThoughtPart(block: unknown): block is Record<string, unknown> {
  if (!isObj(block)) return false;
  for (const k of Object.keys(block)) {
    if (!ALLOWED_GEMINI_THOUGHT_KEYS.has(k)) return false;
  }
  if (block.thought !== undefined && typeof block.thought !== "boolean") return false;
  if (block.text !== undefined && typeof block.text !== "string") return false;
  if (block.thoughtSignature !== undefined && typeof block.thoughtSignature !== "string") return false;
  if (block.thought_signature !== undefined && typeof block.thought_signature !== "string") return false;
  const isThought = block.thought === true;
  const hasSig =
    (typeof block.thoughtSignature === "string" && block.thoughtSignature.length > 0) ||
    (typeof block.thought_signature === "string" && block.thought_signature.length > 0);
  if (!isThought && !hasSig) return false;
  if (!isThought && typeof block.text === "string" && block.text.length > 0) return false;
  return true;
}

export function isValidNativeReasoning(nr: unknown): boolean {
  if (!isObj(nr)) return false;
  const protocol = nr.protocol;
  const blocks = nr.blocks;
  if (protocol !== "anthropic" && protocol !== "responses" && protocol !== "gemini") return false;
  if (!Array.isArray(blocks)) return false;
  for (const block of blocks) {
    if (!isObj(block)) return false;
    if (protocol === "anthropic") {
      const ok =
        (block.type === "thinking" && typeof block.signature === "string") || block.type === "redacted_thinking";
      if (!ok) return false;
    } else if (protocol === "responses") {
      if (block.type !== "reasoning") return false;
    } else {
      if (!isValidGeminiThoughtPart(block)) return false;
    }
  }
  return true;
}

// The protocol every router rejects otherwise: a history starts with `user`, never has two user turns in a row, never carries a
// `system` message, never has an empty assistant turn, and every assistant `tool_calls` entry is answered exactly once, in order,
// by a `tool` message with that id. Unknown fields (the opaque reasoning data) ride along untouched.
export function validateTranscript(raw: unknown): TranscriptValidation {
  if (!Array.isArray(raw) || raw.length === 0)
    return { ok: false, reason: "transcript must be a non-empty JSON array" };
  const messages: Message[] = [];
  const pending = new Set<string>(); // tool_call ids of the last assistant message that still need a result
  let previousRole: string | undefined;
  for (let i = 0; i < raw.length; i++) {
    const item: unknown = raw[i];
    if (item === null || typeof item !== "object" || Array.isArray(item)) return invalid(i, "must be a JSON object");
    const o = item as Record<string, unknown>;
    const role = o.role;
    if (role !== "user" && role !== "assistant" && role !== "tool") {
      return invalid(i, `invalid role ${JSON.stringify(role)} (expected user, assistant or tool)`);
    }
    if (i === 0 && role !== "user") return { ok: false, reason: "transcript must start with a user message" };
    if (role === "user") {
      if (pending.size > 0) return invalid(i, `expected tool result for pending tool_call_id "${[...pending][0]}"`);
      if (previousRole === "user") return invalid(i, "consecutive user messages are not allowed");
      if (typeof o.content !== "string") return invalid(i, "user content must be a string");
      if (o.native_reasoning !== undefined) return invalid(i, "native_reasoning is only allowed on assistant messages");
    } else if (role === "assistant") {
      if (pending.size > 0) return invalid(i, `expected tool result for pending tool_call_id "${[...pending][0]}"`);
      if (o.content !== null && typeof o.content !== "string")
        return invalid(i, "assistant content must be a string or null");
      if (o.native_reasoning !== undefined && !isValidNativeReasoning(o.native_reasoning)) {
        return invalid(i, "invalid native_reasoning payload");
      }
      const calls = o.tool_calls;
      if (calls !== undefined) {
        if (!Array.isArray(calls) || calls.length === 0)
          return invalid(i, "assistant tool_calls must be a non-empty array");
        const ids = new Set<string>();
        for (let j = 0; j < calls.length; j++) {
          const c: unknown = calls[j];
          if (c === null || typeof c !== "object" || Array.isArray(c))
            return invalid(i, `tool_calls[${j}] must be a JSON object`);
          const call = c as Record<string, unknown>;
          if (!nonEmptyString(call.id)) return invalid(i, `tool_calls[${j}] must have a non-empty string id`);
          if (ids.has(call.id)) return invalid(i, `duplicate tool_call id "${call.id}"`);
          ids.add(call.id);
          if (call.type !== "function") return invalid(i, `tool_calls[${j}] type must be "function"`);
          const fn: unknown = call.function;
          if (fn === null || typeof fn !== "object" || Array.isArray(fn))
            return invalid(i, `tool_calls[${j}] function must be a JSON object`);
          const f = fn as Record<string, unknown>;
          if (!nonEmptyString(f.name)) return invalid(i, `tool_calls[${j}] function name must be a non-empty string`);
          if (typeof f.arguments !== "string")
            return invalid(i, `tool_calls[${j}] function arguments must be a string`);
        }
        for (const id of ids) pending.add(id);
      }
      const text = typeof o.content === "string" ? o.content.trim() : "";
      if (text.length === 0 && !(Array.isArray(calls) && calls.length > 0))
        return invalid(i, "empty assistant message");
    } else {
      if (!nonEmptyString(o.tool_call_id)) return invalid(i, "tool message requires a non-empty string tool_call_id");
      if (typeof o.content !== "string") return invalid(i, "tool content must be a string");
      if (o.native_reasoning !== undefined) return invalid(i, "native_reasoning is only allowed on assistant messages");
      if (pending.size === 0) return invalid(i, `orphan tool result for tool_call_id "${o.tool_call_id}"`);
      if (!pending.has(o.tool_call_id)) return invalid(i, `orphan tool result for tool_call_id "${o.tool_call_id}"`);
      pending.delete(o.tool_call_id);
    }
    previousRole = role;
    messages.push(item as unknown as Message);
  }
  if (pending.size > 0)
    return { ok: false, reason: `unanswered tool_call_id(s) at end of transcript: ${[...pending].join(", ")}` };
  return { ok: true, messages };
}

export type SyncInResult =
  { status: "unchanged" } | { status: "updated"; messages: Message[] } | { status: "rolled_back"; reason: string };

export type TranscriptSync = {
  readonly liveDir: string;
  readonly transcriptPath: string;
  readonly lastGoodPath: string;
  syncOut(messages: readonly Message[]): Promise<void>;
  syncIn(currentMessages: readonly Message[]): Promise<SyncInResult>;
};

const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const serialize = (messages: readonly Message[]) => JSON.stringify(messages, null, 2) + "\n";

// A whole file or nothing: temp + rename. The directory stays 0o700 and the file 0o600, so a hand edit is private like the
// session it belongs to. Best-effort callers catch the throw; the sync itself never swallows a disk error.
const writePrivate = writePrivateFile;

const assertNotSymlinkFile = (path: string, label: string): void => {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) throw new Error(`${label} must not be a symlink`);
    if (!st.isFile()) throw new Error(`${label} must be a regular file`);
  } catch (e) {
    if (typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT") return;
    throw e;
  }
};

export function createTranscriptSync(liveDir: string, opts: { canWrite?: () => boolean } = {}): TranscriptSync {
  const transcriptPath = join(liveDir, "transcript.json");
  const lastGoodPath = join(liveDir, "transcript.last_good.json");
  const canWrite = (): boolean => {
    try {
      return opts.canWrite ? opts.canWrite() : true;
    } catch {
      return false;
    }
  };
  // The text last written (or adopted): a file whose hash still matches was not hand-edited, so there is nothing to validate.
  let lastSyncedHash: string | undefined;
  // How many live messages that text represented. Anything after it is the in-flight tail (a new prompt, or the tool call that
  // performed the edit) and is merged back so the model still sees what really happened.
  let lastSyncedCount = 0;

  const rollback = async (reason: string, currentMessages: readonly Message[]): Promise<SyncInResult> => {
    // Persistence frozen: never write the live transcript or last-good snapshot to disk.
    if (!canWrite()) return { status: "unchanged" };
    assertSafeLiveDir(liveDir);
    assertNotSymlinkFile(lastGoodPath, "transcript.last_good.json");
    assertNotSymlinkFile(transcriptPath, "transcript.json");
    // The snapshot from just before the broken edit is preferred; an absent or unreadable/unusable last-good falls back to the
    // live history, so a rollback never leaves the file broken.
    let restored: string | undefined;
    try {
      const text = await Bun.file(lastGoodPath).text();
      if (validateTranscript(JSON.parse(text)).ok) restored = text;
    } catch {
      restored = undefined;
    }
    if (restored === undefined) restored = serialize(currentMessages);
    await writePrivate(transcriptPath, restored);
    lastSyncedHash = sha256(restored);
    lastSyncedCount = currentMessages.length;
    return { status: "rolled_back", reason };
  };

  return {
    liveDir,
    transcriptPath,
    lastGoodPath,
    async syncOut(messages) {
      if (!canWrite()) return;
      assertSafeLiveDir(liveDir);
      assertNotSymlinkFile(lastGoodPath, "transcript.last_good.json");
      assertNotSymlinkFile(transcriptPath, "transcript.json");
      const text = serialize(messages);
      // last-good first: if the process dies between the two renames, the rollback target is at worst one sync ahead of the
      // visible transcript, never behind it.
      if (!canWrite()) return;
      await writePrivate(lastGoodPath, text);
      if (!canWrite()) return;
      await writePrivate(transcriptPath, text);
      lastSyncedHash = sha256(text);
      lastSyncedCount = messages.length;
    },
    async syncIn(currentMessages) {
      assertSafeLiveDir(liveDir);
      assertNotSymlinkFile(transcriptPath, "transcript.json");
      assertNotSymlinkFile(lastGoodPath, "transcript.last_good.json");
      let text: string;
      try {
        text = await Bun.file(transcriptPath).text();
      } catch (e) {
        if (typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT") return { status: "unchanged" };
        throw e;
      }
      const hash = sha256(text);
      if (hash === lastSyncedHash) return { status: "unchanged" };
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        return rollback(`invalid JSON: ${e instanceof Error ? e.message : String(e)}`, currentMessages);
      }
      const validated = validateTranscript(parsed);
      if (!validated.ok) return rollback(validated.reason, currentMessages);
      let merged = validated.messages;
      if (currentMessages.length > lastSyncedCount) {
        const tail = currentMessages.slice(lastSyncedCount);
        const next = [...merged];
        const head = tail[0];
        if (next.at(-1)?.role === "user" && head?.role === "user") {
          const lastUser = next.pop() as { role: "user"; content: string };
          next.push({ role: "user", content: `${lastUser.content}\n\n${head.content}` }, ...tail.slice(1));
        } else next.push(...tail);
        const again = validateTranscript(next);
        if (!again.ok) return rollback(again.reason, currentMessages);
        merged = again.messages;
      }
      const mergedText = serialize(merged);
      if (!canWrite()) return { status: "updated", messages: merged };
      await writePrivate(lastGoodPath, mergedText);
      lastSyncedHash = hash; // the text still on disk; the caller's next syncOut publishes the merged snapshot
      lastSyncedCount = merged.length;
      return { status: "updated", messages: merged };
    },
  };
}

export type TranscriptWriter = {
  // Queues one syncOut. The messages are copied at CALL time: a /clear, /undo or /resume may replace the live history before
  // the write runs, and that newer history must never be written into the session that was being written when it was queued.
  out(messages: readonly Message[]): Promise<void>;
  // Everything queued so far: a syncIn compares hashes only after the last write landed.
  settled(): Promise<void>;
};

// One write order for syncOut across session switches. The sync is resolved at call time too, so a write queued for the old
// session still lands in that session's `.live/`, and the new session's first write lands after it. Best-effort: a read-only
// HOME leaves the turn untouched, exactly like the direct call.
export function createTranscriptWriter(
  current: () => TranscriptSync | undefined,
  opts: { canWrite?: () => boolean } = {},
): TranscriptWriter {
  let queue: Promise<void> = Promise.resolve();
  const canWrite = (): boolean => {
    try {
      return opts.canWrite ? opts.canWrite() : true;
    } catch {
      return false;
    }
  };
  return {
    out(messages) {
      if (!canWrite()) return Promise.resolve();
      const sync = current();
      if (!sync) return Promise.resolve();
      const snapshot = [...messages];
      queue = queue.then(() => (canWrite() ? sync.syncOut(snapshot).catch(() => {}) : undefined));
      return queue;
    },
    settled: () => queue,
  };
}
