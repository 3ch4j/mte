// Focused CLI fixtures for the first release (issue #74): version flags, help, and unchanged routing.
// Strictly offline: temp HOME/cwd, a local fake router, no real configuration and no provider calls.
// Levels (docs/review-workflow.md "Test and evidence standard"): L1 contract → L2 format → L3 errors → L4 real-world edges.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatUsage, packageVersion, parseCliFlags, USAGE } from "../src/print.ts";

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const PKG = join(import.meta.dir, "..", "package.json");
const pkg = await Bun.file(PKG).json();
const VERSION: string = pkg.version;

let root = "";
let home = "";
let cwd = "";
let cfgDir = "";
const servers: { stop(force?: boolean): void }[] = [];
const procs: { kill(): void }[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mte-release-")));
  home = join(root, "home");
  cwd = join(root, "work");
  cfgDir = join(root, "cfg");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
});

afterEach(() => {
  for (const p of procs.splice(0)) {
    try {
      p.kill();
    } catch {}
  }
  for (const s of servers.splice(0)) {
    try {
      s.stop(true);
    } catch {}
  }
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const baseEnv = (extra: Record<string, string> = {}) => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("OPENAI_") && !k.startsWith("TAVILY_")) env[k] = v;
  }
  return { ...env, HOME: home, USERPROFILE: home, NO_COLOR: "1", ...extra };
};

