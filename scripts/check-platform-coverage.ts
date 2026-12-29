// Verify that every platform-allocated test executed exactly once and passed on
// every required OS. See docs/plan-ci-platform-test-coverage.md (issue #76).
//
// Usage:
//   bun --no-env-file scripts/check-platform-coverage.ts \
//     --manifest <manifest-file> --sha <40-char-sha> --reports <report-directory>
//
// Exit codes: 0 good coverage, 1 coverage verification failure, 2 invalid CLI.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

type Os = "linux" | "darwin" | "win32";
type Level = "L1" | "L2" | "L3" | "L4";
const OSES: readonly Os[] = ["linux", "darwin", "win32"];
const LEVELS: readonly Level[] = ["L1", "L2", "L3", "L4"];
const ALL_OS = new Set<string>(OSES);
const LEVEL_RE = /^L([1-4]) /;

type ManifestEntry = {
  file: string;
  title: string;
  os: Os[];
  level: Level;
  reason?: string;
  key: string;
  index: number;
};

type XmlNode = { name: string; attrs: Record<string, string>; children: XmlNode[] };

type ReportStats = {
  passed: number;
  failed: number;
  skipped: number;
  cases: number;
  duration: number;
  present: boolean;
};

class CoverageError extends Error {}
class XmlError extends Error {}

const displayId = (file: string, title: string) => `${file} :: ${title}`;

function normalizePath(raw: string): string {
  let p = raw.trim().replace(/\\/g, "/");
  p = p.replace(/^\.\/+/, "");
  p = p.replace(/\/+/g, "/");
  if (p.startsWith("/") || /^[A-Za-z]:\//.test(p)) {
    const cwd = process.cwd().replace(/\\/g, "/").replace(/\/+$/, "");
    if (p.startsWith(`${cwd}/`)) {
      try {
        const rel = relative(process.cwd(), p).replace(/\\/g, "/");
        if (rel && !rel.startsWith("..") && !isAbsolute(rel)) p = rel;
      } catch {
        // fall through to the /test/ heuristic
      }
    }
    if (p.startsWith("/") || /^[A-Za-z]:\//.test(p)) {
      const i = p.indexOf("/test/");
      if (i >= 0) p = p.slice(i + 1);
      else p = p.replace(/^[A-Za-z]:\//, "").replace(/^\/+/, "");
    }
  }
  return p;
}

function levelOfTitle(title: string): Level | undefined {
  const m = LEVEL_RE.exec(title);
  return m ? (`L${m[1]}` as Level) : undefined;
}

// ---------- minimal strict XML parser (JUnit files; no external dependencies) ----------

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const isXmlChar = (code: number): boolean =>
  code === 0x9 || code === 0xa || code === 0xd ||
  (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0x10ffff);
function decodeEntities(input: string): string {
  if (!input.includes("&")) return input;
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch !== "&") {
      out += ch;
      continue;
    }
    const semi = input.indexOf(";", i + 1);
    if (semi < 0) throw new XmlError("unterminated entity");
    const ent = input.slice(i + 1, semi);
    if (ent === "") throw new XmlError("empty entity");
    if (ent[0] === "#") {
      const hex = ent[1] === "x" || ent[1] === "X";
      const digits = hex ? ent.slice(2) : ent.slice(1);
      if (!(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) throw new XmlError("invalid numeric entity");
      const code = Number.parseInt(digits, hex ? 16 : 10);
      if (!Number.isInteger(code) || !isXmlChar(code)) throw new XmlError("invalid numeric entity");
      out += String.fromCodePoint(code);
    } else if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, ent)) {
      out += NAMED_ENTITIES[ent]!;
    } else {
      throw new XmlError("unknown entity");
    }
    i = semi;
  }
  return out;
}

