import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseSmokeArgs, runCliSmoke } from "../scripts/ci-smoke.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SMOKE_SCRIPT = join(REPO_ROOT, "scripts", "ci-smoke.ts");

describe("L1 contract basics", () => {
  test("runCliSmoke passes all three checks against the real mte entrypoint", async () => {
    const res = await runCliSmoke();
    expect(res.ok, JSON.stringify(res.checks)).toBe(true);
    expect(res.checks.map((c) => c.name)).toEqual(["cli-help", "providers-presets", "print-mode-and-env-isolation"]);
    expect(res.checks.every((c) => c.ok)).toBe(true);
  });
});

describe("L2 format and framing", () => {
  test("CLI prints pass lines for each check and exits 0", () => {
    const proc = Bun.spawnSync([process.execPath, "--no-env-file", SMOKE_SCRIPT], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new TextDecoder().decode(proc.stdout);
    const stderr = new TextDecoder().decode(proc.stderr);
    expect(proc.exitCode, `stderr=${stderr}`).toBe(0);
    expect(stdout).toContain("smoke: pass [cli-help]");
    expect(stdout).toContain("smoke: pass [providers-presets]");
    expect(stdout).toContain("smoke: pass [print-mode-and-env-isolation]");
  });
});

describe("L3 errors and recovery", () => {
  test("parseSmokeArgs rejects invalid arguments and CLI exits 2", () => {
    expect(parseSmokeArgs(["--unknown"]).ok).toBe(false);
    expect(parseSmokeArgs(["--entry"]).ok).toBe(false);

    const proc = Bun.spawnSync([process.execPath, "--no-env-file", SMOKE_SCRIPT, "--unknown"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(2);
    expect(new TextDecoder().decode(proc.stderr)).toContain("smoke: invalid arguments");
  });

  test("fails cleanly when entrypoint is missing or exits non-zero", async () => {
    const missing = await runCliSmoke({ entry: join(tmpdir(), `missing-entry-${Date.now()}.ts`) });
    expect(missing.ok).toBe(false);
    expect(missing.checks[0]?.detail).toContain("entrypoint not found");

    const dir = mkdtempSync(join(tmpdir(), "mte-bad-entry-"));
    try {
      const badEntry = join(dir, "bad.ts");
      writeFileSync(badEntry, 'console.error("boom"); process.exit(7);\n', "utf8");
      const res = await runCliSmoke({ entry: badEntry, timeoutMs: 10_000 });
      expect(res.ok).toBe(false);
      expect(res.checks.every((c) => !c.ok)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("L4 real-world edges", () => {
  test("isolated run succeeds even when parent environment defines conflicting provider variables", async () => {
    const proc = Bun.spawnSync([process.execPath, "--no-env-file", SMOKE_SCRIPT], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        OPENAI_API_KEY: "parent-env-secret-should-be-stripped",
        OPENAI_BASE_URL: "http://127.0.0.1:1/bad",
        MODEL: "parent-bad-model",
      },
    });
    const stdout = new TextDecoder().decode(proc.stdout);
    const stderr = new TextDecoder().decode(proc.stderr);
    expect(proc.exitCode, `stderr=${stderr}`).toBe(0);
    expect(stdout).not.toContain("parent-env-secret-should-be-stripped");
    expect(stderr).not.toContain("parent-env-secret-should-be-stripped");
  }, 20_000);
});
