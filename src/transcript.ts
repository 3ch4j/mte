// Live editable transcript (plan-editable-transcript §3.1): a plain JSON Message[] in `<session>.live/transcript.json`, strict
// protocol validation, and an automatic rollback to `<session>.live/transcript.last_good.json` when an edit breaks the protocol.
// Leaf module: provider types and node builtins only.
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Message } from "./provider.ts";

export type TranscriptValidation =
  | { ok: true; messages: Message[] }
  | { ok: false; reason: string };

const invalid = (i: number, why: string): TranscriptValidation => ({ ok: false, reason: `message[${i}]: ${why}` });
const nonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

// The protocol every router rejects otherwise: a history starts with `user`, never has two user turns in a row, never carries a
// `system` message, never has an empty assistant turn, and every assistant `tool_calls` entry is answered exactly once, in order,
// by a `tool` message with that id. Unknown fields (the opaque reasoning data) ride along untouched.
export function validateTranscript(raw: unknown): TranscriptValidation {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, reason: "transcript must be a non-empty JSON array" };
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
    } else if (role === "assistant") {
      if (pending.size > 0) return invalid(i, `expected tool result for pending tool_call_id "${[...pending][0]}"`);
      if (o.content !== null && typeof o.content !== "string") return invalid(i, "assistant content must be a string or null");
      const calls = o.tool_calls;
      if (calls !== undefined) {
        if (!Array.isArray(calls) || calls.length === 0) return invalid(i, "assistant tool_calls must be a non-empty array");
        const ids = new Set<string>();
        for (let j = 0; j < calls.length; j++) {
          const c: unknown = calls[j];
          if (c === null || typeof c !== "object" || Array.isArray(c)) return invalid(i, `tool_calls[${j}] must be a JSON object`);
          const call = c as Record<string, unknown>;
          if (!nonEmptyString(call.id)) return invalid(i, `tool_calls[${j}] must have a non-empty string id`);
          if (ids.has(call.id)) return invalid(i, `duplicate tool_call id "${call.id}"`);
          ids.add(call.id);
          if (call.type !== "function") return invalid(i, `tool_calls[${j}] type must be "function"`);
          const fn: unknown = call.function;
          if (fn === null || typeof fn !== "object" || Array.isArray(fn)) return invalid(i, `tool_calls[${j}] function must be a JSON object`);
          const f = fn as Record<string, unknown>;
          if (!nonEmptyString(f.name)) return invalid(i, `tool_calls[${j}] function name must be a non-empty string`);
          if (typeof f.arguments !== "string") return invalid(i, `tool_calls[${j}] function arguments must be a string`);
        }
        for (const id of ids) pending.add(id);
      }
      const text = typeof o.content === "string" ? o.content.trim() : "";
      if (text.length === 0 && !(Array.isArray(calls) && calls.length > 0)) return invalid(i, "empty assistant message");
    } else {
      if (!nonEmptyString(o.tool_call_id)) return invalid(i, "tool message requires a non-empty string tool_call_id");
      if (typeof o.content !== "string") return invalid(i, "tool content must be a string");
      if (pending.size === 0) return invalid(i, `orphan tool result for tool_call_id "${o.tool_call_id}"`);
      if (!pending.has(o.tool_call_id)) return invalid(i, `orphan tool result for tool_call_id "${o.tool_call_id}"`);
      pending.delete(o.tool_call_id);
    }
    previousRole = role;
    messages.push(item as unknown as Message);
  }
  if (pending.size > 0) return { ok: false, reason: `unanswered tool_call_id(s) at end of transcript: ${[...pending].join(", ")}` };
  return { ok: true, messages };
}

export type SyncInResult =
  | { status: "unchanged" }
  | { status: "updated"; messages: Message[] }
  | { status: "rolled_back"; reason: string };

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
async function writePrivate(path: string, data: string): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(dir, 0o700).catch(() => {});
  const tmp = join(dir, `.mte-${crypto.randomUUID().slice(0, 8)}.tmp`);
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

export function createTranscriptSync(liveDir: string): TranscriptSync {
  const transcriptPath = join(liveDir, "transcript.json");
  const lastGoodPath = join(liveDir, "transcript.last_good.json");
  // The text last written (or adopted): a file whose hash still matches was not hand-edited, so there is nothing to validate.
  let lastSyncedHash: string | undefined;
  // How many live messages that text represented. Anything after it is the in-flight tail (a new prompt, or the tool call that
  // performed the edit) and is merged back so the model still sees what really happened.
  let lastSyncedCount = 0;

  const rollback = async (reason: string, currentMessages: readonly Message[]): Promise<SyncInResult> => {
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
      const text = serialize(messages);
      // last-good first: if the process dies between the two renames, the rollback target is at worst one sync ahead of the
      // visible transcript, never behind it.
      await writePrivate(lastGoodPath, text);
      await writePrivate(transcriptPath, text);
      lastSyncedHash = sha256(text);
      lastSyncedCount = messages.length;
    },
    async syncIn(currentMessages) {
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
export function createTranscriptWriter(current: () => TranscriptSync | undefined): TranscriptWriter {
  let queue: Promise<void> = Promise.resolve();
  return {
    out(messages) {
      const sync = current();
      if (!sync) return Promise.resolve();
      const snapshot = [...messages];
      queue = queue.then(() => sync.syncOut(snapshot)).catch(() => {});
      return queue;
    },
    settled: () => queue,
  };
}
