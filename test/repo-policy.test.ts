import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parsePolicyArgs, runRepoPolicyChecks } from "../scripts/check-repo-policy.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const POLICY_SCRIPT = join(REPO_ROOT, "scripts", "check-repo-policy.ts");

function makeRepoFixture(overrides: {
  packageJson?: Record<string, unknown> | string;
  gitignore?: string | null;
  manifest?: unknown | string | null;
  extraFiles?: Record<string, string>;
}): string {
  const root = mkdtempSync(join(tmpdir(), "xlr-policy-test-"));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });

  const pkg =
    overrides.packageJson ??
    ({
      name: "fixture",
      private: true,
      devDependencies: { "@types/bun": "latest" },
    } as Record<string, unknown>);
  writeFileSync(join(root, "package.json"), typeof pkg === "string" ? pkg : JSON.stringify(pkg, null, 2), "utf8");

  if (overrides.gitignore !== null) {
    writeFileSync(join(root, ".gitignore"), overrides.gitignore ?? "node_modules\n.env\n", "utf8");
  }

  writeFileSync(
    join(root, "test", "sample.test.ts"),
    'describe("L1 sample", () => { test("ok", () => {}); });\n',
    "utf8",
  );

  if (overrides.manifest !== null) {
    const manifest = overrides.manifest ?? [
      {
        file: "test/sample.test.ts",
        title: "L1 sample > ok",
        os: ["linux", "darwin", "win32"],
      },
    ];
    writeFileSync(
      join(root, "test", "platform-manifest.json"),
      typeof manifest === "string" ? manifest : JSON.stringify(manifest, null, 2),
      "utf8",
    );
  }

  for (const [rel, content] of Object.entries(overrides.extraFiles ?? {})) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }

  return root;
}

