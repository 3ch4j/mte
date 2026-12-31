// Black-box coordinator tests for Memory v2 (docs/plan-memory-v2.md §3, §4, §7).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendMemoryNote,
  consolidateShard,
  deleteMemoryNote,
  distillMemoryFromSummary,
  globalMemoryDir,
  listShards,
  MAX_INDEX_CHARS,
  MAX_SHARD_CHARS,
  memoryDir,
  readCombinedMemoryIndex,
  readMemoryIndex,
  readShard,
  recallMemory,
  searchMemory,
  updateMemoryNote,
  writeShard,
} from "../src/memory.ts";
import { buildSystem } from "../src/prompt.ts";
import { memory as memoryTool } from "../src/tools/memory.ts";
import { routeInput } from "../src/ui.ts";
import { testOn } from "./platform.ts";

const POSIX = process.platform !== "win32";
const NOW = new Date(2026, 11, 9); // 2026-12-09
const LATER = new Date(2026, 11, 10); // 2026-12-10

let root: string;
let cwd: string;
let home: string;

const ctx = () => ({ cwd, env: { HOME: home, USERPROFILE: home }, signal: new AbortController().signal });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-memory-v2-")));
  cwd = join(root, "project");
  home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {}
});

describe("L1 contract basics", () => {
  test("dual-scope storage: project and _global CRUD via memory.ts", async () => {
    expect(globalMemoryDir(home)).toBe(join(home, ".xlr", "memory", "_global"));
    expect(globalMemoryDir(home)).not.toBe(memoryDir(cwd, home));

    // Save to both scopes
    const pSave = await appendMemoryNote(cwd, "decisions", "Use Bun.file for reads", { home, now: NOW });
    expect(pSave.added).toBe(true);
    const gSave = await appendMemoryNote(cwd, "preferences", "Always run bun test before push", {
      home,
      now: NOW,
      scope: "global",
    });
    expect(gSave.added).toBe(true);

    // Scopes are isolated
    expect(await readShard(cwd, "preferences", { home })).toBeUndefined();
    expect(await readShard(cwd, "preferences", { home, scope: "global" })).toContain("Always run bun test before push");
    expect((await listShards(cwd, { home })).map((s) => s.topic)).toEqual(["decisions"]);
    expect((await listShards(cwd, { home, scope: "global" })).map((s) => s.topic)).toEqual(["preferences"]);

    // Update note (refreshes date stamp)
    const upd = await updateMemoryNote(cwd, "decisions", "Bun.file", "Use Bun.file for fast reads", {
      home,
      now: LATER,
    });
    expect(upd).toEqual({ topic: "decisions", scope: "project", updated: true });
    const afterUpd = (await readShard(cwd, "decisions", { home }))!;
    expect(afterUpd).toContain("- [2026-12-10] Use Bun.file for fast reads");
    expect(afterUpd).not.toContain("Use Bun.file for reads");

    // Consolidate shard (replaces content)
    const cons = await consolidateShard(cwd, "decisions", "- [2026-12-10] Prefer Bun APIs over node:fs", { home });
    expect(cons.scope).toBe("project");
    expect(cons.topic).toBe("decisions");
    const afterCons = (await readShard(cwd, "decisions", { home }))!;
    expect(afterCons).toStartWith("# decisions\n\n");
    expect(afterCons).toContain("Prefer Bun APIs over node:fs");

    // Delete note (and remove empty shard)
    const del = await deleteMemoryNote(cwd, "preferences", "bun test", { home, scope: "global" });
    expect(del).toEqual({ topic: "preferences", scope: "global", deleted: true, shardRemoved: true });
    expect(await readShard(cwd, "preferences", { home, scope: "global" })).toBeUndefined();
  });

  test("searchMemory returns exact scope, topic, 1-based line number, and text", async () => {
    await appendMemoryNote(cwd, "gotchas", "Watch out for SSE trailing CRLF", { home, now: NOW });
    await appendMemoryNote(cwd, "preferences", "Prefer SSE streaming over polling", {
      home,
      now: NOW,
      scope: "global",
    });

    const hits = await searchMemory(cwd, "sse", { home });
    expect(hits.length).toBe(2);
    expect(hits[0]).toMatchObject({ scope: "project", topic: "gotchas", line: 3 });
    expect(hits[0]!.text).toContain("SSE trailing CRLF");
    expect(hits[1]).toMatchObject({ scope: "global", topic: "preferences", line: 3 });
    expect(hits[1]!.text).toContain("SSE streaming");

    const onlyGlobal = await searchMemory(cwd, "sse", { home, scope: "global" });
    expect(onlyGlobal.length).toBe(1);
    expect(onlyGlobal[0]!.scope).toBe("global");
  });

  test("recallMemory ranks relevant entries across project and global scopes", async () => {
    await appendMemoryNote(cwd, "architecture", "Shadow git index captures working tree snapshots for undo", {
      home,
      now: NOW,
    });
    await appendMemoryNote(cwd, "gotchas", "Bun.spawn inherits parent environment variables", { home, now: NOW });
    await appendMemoryNote(cwd, "preferences", "Always verify git diff before squash merge", {
      home,
      now: LATER,
      scope: "global",
    });

    const hits = await recallMemory(cwd, "how does shadow git index undo work", { home });
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0]!.scope).toBe("project");
    expect(hits[0]!.topic).toBe("architecture");
    expect(hits[0]!.score).toBeGreaterThan(0);
    expect(hits[0]!.date).toBe("2026-12-09");
  });

  test("readCombinedMemoryIndex prioritizes project then _global under MAX_INDEX_CHARS and buildSystem injects it", async () => {
    await appendMemoryNote(cwd, "decisions", "Zero external dependencies", { home, now: NOW });
    await appendMemoryNote(cwd, "preferences", "Prefer concise commit messages", { home, now: NOW, scope: "global" });

    const combined = (await readCombinedMemoryIndex(cwd, { home }))!;
    expect(combined.length).toBeLessThanOrEqual(MAX_INDEX_CHARS);
    expect(combined).toContain("`decisions`");
    expect(combined).toContain("## Global");
    expect(combined).toContain("`preferences`");
    expect(combined.indexOf("`decisions`")).toBeLessThan(combined.indexOf("## Global"));

    const sys = await buildSystem(cwd, { home, now: NOW });
    expect(sys).toContain("# Project Memory Index");
    expect(sys).toContain("## Global");
    expect(sys).toContain("preferences");
  });

  test("distillMemoryFromSummary parses ## Durable Memory Updates ADD and SUPERSEDE across scopes", async () => {
    await appendMemoryNote(cwd, "decisions", "Use polling for router updates", { home, now: NOW });
    const summary = [
      "## Goal & Invariants",
      "- Build memory v2",
      "## Decisions & Rationale",
      "- Ignored when section 6 is present",
      "## Files & Symbols",
      "- src/memory.ts",
      "## Verified Facts & Dead Ends",
      "- Ignored when section 6 is present",
      "## Active Work & Next Step",
      "- Finish tests",
      "## Durable Memory Updates",
      "- ADD [gotchas] Symlinks escaping memory dir must be rejected",
      "- ADD [global:preferences] Keep PRs scoped to one feature",
      "- SUPERSEDE [decisions] Use polling for router updates => Use SSE streaming for router updates",
    ].join("\n");

    const res = await distillMemoryFromSummary(cwd, summary, { home, now: LATER });
    expect(res.notesAdded).toBe(2);
    expect(res.notesUpdated).toBe(1);
    expect(res.updatedTopics).toContain("gotchas");
    expect(res.updatedTopics).toContain("global:preferences");
    expect(res.updatedTopics).toContain("decisions");

    expect(await readShard(cwd, "gotchas", { home })).toContain("Symlinks escaping memory dir must be rejected");
    expect(await readShard(cwd, "preferences", { home, scope: "global" })).toContain("Keep PRs scoped to one feature");
    const dec = (await readShard(cwd, "decisions", { home }))!;
    expect(dec).toContain("Use SSE streaming for router updates");
    expect(dec).not.toContain("Use polling for router updates");
  });

  test("memory tool exposes all 8 actions and preserves backward-compatible outputs", async () => {
    expect(await memoryTool.run({ action: "list" }, ctx())).toBe("no memory shards yet");
    expect(await memoryTool.run({ action: "save", topic: "decisions", note: "Keep it simple" }, ctx())).toBe(
      "saved to memory/decisions.md",
    );
    expect(await memoryTool.run({ action: "save", scope: "global", topic: "prefs", note: "Use bun" }, ctx())).toBe(
      "saved to memory/_global/prefs.md",
    );

    const listAll = await memoryTool.run({ action: "list" }, ctx());
    expect(listAll).toContain("decisions");
    expect(listAll).toContain("prefs");
    expect(listAll).toMatch(/global/i);

    expect(
      await memoryTool.run(
        { action: "update", topic: "decisions", match: "Keep it simple", replacement: "Keep it simple and fast" },
        ctx(),
      ),
    ).toBe("updated memory/decisions.md");
    expect(await memoryTool.run({ action: "search", query: "simple" }, ctx())).toContain("[project:decisions:");
    expect(await memoryTool.run({ action: "recall", query: "simple fast" }, ctx())).toContain("[project:decisions");
    expect(
      await memoryTool.run(
        { action: "consolidate", topic: "decisions", content: "- [2026-12-09] Consolidated note" },
        ctx(),
      ),
    ).toMatch(/^consolidated memory\/decisions\.md \(\d+ lines, \d+ chars\)$/);
    expect(
      await memoryTool.run({ action: "delete", scope: "global", topic: "prefs", match: "Use bun" }, ctx()),
    ).toContain("memory/_global/prefs.md");
  });
});

