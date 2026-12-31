// Black-box tests for scripts/check-platform-coverage.ts (issue #76).
// Runs the real CLI against temporary manifests and JUnit/metadata fixtures.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "check-platform-coverage.ts");
const OSES = ["linux", "darwin", "win32"] as const;
const LEVELS = ["L1", "L2", "L3", "L4"] as const;
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

const TITLE_A = "L1 contract basics > alpha & <beta> \"quoted\" 'single' ✓";
const TITLE_B = "L1 contract basics > nested > unicode ✓";
const TITLE_L2 = "L2 format > fixture parse";
const TITLE_L3 = "L3 errors > native linux fixture";

type ManifestEntry = { file: string; title: string; os: string[]; reason?: string };
type ReportCase = {
  file: string;
  title: string;
  result?: "passed" | "failed" | "skipped";
  time?: number;
  failureText?: string;
  statusAttr?: string;
};
type MetaOverride = { os?: string; level?: string; sha?: string };
type FixtureOptions = {
  manifest?: ManifestEntry[];
  cases?: Record<string, ReportCase[]>;
  rawXml?: Record<string, string>;
  omitXml?: string[];
  omitJson?: string[];
  meta?: Record<string, MetaOverride>;
  crlf?: boolean;
  windowsPaths?: boolean;
  numericEntities?: boolean;
  commitProperty?: string;
  commitPropertyName?: string;
  rootAttr?: string;
  suiteAttr?: string;
};
type Fixture = { root: string; manifest: string; reports: string };

const STANDARD_MANIFEST: ManifestEntry[] = [
  { file: "test/a.test.ts", title: TITLE_A, os: [...OSES] },
  { file: "test/b.test.ts", title: TITLE_A, os: [...OSES] },
  { file: "test/a.test.ts", title: TITLE_B, os: [...OSES] },
  { file: "test/a.test.ts", title: TITLE_L2, os: [...OSES] },
  { file: "test/a.test.ts", title: TITLE_L3, os: ["linux"], reason: "fixture native linux only" },
];

function standardCases(): Record<string, ReportCase[]> {
  const out: Record<string, ReportCase[]> = {};
  for (const os of OSES) {
    out[`${os}-L1`] = [
      { file: "test/a.test.ts", title: TITLE_A, time: 0.1 },
      { file: "test/b.test.ts", title: TITLE_A, time: 0.2 },
      { file: "test/a.test.ts", title: TITLE_B, time: 0.3 },
    ];
    out[`${os}-L2`] = [{ file: "test/a.test.ts", title: TITLE_L2, time: 0.4 }];
    out[`${os}-L3`] = os === "linux" ? [{ file: "test/a.test.ts", title: TITLE_L3, time: 0.5 }] : [];
    out[`${os}-L4`] = [];
  }
  return out;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {}
  }
});
function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "xlr-cov-"));
  roots.push(root);
  return root;
}

function escAttr(value: string, numericEntities = false): string {
  let out = value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
  if (numericEntities) out = out.replaceAll("✓", "&#x2713;");
  return out;
}