async function runMte(args: string[], opts: { env?: Record<string, string>; cwd?: string; stdin?: string } = {}) {
  const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, ...args], {
    cwd: opts.cwd ?? cwd,
    env: baseEnv(opts.env),
    stdin: opts.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);
  if (opts.stdin !== undefined && proc.stdin) {
    proc.stdin.write(opts.stdin);
    await proc.stdin.end();
  }
  const timer = setTimeout(() => proc.kill("SIGKILL"), 15_000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

function fakeRouter(text: string) {
  const reqs: any[] = [];
  const enc = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "m-1" }] });
      reqs.push(await req.json().catch(() => ({})));
      const stream = new ReadableStream({
        start(c) {
          const send = (obj: unknown) => c.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
          send({ id: "c1", choices: [{ delta: { content: text } }] });
          send({ id: "c1", choices: [{ delta: {}, finish_reason: "stop" }] });
          send({ id: "c1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } });
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/v1`, reqs };
}

const writeEnv = (url: string) => {
  const file = join(cfgDir, ".env");
  writeFileSync(file, `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=m-1\n`, { mode: 0o600 });
  return file;
};

const RUNTIME_CACHE_NAMES = [".bun", ".cache", "Library", "AppData"];

const isRuntimeCacheEntry = (p: string) =>
  RUNTIME_CACHE_NAMES.some((name) => p === name || p.startsWith(`${name}/`) || p.startsWith(`${name}\\`));

const homeEntries = () => (existsSync(home) ? readdirSync(home, { recursive: true }).map(String).sort() : []);

const homeSideEffects = (baseline: Set<string>) =>
  homeEntries().filter((p) => !baseline.has(p) && !isRuntimeCacheEntry(p));

async function primeRuntimeHome() {
  const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", ""], {
    cwd,
    env: baseEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);
  const timer = setTimeout(() => proc.kill("SIGKILL"), 15_000);
  try {
    await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  } finally {
    clearTimeout(timer);
  }
  return new Set(homeEntries());
}

describe("L1 version contract", () => {
  test("package.json is the version source and is bumped to 0.1.0", async () => {
    expect(VERSION).toBe("0.1.0");
    expect(pkg.private).toBe(true);
    expect(pkg.bin?.mte).toMatch(/^(\.\/)?src\/index\.ts$/);
    expect(pkg.module).toBe("src/index.ts");
    expect(await packageVersion()).toBe(VERSION);
  });

  test("mte --version and mte -v print exactly the package version plus a newline", async () => {
    for (const flag of ["--version", "-v"]) {
      const res = await runMte([flag]);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe(`${VERSION}\n`);
      expect(res.stderr).toBe("");
      expect(res.stdout).not.toMatch(/\x1b\[/);
    }
  });

  test("parseCliFlags recognises both version aliases without touching other flags", () => {
    expect(parseCliFlags(["--version"]).version).toBe(true);
    expect(parseCliFlags(["-v"]).version).toBe(true);
    expect(parseCliFlags(["-v"]).help).toBeUndefined();
    expect(parseCliFlags(["-v", "--config", "/no/such/.env"]).version).toBe(true);
    expect(parseCliFlags(["-p", "-v", "hi"])).toMatchObject({ version: true, positionals: ["hi"] });
    expect(parseCliFlags(["-h"])).toMatchObject({ help: true });
  });

  test("a version flag run leaves no config, session, or HOME side effects", async () => {
    const baseline = await primeRuntimeHome();
    const res = await runMte(["--version"]);
    expect(res.code).toBe(0);
    expect(homeSideEffects(baseline)).toEqual([]);
    expect(existsSync(join(home, ".mte"))).toBe(false);
    expect(existsSync(join(home, ".env"))).toBe(false);
    expect(existsSync(join(cfgDir, ".env"))).toBe(false);
  });
});

describe("L2 help format", () => {
  test("mte --help and mte -h show the version and document both aliases", async () => {
    for (const flag of ["--help", "-h"]) {
      const res = await runMte([flag]);
      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      const lines = res.stdout.split("\n");
      expect(lines[0]).toBe(`mte ${VERSION}`);
      expect(res.stdout).toContain("-v, --version");
      expect(res.stdout).toContain("-h, --help");
      expect(res.stdout).toContain("--print");
      expect(res.stdout).toContain("providers");
      expect(res.stdout.endsWith("\n")).toBe(true);
    }
  });

  test("formatUsage and USAGE carry the version first and stay byte-stable", async () => {
    expect(USAGE.split("\n")[0]).toBe(`mte ${VERSION}`);
    expect(USAGE).toBe(formatUsage(VERSION));
    expect(formatUsage("9.9.9").split("\n")[0]).toBe("mte 9.9.9");
    const res = await runMte(["--help"]);
    expect(res.stdout).toBe(`${USAGE}\n`);
  });

  test("providers help is unchanged and never shows the root usage", async () => {
    const res = await runMte(["providers", "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("usage: mte providers");
    expect(res.stdout).not.toContain("mte --version");
  });
});

describe("L3 version works without configuration", () => {
  test("--version succeeds with a missing --config path and does not create it", async () => {
    const missing = join(cfgDir, "absent", ".env");
    for (const flag of ["--version", "-v"]) {
      const res = await runMte([flag, "--config", missing]);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe(`${VERSION}\n`);
      expect(res.stderr).toBe("");
      expect(existsSync(missing)).toBe(false);
    }
  });

  test("--version succeeds when the config file is invalid", async () => {
    const bad = join(cfgDir, ".env");
    writeFileSync(bad, "OPENAI_BASE_URL=not-a-url\nAPI_PROTOCOL=bogus\n", { mode: 0o600 });
    const res = await runMte(["--version", "--config", bad]);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(`${VERSION}\n`);
    expect(res.stderr).toBe("");
    expect(readFileSync(bad, "utf8")).toBe("OPENAI_BASE_URL=not-a-url\nAPI_PROTOCOL=bogus\n");
  });

  test("--version never starts onboarding on an empty HOME with no config", async () => {
    const baseline = await primeRuntimeHome();
    const res = await runMte(["--version"], { stdin: "" });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(`${VERSION}\n`);
    expect(res.stderr).toBe("");
    expect(homeSideEffects(baseline)).toEqual([]);
    expect(existsSync(join(home, ".mte"))).toBe(false);
    expect(existsSync(join(home, ".env"))).toBe(false);
  });
});

describe("L4 normal CLI routing is unchanged", () => {
  test("print mode still streams through the configured router", async () => {
    const r = fakeRouter("hello release");
    const cfg = writeEnv(r.url);
    const res = await runMte(["--config", cfg, "-p", "say hi"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("hello release\n");
    expect(res.stderr).toBe("");
    expect(r.reqs.length).toBe(1);
  });

  test("-p --help prints the root help and never contacts the router", async () => {
    const r = fakeRouter("never");
    const cfg = writeEnv(r.url);
    const res = await runMte(["--config", cfg, "-p", "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`mte ${VERSION}`);
    expect(res.stdout).toContain("-v, --version");
    expect(r.reqs.length).toBe(0);
  });

  test("existing usage errors keep exit code 2 and naming", async () => {
    const bogus = await runMte(["--bogus"]);
    expect(bogus.code).toBe(2);
    expect(bogus.stderr).toContain("--bogus");

    const printOnly = await runMte(["--json"]);
    expect(printOnly.code).toBe(2);
    expect(printOnly.stderr).toContain("--print");

    const noPrompt = await runMte(["-p", "--config", join(cfgDir, ".env")]);
    expect(noPrompt.code).toBe(2);
    expect(noPrompt.stderr).toContain("--print requires a prompt");
  });
});