describe("L2 format and framing", () => {
  test("index.md v2 preserves legacy prefix and appends note count & latest date", async () => {
    await appendMemoryNote(cwd, "decisions", "First decision", { home, now: NOW });
    await appendMemoryNote(cwd, "decisions", "Second decision", { home, now: LATER });
    const idx = (await readMemoryIndex(cwd, { home }))!;
    expect(idx).toContain("- `decisions` (4 lines): First decision");
    expect(idx).toContain("2 notes");
    expect(idx).toContain("2026-12-10");
  });

  test("updateMemoryNote and deleteMemoryNote operate on whole multi-line logical entries and normalize CRLF", async () => {
    await writeShard(
      cwd,
      "multi",
      "# multi\r\n\r\n- [2026-12-01] First line\r\n  continuation detail\r\n- [2026-12-02] Second entry\r\n",
      { home },
    );

    await updateMemoryNote(cwd, "multi", "First line\r\n  continuation detail", "Replaced single line", {
      home,
      now: LATER,
    });
    const afterUpdate = (await readShard(cwd, "multi", { home }))!;
    expect(afterUpdate).toContain("- [2026-12-10] Replaced single line");
    expect(afterUpdate).not.toContain("continuation detail");
    expect(afterUpdate).toContain("- [2026-12-02] Second entry");

    await writeShard(
      cwd,
      "multi2",
      "# multi2\r\n\r\n* [2026-12-01] Star bullet\r\n  extra line\r\n* [2026-12-02] Keep me\r\n",
      { home },
    );
    await deleteMemoryNote(cwd, "multi2", "Star bullet\r\n  extra line", { home });
    const afterDel = (await readShard(cwd, "multi2", { home }))!;
    expect(afterDel).not.toContain("Star bullet");
    expect(afterDel).not.toContain("extra line");
    expect(afterDel).toContain("Keep me");
  });

  test("consolidateShard upserts non-existent shard and auto-prepends heading only when missing", async () => {
    await consolidateShard(cwd, "newtopic", "- [2026-12-09] Fresh consolidated note", { home });
    expect(await readShard(cwd, "newtopic", { home })).toBe("# newtopic\n\n- [2026-12-09] Fresh consolidated note\n");

    await consolidateShard(cwd, "newtopic", "# Custom Heading\n\n- [2026-12-09] Kept custom heading", { home });
    const text = (await readShard(cwd, "newtopic", { home }))!;
    expect(text).toStartWith("# Custom Heading\n");
    expect(text).not.toContain("# newtopic");
  });

  test("UTF-8/CJK/emoji and multiple => in SUPERSEDE split on the first =>", async () => {
    await appendMemoryNote(cwd, "decisions", "Dùng định dạng cũ 🚀", { home, now: NOW });
    const summary = [
      "## Durable Memory Updates",
      "- supersede [decisions] Dùng định dạng cũ 🚀 => Dùng arrow a => b 🚀",
    ].join("\n");
    const res = await distillMemoryFromSummary(cwd, summary, { home, now: LATER });
    expect(res.notesUpdated).toBe(1);
    const text = (await readShard(cwd, "decisions", { home }))!;
    expect(text).toContain("Dùng arrow a => b 🚀");
  });

  test("routeInput parses extended /memory subcommands and keeps prose as user text", () => {
    expect(routeInput("/memory", false)).toEqual({ kind: "command", name: "memory", args: "" });
    expect(routeInput("/memory list", false)).toEqual({ kind: "command", name: "memory", args: "list" });
    expect(routeInput("/memory read global:preferences", false)).toEqual({
      kind: "command",
      name: "memory",
      args: "read global:preferences",
    });
    expect(routeInput("/memory search shadow git", false)).toEqual({
      kind: "command",
      name: "memory",
      args: "search shadow git",
    });
    expect(routeInput("/memory recall how undo works", false)).toEqual({
      kind: "command",
      name: "memory",
      args: "recall how undo works",
    });
    expect(routeInput("/memory delete global:decisions old note", false)).toEqual({
      kind: "command",
      name: "memory",
      args: "delete global:decisions old note",
    });

    // Prose starting with /memory must stay a prompt, never a command
    expect(routeInput("/memory is full right now", false)).toEqual({
      kind: "prompt",
      text: "/memory is full right now",
    });
    expect(routeInput("/memory read", false)).toEqual({ kind: "prompt", text: "/memory read" });
    expect(routeInput("/memory delete decisions", false)).toEqual({ kind: "prompt", text: "/memory delete decisions" });
  });
});