function parseXml(input: string): XmlNode {
  const s = input.replace(/^\uFEFF/, "");
  // XML 1.0 Char production applies to the entire raw document, including literal controls in names/text
  // (numeric character references are validated separately in decodeEntities).
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || !isXmlChar(cp)) throw new XmlError("invalid XML character");
  }
  const len = s.length;
  let i = 0;
  const fail = (): never => {
    throw new XmlError("malformed XML");
  };
  const isWs = (c: string | undefined) => c === " " || c === "\t" || c === "\r" || c === "\n";
  const isNameStart = (c: string | undefined) => c !== undefined && /[A-Za-z_:]/.test(c);
  const isNameChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_.:-]/.test(c);
  const ws = () => { while (i < len && isWs(s[i])) i++; };
  const name = () => {
    if (!isNameStart(s[i])) fail();
    const start = i++;
    while (i < len && isNameChar(s[i])) i++;
    return s.slice(start, i);
  };
  const skipComment = () => {
    const end = s.indexOf("-->", i + 4);
    if (end < 0) fail();
    i = end + 3;
  };
  const skipPi = () => {
    const end = s.indexOf("?>", i + 2);
    if (end < 0) fail();
    i = end + 2;
  };
  const skipMisc = () => {
    for (;;) {
      ws();
      if (s.startsWith("<!--", i)) { skipComment(); continue; }
      if (s.startsWith("<?", i)) { skipPi(); continue; }
      if (s.startsWith("<!DOCTYPE", i)) {
        const end = s.indexOf(">", i + 9);
        if (end < 0) fail();
        i = end + 1;
        continue;
      }
      break;
    }
  };
  const parseElement = (): XmlNode => {
    if (s[i] !== "<") fail();
    i++;
    const tag = name();
    const attrs: Record<string, string> = {};
    for (;;) {
      const wsStart = i;
      ws();
      if (i >= len) fail();
      if (s[i] === "/") {
        if (s[i + 1] !== ">") fail();
        i += 2;
        return { name: tag, attrs, children: [] };
      }
      if (s[i] === ">") {
        i++;
        break;
      }
      // XML requires whitespace between the tag name and each attribute, and between adjacent attributes.
      if (i === wsStart) fail();
      const attrName = name();
      if (Object.prototype.hasOwnProperty.call(attrs, attrName)) fail();
      ws();
      if (s[i] !== "=") fail();
      i++;
      ws();
      const quote = s[i];
      if (quote !== '"' && quote !== "'") fail();
      i++;
      const start = i;
      while (i < len && s[i] !== quote) {
        if (s[i] === "<") fail();
        i++;
      }
      if (i >= len) fail();
      const raw = s.slice(start, i);
      i++;
      // XML attribute-value line-ending normalization; entities are decoded after it.
      attrs[attrName] = decodeEntities(raw.replace(/\r\n?/g, "\n"));
    }
    const children: XmlNode[] = [];
    for (;;) {
      if (i >= len) fail();
      if (s.startsWith("</", i)) {
        i += 2;
        const close = name();
        ws();
        if (s[i] !== ">") fail();
        i++;
        if (close !== tag) fail();
        return { name: tag, attrs, children };
      }
      if (s.startsWith("<!--", i)) { skipComment(); continue; }
      if (s.startsWith("<![CDATA[", i)) {
        const end = s.indexOf("]]>", i + 9);
        if (end < 0) fail();
        i = end + 3;
        continue;
      }
      if (s.startsWith("<?", i)) { skipPi(); continue; }
      if (s[i] === "<") {
        children.push(parseElement());
        continue;
      }
      const start = i;
      while (i < len && s[i] !== "<") i++;
      const text = s.slice(start, i);
      if (text.includes("&")) decodeEntities(text.replace(/\r\n?/g, "\n"));
    }
  };
  skipMisc();
  if (i >= len || s[i] !== "<") fail();
  const root = parseElement();
  skipMisc();
  if (i !== len) fail();
  return root;
}

// ---------- CLI ----------

type Cli = { manifest: string; sha: string; reports: string };

function parseCli(argv: string[]): Cli | null {
  const values = new Map<string, string>();
  const allowed = new Set(["--manifest", "--sha", "--reports"]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) return null;
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    if (!allowed.has(flag) || values.has(flag)) return null;
    let value: string | undefined;
    if (eq >= 0) value = arg.slice(eq + 1);
    else {
      i++;
      if (i >= argv.length) return null;
      value = argv[i]!;
    }
    if (value === undefined || value === "") return null;
    values.set(flag, value);
  }
  if (values.size !== 3) return null;
  const sha = values.get("--sha")!;
  if (!/^[0-9a-fA-F]{40}$/.test(sha)) return null;
  return { manifest: values.get("--manifest")!, sha: sha.toLowerCase(), reports: values.get("--reports")! };
}

// ---------- main verification ----------

const errors: string[] = [];
const seenErrors = new Set<string>();
function record(err: string) {
  if (!seenErrors.has(err)) {
    seenErrors.add(err);
    errors.push(err);
  }
}
function coverageError(reason: string, os: string, level: string, idOrFile: string) {
  record(`coverage: ${reason} [${os}/${level}] ${idOrFile}`);
}

