// Black-box tests for sharded project memory (plan-memory-context.md §5.3).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendMemoryNote,
  distillMemoryFromSummary,
  isValidTopic,
  listShards,
  MAX_INDEX_CHARS,
  MAX_SHARD_CHARS,
  memoryDir,
  readMemoryIndex,
  readShard,
  rebuildMemoryIndex,
  writeShard,
} from "../src/memory.ts";
import { buildSystem } from "../src/prompt.ts";
import { memory as memoryTool } from "../src/tools/memory.ts";
import { testOn } from "./platform.ts";

const POSIX = process.platform !== "win32";
let root: string;
let cwd: string;
let home: string;
const NOW = new Date(2026, 11, 5, 12, 0, 0);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-memory-")));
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

const ctx = () => ({
  cwd,
  signal: new AbortController().signal,
  env: { HOME: home, USERPROFILE: home },
});

describe("L1 contract basics", () => {
  test("append, read and list a shard; the index is rebuilt", async () => {
    const res = await appendMemoryNote(cwd, "decisions", "Use the shadow git index for undos", { home, now: NOW });
    expect(res).toEqual({ topic: "decisions", added: true });
    const text = await readShard(cwd, "decisions", { home });
    expect(text).toContain("# decisions");
    expect(text).toContain("- [2026-12-05] Use the shadow git index for undos");
    const shards = await listShards(cwd, { home });
    expect(shards).toEqual([
      { topic: "decisions", lines: 3, chars: text!.length, summary: "Use the shadow git index for undos" },
    ]);
    const index = await readMemoryIndex(cwd, { home });
    expect(index).toContain("- `decisions` (3 lines): Use the shadow git index for undos");
    expect(index!.length).toBeLessThanOrEqual(MAX_INDEX_CHARS);
  });

  test("buildSystem injects the index only when it exists", async () => {
    const before = await buildSystem(cwd, { home, now: NOW });
    expect(before).not.toContain("# Project Memory Index");
    await appendMemoryNote(cwd, "gotchas", "Bun.spawn inherits the startup env", { home, now: NOW });
    const after = await buildSystem(cwd, { home, now: NOW });
    expect(after).toContain("# Project Memory Index");
    expect(after).toContain("Use the `memory` tool");
    expect(after).toContain("gotchas");
    expect(after.indexOf("# Project Memory Index")).toBeGreaterThan(after.indexOf("# Environment"));
  });

  test("the memory tool lists, reads and saves shards", async () => {
    expect(await memoryTool.run({ action: "list" }, ctx())).toBe("no memory shards yet");
    expect(await memoryTool.run({ action: "save", topic: "decisions", note: "Keep it boring" }, ctx())).toBe(
      "saved to memory/decisions.md",
    );
    expect(await memoryTool.run({ action: "save", topic: "decisions", note: "keep it BORING" }, ctx())).toBe(
      "already recorded in memory/decisions.md",
    );
    expect(await memoryTool.run({ action: "read", topic: "decisions" }, ctx())).toContain("Keep it boring");
    expect(await memoryTool.run({ action: "list" }, ctx())).toContain("decisions");
    expect(await memoryTool.run({ action: "read", topic: "missing" }, ctx())).toContain('no memory shard "missing"');
  });
});

describe("L2 format and framing", () => {
  test("dedup ignores case and surrounding whitespace, and a new note keeps the date format", async () => {
    await appendMemoryNote(cwd, "gotchas", "Bun sleeps are slow", { home, now: NOW });
    const dup = await appendMemoryNote(cwd, "gotchas", "  bun SLEEPS are slow  ", { home, now: NOW });
    expect(dup).toEqual({ topic: "gotchas", added: false, reason: "duplicate" });
    const text = (await readShard(cwd, "gotchas", { home }))!;
    expect(text.match(/Bun sleeps are slow/gi)).toHaveLength(1);
    expect(text).toContain("- [2026-12-05] ");
  });

  test("index.md is clipped at a line boundary under the cap", async () => {
    for (let i = 0; i < 40; i++) {
      await writeShard(cwd, `topic-${i}`, `# topic-${i}\n\n- [2026-01-01] ${"detail ".repeat(14)}\n`, { home });
    }
    const index = (await readMemoryIndex(cwd, { home }))!;
    expect(index.length).toBeLessThanOrEqual(MAX_INDEX_CHARS);
    const lines = index.split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line).toMatch(/^- `topic-\d+` \(\d+ lines\): /);
  });

  test("distill routes Decisions to decisions and Verified Facts to gotchas", async () => {
    const summary = [
      "## Goal & Invariants",
      "- Port 9443",
      "## Decisions & Rationale",
      "- Use the shadow GIT_INDEX_FILE for /undo",
      "## Files & Symbols",
      "- src/session.ts",
      "## Verified Facts & Dead Ends",
      "- approach X failed with E_SIG_MISMATCH at src/auth.ts:42",
      "## Active Work & Next Step",
      "- wire the REPL",
    ].join("\n");
    const res = await distillMemoryFromSummary(cwd, summary, { home, now: NOW });
    expect(res.notesAdded).toBe(2);
    expect(res.updatedTopics.sort()).toEqual(["decisions", "gotchas"]);
    expect(await readShard(cwd, "decisions", { home })).toContain("shadow GIT_INDEX_FILE");
    expect(await readShard(cwd, "gotchas", { home })).toContain("E_SIG_MISMATCH");
    expect(await readShard(cwd, "decisions", { home })).not.toContain("Port 9443");
  });
});