describe("L3 errors and recovery", () => {
  test("updateMemoryNote and deleteMemoryNote enforce case-sensitive unique match without modifying disk on error", async () => {
    await appendMemoryNote(cwd, "decisions", "Alpha service uses port 8080", { home, now: NOW });
    await appendMemoryNote(cwd, "decisions", "Alpha worker uses port 9090", { home, now: NOW });
    const before = await readShard(cwd, "decisions", { home });

    // Case-sensitive mismatch -> 0 matches
    await expect(updateMemoryNote(cwd, "decisions", "alpha service", "new", { home })).rejects.toThrow(
      /no matching memory note/,
    );
    // Ambiguous (> 1 matches)
    await expect(updateMemoryNote(cwd, "decisions", "Alpha", "new", { home })).rejects.toThrow(
      /ambiguous memory match/,
    );
    await expect(deleteMemoryNote(cwd, "decisions", "Alpha", { home })).rejects.toThrow(/ambiguous memory match/);
    // Missing shard
    await expect(updateMemoryNote(cwd, "missing", "x", "y", { home })).rejects.toThrow(/no memory shard "missing"/);
    // Empty inputs
    await expect(updateMemoryNote(cwd, "decisions", "   ", "y", { home })).rejects.toThrow(/memory match is empty/);
    await expect(updateMemoryNote(cwd, "decisions", "8080", "   ", { home })).rejects.toThrow(
      /memory replacement is empty/,
    );

    expect(await readShard(cwd, "decisions", { home })).toBe(before);
  });

  test("consolidateShard rejects empty content and > MAX_SHARD_CHARS (after auto-heading)", async () => {
    await expect(consolidateShard(cwd, "decisions", "   \n  ", { home })).rejects.toThrow(
      /consolidated shard content is empty/,
    );
    const tooBig = "x".repeat(MAX_SHARD_CHARS - 5); // exceeds cap once `# decisions\n\n` + `\n` is added
    await expect(consolidateShard(cwd, "decisions", tooBig, { home })).rejects.toThrow(/is full/);
  });

  test("memory tool rejects scope:'all' on single-shard ops and invalid actions/scopes", async () => {
    for (const action of ["read", "save", "update", "delete", "consolidate"]) {
      await expect(
        memoryTool.run(
          { action, scope: "all", topic: "decisions", note: "x", match: "x", replacement: "y", content: "z" },
          ctx(),
        ),
      ).rejects.toThrow(/requires scope "project" or "global", not "all"/);
    }
    await expect(memoryTool.run({ action: "bogus" }, ctx())).rejects.toThrow(/argument "action" must be one of/);
    await expect(memoryTool.run({ action: "list", scope: "other" }, ctx())).rejects.toThrow(/argument "scope" must be/);
  });

  testOn(
    ["linux", "darwin"],
    "symlinks escaping _global memory directory are refused",
    async () => {
      const outside = join(root, "secret.txt");
      writeFileSync(outside, "TOP_SECRET");
      const gdir = globalMemoryDir(home);
      mkdirSync(gdir, { recursive: true });
      symlinkSync(outside, join(gdir, "leak.md"));

      await expect(readShard(cwd, "leak", { home, scope: "global" })).rejects.toThrow(/escapes/);
      await expect(appendMemoryNote(cwd, "leak", "note", { home, scope: "global" })).rejects.toThrow(/escapes/);
      expect((await listShards(cwd, { home, scope: "global" })).map((s) => s.topic)).not.toContain("leak");
      expect(await searchMemory(cwd, "TOP_SECRET", { home, scope: "global" })).toEqual([]);
    },
    { reason: "file symlink shard; Windows file symlinks may need privilege" },
  );

  test("SUPERSEDE falls back to ADD on 0 matches/missing shard, skips on ambiguous (>1) matches, and handles ephemeral words in <old>", async () => {
    await appendMemoryNote(cwd, "decisions", "Cache v1 uses Map", { home, now: NOW });
    await appendMemoryNote(cwd, "decisions", "Cache v2 uses Map", { home, now: NOW });
    await appendMemoryNote(cwd, "decisions", "Auth migration in progress using cookies", { home, now: NOW });

    const summary = [
      "## Durable Memory Updates",
      // 0 matches on missing shard -> fallback ADD
      "- SUPERSEDE [gotchas] nonexistent old fact => New durable gotcha",
      // Ambiguous (>1 match for "uses Map") -> MUST SKIP (no duplicate added!)
      "- SUPERSEDE [decisions] uses Map => Cache uses LRU",
      // Valid SUPERSEDE whose <old> contains ephemeral phrase "in progress" -> MUST UPDATE!
      "- SUPERSEDE [decisions] Auth migration in progress => Auth migration completed with JWT",
    ].join("\n");

    const res = await distillMemoryFromSummary(cwd, summary, { home, now: LATER });
    expect(res.notesAdded).toBe(1);
    expect(res.notesUpdated).toBe(1);

    expect(await readShard(cwd, "gotchas", { home })).toContain("New durable gotcha");
    const dec = (await readShard(cwd, "decisions", { home }))!;
    expect(dec).not.toContain("Cache uses LRU"); // ambiguous SUPERSEDE was skipped
    expect(dec).toContain("Auth migration completed with JWT"); // ephemeral <old> was NOT falsely dropped
    expect(dec).not.toContain("Auth migration in progress");
  });

  test("explicit ## Durable Memory Updates with - none is a no-op; missing section 6 runs legacy fallback", async () => {
    const explicitNone = [
      "## Decisions & Rationale",
      "- Should NOT be extracted when section 6 says none",
      "## Durable Memory Updates",
      "- none",
    ].join("\n");
    const r1 = await distillMemoryFromSummary(cwd, explicitNone, { home, now: NOW });
    expect(r1).toEqual({ updatedTopics: [], notesAdded: 0, notesUpdated: 0 });
    expect(await readShard(cwd, "decisions", { home })).toBeUndefined();

    const legacy = [
      "## Decisions & Rationale",
      "- Legacy fallback decision",
      "## Verified Facts & Dead Ends",
      "- Legacy fallback gotcha",
    ].join("\n");
    const r2 = await distillMemoryFromSummary(cwd, legacy, { home, now: NOW });
    expect(r2.notesAdded).toBe(2);
    expect(r2.notesUpdated).toBe(0);
    expect(await readShard(cwd, "decisions", { home })).toContain("Legacy fallback decision");
    expect(await readShard(cwd, "gotchas", { home })).toContain("Legacy fallback gotcha");
  });
});