describe("L1 contract basics", () => {
  test("skips target, .venv, and __pycache__ build directories when walking repository files", () => {
    const root = makeRepoFixture({
      extraFiles: {
        "rust/target/debug/.env": "OPENAI_API_KEY=sk-secret-never-scanned\n",
        "rust/target/debug/generated.pem": "PRIVATE KEY\n",
        ".venv/lib/python3.12/site-packages/pkg/secret.pem": "PRIVATE KEY\n",
        "scripts/__pycache__/cached.ts": `${"<".repeat(7)} HEAD\n`,
        "rust/src/main.rs": "fn main() {}\n",
      },
    });
    try {
      const res = runRepoPolicyChecks({ root, useGit: false });
      expect(res.ok).toBe(true);
      expect(res.violations).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("valid minimal repository passes all policy checks", () => {
    const root = makeRepoFixture({});
    try {
      const res = runRepoPolicyChecks({ root, useGit: false });
      expect(res.ok).toBe(true);
      expect(res.violations).toEqual([]);
      expect(res.checks).toBe(5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects runtime dependencies and disallowed provider SDKs", () => {
    const root = makeRepoFixture({
      packageJson: {
        name: "fixture",
        dependencies: { chalk: "^5.0.0" },
        optionalDependencies: { fsevents: "^2.0.0" },
        devDependencies: { openai: "^4.0.0", "@ai-sdk/openai": "^1.0.0" },
      },
    });
    try {
      const res = runRepoPolicyChecks({ root, useGit: false });
      expect(res.ok).toBe(false);
      const rules = res.violations.map((v) => v.rule);
      expect(rules).toContain("zero-runtime-deps");
      expect(rules).toContain("no-provider-sdk");
      expect(res.violations.filter((v) => v.rule === "zero-runtime-deps")).toHaveLength(2);
      expect(res.violations.filter((v) => v.rule === "no-provider-sdk")).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("detects focused .only() calls, conflict markers, and tracked secret files", () => {
    const focusedCall = `${["test", "only"].join(".")}("focused", () => {});\n`;
    const conflict = [
      "const a = 1;",
      `${"<".repeat(7)} HEAD`,
      "const b = 2;",
      "=".repeat(7),
      "const b = 3;",
      `${">".repeat(7)} main`,
    ].join("\n");
    const root = makeRepoFixture({
      extraFiles: {
        ".env": "OPENAI_API_KEY=super-secret-value\n",
        "certs/dev.pem": "PRIVATE KEY\n",
        "test/focused.test.ts": focusedCall,
        "src/broken.ts": conflict,
      },
    });
    try {
      const res = runRepoPolicyChecks({ root, useGit: false });
      expect(res.ok).toBe(false);
      const rules = new Set(res.violations.map((v) => v.rule));
      expect(rules.has("no-tracked-secrets")).toBe(true);
      expect(rules.has("no-focused-tests")).toBe(true);
      expect(rules.has("no-conflict-markers")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("validates test/platform-manifest.json schema, OS list, duplicates, and file existence", () => {
    const root = makeRepoFixture({
      manifest: [
        { file: "test/missing.test.ts", title: "L1 missing > one", os: ["linux"] },
        { file: "test/sample.test.ts", title: "unleveled title", os: ["linux", "linux"] },
        { file: "test/sample.test.ts", title: "L1 sample > dup", os: [] },
        { file: "test/sample.test.ts", title: "L1 sample > dup", os: ["solaris"] },
      ],
    });
    try {
      const res = runRepoPolicyChecks({ root, useGit: false });
      expect(res.ok).toBe(false);
      const msgs = res.violations.map((v) => v.message).join("\n");
      expect(msgs).toContain("does not exist");
      expect(msgs).toContain("must start with L1..L4");
      expect(msgs).toContain("duplicate OS value");
      expect(msgs).toContain("at least one OS");
      expect(msgs).toContain("invalid OS value");
      expect(msgs).toContain("duplicate entry");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("L2 format and framing", () => {
  test("handles CRLF files, ignores .env.example, and never prints secret contents", () => {
    const root = makeRepoFixture({
      gitignore: "node_modules\r\n.env\r\n",
      extraFiles: {
        ".env.example": "OPENAI_API_KEY=\r\n",
        ".env": "OPENAI_API_KEY=sk-live-secret-never-echo\r\n",
      },
    });
    try {
      const res = runRepoPolicyChecks({ root, useGit: false });
      expect(res.ok).toBe(false);
      const secretViolations = res.violations.filter((v) => v.rule === "no-tracked-secrets");
      expect(secretViolations).toHaveLength(1);
      expect(secretViolations[0]?.file).toBe(".env");
      expect(JSON.stringify(res.violations)).not.toContain("sk-live-secret-never-echo");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("L3 errors and recovery", () => {
  test("parsePolicyArgs rejects unknown flags and missing --root values with exit 2 in CLI", () => {
    expect(parsePolicyArgs(["--bogus"]).ok).toBe(false);
    expect(parsePolicyArgs(["--root"]).ok).toBe(false);

    const proc = Bun.spawnSync([process.execPath, "--no-env-file", POLICY_SCRIPT, "--bogus"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(2);
    expect(new TextDecoder().decode(proc.stderr)).toContain("policy: invalid arguments");
  });

  test("reports missing .gitignore and corrupt JSON files cleanly without throwing", () => {
    const root = makeRepoFixture({
      packageJson: "{bad json",
      gitignore: null,
      manifest: "{not-an-array",
    });
    try {
      const res = runRepoPolicyChecks({ root, useGit: false });
      expect(res.ok).toBe(false);
      const rules = new Set(res.violations.map((v) => v.rule));
      expect(rules.has("package-json")).toBe(true);
      expect(rules.has("gitignore-env")).toBe(true);
      expect(rules.has("platform-manifest")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("L4 real-world edges", () => {
  test("real xlr repository passes scripts/check-repo-policy.ts via CLI", () => {
    const proc = Bun.spawnSync([process.execPath, "--no-env-file", POLICY_SCRIPT, "--root", REPO_ROOT], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new TextDecoder().decode(proc.stdout);
    const stderr = new TextDecoder().decode(proc.stderr);
    expect(proc.exitCode, `stderr=${stderr}`).toBe(0);
    expect(stdout).toContain("policy: ok");
  });
});