function loadManifest(path: string): { entries: ManifestEntry[]; byKey: Map<string, ManifestEntry>; expected: Map<string, Map<string, ManifestEntry>> } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException)?.code === "ENOENT";
    coverageError(missing ? "missing manifest" : "invalid manifest", "all", "all", path);
    return { entries: [], byKey: new Map(), expected: new Map() };
  }
  if (!Array.isArray(raw)) {
    coverageError("invalid manifest", "all", "all", path);
    return { entries: [], byKey: new Map(), expected: new Map() };
  }
  const entries: ManifestEntry[] = [];
  const byKey = new Map<string, ManifestEntry>();
  const expected = new Map<string, Map<string, ManifestEntry>>();
  raw.forEach((item, index) => {
    const where = `manifest[${index}]`;
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      coverageError("invalid manifest entry", "all", "none", where);
      return;
    }
    const obj = item as Record<string, unknown>;
    const fileRaw = obj.file;
    const titleRaw = obj.title;
    const file = typeof fileRaw === "string" && fileRaw.trim() !== "" ? normalizePath(fileRaw) : undefined;
    const title = typeof titleRaw === "string" && titleRaw !== "" ? titleRaw : undefined;
    const level = title !== undefined ? levelOfTitle(title) : undefined;
    const levelTag = level ?? "none";
    const id = file !== undefined && title !== undefined ? displayId(file, title) : file ?? title ?? where;
    if (file === undefined || title === undefined) {
      coverageError("invalid manifest entry", "none", levelTag, id);
      return;
    }
    if (level === undefined) {
      coverageError("unlevelled test", "all", levelTag, id);
      return;
    }
    if (obj.reason !== undefined && typeof obj.reason !== "string") {
      coverageError("invalid allocation rationale", "none", levelTag, id);
    }
    const osRaw = obj.os;
    let osList: Os[] = [];
    if (!Array.isArray(osRaw) || osRaw.length === 0) {
      coverageError("test assigned to no platforms", "none", levelTag, id);
    } else {
      let ok = true;
      const seenOs = new Set<string>();
      for (const o of osRaw) {
        if (typeof o !== "string" || !ALL_OS.has(o) || seenOs.has(o)) {
          ok = false;
          break;
        }
        seenOs.add(o);
      }
      if (!ok) coverageError("invalid os allocation", "none", levelTag, id);
      else osList = osRaw as Os[];
    }
    const key = `${file}\u0000${title}`;
    if (byKey.has(key)) {
      coverageError("duplicate test identity", "all", levelTag, id);
      return;
    }
    const entry: ManifestEntry = {
      file,
      title,
      os: osList,
      level,
      ...(typeof obj.reason === "string" ? { reason: obj.reason } : {}),
      key,
      index,
    };
    byKey.set(key, entry);
    entries.push(entry);
    for (const o of osList) {
      const rk = `${o}/${level}`;
      let m = expected.get(rk);
      if (!m) {
        m = new Map();
        expected.set(rk, m);
      }
      m.set(key, entry);
    }
  });
  return { entries, byKey, expected };
}

type ParsedCase = { file: string; title: string; result: "passed" | "failed" | "skipped" | "invalid"; time: number; status?: string };