function simpleReportXml(cases: ReportCase[], opts: FixtureOptions): string {
  const rootAttr = opts.rootAttr ?? "";
  const suiteAttr = opts.suiteAttr ?? "";
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', `<testsuites name="bun test"${rootAttr}>`];
  if (cases.length === 0) {
    lines.push(`  <testsuite name="test/empty.test.ts" file="test/empty.test.ts" tests="0"${suiteAttr} />`);
  } else {
    const groups = new Map<string, ReportCase[]>();
    for (const item of cases) {
      const group = groups.get(item.file) ?? [];
      group.push(item);
      groups.set(item.file, group);
    }
    for (const [file, items] of groups) {
      const shown = opts.windowsPaths ? file.replaceAll("/", "\\") : file;
      lines.push(`  <testsuite name="${escAttr(shown)}" file="${escAttr(shown)}" tests="${items.length}"${suiteAttr}>`);
      if (opts.commitProperty !== undefined) {
        const propName = escAttr(opts.commitPropertyName ?? "commit");
        lines.push(
          `    <properties><property name="${propName}" value="${escAttr(opts.commitProperty)}" /></properties>`,
        );
      }
      for (const item of items) {
        const name = escAttr(item.title, Boolean(opts.numericEntities));
        const result = item.result ?? "passed";
        const status = item.statusAttr === undefined ? "" : ` status="${escAttr(item.statusAttr)}"`;
        if (result === "skipped") {
          lines.push(`    <testcase name="${name}" classname="L1"${status} time="0"><skipped /></testcase>`);
        } else if (result === "failed") {
          lines.push(
            `    <testcase name="${name}" classname="L1"${status} time="0"><failure message="boom">${escAttr(item.failureText ?? "boom")}</failure></testcase>`,
          );
        } else {
          lines.push(`    <testcase name="${name}" classname="L1"${status} time="${item.time ?? 0.01}" />`);
        }
      }
      lines.push("  </testsuite>");
    }
  }
  lines.push("</testsuites>");
  const eol = opts.crlf ? "\r\n" : "\n";
  return lines.join(eol) + eol;
}

function makeFixture(opts: FixtureOptions = {}): Fixture {
  const root = newRoot();
  const reports = join(root, "reports");
  mkdirSync(reports, { recursive: true });
  const manifest = join(root, "manifest.json");
  writeFileSync(manifest, JSON.stringify(opts.manifest ?? STANDARD_MANIFEST, null, 2));
  const cases = opts.cases ?? standardCases();
  for (const os of OSES) {
    for (const level of LEVELS) {
      const key = `${os}-${level}`;
      if (!opts.omitXml?.includes(key)) {
        const xml = opts.rawXml?.[key] ?? simpleReportXml(cases[key] ?? [], opts);
        writeFileSync(join(reports, `${key}.xml`), xml);
      }
      if (!opts.omitJson?.includes(key)) {
        const meta = { os, level, sha: SHA, ...(opts.meta?.[key] ?? {}) };
        writeFileSync(join(reports, `${key}.json`), JSON.stringify(meta));
      }
    }
  }
  return { root, manifest, reports };
}

function runCli(args: string[]): { code: number; stdout: string; stderr: string; output: string } {
  const p = Bun.spawnSync([process.execPath, "--no-env-file", SCRIPT, ...args], { stdout: "pipe", stderr: "pipe" });
  const stdout = new TextDecoder().decode(p.stdout);
  const stderr = new TextDecoder().decode(p.stderr);
  return { code: p.exitCode ?? 1, stdout, stderr, output: stdout + stderr };
}

function check(fixture: Fixture, opts: { sha?: string } = {}) {
  return runCli(["--manifest", fixture.manifest, "--sha", opts.sha ?? SHA, "--reports", fixture.reports]);
}

function expectFailure(
  fixture: Fixture,
  reason: string,
  context: string,
  extra?: (result: ReturnType<typeof check>) => void,
) {
  const result = check(fixture);
  expect(result.code).toBe(1);
  expect(result.output).toContain(`coverage: ${reason} [${context}]`);
  if (extra) extra(result);
  return result;
}

describe("L1 coverage checker contract", () => {
  test("valid 12-report fixture exits 0 and prints counts, durations and native allocations", () => {
    const fixture = makeFixture();
    const result = check(fixture);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("coverage summary:");
    expect(result.stdout).toContain("linux/L1: passed=3 failed=0 skipped=0 cases=3");
    expect(result.stdout).toContain("darwin/L3: passed=0 failed=0 skipped=0 cases=0");
    expect(result.stdout).toContain("duration=");
    expect(result.stdout).toContain("native allocations:");
    expect(result.stdout).toContain("native linux fixture");
    expect(result.stdout).toContain("[required: linux]");
  });
});