describe("L3 errors and recovery", () => {
  test("invalid topics are rejected", async () => {
    for (const topic of ["../x", "index", "UPPER", "", "a/b", "has space", "-lead"]) {
      expect(isValidTopic(topic)).toBe(false);
      await expect(appendMemoryNote(cwd, topic, "x", { home })).rejects.toThrow(/invalid memory topic/);
      await expect(readShard(cwd, topic, { home })).rejects.toThrow(/invalid memory topic/);
    }
  });

  test("a shard over the cap is refused with a useful error", async () => {
    await expect(writeShard(cwd, "big", "x".repeat(MAX_SHARD_CHARS + 1), { home })).rejects.toThrow(
      `memory shard "big" is full (max ${MAX_SHARD_CHARS} chars); consolidate or use another topic`,
    );
    await expect(appendMemoryNote(cwd, "big", "y".repeat(MAX_SHARD_CHARS), { home })).rejects.toThrow(/is full/);
  });

  testOn(
    ["linux", "darwin"],
    "a symlink that escapes the memory directory is refused",
    async () => {
      const dir = memoryDir(cwd, home);
      mkdirSync(dir, { recursive: true });
      const outside = join(root, "outside.md");
      writeFileSync(outside, "secret\n");
      symlinkSync(outside, join(dir, "decisions.md"));
      await expect(readShard(cwd, "decisions", { home })).rejects.toThrow(/escapes the memory directory/);
      await expect(appendMemoryNote(cwd, "decisions", "note", { home })).rejects.toThrow(
        /escapes the memory directory/,
      );
      expect(await Bun.file(outside).text()).toBe("secret\n");
    },
    { reason: "file symlink shard; Windows file symlinks may need privilege" },
  );
});

describe("L4 real-world edges", () => {
  test("deleting the last shard removes a stale index", async () => {
    await appendMemoryNote(cwd, "decisions", "temporary", { home, now: NOW });
    expect(await readMemoryIndex(cwd, { home })).toBeDefined();
    rmSync(join(memoryDir(cwd, home), "decisions.md"));
    expect(await rebuildMemoryIndex(cwd, { home })).toBe("");
    expect(await readMemoryIndex(cwd, { home })).toBeUndefined();
  });

  test("distill ignores placeholders and a full shard never throws", async () => {
    await writeShard(
      cwd,
      "decisions",
      "# decisions\n\n" + "- [2026-01-01] " + "x".repeat(MAX_SHARD_CHARS - 40) + "\n",
      { home },
    );
    const summary = [
      "## Decisions & Rationale",
      "- None",
      "- currently editing line 4",
      "- This one cannot fit",
      "## Verified Facts & Dead Ends",
      "- The real error is E_SIG_MISMATCH",
    ].join("\n");
    const res = await distillMemoryFromSummary(cwd, summary, { home, now: NOW });
    expect(res.updatedTopics).toEqual(["gotchas"]);
    expect(res.notesAdded).toBe(1);
  });

  testOn(
    ["linux", "darwin"],
    "the saved shard and the memory directory are private on POSIX",
    async () => {
      await appendMemoryNote(cwd, "decisions", "private note", { home, now: NOW });
      expect(statSync(join(memoryDir(cwd, home), "decisions.md")).mode & 0o777).toBe(0o600);
      expect(statSync(join(memoryDir(cwd, home), "index.md")).mode & 0o777).toBe(0o600);
      expect(statSync(memoryDir(cwd, home)).mode & 0o777).toBe(0o700);
    },
    { reason: "POSIX mode bits; Windows ACLs are not asserted here" },
  );
});
