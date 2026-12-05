// The model-facing memory tool: strictly sandboxed inside ~/.mte/memory/<encoded-cwd>/ (memory.ts), never the cwd.
import { appendMemoryNote, isValidTopic, listShards, readShard } from "../memory.ts";
import { str, type Tool } from "./guard.ts";

export const memory: Tool = {
  name: "memory",
  description:
    "Project memory kept outside the working directory: durable decisions, gotchas, architecture notes and user preferences. action \"list\" shows shards, \"read\" loads one topic, \"save\" appends a durable note.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "read", "save"], description: "list | read | save" },
      topic: { type: "string", description: "Shard name: lowercase letters, digits, dashes (e.g. decisions, gotchas)" },
      note: { type: "string", description: "Durable note to append (save)" },
    },
    required: ["action"],
  },
  async run(args, { cwd, env }) {
    const home = env?.HOME ?? env?.USERPROFILE; // tests and unusual deployments may point memory elsewhere
    const action = str(args, "action");
    if (action === "list") {
      const shards = await listShards(cwd, { home });
      if (!shards.length) return "no memory shards yet";
      return shards.map((s) => `- ${s.topic} (${s.lines} line${s.lines === 1 ? "" : "s"}, ${s.chars} chars): ${s.summary}`).join("\n");
    }
    if (action !== "read" && action !== "save") throw new Error(`argument "action" must be "list", "read" or "save"`);
    const topic = str(args, "topic");
    if (!isValidTopic(topic)) throw new Error(`invalid memory topic "${topic}" (lowercase letters, digits, dashes; not "index")`);
    if (action === "read") {
      const text = await readShard(cwd, topic, { home });
      return text === undefined ? `no memory shard "${topic}" yet (action "save" creates it)` : text;
    }
    const note = str(args, "note");
    const res = await appendMemoryNote(cwd, topic, note, { home });
    return res.added ? `saved to memory/${topic}.md` : `already recorded in memory/${topic}.md`;
  },
};