describe("L4 real-world edges", () => {
  test("readCombinedMemoryIndex never exceeds maxChars, omits ## Global when budget is full or cannot fit first global row", async () => {
    // Only global exists, but maxChars fits "## Global" (9 chars) and NOT the first entry
    await appendMemoryNote(cwd, "prefs", "Always write thorough tests", { home, now: NOW, scope: "global" });
    expect(await readCombinedMemoryIndex(cwd, { home, maxChars: 15 })).toBeUndefined();

    // Project fills the entire budget -> global must be omitted cleanly without exceeding MAX_INDEX_CHARS
    for (let i = 0; i < 40; i++) {
      await writeShard(cwd, `proj-${i}`, `# proj-${i}\n\n- [2026-12-09] ${"detail ".repeat(14)}\n`, { home });
    }
    const combined = (await readCombinedMemoryIndex(cwd, { home }))!;
    expect(combined.length).toBeLessThanOrEqual(MAX_INDEX_CHARS);
    expect(combined).not.toContain("## Global");
  });

  test("readCombinedMemoryIndex falls back cleanly to global-only or undefined when first project row exceeds maxChars", async () => {
    await appendMemoryNote(cwd, "prefs", "Always write thorough tests", { home, now: NOW, scope: "global" });
    await appendMemoryNote(cwd, "long-project-topic", "A".repeat(100), { home, now: NOW });
    const gIdx = (await readMemoryIndex(cwd, { home, scope: "global" }))!;
    const exactGlobal = "## Global\n".length + gIdx.length;
    const onlyGlobalFit = await readCombinedMemoryIndex(cwd, { home, maxChars: exactGlobal });
    expect(onlyGlobalFit).toBe(`## Global\n${gIdx}`);
    expect(await readCombinedMemoryIndex(cwd, { home, maxChars: exactGlobal - 1 })).toBeUndefined();
    expect(await readCombinedMemoryIndex(cwd, { home, maxChars: 15 })).toBeUndefined();
  });

  test("recallMemory stop-word-only query falls back to raw tokens and matches normal notes", async () => {
    await appendMemoryNote(cwd, "notes", "This is not for the faint of heart", { home, now: NOW });
    const hits = await recallMemory(cwd, "the for not", { home });
    expect(hits.length).toBe(1);
    expect(hits[0]!.topic).toBe("notes");
    expect(hits[0]!.score).toBeGreaterThan(0);
  });

  test("deleting the last note removes the shard file and clears index.md", async () => {
    await appendMemoryNote(cwd, "temp", "Only note", { home, now: NOW });
    expect(await readMemoryIndex(cwd, { home })).toBeDefined();
    const res = await deleteMemoryNote(cwd, "temp", "Only note", { home });
    expect(res.shardRemoved).toBe(true);
    expect(await readShard(cwd, "temp", { home })).toBeUndefined();
    expect(await readMemoryIndex(cwd, { home })).toBeUndefined();
  });

  testOn(
    ["linux", "darwin"],
    "_global directory is 0o700 and shard/index files are 0o600",
    async () => {
      await appendMemoryNote(cwd, "preferences", "Private global note", { home, now: NOW, scope: "global" });
      const gdir = globalMemoryDir(home);
      expect(statSync(gdir).mode & 0o777).toBe(0o700);
      expect(statSync(join(gdir, "preferences.md")).mode & 0o777).toBe(0o600);
      expect(statSync(join(gdir, "index.md")).mode & 0o777).toBe(0o600);
    },
    { reason: "POSIX mode bits; Windows ACLs are not asserted here" },
  );

  test("shard-full error during compaction flush does not abort other updates", async () => {
    await writeShard(cwd, "full", `# full\n\n- [2026-12-09] ${"a".repeat(MAX_SHARD_CHARS - 40)}\n`, { home });
    const summary = [
      "## Durable Memory Updates",
      "- ADD [full] This note will overflow the full shard because it is too long for remaining space",
      "- ADD [decisions] Survives even when another shard is full",
    ].join("\n");
    const res = await distillMemoryFromSummary(cwd, summary, { home, now: NOW });
    expect(res.notesAdded).toBe(1);
    expect(res.updatedTopics).toEqual(["decisions"]);
    expect(await readShard(cwd, "decisions", { home })).toContain("Survives even when another shard is full");
  });
});