describe("L2 coverage checker fixture formats", () => {
  test("simple JUnit fixture handles Windows separators, CRLF, Unicode/XML entities, duplicate titles across files and empty expected suites", () => {
    const fixture = makeFixture({ crlf: true, windowsPaths: true, numericEntities: true });
    const result = check(fixture);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("win32/L1: passed=3 failed=0 skipped=0 cases=3");
    expect(result.stdout).toContain("linux/L4: passed=0 failed=0 skipped=0 cases=0");
    expect(result.stdout).toContain("win32/L3: passed=0 failed=0 skipped=0 cases=0");
  });

  test("nested Bun JUnit suites resolve full test titles", () => {
    const nestedManifest: ManifestEntry[] = [
      { file: "test/probe.test.ts", title: 'L1 outer > inner > case one & <x> "q" ✓', os: [...OSES] },
      { file: "test/probe.test.ts", title: "L1 outer > unicode ✓", os: [...OSES] },
      { file: "test/probe.test.ts", title: "L2 same name > case one", os: [...OSES] },
    ];
    const nestedL1 = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test" tests="2">',
      '  <testsuite name="test/probe.test.ts" file="test/probe.test.ts" tests="2">',
      '    <testsuite name="L1 outer" file="test/probe.test.ts" tests="2">',
      '      <testsuite name="inner" file="test/probe.test.ts" tests="1">',
      '        <testcase name="case one &amp; &lt;x&gt; &quot;q&quot; ✓" classname="inner &gt; L1 outer" time="0.001" file="test/probe.test.ts" />',
      "      </testsuite>",
      '      <testcase name="unicode ✓" classname="L1 outer" time="0.002" file="test/probe.test.ts" />',
      "    </testsuite>",
      "  </testsuite>",
      "</testsuites>",
      "",
    ].join("\n");
    const nestedL2 = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test" tests="1">',
      '  <testsuite name="test/probe.test.ts" file="test/probe.test.ts" tests="1">',
      '    <testsuite name="L2 same name" file="test/probe.test.ts" tests="1">',
      '      <testcase name="case one" classname="L2 same name" time="0.003" file="test/probe.test.ts" />',
      "    </testsuite>",
      "  </testsuite>",
      "</testsuites>",
      "",
    ].join("\n");
    const rawXml: Record<string, string> = {};
    for (const os of OSES) {
      rawXml[`${os}-L1`] = nestedL1;
      rawXml[`${os}-L2`] = nestedL2;
    }
    const fixture = makeFixture({ manifest: nestedManifest, cases: {}, rawXml });
    const result = check(fixture);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("linux/L1: passed=2 failed=0 skipped=0 cases=2");
    expect(result.stdout).toContain("win32/L2: passed=1 failed=0 skipped=0 cases=1");
  });
});