function collectCases(root: XmlNode): ParsedCase[] {
  const out: ParsedCase[] = [];
  type Ctx = { file?: string; suiteNames: string[] };
  const suite = (node: XmlNode, ctx: Ctx) => {
    const nameAttr = node.attrs.name ?? "";
    const fileAttrRaw = node.attrs.file;
    const fileAttr = fileAttrRaw !== undefined ? normalizePath(fileAttrRaw) : undefined;
    const namePath = nameAttr ? normalizePath(nameAttr) : "";
    const looksLikeFile =
      ctx.file === undefined && !LEVEL_RE.test(nameAttr) && /\.(?:[cm]?[jt]sx?)$/i.test(namePath);
    const effectiveFile = fileAttr ?? (looksLikeFile ? namePath : ctx.file);
    const isFileSuite = fileAttr !== undefined ? namePath === fileAttr : looksLikeFile;
    const suiteNames = isFileSuite || nameAttr === "" ? ctx.suiteNames : [...ctx.suiteNames, nameAttr];
    for (const child of node.children) {
      if (child.name === "testsuite") {
        suite(child, { file: effectiveFile, suiteNames });
        continue;
      }
      if (child.name !== "testcase") continue;
      const tcName = child.attrs.name;
      if (tcName === undefined) throw new XmlError("testcase without name");
      const fileRaw = child.attrs.file !== undefined ? normalizePath(child.attrs.file) : effectiveFile;
      if (fileRaw === undefined || fileRaw === "") throw new XmlError("testcase without file");
      const title = suiteNames.length > 0 ? [...suiteNames, tcName].join(" > ") : tcName;
      let result: ParsedCase["result"];
      let invalidStatus: string | undefined;
      const rawStatus = child.attrs.status;
      const hasStatusAttr = rawStatus !== undefined;
      const status = rawStatus === undefined ? "" : rawStatus.trim().toLowerCase();
      const hasFailure = child.children.some((c) => c.name === "failure" || c.name === "error");
      const hasSkipped = child.children.some((c) => c.name === "skipped");
      // A failure/error child always wins, even if a status attribute says skipped/disabled/pending.
      if (hasFailure) result = "failed";
      else if (status === "failed" || status === "failure" || status === "error") result = "failed";
      else if (status === "skipped" || status === "disabled" || status === "pending") result = "skipped";
      else if (!hasStatusAttr || status === "passed" || status === "pass" || status === "success") {
        // Bun emits no status attribute; infer from child elements when it is absent.
        result = hasSkipped ? "skipped" : "passed";
      } else {
        // Non-executed or unknown statuses must never be treated as passed.
        result = "invalid";
        invalidStatus = rawStatus ?? status;
      }
      const t = Number(child.attrs.time);
      out.push({
        file: fileRaw,
        title,
        result,
        time: Number.isFinite(t) && t >= 0 ? t : 0,
        ...(invalidStatus !== undefined ? { status: invalidStatus } : {}),
      });
    }
  };
  if (root.name === "testsuites") {
    for (const child of root.children) {
      if (child.name === "testsuite") suite(child, { suiteNames: [] });
    }
  } else if (root.name === "testsuite") {
    suite(root, { suiteNames: [] });
  } else {
    throw new XmlError("unexpected root element");
  }
  return out;
}

type ReportFacts = {
  cases: ParsedCase[];
  commitProperties: string[];
  failures: bigint;
  errors: bigint;
};

function parseSuiteCount(node: XmlNode, attr: "failures" | "errors"): bigint {
  const raw = node.attrs[attr];
  if (raw === undefined) return 0n;
  if (!/^[0-9]+$/.test(raw)) throw new XmlError(`invalid ${attr} total`);
  return BigInt(raw);
}

function inspectReport(root: XmlNode): ReportFacts {
  const cases = collectCases(root);
  const commitProperties: string[] = [];
  let failures = 0n;
  let errors = 0n;
  const visit = (node: XmlNode) => {
    if (node.name === "property") {
      const name = node.attrs.name;
      if (name !== undefined && name.trim().toLowerCase() === "commit") {
        commitProperties.push(node.attrs.value ?? "");
      }
    }
    if (node.name === "testsuites" || node.name === "testsuite") {
      failures += parseSuiteCount(node, "failures");
      errors += parseSuiteCount(node, "errors");
    }
    for (const child of node.children) visit(child);
  };
  visit(root);
  return { cases, commitProperties, failures, errors };
}

