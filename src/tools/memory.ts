// The model-facing memory tool v2: strictly sandboxed inside ~/.mte/memory/ (project scope) and
// ~/.mte/memory/_global/ (global scope), never the cwd. See docs/plan-memory-v2.md §3.2.
import {
  appendMemoryNote,
  consolidateShard,
  deleteMemoryNote,
  isValidTopic,
  listShards,
  type MemoryQueryScope,
  type MemoryScope,
  readShard,
  recallMemory,
  searchMemory,
  updateMemoryNote,
} from "../memory.ts";
import { PrivacySafeError } from "../privacy.ts";
import { int, str, type Tool } from "./guard.ts";

const ACTIONS = ["list", "read", "save", "update", "delete", "consolidate", "search", "recall"] as const;
const SINGLE_SHARD = new Set(["read", "save", "update", "delete", "consolidate"]);
const SCOPES = ["project", "global", "all"] as const;

const row = (s: { topic: string; lines: number; chars: number; summary: string }) =>
  `- ${s.topic} (${s.lines} line${s.lines === 1 ? "" : "s"}, ${s.chars} chars): ${s.summary}`;

export const memory: Tool<string> = {
  name: "memory",
  description:
    "Durable cross-session memory outside the working directory. Supports project and global shards: list, read, search, recall, save, update/delete (unique match), or consolidate.",
  readOnlyAllowed: (args) =>
    typeof args?.action === "string" && ["list", "read", "search", "recall"].includes(args.action),
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [...ACTIONS],
        description: "list | read | save | update | delete | consolidate | search | recall",
      },
      scope: {
        type: "string",
        enum: [...SCOPES],
        description:
          "Memory scope: project (default for single-shard ops), global (~/.mte/memory/_global), or all (default for list/search/recall)",
      },
      topic: {
        type: "string",
        description: "Shard name: lowercase letters, digits, dashes (e.g. decisions, gotchas, preferences)",
      },
      note: { type: "string", description: "Durable note to append (save)" },
      match: { type: "string", description: "Unique substring identifying the note to update or delete" },
      replacement: { type: "string", description: "New note text (update)" },
      content: { type: "string", description: "Full replacement markdown for the shard (consolidate)" },
      query: { type: "string", description: "Search substring (search) or natural-language query (recall)" },
      limit: { type: "number", description: "Max results for search (default 20) or recall (default 8)" },
    },
    required: ["action"],
  },
  async run(args, { cwd, env, privacy }) {
    const home = env?.HOME ?? env?.USERPROFILE; // tests and unusual deployments may point memory elsewhere
    const action = str(args, "action");
    if (!(ACTIONS as readonly string[]).includes(action)) {
      throw new Error(`argument "action" must be one of: ${ACTIONS.join(", ")}`);
    }
    if (
      privacy &&
      (action === "save" || action === "update" || action === "delete" || action === "consolidate") &&
      !privacy.canPersist("memory")
    ) {
      throw new PrivacySafeError(
        "PRIVACY_PERSISTENCE_DENIED",
        "memory writes are blocked while persistence is not granted",
      );
    }
    const rawScope = args.scope;
    if (rawScope != null && (typeof rawScope !== "string" || !(SCOPES as readonly string[]).includes(rawScope))) {
      throw new Error('argument "scope" must be "project", "global" or "all"');
    }
    const scope = rawScope as MemoryQueryScope | undefined;
    if (SINGLE_SHARD.has(action) && scope === "all") {
      throw new Error(`action "${action}" requires scope "project" or "global", not "all"`);
    }
    const shardScope: MemoryScope = scope === "global" ? "global" : "project";
    const dir = shardScope === "global" ? "memory/_global" : "memory";
    const topicOf = () => {
      const topic = str(args, "topic");
      if (!isValidTopic(topic)) {
        throw new Error(`invalid memory topic "${topic}" (lowercase letters, digits, dashes; not "index")`);
      }
      return topic;
    };

    if (action === "list") {
      const project = scope === "global" ? [] : await listShards(cwd, { home, scope: "project" });
      const global = scope === "project" ? [] : await listShards(cwd, { home, scope: "global" });
      if (!project.length && !global.length) return "no memory shards yet";
      if (!global.length) return project.map(row).join("\n"); // only project: the legacy concise format
      if (!project.length) return global.map((s) => `- [global] ${row(s).slice(2)}`).join("\n");
      return [
        ...project.map((s) => `- [project] ${row(s).slice(2)}`),
        ...global.map((s) => `- [global] ${row(s).slice(2)}`),
      ].join("\n");
    }

    if (action === "read") {
      const topic = topicOf();
      const text = await readShard(cwd, topic, { home, scope: shardScope });
      if (text !== undefined) return text;
      return shardScope === "global"
        ? `no global memory shard "${topic}" yet (action "save" creates it)`
        : `no memory shard "${topic}" yet (action "save" creates it)`;
    }

    if (action === "save") {
      const topic = topicOf();
      const note = str(args, "note");
      const res = await appendMemoryNote(cwd, topic, note, { home, scope: shardScope });
      return res.added ? `saved to ${dir}/${topic}.md` : `already recorded in ${dir}/${topic}.md`;
    }

    if (action === "update") {
      const topic = topicOf();
      const match = str(args, "match");
      const replacement = str(args, "replacement");
      await updateMemoryNote(cwd, topic, match, replacement, { home, scope: shardScope });
      return `updated ${dir}/${topic}.md`;
    }

    if (action === "delete") {
      const topic = topicOf();
      const match = str(args, "match");
      const res = await deleteMemoryNote(cwd, topic, match, { home, scope: shardScope });
      return res.shardRemoved
        ? `deleted note and removed empty shard ${dir}/${topic}.md`
        : `deleted note from ${dir}/${topic}.md`;
    }

    if (action === "consolidate") {
      const topic = topicOf();
      const content = str(args, "content");
      const res = await consolidateShard(cwd, topic, content, { home, scope: shardScope });
      return `consolidated ${dir}/${topic}.md (${res.lines} lines, ${res.chars} chars)`;
    }

    if (action === "search") {
      const query = str(args, "query");
      const limit = int(args, "limit", 20);
      const topic = args.topic == null ? undefined : topicOf();
      const hits = await searchMemory(cwd, query, {
        home,
        scope: scope ?? "all",
        ...(topic ? { topic } : {}),
        limit,
      });
      if (!hits.length) return `no memory matches for "${query}"`;
      return hits.map((h) => `[${h.scope}:${h.topic}:${h.line}] ${h.text}`).join("\n");
    }

    // recall
    const query = str(args, "query");
    const limit = int(args, "limit", 8);
    const topic = args.topic == null ? undefined : topicOf();
    const hits = await recallMemory(cwd, query, {
      home,
      scope: scope ?? "all",
      ...(topic ? { topic } : {}),
      limit,
    });
    if (!hits.length) return `no relevant memory found for "${query}"`;
    return hits
      .map((h) => `[${h.scope}:${h.topic}${h.date ? ` ${h.date}` : ""}] ${h.note.replace(/\s*\n+\s*/g, " ")}`)
      .join("\n");
  },
};
