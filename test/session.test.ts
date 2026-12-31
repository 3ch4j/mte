// Black-box tests for the session tree, context reconstruction and git shadow snapshots (plan-memory-context.md §5.2).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "../src/provider.ts";
import {
  buildSessionContext,
  captureGitSnapshot,
  createSession,
  encodeProjectPath,
  listSessions,
  loadSession,
  restoreGitSnapshot,
  type SessionEntry,
} from "../src/session.ts";

const POSIX = process.platform !== "win32";
let root: string;
let cwd: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-session-")));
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

const git = (args: string[], cwd2 = cwd) =>
  Bun.spawnSync(
    ["git", "-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "init.defaultBranch=main", ...args],
    {
      cwd: cwd2,
      env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
const gitOk = (args: string[], cwd2 = cwd) => {
  const r = git(args, cwd2);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};

const user = (content: string): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content });

describe("L1 contract basics", () => {
  test("create, append, reload: a linear tree with id/parentId and private permissions", async () => {
    const store = await createSession({ cwd, model: "m1", home, now: new Date(2026, 11, 5, 10, 30, 0) });
    expect(store.path).toContain(join(home, ".xlr", "sessions"));
    expect(store.path.endsWith(".jsonl")).toBe(true);
    const m1 = user("hello");
    const e1 = await store.appendMessage(m1);
    const e2 = await store.appendMessage(assistant("hi"));
    expect(e1.type).toBe("message");
    expect(e1.parentId).toBe(store.entries()[0]!.id);
    expect(e2.parentId).toBe(e1.id);
    expect(store.leafId()).toBe(e2.id);
    if (POSIX) {
      expect(statSync(store.path).mode & 0o777).toBe(0o600);
      expect(statSync(join(home, ".xlr", "sessions", encodeProjectPath(cwd))).mode & 0o777).toBe(0o700);
    }
    const loaded = await loadSession(store.path);
    expect(loaded.id).toBe(store.id);
    expect(loaded.cwd).toBe(cwd);
    expect(loaded.entries().map((e) => e.type)).toEqual(["session", "message", "message"]);
    expect(loaded.leafId()).toBe(e2.id);
    const ctx = buildSessionContext(loaded.entries());
    expect(ctx.messages).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
  });

  test("listSessions is newest-first and previews the first user message", async () => {
    const a = await createSession({ cwd, model: "m", home, now: new Date(2026, 0, 1, 9, 0, 0) });
    const b = await createSession({ cwd, model: "m", home, now: new Date(2026, 11, 1, 9, 0, 0) });
    const c = await createSession({ cwd, model: "m", home, now: new Date(2026, 5, 1, 9, 0, 0) });
    await c.appendMessage(
      user("first project question that is quite long and will be clipped at the eighty character boundary for sure"),
    );
    const list = await listSessions(cwd, { home });
    // Empty sessions sort by their header time; c is newer (a real append time) and may sit anywhere above them.
    expect(list.filter((s) => s.messageCount === 0).map((s) => s.id)).toEqual([b.id, a.id]);
    const found = list.find((s) => s.id === c.id)!;
    expect(found.preview.endsWith("…")).toBe(false);
    expect(found.preview.length).toBeLessThanOrEqual(80);
    expect(found.preview.startsWith("first project question")).toBe(true);
    expect(found.messageCount).toBe(1);
    expect(found.model).toBe("m");
  });

  test("commit survives a reload and leaves the store usable", async () => {
    const store = await createSession({ cwd, model: "m", home });
    await store.appendMessage(user("x"));
    const loaded = await loadSession(store.path);
    const firstMessageId = loaded.entries()[1]!.id;
    const e = await loaded.appendMessage(assistant("y"));
    expect(e.parentId).toBe(firstMessageId);
    expect((await loadSession(store.path)).entries()).toHaveLength(3);
  });
});

describe("L2 format and framing", () => {
  test("encodeProjectPath is deterministic, slug-safe and separates same-basename projects", () => {
    const a = encodeProjectPath(cwd);
    expect(a).toBe(encodeProjectPath(cwd));
    expect(a).toMatch(/^[a-z0-9-]+-[0-9a-f]{12}$/);
    const other = join(root, "other", "project");
    mkdirSync(other, { recursive: true });
    expect(encodeProjectPath(other)).not.toBe(a);
    expect(encodeProjectPath(join(root, "Missing Project"))).toMatch(/^missing-project-[0-9a-f]{12}$/);
  });

  test("a truncated trailing line is dropped; the rest of the file still loads", async () => {
    const store = await createSession({ cwd, model: "m", home });
    await store.appendMessage(user("kept"));
    await Bun.write(store.path, (await Bun.file(store.path).text()) + '{"id":"truncated","parentId":"x"');
    const loaded = await loadSession(store.path);
    expect(loaded.entries()).toHaveLength(2);
    expect(buildSessionContext(loaded.entries()).messages).toEqual([{ role: "user", content: "kept" }]);
  });

  test("an undo head keeps the old branch in the file but out of the active lineage", async () => {
    const store = await createSession({ cwd, model: "m", home });
    await store.appendMessage(user("one"));
    await store.appendMessage(assistant("answer one"));
    const cp = await store.appendCheckpoint(1);
    await store.appendMessage(user("two"));
    await store.appendMessage(assistant("answer two"));
    expect(store.lastTurnCheckpoint()?.checkpoint.id).toBe(cp.id);
    const parent = store.lastTurnCheckpoint()!.parentBeforeTurn;
    const head = await store.moveHead(parent, "undo");
    expect(head.type).toBe("head");
    expect(store.leafId()).toBe(parent);
    await store.appendMessage(user("three"));
    const loaded = await loadSession(store.path);
    const ctx = buildSessionContext(loaded.entries());
    expect(ctx.messages.map((m) => m.content)).toEqual(["one", "answer one", "three"]);
  });
});

describe("L3 errors and recovery", () => {
  test("a missing or invalid header throws invalid session file", async () => {
    const noHeader = join(root, "no-header.jsonl");
    writeFileSync(
      noHeader,
      JSON.stringify({ id: "x", parentId: "y", ts: new Date().toISOString(), type: "message", message: user("x") }) +
        "\n",
    );
    await expect(loadSession(noHeader)).rejects.toThrow(/invalid session file/);
    const bad = join(root, "bad.jsonl");
    writeFileSync(bad, "not json\n");
    await expect(loadSession(bad)).rejects.toThrow(/invalid session file/);
  });

  test("a corrupt line before the end is corruption: only the last line may be dropped", async () => {
    const store = await createSession({ cwd, model: "m", home });
    await store.appendMessage(user("kept"));
    await store.appendMessage(assistant("kept too"));
    const lines = (await Bun.file(store.path).text()).split("\n").filter(Boolean);
    expect(lines).toHaveLength(3);
    // A broken line between two readable ones is not a truncated tail: a killed write only ever cuts the LAST line.
    await Bun.write(store.path, `${lines[0]}\n{"id":"half\n${lines.slice(1).join("\n")}\n`);
    await expect(loadSession(store.path)).rejects.toThrow("invalid session file: line 2 is not valid JSON");
    // An empty line in the middle is corruption for the same reason (only a trailing blank line is tolerated).
    await Bun.write(store.path, `${lines[0]}\n\n${lines.slice(1).join("\n")}\n`);
    await expect(loadSession(store.path)).rejects.toThrow("invalid session file: line 2 is empty");
    // The same broken line at the END still loads: that is the tolerance the two cases above must not widen.
    await Bun.write(store.path, `${lines.join("\n")}\n{"id":"half\n`);
    expect((await loadSession(store.path)).entries()).toHaveLength(3);
  });

  test("capture/restore in a real repo: modifies, deletes, creates, ignores, and leaves .git/index untouched", async () => {
    gitOk(["init", "-q"]);
    gitOk(["config", "core.autocrlf", "false"]);
    writeFileSync(join(cwd, "tracked.txt"), "one\n");
    writeFileSync(join(cwd, "gone.txt"), "two\n");
    writeFileSync(join(cwd, "ignored.txt"), "ignored-original\n");
    writeFileSync(join(cwd, ".gitignore"), "ignored.txt\n");
    gitOk(["add", "-A"]);
    gitOk(["commit", "-q", "-m", "init"]);

    const snap = await captureGitSnapshot(cwd);
    expect(snap).toBeDefined();
    expect(snap!.head).toMatch(/^[0-9a-f]{40}$/);
    expect(snap!.branch).toBe("main");
    const realIndex = await Bun.file(join(cwd, ".git", "index")).bytes();

    writeFileSync(join(cwd, "tracked.txt"), "changed\n");
    rmSync(join(cwd, "gone.txt"));
    writeFileSync(join(cwd, "created.txt"), "new\n");
    writeFileSync(join(cwd, "ignored.txt"), "ignored-changed\n");

    const res = await restoreGitSnapshot(cwd, snap!);
    expect(res.ok).toBe(true);
    expect(res.restored).toBeGreaterThanOrEqual(2);
    expect(res.removed).toBe(1);
    expect(await Bun.file(join(cwd, "tracked.txt")).text()).toBe("one\n");
    expect(await Bun.file(join(cwd, "gone.txt")).text()).toBe("two\n");
    expect(await Bun.file(join(cwd, "created.txt")).exists()).toBe(false);
    expect(await Bun.file(join(cwd, "ignored.txt")).text()).toBe("ignored-changed\n");
    expect(new Uint8Array(await Bun.file(join(cwd, ".git", "index")).bytes())).toEqual(new Uint8Array(realIndex));
  }, 20_000);

  test("restore refuses when HEAD moved since the snapshot", async () => {
    gitOk(["init", "-q"]);
    gitOk(["config", "core.autocrlf", "false"]);
    writeFileSync(join(cwd, "a.txt"), "a\n");
    gitOk(["add", "-A"]);
    gitOk(["commit", "-q", "-m", "one"]);
    const snap = (await captureGitSnapshot(cwd))!;
    writeFileSync(join(cwd, "a.txt"), "external\n");
    gitOk(["add", "-A"]);
    gitOk(["commit", "-q", "-m", "two"]);
    const res = await restoreGitSnapshot(cwd, snap);
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("HEAD changed");
    expect(await Bun.file(join(cwd, "a.txt")).text()).toBe("external\n");
  }, 20_000);
});

describe("L4 real-world edges", () => {
  test('unborn HEAD is captured with head "" and restored', async () => {
    gitOk(["init", "-q"]);
    gitOk(["config", "core.autocrlf", "false"]);
    writeFileSync(join(cwd, "a.txt"), "before\n");
    const snap = await captureGitSnapshot(cwd);
    expect(snap).toBeDefined();
    expect(snap!.head).toBe("");
    expect(snap!.tree).toMatch(/^[0-9a-f]{40}$/);
    writeFileSync(join(cwd, "a.txt"), "after\n");
    writeFileSync(join(cwd, "b.txt"), "extra\n");
    const res = await restoreGitSnapshot(cwd, snap!);
    expect(res.ok).toBe(true);
    expect(await Bun.file(join(cwd, "a.txt")).text()).toBe("before\n");
    expect(await Bun.file(join(cwd, "b.txt")).exists()).toBe(false);
  }, 20_000);

  test("a non-git directory: capture returns undefined and restore says why", async () => {
    const plain = join(root, "plain");
    mkdirSync(plain);
    expect(await captureGitSnapshot(plain)).toBeUndefined();
    const res = await restoreGitSnapshot(plain, { head: "", tree: "0".repeat(40) });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("not a git repository");
  });

  test("concurrent appends stay valid JSONL and form one chain", async () => {
    const store = await createSession({ cwd, model: "m", home });
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.appendMessage(user(`m${i}`))));
    const loaded = await loadSession(store.path);
    expect(loaded.entries()).toHaveLength(21);
    expect(loaded.activeLineage()).toHaveLength(21);
    // Replayed history merges adjacent user turns (strict templates): one user message carrying every text.
    const ctx = buildSessionContext(loaded.entries());
    expect(ctx.messages).toHaveLength(1);
    expect(ctx.messages[0]!.content).toContain("m0");
    expect(ctx.messages[0]!.content).toContain("m19");
  });

  test("compaction summary merges into the next user message (never two user turns)", async () => {
    const store = await createSession({ cwd, model: "m", home });
    await store.appendMessage(user("old"));
    await store.appendMessage(assistant("old answer"));
    await store.appendCompaction({ summary: "S", firstKeptEntryId: null, tokensBefore: 100, tokensAfter: 20 });
    await store.appendMessage(user("new"));
    const ctx = buildSessionContext(store.entries());
    expect(ctx.messages).toHaveLength(1);
    expect(ctx.messages[0]!.role).toBe("user");
    expect(ctx.messages[0]!.content).toContain("[Context summary from earlier turns]");
    expect(ctx.messages[0]!.content).toContain("S");
    expect(ctx.messages[0]!.content).toContain("new");
    expect(ctx.latestSummary).toBe("S");
  });

  test("buildSessionContext terminates on a corrupt parent cycle", () => {
    const ts = new Date().toISOString();
    const entries: SessionEntry[] = [
      { id: "h", parentId: null, ts, type: "session", version: 1, cwd, model: "m" },
      { id: "a", parentId: "b", ts, type: "message", message: user("a") },
      { id: "b", parentId: "a", ts, type: "message", message: assistant("b") },
    ];
    const ctx = buildSessionContext(entries, "a");
    expect(ctx.messages).toHaveLength(2);
  });
});