describe("L3 coverage checker errors", () => {
  test("missing test fails with its identity", () => {
    const cases = standardCases();
    cases["linux-L1"] = cases["linux-L1"]!.slice(1);
    const fixture = makeFixture({ cases });
    expectFailure(fixture, "missing test", "linux/L1", (result) => {
      expect(result.output).toContain("test/a.test.ts");
      expect(result.output).toContain("alpha");
    });
  });

  test("missing report fails with its OS/level file", () => {
    const fixture = makeFixture({ omitXml: ["win32-L4"] });
    expectFailure(fixture, "missing report", "win32/L4", (result) => {
      expect(result.output).toContain("win32-L4.xml");
    });
  });

  test("extra report and metadata files with uppercase extensions are not ignored", () => {
    const fixture = makeFixture();
    writeFileSync(join(fixture.reports, "extra.XML"), "<testsuites />");
    writeFileSync(join(fixture.reports, "extra.JSON"), '{"os":"linux","level":"L1","sha":"' + SHA + '"}');
    const result = check(fixture);
    expect(result.code).toBe(1);
    expect(result.output).toContain("unexpected report [all/all] extra.XML");
    expect(result.output).toContain("unexpected metadata [all/all] extra.JSON");

    const missingCanonical = makeFixture({ omitXml: ["linux-L1"] });
    writeFileSync(join(missingCanonical.reports, "linux-L1.XML"), "<testsuites />");
    const upper = check(missingCanonical);
    expect(upper.code).toBe(1);
    expect(upper.output).toContain("unexpected report [linux/L1] linux-L1.XML");
  });

  test("test assigned to zero platforms fails verification", () => {
    const manifest = [
      ...STANDARD_MANIFEST,
      { file: "test/z.test.ts", title: "L1 contract basics > zero platforms", os: [] },
    ];
    const fixture = makeFixture({ manifest });
    expectFailure(fixture, "test assigned to no platforms", "none/L1", (result) => {
      expect(result.output).toContain("test/z.test.ts");
    });
  });

  test("duplicate manifest identity fails verification", () => {
    const manifest = [...STANDARD_MANIFEST, STANDARD_MANIFEST[0]!];
    const fixture = makeFixture({ manifest });
    expectFailure(fixture, "duplicate test identity", "all/L1", (result) => {
      expect(result.output).toContain("test/a.test.ts");
    });
  });

  test("duplicate testcase in a report fails verification", () => {
    const cases = standardCases();
    cases["linux-L1"] = [...cases["linux-L1"]!, { ...cases["linux-L1"]![0]!, time: 0.9 }];
    const fixture = makeFixture({ cases });
    expectFailure(fixture, "duplicate test", "linux/L1", (result) => {
      expect(result.output).toContain("test/a.test.ts");
    });
  });

  test("wrong commit SHA in metadata fails verification", () => {
    const fixture = makeFixture({ meta: { "linux-L1": { sha: OTHER_SHA } } });
    expectFailure(fixture, "incorrect commit sha", "linux/L1", (result) => {
      expect(result.output).toContain("linux-L1.json");
    });
  });

  test("failed testcase fails verification without leaking failure payloads", () => {
    const cases = standardCases();
    cases["linux-L2"] = [
      { file: "test/a.test.ts", title: TITLE_L2, result: "failed", failureText: "secret-env-payload-123" },
    ];
    const fixture = makeFixture({ cases });
    expectFailure(fixture, "failed test", "linux/L2", (result) => {
      expect(result.output).toContain("test/a.test.ts");
      expect(result.output).not.toContain("secret-env-payload-123");
    });
  });

  test("skipped required testcase fails verification", () => {
    const cases = standardCases();
    cases["linux-L2"] = [{ file: "test/a.test.ts", title: TITLE_L2, result: "skipped" }];
    const fixture = makeFixture({ cases });
    expectFailure(fixture, "skipped test", "linux/L2", (result) => {
      expect(result.output).toContain("test/a.test.ts");
    });
  });

  test("failure or error children override skipped/disabled/pending statuses on-level and off-level", () => {
    const onLevel = standardCases();
    onLevel["linux-L2"] = [
      { file: "test/a.test.ts", title: TITLE_L2, result: "failed", statusAttr: "skipped", failureText: "boom" },
    ];
    const onLevelResult = check(makeFixture({ cases: onLevel }));
    expect(onLevelResult.code).toBe(1);
    expect(onLevelResult.output).toContain("coverage: failed test [linux/L2]");
    expect(onLevelResult.output).not.toContain("coverage: skipped test [linux/L2]");

    const offLevel = standardCases();
    offLevel["linux-L1"] = [
      ...offLevel["linux-L1"]!,
      { file: "test/a.test.ts", title: TITLE_L2, result: "failed", statusAttr: "disabled", failureText: "boom" },
    ];
    const offLevelResult = check(makeFixture({ cases: offLevel }));
    expect(offLevelResult.code).toBe(1);
    expect(offLevelResult.output).toContain("coverage: failed test [linux/L1]");
  });

  test("metadata with the wrong OS fails verification", () => {
    const fixture = makeFixture({ meta: { "linux-L1": { os: "darwin" } } });
    expectFailure(fixture, "incorrect os", "linux/L1", (result) => {
      expect(result.output).toContain("linux-L1.json");
    });
  });

  test("native-only testcase reported on another OS fails verification", () => {
    const cases = standardCases();
    cases["win32-L3"] = [{ file: "test/a.test.ts", title: TITLE_L3, time: 0.5 }];
    const fixture = makeFixture({ cases });
    expectFailure(fixture, "unexpected test on this os", "win32/L3", (result) => {
      expect(result.output).toContain("test/a.test.ts");
    });
  });

  test("malformed XML report fails verification", () => {
    const fixture = makeFixture({
      rawXml: { "linux-L3": '<testsuites><testsuite name="test/a.test.ts" file="test/a.test.ts">' },
    });
    expectFailure(fixture, "malformed report", "linux/L3", (result) => {
      expect(result.output).toContain("linux-L3.xml");
    });
  });

  test("malformed numeric character references are rejected", () => {
    for (const entity of ["&#111garbage;", "&#x6fzzz;", "&#0;", "&#1;"]) {
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<testsuites name="bun test">',
        '  <testsuite name="test/a.test.ts" file="test/a.test.ts">',
        `    <testcase name="L1 contract basics &gt; ${entity}" classname="L1" time="0.1" />`,
        "  </testsuite>",
        "</testsuites>",
        "",
      ].join("\n");
      const fixture = makeFixture({ rawXml: { "linux-L1": xml } });
      expectFailure(fixture, "malformed report", "linux/L1", (result) => {
        expect(result.output).toContain("linux-L1.xml");
      });
    }
  });

  test("missing metadata sidecar fails verification", () => {
    const fixture = makeFixture({ omitJson: ["darwin-L2"] });
    expectFailure(fixture, "missing metadata", "darwin/L2", (result) => {
      expect(result.output).toContain("darwin-L2.json");
    });
  });

  test("unlevelled testcase title fails verification", () => {
    const cases = standardCases();
    cases["linux-L4"] = [{ file: "test/a.test.ts", title: "missing level prefix" }];
    const fixture = makeFixture({ cases });
    expectFailure(fixture, "unlevelled test", "linux/L4", (result) => {
      expect(result.output).toContain("missing level prefix");
    });
  });

  test("testcase passing in the wrong level report fails verification", () => {
    const cases = standardCases();
    cases["linux-L1"] = [...cases["linux-L1"]!, { file: "test/a.test.ts", title: TITLE_L2, time: 0.2 }];
    const fixture = makeFixture({ cases });
    expectFailure(fixture, "incorrect level", "linux/L1", (result) => {
      expect(result.output).toContain(TITLE_L2);
    });
  });

  test("non-executed and unknown testcase statuses fail verification", () => {
    const notrunCases = standardCases();
    notrunCases["linux-L1"] = [{ file: "test/a.test.ts", title: TITLE_A, statusAttr: "notrun" }];
    const notrun = check(makeFixture({ cases: notrunCases }));
    expect(notrun.code).toBe(1);
    expect(notrun.output).toContain('coverage: invalid test status "notrun" [linux/L1]');
    expect(notrun.output).toContain("test/a.test.ts");

    const unknownCases = standardCases();
    unknownCases["linux-L2"] = [{ file: "test/a.test.ts", title: TITLE_L2, statusAttr: "mystery" }];
    const unknown = check(makeFixture({ cases: unknownCases }));
    expect(unknown.code).toBe(1);
    expect(unknown.output).toContain('coverage: invalid test status "mystery" [linux/L2]');

    const emptyCases = standardCases();
    emptyCases["linux-L2"] = [{ file: "test/a.test.ts", title: TITLE_L2, statusAttr: "" }];
    const empty = check(makeFixture({ cases: emptyCases }));
    expect(empty.code).toBe(1);
    expect(empty.output).toContain("coverage: invalid test status");

    const passedCases = standardCases();
    passedCases["linux-L2"] = [{ file: "test/a.test.ts", title: TITLE_L2, statusAttr: "passed" }];
    const passed = check(makeFixture({ cases: passedCases }));
    expect(passed.code).toBe(0);
  });

  test("XML attributes without separating whitespace are rejected as malformed", () => {
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test">',
      '  <testsuite name="test/a.test.ts" file="test/a.test.ts">',
      `    <testcase name="${escAttr(TITLE_A)}"classname="L1" time="0.1" />`,
      "  </testsuite>",
      "</testsuites>",
      "",
    ].join("\n");
    const fixture = makeFixture({ rawXml: { "linux-L1": xml } });
    expectFailure(fixture, "malformed report", "linux/L1", (result) => {
      expect(result.output).toContain("linux-L1.xml");
    });

    const nbspXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test">',
      `  <testsuite name="test/a.test.ts"\u00A0file="test/a.test.ts">`,
      `    <testcase name="${escAttr(TITLE_A)}" classname="L1" time="0.1" />`,
      "  </testsuite>",
      "</testsuites>",
      "",
    ].join("\n");
    const nbsp = makeFixture({ rawXml: { "linux-L1": nbspXml } });
    expectFailure(nbsp, "malformed report", "linux/L1", (result) => {
      expect(result.output).toContain("linux-L1.xml");
    });
  });

  test("nested suite names are kept when the testcase name starts with a level prefix", () => {
    const manifest: ManifestEntry[] = [{ file: "test/a.test.ts", title: "L1 suite > one", os: [...OSES] }];
    const nested = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test">',
      '  <testsuite name="test/a.test.ts" file="test/a.test.ts">',
      '    <testsuite name="L1 fake outer" file="test/a.test.ts">',
      '      <testcase name="L1 suite &gt; one" classname="L1 suite &gt; one" time="0.1" file="test/a.test.ts" />',
      "    </testsuite>",
      "  </testsuite>",
      "</testsuites>",
      "",
    ].join("\n");
    const rawXml: Record<string, string> = {};
    for (const os of OSES) rawXml[`${os}-L1`] = nested;
    const fixture = makeFixture({ manifest, cases: {}, rawXml });
    expectFailure(fixture, "unexpected test", "linux/L1", (result) => {
      expect(result.output).toContain("L1 fake outer > L1 suite > one");
    });
  });

  test("embedded commit property must be a valid matching 40-hex SHA", () => {
    const valid = check(makeFixture({ commitProperty: SHA, commitPropertyName: "Commit" }));
    expect(valid.code).toBe(0);
    expect(valid.stderr).toBe("");

    const wrong = makeFixture({ commitProperty: OTHER_SHA });
    expectFailure(wrong, "incorrect commit sha", "linux/L1", (result) => {
      expect(result.output).toContain("linux-L1.xml");
    });

    const invalid = makeFixture({ commitProperty: "not-a-sha" });
    expectFailure(invalid, "invalid commit sha", "linux/L1", (result) => {
      expect(result.output).toContain("linux-L1.xml");
    });
  });

  test("nonzero or malformed suite failure and error totals are rejected", () => {
    const rootFailures = check(makeFixture({ rootAttr: ' failures="1"' }));
    expect(rootFailures.code).toBe(1);
    expect(rootFailures.output).toContain("coverage: report failures total [linux/L1] linux-L1.xml");

    const suiteFailures = check(makeFixture({ rootAttr: ' failures="0"', suiteAttr: ' failures="1"' }));
    expect(suiteFailures.code).toBe(1);
    expect(suiteFailures.output).toContain("coverage: report failures total [linux/L1] linux-L1.xml");

    const rootErrors = check(makeFixture({ rootAttr: ' errors="1"' }));
    expect(rootErrors.code).toBe(1);
    expect(rootErrors.output).toContain("coverage: report errors total [linux/L1] linux-L1.xml");

    const suiteErrors = check(makeFixture({ suiteAttr: ' errors="1"' }));
    expect(suiteErrors.code).toBe(1);
    expect(suiteErrors.output).toContain("coverage: report errors total [linux/L1] linux-L1.xml");

    for (const bad of ["-1", "1.5", "abc", ""]) {
      for (const opts of [{ suiteAttr: ` failures="${bad}"` }, { rootAttr: ` failures="${bad}"` }]) {
        const malformed = makeFixture(opts);
        expectFailure(malformed, "malformed report", "linux/L1", (result) => {
          expect(result.output).toContain("linux-L1.xml");
        });
      }
    }

    const zero = check(makeFixture({ rootAttr: ' failures="0" errors="0"', suiteAttr: ' failures="0" errors="0"' }));
    expect(zero.code).toBe(0);
  });

  test("literal illegal XML 1.0 characters are rejected", () => {
    for (const ch of ["\u0000", "\u0001", "\u000B", "\uFFFE", "\uFFFF"]) {
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<testsuites name="bun${ch}test">`,
        '  <testsuite name="test/a.test.ts" file="test/a.test.ts" tests="0" />',
        "</testsuites>",
        "",
      ].join("\n");
      const fixture = makeFixture({ rawXml: { "linux-L1": xml } });
      expectFailure(fixture, "malformed report", "linux/L1", (result) => {
        expect(result.output).toContain("linux-L1.xml");
      });
    }
  });

  test("invalid CLI invocation exits 2 with the required message", () => {
    const missing = runCli([]);
    expect(missing.code).toBe(2);
    expect(missing.output).toContain("coverage: invalid arguments");
    const badSha = runCli([
      "--manifest",
      join(newRoot(), "manifest.json"),
      "--sha",
      "short",
      "--reports",
      join(newRoot(), "reports"),
    ]);
    expect(badSha.code).toBe(2);
    expect(badSha.output).toContain("coverage: invalid arguments");
  });
});

describe("L4 coverage checker real-world edges", () => {
  test("filtered-out skipped cases from other levels are tolerated while wrong-level passes fail", () => {
    const manifest: ManifestEntry[] = [
      { file: "test/a.test.ts", title: "L1 contract basics > one", os: [...OSES] },
      { file: "test/a.test.ts", title: "L2 format > two", os: [...OSES] },
    ];
    const cases = (l1SkipL2 = false, l2PassInL1 = false): Record<string, ReportCase[]> => {
      const out: Record<string, ReportCase[]> = {};
      for (const os of OSES) {
        out[`${os}-L1`] = [
          { file: "test/a.test.ts", title: "L1 contract basics > one", time: 0.1 },
          ...(l2PassInL1
            ? [{ file: "test/a.test.ts", title: "L2 format > two", time: 0.1 }]
            : l1SkipL2
              ? [{ file: "test/a.test.ts", title: "L2 format > two", result: "skipped" as const }]
              : []),
        ];
        out[`${os}-L2`] = [
          { file: "test/a.test.ts", title: "L2 format > two", time: 0.2 },
          { file: "test/a.test.ts", title: "L1 contract basics > one", result: "skipped" },
        ];
        out[`${os}-L3`] = [];
        out[`${os}-L4`] = [];
      }
      return out;
    };
    const valid = check(makeFixture({ manifest, cases: cases(true) }));
    expect(valid.code).toBe(0);
    expect(valid.stderr).toBe("");
    expect(valid.stdout).toContain("linux/L1: passed=1 failed=0 skipped=0 cases=1");
    const invalid = check(makeFixture({ manifest, cases: cases(false, true) }));
    expect(invalid.code).toBe(1);
    expect(invalid.output).toContain("coverage: incorrect level [linux/L1]");
  });
});