function main(): number {
  const cli = parseCli(process.argv.slice(2));
  if (!cli) {
    process.stderr.write("coverage: invalid arguments\n");
    return 2;
  }

  const { entries, byKey, expected } = loadManifest(cli.manifest);

  let dirEntries: string[];
  try {
    if (!statSync(cli.reports).isDirectory()) throw new Error("not a directory");
    dirEntries = readdirSync(cli.reports);
  } catch {
    coverageError("missing report directory", "all", "all", cli.reports);
    dirEntries = [];
  }
  const dirSet = new Set(dirEntries);

  // Report filenames must be the exact 12 OS/level pairs; case variants or duplicates fail.
  const xmlByReport = new Map<string, string>();
  const jsonByReport = new Map<string, string>();
  const reportKey = (os: string, level: string) => `${os}-${level}`;
  const validOs = (s: string): s is Os => (OSES as readonly string[]).includes(s);
  const exactReportRe = /^(linux|darwin|win32)-(L[1-4])\.xml$/i;
  const exactMetaRe = /^(linux|darwin|win32)-(L[1-4])\.json$/i;
  const orderedNames = [...dirEntries].sort((a, b) => Number(Boolean(exactReportRe.exec(b) || exactMetaRe.exec(b))) - Number(Boolean(exactReportRe.exec(a) || exactMetaRe.exec(a))));
  for (const name of orderedNames) {
    const lowerName = name.toLowerCase();
    if (lowerName.endsWith(".xml")) {
      const m = exactReportRe.exec(name) ?? /^(linux|darwin|win32)-(L[1-4])(?:[-_.].*)?\.xml$/i.exec(name);
      if (!m) {
        coverageError("unexpected report", "all", "all", name);
        continue;
      }
      const reportOs = m[1]!.toLowerCase();
      const reportLevel = m[2]!.toUpperCase();
      if (!validOs(reportOs)) {
        coverageError("unexpected report", "all", "all", name);
        continue;
      }
      const canonical = `${reportOs}-${reportLevel}.xml`;
      if (name !== canonical) {
        coverageError("unexpected report", reportOs, reportLevel, name);
      }
      const key = reportKey(reportOs, reportLevel);
      if (xmlByReport.has(key)) coverageError("duplicate report", reportOs, reportLevel, name);
      else xmlByReport.set(key, name);
    } else if (lowerName.endsWith(".json")) {
      const m = exactMetaRe.exec(name) ?? /^(linux|darwin|win32)-(L[1-4])(?:[-_.].*)?\.json$/i.exec(name);
      if (!m) {
        coverageError("unexpected metadata", "all", "all", name);
        continue;
      }
      const reportOs = m[1]!.toLowerCase();
      const reportLevel = m[2]!.toUpperCase();
      if (!validOs(reportOs)) {
        coverageError("unexpected metadata", "all", "all", name);
        continue;
      }
      const canonical = `${reportOs}-${reportLevel}.json`;
      if (name !== canonical) {
        coverageError("unexpected metadata", reportOs, reportLevel, name);
      }
      const key = reportKey(reportOs, reportLevel);
      if (jsonByReport.has(key)) coverageError("duplicate metadata", reportOs, reportLevel, name);
      else jsonByReport.set(key, name);
    }
  }

  const stats = new Map<string, ReportStats>();

  for (const os of OSES) {
    for (const level of LEVELS) {
      const rk = `${os}/${level}`;
      const st: ReportStats = { passed: 0, failed: 0, skipped: 0, cases: 0, duration: 0, present: false };
      stats.set(rk, st);
      const xmlName = `${os}-${level}.xml`;
      const jsonName = `${os}-${level}.json`;
      const xmlKey = reportKey(os, level);
      const hasXml = dirSet.has(xmlName);

      // Metadata sidecar validation (missing/invalid/wrong os/level/sha).
      const hasJson = dirSet.has(jsonName);
      if (!hasJson) {
        coverageError("missing metadata", os, level, jsonName);
      } else {
        let meta: unknown;
        try {
          meta = JSON.parse(readFileSync(join(cli.reports, jsonName), "utf8"));
        } catch {
          coverageError("invalid metadata", os, level, jsonName);
          meta = undefined;
        }
        if (meta !== undefined) {
          if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
            coverageError("invalid metadata", os, level, jsonName);
          } else {
            const m = meta as Record<string, unknown>;
            if (typeof m.os !== "string" || typeof m.level !== "string" || typeof m.sha !== "string") {
              coverageError("invalid metadata", os, level, jsonName);
            } else {
              if (m.os !== os) coverageError("incorrect os", os, level, jsonName);
              if (m.level !== level) coverageError("incorrect level", os, level, jsonName);
              const sha = m.sha.toLowerCase();
              if (!/^[0-9a-f]{40}$/.test(sha)) coverageError("invalid commit sha", os, level, jsonName);
              else if (sha !== cli.sha) coverageError("incorrect commit sha", os, level, jsonName);
            }
          }
        }
      }
      if (!hasXml) {
        coverageError("missing report", os, level, xmlName);
        continue;
      }

      let facts: ReportFacts;
      try {
        const root = parseXml(readFileSync(join(cli.reports, xmlName), "utf8"));
        facts = inspectReport(root);
      } catch {
        coverageError("malformed report", os, level, xmlName);
        continue;
      }
      st.present = true;
      for (const rawCommit of facts.commitProperties) {
        const commit = rawCommit.toLowerCase();
        if (!/^[0-9a-f]{40}$/.test(commit)) coverageError("invalid commit sha", os, level, xmlName);
        else if (commit !== cli.sha) coverageError("incorrect commit sha", os, level, xmlName);
      }
      if (facts.failures > 0n) coverageError("report failures total", os, level, xmlName);
      if (facts.errors > 0n) coverageError("report errors total", os, level, xmlName);
      const parsed = facts.cases;

      const reportSeen = new Map<string, ManifestEntry>();
      const seenAny = new Set<string>();
      for (const tc of parsed) {
        const id = displayId(tc.file, tc.title);
        const key = `${tc.file}\u0000${tc.title}`;
        const testLevel = levelOfTitle(tc.title);
        if (testLevel === undefined) {
          st.cases++;
          coverageError("unlevelled test", os, level, id);
          if (tc.result === "failed") st.failed++;
          else if (tc.result === "skipped") st.skipped++;
          continue;
        }
        if (seenAny.has(key)) {
          coverageError("duplicate test", os, level, id);
          continue;
        }
        seenAny.add(key);
        if (tc.result === "invalid") {
          st.cases++;
          st.duration += tc.time;
          const raw = tc.status ?? "";
          const shown = /^[A-Za-z0-9_.-]+$/.test(raw) ? raw.slice(0, 32) : "(invalid)";
          coverageError(`invalid test status "${shown}"`, os, level, id);
          continue;
        }
        if (testLevel !== level) {
          // Bun's JUnit reporter lists tests filtered out by -t as <skipped/> in every
          // level report. Tolerate that noise only for a known test allocated to this
          // OS; anything else (unknown, wrong OS, passed/failed in the wrong report)
          // is a real failure.
          const offLevel = byKey.get(key);
          if (!offLevel) {
            coverageError("unexpected test", os, level, id);
          } else if (!offLevel.os.includes(os)) {
            coverageError("unexpected test on this os", os, level, id);
          } else if (tc.result !== "skipped") {
            st.cases++;
            st.duration += tc.time;
            if (tc.result === "failed") {
              st.failed++;
              coverageError("failed test", os, level, id);
            } else {
              st.passed++;
              coverageError("incorrect level", os, level, id);
            }
          }
          continue;
        }
        st.cases++;
        st.duration += tc.time;
        if (reportSeen.has(key)) {
          coverageError("duplicate test", os, level, id);
          if (tc.result === "passed") st.passed++;
          else if (tc.result === "failed") st.failed++;
          else st.skipped++;
          continue;
        }
        const entry = byKey.get(key);
        if (!entry) {
          coverageError("unexpected test", os, level, id);
          if (tc.result === "passed") st.passed++;
          else if (tc.result === "failed") st.failed++;
          else st.skipped++;
          continue;
        }
        reportSeen.set(key, entry);
        if (!entry.os.includes(os)) {
          coverageError("unexpected test on this os", os, level, id);
        }
        if (tc.result === "failed") {
          st.failed++;
          coverageError("failed test", os, level, id);
        } else if (tc.result === "skipped") {
          st.skipped++;
          coverageError("skipped test", os, level, id);
        } else {
          st.passed++;
        }
      }

      const wanted = expected.get(rk) ?? new Map<string, ManifestEntry>();
      for (const [key, entry] of wanted) {
        if (!reportSeen.has(key)) {
          coverageError("missing test", os, level, displayId(entry.file, entry.title));
        }
      }
    }
  }

  // Print native allocations and readable counts/durations by OS and level.
  const out: string[] = [];
  out.push("coverage summary:");
  for (const os of OSES) {
    for (const level of LEVELS) {
      const st = stats.get(`${os}/${level}`)!;
      const tail = st.present ? "" : " (report unavailable)";
      out.push(
        `  ${os}/${level}: passed=${st.passed} failed=${st.failed} skipped=${st.skipped} cases=${st.cases} duration=${st.duration.toFixed(3)}s${tail}`,
      );
    }
  }
  const natives = entries.filter((e) => e.os.length > 0 && !OSES.every((o) => e.os.includes(o)));
  if (natives.length > 0) {
    out.push("native allocations:");
    for (const e of natives) {
      out.push(
        `  ${displayId(e.file, e.title)} [required: ${e.os.join(",")}] reason: ${e.reason && e.reason.trim() !== "" ? e.reason : "not recorded"}`,
      );
    }
  }
  process.stdout.write(out.join("\n") + "\n");

  if (errors.length > 0) {
    process.stderr.write(errors.join("\n") + "\n");
    return 1;
  }
  return 0;
}

try {
  process.exit(main());
} catch (e) {
  if (e instanceof CoverageError || e instanceof XmlError) {
    process.stderr.write(`coverage: internal verifier error [all/all] ${e.message}\n`);
  } else {
    process.stderr.write("coverage: verification failed [all/all] verifier\n");
  }
  process.exit(1);
}
