import { PrivacySafeError } from "../privacy.ts";
import { cutAt, hasProtectedEnvFileAbove, spawnTool, str, stripBunEnvFileFlags, type Tool } from "./guard.ts";

const MAX_SECS = 2_147_483; // setTimeout overflows above 2^31-1 ms and fires at once
const GRACE_MS = 1_000; // after a stop, how long to wait for the pipes to close
const MAX_OUT = 1_000_000; // chars collected from both pipes together before the command is stopped
const POSIX_BASH = process.platform !== "win32" ? Bun.which("bash") : null;

// ---- file-deletion guard (docs/plan-glob-and-delete-guard.md §3.3) ----
// `shell` may be marked [a]lways, but "never delete files" is absolute: the command is refused before it spawns.
// Only direct command words are judged; hiding deletion behind an interpreter (`python -c`, `make clean`) is
// deliberately out of scope for V1 (approval plus the system prompt still cover it).
const DELETERS: Readonly<Record<string, true>> = {
  rm: true,
  rmdir: true,
  unlink: true,
  shred: true,
  del: true,
  erase: true,
  rd: true,
  "remove-item": true,
};
const POWERSHELL_DELETERS: Readonly<Record<string, true>> = { ...DELETERS, ri: true };
const WRAPPERS: Readonly<Record<string, true>> = {
  sudo: true,
  env: true,
  command: true,
  nohup: true,
  time: true,
  nice: true,
  exec: true,
  builtin: true,
  timeout: true,
  setsid: true,
  stdbuf: true,
  ionice: true,
  busybox: true,
  doas: true,
};
const RESERVED_KEYWORDS: Readonly<Record<string, true>> = {
  "!": true,
  if: true,
  then: true,
  elif: true,
  else: true,
  do: true,
  while: true,
  until: true,
  coproc: true,
};
const POSIX_SHELLS: Readonly<Record<string, true>> = {
  sh: true,
  bash: true,
  zsh: true,
  dash: true,
  ksh: true,
  ash: true,
};
const POWERSHELLS: Readonly<Record<string, true>> = { powershell: true, pwsh: true };
const FIND_EXEC_FLAGS: Readonly<Record<string, true>> = {
  "-exec": true,
  "-execdir": true,
  "-ok": true,
  "-okdir": true,
};
const NO_VALUE_FLAGS: Readonly<Record<string, true>> = {};
// A wrapper flag that takes the next token as its value, so `sudo -u root rm` judges `rm`, not `root`.
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, Readonly<Record<string, true>>>> = {
  sudo: {
    "-u": true,
    "--user": true,
    "-g": true,
    "--group": true,
    "-h": true,
    "--host": true,
    "-p": true,
    "--prompt": true,
    "-C": true,
    "--close-from": true,
    "-T": true,
    "--command-timeout": true,
    "-D": true,
    "--chdir": true,
    "-R": true,
    "--chroot": true,
    "-U": true,
    "--other-user": true,
    "-r": true,
    "--role": true,
    "-t": true,
    "--type": true,
  },
  env: { "-u": true, "--unset": true, "-C": true, "--chdir": true, "-a": true, "--argv0": true },
  time: { "-o": true, "--output": true, "-f": true, "--format": true },
  nice: { "-n": true, "--adjustment": true },
  exec: { "-a": true },
  timeout: { "-k": true, "--kill-after": true, "-s": true, "--signal": true },
  stdbuf: { "-i": true, "--input": true, "-o": true, "--output": true, "-e": true, "--error": true },
  ionice: {
    "-c": true,
    "--class": true,
    "-n": true,
    "--classdata": true,
    "-p": true,
    "--pid": true,
    "-P": true,
    "--pgid": true,
    "-u": true,
    "--uid": true,
  },
  doas: { "-u": true, "-C": true },
};
const POSIX_SHELL_VALUE_FLAGS: Readonly<Record<string, true>> = {
  "-o": true,
  "+o": true,
  "-O": true,
  "+O": true,
  "--rcfile": true,
  "--init-file": true,
};
const XARGS_VALUE_FLAGS: Readonly<Record<string, true>> = {
  "-I": true,
  "-n": true,
  "-L": true,
  "-P": true,
  "-s": true,
  "-d": true,
  "-E": true,
  "-a": true,
  "--arg-file": true,
  "--delimiter": true,
  "--max-args": true,
  "--max-chars": true,
  "--max-lines": true,
  "--max-procs": true,
  "--replace": true,
  "--eof": true,
};
const GIT_VALUE_FLAGS: Readonly<Record<string, true>> = {
  "-C": true,
  "--git-dir": true,
  "--work-tree": true,
  "-c": true,
  "--namespace": true,
  "--super-prefix": true,
  "--exec-path": true,
  "--config-env": true,
};
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const REDIR_SELF = /^\d*(?:>&|<&)(?:\d+-?|-)$/;
type SegTok = { text: string; redir?: boolean };

const stripBackslash = (token: string) => token.replaceAll("\\", "");
const baseNameOf = (token: string) =>
  token
    .slice(Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\")) + 1)
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/, "");

// Candidate executable names: both backslash-unescaped (`/bin/r\m`, `r\m`) and Windows-path basename (`.\rm.exe`, `bin\rm.exe`,
// `System32\cmd.exe`) are inspected so neither POSIX escapes nor Windows relative paths bypass the guard.
const executableCandidates = (token: string): string[] => {
  const unescaped = baseNameOf(stripBackslash(token));
  const winBase = baseNameOf(token);
  return winBase === unescaped ? [unescaped] : [unescaped, winBase];
};

const executable = (token: string) =>
  baseNameOf(token.includes("/") && !/^[A-Za-z]:\\|^\\\\/.test(token) ? stripBackslash(token) : token);

// Skip a run of leading options; `values` names those whose value is the next token. `--` ends the options.
// Follows POSIX getopt for short-flag clusters: the FIRST flag in a cluster that takes a value stops scanning the
// cluster (any remaining chars in the same token are its attached argument, e.g. `sudo -uroot`, `git -Csrc`, `timeout -k1s`).
function skipFlags(tokens: string[], start: number, values: Readonly<Record<string, true>>): number {
  let i = start;
  while (i < tokens.length) {
    const t = stripBackslash(tokens[i]!);
    if (t === "--") return i + 1;
    if (!t.startsWith("-") || t === "-") return i;
    if (values[t] === true) {
      i += 2;
      continue;
    }
    if (!t.startsWith("--") && t.length > 1) {
      let consumed = false;
      for (let k = 1; k < t.length; k++) {
        if (values[`-${t[k]}`] === true) {
          i += k === t.length - 1 ? 2 : 1;
          consumed = true;
          break;
        }
      }
      if (!consumed) i += 1;
      continue;
    }
    i += 1;
  }
  return i;
}

// Split GNU `env -S` payloads into words, honoring quotes, `\_` (word separator / space), `\c` (stop), and escapes.
function splitEnvString(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  for (let i = 0; i < s.length; ) {
    const c = s[i]!;
    if (c === "'") {
      has = true;
      i++;
      while (i < s.length && s[i] !== "'") {
        cur += s[i]!;
        i++;
      }
      if (i < s.length) i++;
    } else if (c === '"') {
      has = true;
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\" && i + 1 < s.length) {
          const n = s[i + 1]!;
          cur += n === "_" ? " " : n;
          i += 2;
          continue;
        }
        cur += s[i]!;
        i++;
      }
      if (i < s.length) i++;
    } else if (c === "\\" && i + 1 < s.length) {
      const n = s[i + 1]!;
      if (n === "c") break; // GNU env -S stops parsing at \c
      if (n === "_") {
        if (has) {
          out.push(cur);
          cur = "";
          has = false;
        }
        i += 2;
        continue;
      }
      has = true;
      cur += n;
      i += 2;
    } else if (/\s/.test(c)) {
      if (has) {
        out.push(cur);
        cur = "";
        has = false;
      }
      i++;
    } else {
      has = true;
      cur += c;
      i++;
    }
  }
  if (has) out.push(cur);
  return out;
}

function judgeEnv(
  tokens: string[],
  depth = 0,
  hereStrings: string[] = [],
  prevPipeTokens?: string[],
): string | undefined {
  if (depth > 4) return undefined;
  let i = 0;
  while (i < tokens.length) {
    const raw = tokens[i]!;
    const t = stripBackslash(raw);
    if (t === "--") {
      i++;
      break;
    }
    if (t === "-") {
      i++;
      continue;
    } // GNU env treats bare "-" as -i
    if (t === "-S" || t === "--split-string") {
      if (i + 1 < tokens.length) {
        const words = splitEnvString(tokens[i + 1]!);
        return judgeEnv([...words, ...tokens.slice(i + 2)], depth + 1, hereStrings, prevPipeTokens);
      }
      i += 2;
      continue;
    }
    if (t.startsWith("--split-string=")) {
      const eq = raw.indexOf("=");
      const payload = eq >= 0 ? raw.slice(eq + 1) : t.slice("--split-string=".length);
      const words = splitEnvString(payload);
      return judgeEnv([...words, ...tokens.slice(i + 1)], depth + 1, hereStrings, prevPipeTokens);
    }
    if (t === "-u" || t === "--unset" || t === "-C" || t === "--chdir" || t === "-a" || t === "--argv0") {
      i += 2;
      continue;
    }
    if (t.startsWith("--")) {
      i++;
      continue;
    }
    if (!t.startsWith("-")) break;
    if (t.length > 1) {
      let step = 1;
      for (let k = 1; k < t.length; k++) {
        const ch = t[k]!;
        if (ch === "S") {
          const sIdx = raw.indexOf("S");
          const payload = k < t.length - 1 ? (sIdx >= 0 ? raw.slice(sIdx + 1) : t.slice(k + 1)) : tokens[i + 1];
          const nextIdx = k < t.length - 1 ? i + 1 : i + 2;
          if (payload !== undefined) {
            const words = splitEnvString(payload);
            return judgeEnv([...words, ...tokens.slice(nextIdx)], depth + 1, hereStrings, prevPipeTokens);
          }
          step = nextIdx - i;
          break;
        }
        if (ch === "u" || ch === "C" || ch === "a") {
          step = k < t.length - 1 ? 1 : 2;
          break;
        }
      }
      i += step;
      continue;
    }
    i++;
  }
  while (i < tokens.length && ASSIGNMENT.test(tokens[i]!)) i++;
  return i < tokens.length ? judgeSegment(tokens.slice(i), hereStrings, prevPipeTokens) : undefined;
}

function matchExe(token: string, table: Readonly<Record<string, true>>): string | undefined {
  for (const name of executableCandidates(token)) {
    if (table[name] === true) return name;
  }
  return undefined;
}

// Strip unquoted redirection operators (and their target words) across the entire segment, collecting here-strings.
function stripRedirs(seg: SegTok[]): { tokens: string[]; hereStrings: string[] } {
  const tokens: string[] = [];
  const hereStrings: string[] = [];
  for (let j = 0; j < seg.length; ) {
    const tok = seg[j]!;
    if (tok.redir) {
      if (REDIR_SELF.test(tok.text)) {
        j += 1;
        continue;
      }
      if (/^\d*<<<$/.test(tok.text) && j + 1 < seg.length) {
        hereStrings.push(seg[j + 1]!.text);
      }
      j += j + 1 < seg.length ? 2 : 1;
      continue;
    }
    tokens.push(tok.text);
    j++;
  }
  return { tokens, hereStrings };
}

// One command's words, judged for the executable and for the forms that hide it (`xargs`, git/find subcommands).
// Redirections are already stripped at the segment boundary so only real unquoted operators are removed.
// Returns the blocked command as the model wrote it, or undefined when the command is unrelated to deletion.
function judgeSegment(tokens: string[], hereStrings: string[] = [], prevPipeTokens?: string[]): string | undefined {
  let i = 0;
  const skipPrefixes = () => {
    while (i < tokens.length) {
      const norm = stripBackslash(tokens[i]!);
      if (ASSIGNMENT.test(norm)) {
        i++;
        continue;
      }
      if (RESERVED_KEYWORDS[norm] === true) {
        i++;
        continue;
      }
      break;
    }
  };
  skipPrefixes();
  while (i < tokens.length) {
    const cands = executableCandidates(tokens[i]!);
    if (cands.includes("xargs")) return judgeXargs(tokens.slice(i + 1));
    if (cands.includes("env")) return judgeEnv(tokens.slice(i + 1), 0, hereStrings, prevPipeTokens);
    const wrapper = matchExe(tokens[i]!, WRAPPERS);
    if (!wrapper) break;
    i++;
    i = skipFlags(tokens, i, WRAPPER_VALUE_FLAGS[wrapper] ?? NO_VALUE_FLAGS);
    if (wrapper === "timeout" && i < tokens.length) i++; // skip timeout duration token
    skipPrefixes(); // `env FOO=1 rm` or `sudo if ...`
  }
  if (i >= tokens.length) return undefined;
  const exeTok = tokens[i]!;
  const cleanRest = tokens.slice(i + 1);
  const del = matchExe(exeTok, DELETERS);
  if (del) return del;
  const cands = executableCandidates(exeTok);
  if (cands.includes("eval")) {
    const start = cleanRest[0] && stripBackslash(cleanRest[0]) === "--" ? 1 : 0;
    const body = cleanRest.slice(start).join(" ");
    return body ? findDeleteCommand(body) : undefined;
  }
  if (cands.includes("git")) return judgeGit(cleanRest);
  if (cands.includes("find")) return judgeFind(cleanRest);
  if (cands.some((c) => POSIX_SHELLS[c] === true)) return judgePosixShell(cleanRest, hereStrings, prevPipeTokens);
  if (cands.includes("cmd")) return judgeCmd(cleanRest);
  if (cands.some((c) => POWERSHELLS[c] === true)) return judgePowerShell(cleanRest);
  return undefined;
}

function judgeFind(tokens: string[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const t = stripBackslash(tokens[i]!);
    if (t === "-delete") return "find -delete";
    if (FIND_EXEC_FLAGS[t] === true) {
      const sub: string[] = [];
      let j = i + 1;
      for (; j < tokens.length; j++) {
        const arg = tokens[j]!;
        if (arg === "\\;" || arg === ";" || arg === "+") break;
        sub.push(arg);
      }
      if (sub.length) {
        const hit = judgeSegment(sub);
        if (hit) return `find -exec ${hit}`;
      }
      i = j;
    }
  }
  return undefined;
}

function unescapePrintf(s: string): string {
  return s.replace(/\\(x[0-9a-fA-F]{2}|0?[0-7]{1,3}|n|r|t|\\)/g, (_m, g: string) => {
    if (g === "n") return "\n";
    if (g === "r") return "\r";
    if (g === "t") return "\t";
    if (g === "\\") return "\\";
    if (g.startsWith("x")) return String.fromCharCode(parseInt(g.slice(1), 16));
    return String.fromCharCode(parseInt(g, 8) & 0xff);
  });
}

function renderPrintf(fmt: string, rest: string[]): string {
  let idx = 0;
  let out = "";
  for (;;) {
    const startIdx = idx;
    const chunk = fmt.replace(/%%|%[-+ #0]*(\*|[1-9]\d*)?(?:\.(\*|\d+))?[a-zA-Z]/g, (spec, w?: string, p?: string) => {
      if (spec === "%%") return "%";
      if (w === "*") idx++;
      if (p === "*") idx++;
      return rest[idx++] ?? "";
    });
    out += unescapePrintf(chunk);
    if (idx >= rest.length || idx === startIdx) break;
  }
  return out;
}

function judgePosixShell(tokens: string[], hereStrings: string[] = [], prevPipeTokens?: string[]): string | undefined {
  let sawC = false;
  let readStdin = false;
  let operandIdx = tokens.length;
  for (let i = 0; i < tokens.length; i++) {
    const t = stripBackslash(tokens[i]!);
    if (t === "--" || t === "-") {
      operandIdx = i + 1;
      break;
    }
    if (POSIX_SHELL_VALUE_FLAGS[t] === true) {
      i++;
      continue;
    }
    if (t.startsWith("--")) {
      continue;
    }
    if (/^[-+][a-zA-Z]+$/.test(t)) {
      if (t.startsWith("-") && t.includes("s")) readStdin = true;
      if (t.startsWith("-") && t.includes("c")) sawC = true;
      let valArgs = 0;
      for (let k = 1; k < t.length; k++) {
        if (t[k] === "o" || t[k] === "O") valArgs++;
      }
      i += valArgs;
      continue;
    }
    operandIdx = i;
    break;
  }
  if (sawC) {
    return operandIdx < tokens.length ? findDeleteCommand(tokens[operandIdx]!) : undefined;
  }
  const sawScript = !readStdin && operandIdx < tokens.length;
  for (const hs of hereStrings) {
    const hit = findDeleteCommand(hs);
    if (hit) return hit;
  }
  if ((readStdin || !sawScript) && prevPipeTokens && prevPipeTokens.length >= 2) {
    const pipeExe = executable(prevPipeTokens[0]!);
    if (pipeExe === "echo") {
      const start = skipFlags(prevPipeTokens, 1, NO_VALUE_FLAGS);
      const payload = prevPipeTokens.slice(start).join(" ");
      if (payload) {
        const hit = findDeleteCommand(payload);
        if (hit) return hit;
      }
    } else if (pipeExe === "printf") {
      const start = skipFlags(prevPipeTokens, 1, { "-v": true });
      const args = prevPipeTokens.slice(start);
      if (args.length >= 1) {
        const fmt = args[0]!;
        const rest = args.slice(1);
        const rendered = renderPrintf(fmt, rest);
        const hitRendered = findDeleteCommand(rendered);
        if (hitRendered) return hitRendered;
        const hitFmt = findDeleteCommand(unescapePrintf(fmt));
        if (hitFmt) return hitFmt;
        if (rest.length >= 1) {
          const hitJoined = findDeleteCommand(rest.join(" "));
          if (hitJoined) return hitJoined;
          for (const a of rest) {
            const hit = findDeleteCommand(a);
            if (hit) return hit;
          }
        }
      }
    }
  }
  return undefined;
}

function judgeCmd(tokens: string[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const lower = t.toLowerCase();
    if (lower === "/c" || lower === "/k") {
      const rest = tokens.slice(i + 1).join(" ");
      return rest ? findDeleteCommand(rest) : undefined;
    }
    if ((lower.startsWith("/c") || lower.startsWith("/k")) && t.length > 2) {
      const rest = [t.slice(2), ...tokens.slice(i + 1)].join(" ");
      return rest ? findDeleteCommand(rest) : undefined;
    }
  }
  return undefined;
}

function splitPowerShellSegments(s: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < s.length; ) {
    const c = s[i]!;
    if (quote === "'") {
      cur += c;
      if (c === "'") {
        if (s[i + 1] === "'") {
          cur += "'";
          i += 2;
          continue;
        }
        quote = undefined;
      }
      i++;
      continue;
    }
    if (quote === '"') {
      cur += c;
      if (c === "`" && i + 1 < s.length) {
        cur += s[i + 1]!;
        i += 2;
        continue;
      }
      if (c === '"') {
        if (s[i + 1] === '"') {
          cur += '"';
          i += 2;
          continue;
        }
        quote = undefined;
      }
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      i++;
      continue;
    }
    if (/[;\n|&{}()]/.test(c)) {
      if (cur.trim()) parts.push(cur);
      cur = "";
      i++;
      continue;
    }
    cur += c;
    i++;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function judgePowerShell(tokens: string[]): string | undefined {
  let cmdParts: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i]!;
    const lower = stripBackslash(raw).toLowerCase();
    if (lower === "-command" || lower === "-c") {
      cmdParts = tokens.slice(i + 1);
      break;
    }
    if (lower.startsWith("-command:") || lower.startsWith("-c:")) {
      const colon = raw.indexOf(":");
      cmdParts = [colon >= 0 ? raw.slice(colon + 1) : "", ...tokens.slice(i + 1)];
      break;
    }
    if (lower === "-noprofile" || lower === "-noninteractive" || lower === "-nologo") continue;
    if (lower === "-executionpolicy" || lower === "-ep" || lower === "-windowstyle" || lower === "-outputformat") {
      i++;
      continue;
    }
    if (!lower.startsWith("-")) {
      cmdParts = tokens.slice(i);
      break;
    }
  }
  const rest = cmdParts.join(" ");
  if (!rest) return undefined;
  const hit = findDeleteCommand(rest);
  if (hit) return hit;
  // PowerShell-only alias `ri` (collides with Ruby `ri` on POSIX, so checked only inside powershell/pwsh).
  for (const part of splitPowerShellSegments(rest)) {
    const rawFirst = part.trim().split(/\s+/)[0];
    const first = rawFirst?.replace(/^["']|["']$/g, "");
    if (first && matchExe(first, POWERSHELL_DELETERS)) return matchExe(first, POWERSHELL_DELETERS);
  }
  return undefined;
}

function judgeGit(tokens: string[]): string | undefined {
  const i = skipFlags(tokens, 0, GIT_VALUE_FLAGS); // -C <dir>, --git-dir=..., -c k=v, --no-pager, ...
  const sub = i < tokens.length ? executable(tokens[i]!) : "";
  return sub === "rm" ? "git rm" : sub === "clean" ? "git clean" : undefined;
}

// `... | xargs -0 rm` runs `rm`: judge the command xargs was given, after xargs' own options.
function judgeXargs(tokens: string[]): string | undefined {
  const i = skipFlags(tokens, 0, XARGS_VALUE_FLAGS);
  return i < tokens.length ? judgeSegment(tokens.slice(i)) : undefined;
}

// `$(...)` bodies execute too: find the matching `)` while respecting quotes, escapes, comments, `case ... esac`, and nesting.
function readDollarParen(s: string, start: number): [string, number] {
  let i = start + 2; // past "$("
  let depth = 1;
  let caseDepth = 0;
  let inCasePattern = false;
  let word = "";
  let atWordStart = true;
  let inner = "";
  const flushWord = () => {
    if (!word) return;
    if (word === "case") caseDepth++;
    else if (caseDepth > 0 && word === "in") inCasePattern = true;
    else if (caseDepth > 0 && word === "esac") {
      caseDepth--;
      inCasePattern = caseDepth > 0;
    }
    word = "";
  };
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\") {
      if (s[i + 1] === "\n") {
        i += 2;
        continue;
      }
      inner += c + (s[i + 1] ?? "");
      word += c + (s[i + 1] ?? "");
      atWordStart = false;
      i += 2;
      continue;
    }
    if (atWordStart && c === "#") {
      const nl = s.indexOf("\n", i + 1);
      const stop = nl === -1 ? s.length : nl;
      inner += s.slice(i, stop);
      i = stop;
      continue;
    }
    if (c === "$" && s[i + 1] === "'") {
      flushWord();
      let j = i + 2;
      while (j < s.length) {
        if (s[j] === "\\") j += 2;
        else if (s[j] === "'") {
          j++;
          break;
        } else j++;
      }
      inner += s.slice(i, j);
      atWordStart = false;
      i = j;
      continue;
    }
    if (c === "'") {
      flushWord();
      const end = s.indexOf("'", i + 1);
      const stop = end === -1 ? s.length : end + 1;
      inner += s.slice(i, stop);
      atWordStart = false;
      i = stop;
      continue;
    }
    if (c === '"' || c === "`") {
      flushWord();
      // The closing quote may be escaped; `${...}` and nested substitutions keep their own quotes, which the
      // recursive scan parses again.
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === "\\") j += 2;
        else if (s[j] === c) {
          j++;
          break;
        } else j++;
      }
      inner += s.slice(i, j);
      atWordStart = false;
      i = j;
      continue;
    }
    if (caseDepth > 0 && c === ";") {
      if (s.startsWith(";;&", i)) {
        flushWord();
        inner += ";;&";
        inCasePattern = true;
        atWordStart = true;
        i += 3;
        continue;
      }
      if (s.startsWith(";;", i) || s.startsWith(";&", i)) {
        flushWord();
        inner += s.slice(i, i + 2);
        inCasePattern = true;
        atWordStart = true;
        i += 2;
        continue;
      }
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "&" || c === "|") {
      flushWord();
      inner += c;
      atWordStart = true;
      i++;
      continue;
    }
    if (c === "(") {
      flushWord();
      depth++;
      inner += c;
      atWordStart = true;
      i++;
      continue;
    }
    if (c === ")") {
      flushWord();
      if (inCasePattern && depth === 1) {
        inCasePattern = false;
        inner += c;
        atWordStart = true;
        i++;
        continue;
      }
      depth--;
      if (depth === 0) return [inner, i + 1];
      inner += c;
      atWordStart = true;
      i++;
      continue;
    }
    word += c;
    inner += c;
    atWordStart = false;
    i++;
  }
  return [inner, s.length];
}

// The body of a backtick substitution, up to the next unescaped backtick.
function readBacktick(s: string, start: number): [string, number] {
  let i = start + 1;
  let inner = "";
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\") {
      inner += s[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (c === "`") return [inner, i + 1];
    inner += c;
    i++;
  }
  return [inner, s.length];
}

type SegmentJudge = (
  seg: SegTok[],
  cleanTokens: string[],
  hereStrings: string[],
  prevPipeTokens?: string[],
) => string | undefined;

// Shared shell tokenizer: splits segments on unquoted `; && || | & \n ( ) { }`, keeps quotes/escapes, redirections,
// `$(...)`, backticks, `<(...)`/`>(...)` process substitutions and here-strings, and recurses through `scan`.
function scanShellLine(
  command: string,
  scan: (command: string) => string | undefined,
  judge: SegmentJudge,
  subPlaceholder: (inner: string, kind: "$()" | "``" | "<()" | ">()") => string = (_inner, kind) => kind,
): string | undefined {
  let tokens: SegTok[] = [];
  let prevPipeTokens: string[] | undefined;
  let word = "";
  let hasWord = false;
  const endWord = () => {
    if (!hasWord) return;
    tokens.push({ text: word });
    word = "";
    hasWord = false;
  };
  const endSegment = (isSinglePipe = false): string | undefined => {
    endWord();
    if (!tokens.length) {
      if (!isSinglePipe) prevPipeTokens = undefined;
      return undefined;
    }
    const seg = tokens;
    tokens = [];
    const { tokens: cleanTokens, hereStrings } = stripRedirs(seg);
    const hit = judge(seg, cleanTokens, hereStrings, prevPipeTokens);
    prevPipeTokens = isSinglePipe ? cleanTokens : undefined;
    return hit;
  };
  for (let i = 0; i < command.length; ) {
    const c = command[i]!;
    if (c === "$" && command[i + 1] === "'") {
      // ANSI-C quoting $'...'
      hasWord = true;
      i += 2;
      while (i < command.length) {
        const d = command[i]!;
        if (d === "'") {
          i++;
          break;
        }
        if (d === "\\" && i + 1 < command.length) {
          const n = command[i + 1]!;
          if (n === "x" && /^[0-9a-fA-F]{2}/.test(command.slice(i + 2, i + 4))) {
            word += String.fromCharCode(parseInt(command.slice(i + 2, i + 4), 16));
            i += 4;
            continue;
          }
          if (/^[0-7]{1,3}/.test(command.slice(i + 1, i + 4))) {
            const oct = /^[0-7]{1,3}/.exec(command.slice(i + 1, i + 4))![0];
            word += String.fromCharCode(parseInt(oct, 8));
            i += 1 + oct.length;
            continue;
          }
          word += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
          i += 2;
          continue;
        }
        word += d;
        i++;
      }
    } else if (c === "$" && command[i + 1] === '"') {
      // Locale double quoting $"..." — skip leading `$` and parse as normal double-quoted string.
      i++;
    } else if (c === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end === -1 ? command.length : end;
      word += command.slice(i + 1, stop); // single quotes: every character literal, no substitutions
      hasWord = true;
      i = stop + 1;
    } else if (c === '"') {
      hasWord = true;
      i++;
      while (i < command.length) {
        const d = command[i]!;
        if (d === '"') {
          i++;
          break;
        }
        if (d === "\\" && i + 1 < command.length) {
          const n = command[i + 1]!;
          if (n === "\n") {
            i += 2;
            continue;
          }
          word += n === "$" || n === "`" || n === '"' || n === "\\" ? n : d + n; // keep Windows path separators
          i += 2;
          continue;
        }
        if (d === "$" && command[i + 1] === "(") {
          const [inner, next] = readDollarParen(command, i);
          const hit = scan(inner); // a substitution runs even inside double quotes
          if (hit) return hit;
          word += subPlaceholder(inner, "$()");
          i = next;
          continue;
        }
        if (d === "`") {
          const [inner, next] = readBacktick(command, i);
          const hit = scan(inner);
          if (hit) return hit;
          word += subPlaceholder(inner, "``");
          i = next;
          continue;
        }
        word += d;
        i++;
      }
    } else if (c === "\\") {
      if (command[i + 1] === "\n") {
        i += 2;
        continue;
      } // line continuation
      word += c + (command[i + 1] ?? ""); // `\rm` reaches the basename check, `C:\bin\rm` keeps its separators
      hasWord = true;
      i += 2;
    } else if (c === "$" && command[i + 1] === "(") {
      const [inner, next] = readDollarParen(command, i);
      const hit = scan(inner);
      if (hit) return hit;
      word += subPlaceholder(inner, "$()");
      hasWord = true;
      i = next;
    } else if (c === "`") {
      const [inner, next] = readBacktick(command, i);
      const hit = scan(inner);
      if (hit) return hit;
      word += subPlaceholder(inner, "``");
      hasWord = true;
      i = next;
    } else if ((c === "<" || c === ">") && command[i + 1] === "(") {
      const [inner, next] = readDollarParen(command, i);
      const hit = scan(inner);
      if (hit) return hit;
      word += subPlaceholder(inner, c === "<" ? "<()" : ">()");
      hasWord = true;
      i = next;
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
    } else if (!hasWord && c === "#") {
      const nl = command.indexOf("\n", i + 1);
      i = nl === -1 ? command.length : nl;
    } else if (c === ">" || c === "<" || (c === "&" && command[i + 1] === ">")) {
      // Tokenize redirection operators atomically BEFORE `&`/`|` segment splitting so `2>&1`, `>&2`, `>|`, `&>`, `<<<`
      // never break the segment apart.
      let op = "";
      for (const cand of ["&>>", "&>", "<<<", "<<-", "<<", ">>", "<>", ">|", ">&", "<&", ">", "<"]) {
        if (command.startsWith(cand, i)) {
          op = cand;
          break;
        }
      }
      let tok = op;
      if (hasWord && /^\d+$/.test(word)) {
        tok = word + op;
        word = "";
        hasWord = false;
      } else {
        endWord();
      }
      i += op.length;
      if (op === ">&" || op === "<&") {
        const m = /^(?:\d+-?|-)(?=$|[\s;|&()<>])/.exec(command.slice(i));
        if (m) {
          tok += m[0];
          i += m[0].length;
        }
      }
      tokens.push({ text: tok, redir: true });
    } else if (c === "|") {
      const isOr = command[i + 1] === "|";
      const isPipeErr = command[i + 1] === "&";
      const hit = endSegment(!isOr);
      if (hit) return hit;
      i += isOr || isPipeErr ? 2 : 1;
    } else if (
      c === ";" ||
      c === "&" ||
      c === "\n" ||
      c === "(" ||
      c === ")" ||
      ((c === "{" || c === "}") && !hasWord && (i + 1 >= command.length || /[\s;|&()\n]/.test(command[i + 1]!)))
    ) {
      const hit = endSegment(false);
      if (hit) return hit;
      i++;
    } else {
      word += c;
      hasWord = true;
      i++;
    }
  }
  return endSegment(false);
}

// The deletion commands in a shell line, as written (e.g. "rm", "git rm", "find -delete"), or undefined.
export function findDeleteCommand(command: string): string | undefined {
  return scanShellLine(command, findDeleteCommand, (_seg, cleanTokens, hereStrings, prevPipeTokens) =>
    judgeSegment(cleanTokens, hereStrings, prevPipeTokens),
  );
}

// Accumulates a pipe as text; `text` holds whatever arrived so far, so a stuck pipe can still be reported.
// `budget` is shared by both pipes; `over` fires once per pipe when the command has written more than we want to keep.
// At the cap the reader is cancelled and the pipe left unread: the kill takes a moment, and a flood writes hundreds of MB in it.
function collect(stream: ReadableStream<Uint8Array>, budget: { chars: number }, over: () => void) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let hit = false;
  const done = (async () => {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      const s = decoder.decode(r.value, { stream: true });
      const room = Math.max(0, MAX_OUT - budget.chars);
      text += s.slice(0, cutAt(s, room)); // keep the start, drop the flood, never half an emoji
      budget.chars += s.length;
      if (!hit && room < s.length) {
        hit = true;
        over();
        await reader.cancel().catch(() => {});
        break;
      }
    }
    if (!hit) text += decoder.decode(); // a multi-byte char split across the last chunks
  })();
  return {
    done,
    get text() {
      return text;
    },
    cancel: () => reader.cancel().catch(() => {}),
  };
}

// ---- static device/flashing/serial/motion guard (docs/plan-safeguards.md §2.2) ----
// Refused before spawn: hardware flashing, serial/terminal/bus access, block-device writes, and device-node
// references/redirections are never allowed, regardless of shell approval mode.
const FLASHING_TOOLS: Readonly<Record<string, true>> = {
  avrdude: true,
  esptool: true,
  "esptool.py": true,
  openocd: true,
  "st-flash": true,
  stm32flash: true,
  "dfu-util": true,
  bossac: true,
  nrfjprog: true,
  pyocd: true,
  "probe-rs": true,
  jlink: true,
  jlinkexe: true,
  flashrom: true,
  picotool: true,
  teensy_loader_cli: true,
};
const SERIAL_DEVICE_TOOLS: Readonly<Record<string, true>> = {
  picocom: true,
  minicom: true,
  stty: true,
  cu: true,
  tio: true,
};
const BUS_ACTUATOR_TOOLS: Readonly<Record<string, true>> = {
  cansend: true,
  cangen: true,
  canplayer: true,
  gpioset: true,
  i2cset: true,
};
const SAFE_ENUMERATION_COMMANDS: Readonly<Record<string, true>> = {
  ls: true,
  stat: true,
  file: true,
  lsusb: true,
  lspci: true,
  udevadm: true,
  readlink: true,
  realpath: true,
  echo: true,
  printf: true,
};
const DD_SAFE_OF: Readonly<Record<string, true>> = {
  "/dev/null": true,
  "/dev/zero": true,
  "/dev/stdout": true,
  "/dev/stderr": true,
};
// POSIX hardware/serial/block device nodes. The leading boundary rejects in-repo lookalikes such as
// `docs/dev/ttyUSB0.md`, while still matching paths after `=`, quotes, spaces, or parentheses.
const POSIX_DEVICE_PATH_RE =
  /(?:^|[^A-Za-z0-9_.-])(\/dev\/(?:ttyUSB|ttyACM|ttyS|ttyAMA|cu\.|hidraw|spidev|i2c-|gpiochip|sd(?:[a-z]|[*?[])|nvme|disk|rdisk|mmcblk)[^\s"'`;|&<>]*)/i;
// Windows `\\.\COM3` / `\\.\PhysicalDrive0` device namespace and standalone `COM1`–`COM99` (including `COM12:`).
const WINDOWS_DEVICE_PATH_RE = /\\\\\.\\(?:COM|PhysicalDrive)\d*/i;
const WINDOWS_COM_RE = /(?:^|[^A-Za-z0-9_./-])COM(?:[1-9]|[1-9]\d)(?![A-Za-z0-9_.])/i;

function matchDevicePath(raw: string): string | undefined {
  for (const token of raw === stripBackslash(raw) ? [raw] : [raw, stripBackslash(raw)]) {
    const posix = POSIX_DEVICE_PATH_RE.exec(token);
    if (posix) return posix[1];
    const winNs = WINDOWS_DEVICE_PATH_RE.exec(token);
    if (winNs) return winNs[0];
    const com = WINDOWS_COM_RE.exec(token);
    if (com) {
      const start = com[0].toUpperCase().indexOf("COM");
      return com[0].slice(start).replace(/[^A-Za-z0-9].*$/, "");
    }
  }
  return undefined;
}

function scanDevicePaths(tokens: string[], hereStrings: string[] = []): string | undefined {
  for (const token of tokens) {
    const hit = matchDevicePath(token);
    if (hit) return `serial/hardware device access (${hit})`;
  }
  for (const hs of hereStrings) {
    const hit = matchDevicePath(hs);
    if (hit) return `serial/hardware device access (${hit})`;
  }
  return undefined;
}

// A redirection target pointing at a hardware device node is always blocked, even for `ls`, `echo`, or an empty
// executable (`> /dev/ttyUSB0`). Here-docs/here-strings are not file redirections and are checked with their command.
function deviceRedirectionHit(seg: SegTok[]): string | undefined {
  for (let j = 0; j < seg.length; j++) {
    const tok = seg[j]!;
    if (!tok.redir) continue;
    if (REDIR_SELF.test(tok.text)) continue;
    if (/^\d*<<(?:<|-)?$/.test(tok.text)) continue;
    const target = j + 1 < seg.length && !seg[j + 1]!.redir ? seg[j + 1]!.text : undefined;
    if (!target) continue;
    const hit = matchDevicePath(target);
    if (hit) return `serial/hardware device access (${hit})`;
  }
  return undefined;
}

function hasTokenSeq(tokens: string[], seq: string[]): boolean {
  for (let i = 0; i + seq.length <= tokens.length; i++) {
    let ok = true;
    for (let k = 0; k < seq.length; k++) {
      if (tokens[i + k] !== seq[k]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function judgeDeviceEnv(
  tokens: string[],
  depth = 0,
  hereStrings: string[] = [],
  prevPipeTokens?: string[],
): string | undefined {
  if (depth > 4) return undefined;
  let i = 0;
  while (i < tokens.length) {
    const raw = tokens[i]!;
    const t = stripBackslash(raw);
    if (t === "--") {
      i++;
      break;
    }
    if (t === "-") {
      i++;
      continue;
    }
    if (t === "-S" || t === "--split-string") {
      if (i + 1 < tokens.length) {
        const payload = tokens[i + 1]!;
        const direct = findDeviceCommand(payload);
        if (direct) return direct;
        const words = splitEnvString(payload);
        return judgeDeviceEnv([...words, ...tokens.slice(i + 2)], depth + 1, hereStrings, prevPipeTokens);
      }
      i += 2;
      continue;
    }
    if (t.startsWith("--split-string=")) {
      const eq = raw.indexOf("=");
      const at = raw.indexOf("--split-string=");
      const payload = at >= 0 ? raw.slice(at + "--split-string=".length) : eq >= 0 ? raw.slice(eq + 1) : t.slice(15);
      const direct = findDeviceCommand(payload);
      if (direct) return direct;
      const words = splitEnvString(payload);
      return judgeDeviceEnv([...words, ...tokens.slice(i + 1)], depth + 1, hereStrings, prevPipeTokens);
    }
    if (t === "-u" || t === "--unset" || t === "-C" || t === "--chdir" || t === "-a" || t === "--argv0") {
      i += 2;
      continue;
    }
    if (t.startsWith("--")) {
      i++;
      continue;
    }
    if (!t.startsWith("-")) break;
    if (t.length > 1) {
      let step = 1;
      for (let k = 1; k < t.length; k++) {
        const ch = t[k]!;
        if (ch === "S") {
          const sIdx = raw.indexOf("S");
          const payload = k < t.length - 1 ? (sIdx >= 0 ? raw.slice(sIdx + 1) : t.slice(k + 1)) : tokens[i + 1];
          const nextIdx = k < t.length - 1 ? i + 1 : i + 2;
          if (payload !== undefined) {
            const direct = findDeviceCommand(payload);
            if (direct) return direct;
            const words = splitEnvString(payload);
            return judgeDeviceEnv([...words, ...tokens.slice(nextIdx)], depth + 1, hereStrings, prevPipeTokens);
          }
          step = nextIdx - i;
          break;
        }
        if (ch === "u" || ch === "C" || ch === "a") {
          step = k < t.length - 1 ? 1 : 2;
          break;
        }
      }
      i += step;
      continue;
    }
    i++;
  }
  while (i < tokens.length && ASSIGNMENT.test(tokens[i]!)) i++;
  return i < tokens.length ? judgeDeviceTokens(tokens.slice(i), hereStrings, prevPipeTokens) : undefined;
}

function judgeDeviceXargs(tokens: string[], hereStrings: string[] = [], prevPipeTokens?: string[]): string | undefined {
  const i = skipFlags(tokens, 0, XARGS_VALUE_FLAGS);
  if (i >= tokens.length) return undefined; // bare `xargs` defaults to `echo`
  const sub = tokens.slice(i);
  const hit = judgeDeviceTokens(sub, hereStrings, prevPipeTokens);
  if (hit) return hit;
  // Piped device paths (e.g. `echo /dev/ttyUSB0 | xargs cat`, `find /dev -name ttyUSB0 | xargs cat`)
  // are opened by the xargs target unless it is safe enumeration.
  if (prevPipeTokens?.length) {
    const cands = executableCandidates(sub[0]!);
    if (!cands.some((c) => SAFE_ENUMERATION_COMMANDS[c] === true)) {
      const pipedHit = scanDevicePaths(prevPipeTokens.slice(1));
      if (pipedHit) return `xargs ${pipedHit}`;
      const pipeExeCands = executableCandidates(prevPipeTokens[0]!);
      if (pipeExeCands.includes("find")) {
        for (const raw of prevPipeTokens.slice(1)) {
          const t = stripBackslash(raw);
          if (t === "/dev" || (t.startsWith("/dev/") && !DD_SAFE_OF[t] && t !== "/dev/urandom" && t !== "/dev/stdin")) {
            return `xargs serial/hardware device access (${t})`;
          }
        }
      }
    }
  }
  return undefined;
}

function judgeDeviceDd(tokens: string[]): string | undefined {
  for (const raw of tokens) {
    const t = stripBackslash(raw);
    const of = /^of=(.*)$/i.exec(t);
    if (of) {
      const target = of[1] ?? "";
      if (target.startsWith("/dev/") && DD_SAFE_OF[target] !== true) return `disk/device write (dd of=${target})`;
    }
    const ifMatch = /^if=(.*)$/i.exec(t);
    if (ifMatch) {
      const target = ifMatch[1] ?? "";
      const hit = matchDevicePath(target);
      if (hit) return `serial/hardware device access (${hit})`;
    }
  }
  return undefined;
}

function judgeDeviceFind(tokens: string[]): string | undefined {
  let hasExec = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = stripBackslash(tokens[i]!);
    if (FIND_EXEC_FLAGS[t] === true) {
      hasExec = true;
      const sub: string[] = [];
      let j = i + 1;
      for (; j < tokens.length; j++) {
        const arg = tokens[j]!;
        if (arg === "\\;" || arg === ";" || arg === "+") break;
        sub.push(arg);
      }
      if (sub.length) {
        const hit = judgeDeviceTokens(sub);
        if (hit) return `find -exec ${hit}`;
      }
      i = j;
    }
  }
  if (!hasExec) return undefined; // read-only enumeration without -exec
  const direct = scanDevicePaths(tokens);
  if (direct) return direct;
  for (const raw of tokens) {
    const t = stripBackslash(raw);
    if (t === "/dev" || (t.startsWith("/dev/") && !DD_SAFE_OF[t])) {
      if (t === "/dev/urandom" || t === "/dev/stdin") continue;
      return `serial/hardware device access (${t})`;
    }
  }
  return undefined;
}

function judgeDevicePosixShell(
  tokens: string[],
  hereStrings: string[] = [],
  prevPipeTokens?: string[],
): string | undefined {
  let sawC = false;
  let readStdin = false;
  let operandIdx = tokens.length;
  for (let i = 0; i < tokens.length; i++) {
    const t = stripBackslash(tokens[i]!);
    if (t === "--" || t === "-") {
      operandIdx = i + 1;
      break;
    }
    if (POSIX_SHELL_VALUE_FLAGS[t] === true) {
      i++;
      continue;
    }
    if (t.startsWith("--")) {
      continue;
    }
    if (/^[-+][a-zA-Z]+$/.test(t)) {
      if (t.startsWith("-") && t.includes("s")) readStdin = true;
      if (t.startsWith("-") && t.includes("c")) sawC = true;
      let valArgs = 0;
      for (let k = 1; k < t.length; k++) {
        if (t[k] === "o" || t[k] === "O") valArgs++;
      }
      i += valArgs;
      continue;
    }
    operandIdx = i;
    break;
  }
  if (sawC) {
    return operandIdx < tokens.length ? findDeviceCommand(tokens[operandIdx]!) : undefined;
  }
  const sawScript = !readStdin && operandIdx < tokens.length;
  for (const hs of hereStrings) {
    const hit = findDeviceCommand(hs);
    if (hit) return hit;
  }
  if ((readStdin || !sawScript) && prevPipeTokens && prevPipeTokens.length >= 2) {
    const pipeExe = executable(prevPipeTokens[0]!);
    if (pipeExe === "echo") {
      const start = skipFlags(prevPipeTokens, 1, NO_VALUE_FLAGS);
      const payload = prevPipeTokens.slice(start).join(" ");
      if (payload) {
        const hit = findDeviceCommand(payload);
        if (hit) return hit;
      }
    } else if (pipeExe === "printf") {
      const start = skipFlags(prevPipeTokens, 1, { "-v": true });
      const args = prevPipeTokens.slice(start);
      if (args.length >= 1) {
        const fmt = args[0]!;
        const rest = args.slice(1);
        const rendered = renderPrintf(fmt, rest);
        const hitRendered = findDeviceCommand(rendered);
        if (hitRendered) return hitRendered;
        const hitFmt = findDeviceCommand(unescapePrintf(fmt));
        if (hitFmt) return hitFmt;
        if (rest.length >= 1) {
          const hitJoined = findDeviceCommand(rest.join(" "));
          if (hitJoined) return hitJoined;
          for (const a of rest) {
            const hit = findDeviceCommand(a);
            if (hit) return hit;
          }
        }
      }
    }
  }
  return scanDevicePaths(tokens);
}

function judgeDeviceCmd(tokens: string[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const lower = t.toLowerCase();
    if (lower === "/c" || lower === "/k") {
      const rest = tokens.slice(i + 1).join(" ");
      return rest ? findDeviceCommand(rest) : undefined;
    }
    if ((lower.startsWith("/c") || lower.startsWith("/k")) && t.length > 2) {
      const rest = [t.slice(2), ...tokens.slice(i + 1)].join(" ");
      return rest ? findDeviceCommand(rest) : undefined;
    }
  }
  return scanDevicePaths(tokens);
}

function judgeDevicePowerShell(tokens: string[]): string | undefined {
  let cmdParts: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i]!;
    const lower = stripBackslash(raw).toLowerCase();
    if (lower === "-command" || lower === "-c") {
      cmdParts = tokens.slice(i + 1);
      break;
    }
    if (lower.startsWith("-command:") || lower.startsWith("-c:")) {
      const colon = raw.indexOf(":");
      cmdParts = [colon >= 0 ? raw.slice(colon + 1) : "", ...tokens.slice(i + 1)];
      break;
    }
    if (lower === "-noprofile" || lower === "-noninteractive" || lower === "-nologo") continue;
    if (lower === "-executionpolicy" || lower === "-ep" || lower === "-windowstyle" || lower === "-outputformat") {
      i++;
      continue;
    }
    if (!lower.startsWith("-")) {
      cmdParts = tokens.slice(i);
      break;
    }
  }
  const rest = cmdParts.join(" ");
  if (!rest) return scanDevicePaths(tokens);
  const hit = findDeviceCommand(rest);
  if (hit) return hit;
  return undefined;
}

function judgeDeviceTokens(
  tokens: string[],
  hereStrings: string[] = [],
  prevPipeTokens?: string[],
): string | undefined {
  let i = 0;
  const skipPrefixes = () => {
    while (i < tokens.length) {
      const norm = stripBackslash(tokens[i]!);
      if (ASSIGNMENT.test(norm)) {
        i++;
        continue;
      }
      if (RESERVED_KEYWORDS[norm] === true) {
        i++;
        continue;
      }
      break;
    }
  };
  skipPrefixes();
  while (i < tokens.length) {
    const cands = executableCandidates(tokens[i]!);
    if (cands.includes("xargs")) return judgeDeviceXargs(tokens.slice(i + 1), hereStrings, prevPipeTokens);
    if (cands.includes("env")) return judgeDeviceEnv(tokens.slice(i + 1), 0, hereStrings, prevPipeTokens);
    const wrapper = matchExe(tokens[i]!, WRAPPERS);
    if (!wrapper) break;
    i++;
    i = skipFlags(tokens, i, WRAPPER_VALUE_FLAGS[wrapper] ?? NO_VALUE_FLAGS);
    if (wrapper === "timeout" && i < tokens.length) i++; // skip timeout duration token
    skipPrefixes();
  }
  if (i >= tokens.length) return undefined;
  const exeTok = tokens[i]!;
  const cleanRest = tokens.slice(i + 1);
  const cands = executableCandidates(exeTok);

  const flash = matchExe(exeTok, FLASHING_TOOLS);
  if (flash) return `firmware flashing tool (${flash})`;
  if (cands.includes("arduino-cli")) {
    for (const raw of cleanRest) {
      const t = stripBackslash(raw).toLowerCase();
      if (t === "upload" || t === "burn-bootloader") return `firmware flashing tool (arduino-cli ${t})`;
    }
  }
  if (cands.includes("pio") || cands.includes("platformio")) {
    const name = cands.includes("platformio") ? "platformio" : "pio";
    const words = cleanRest.map((t) => stripBackslash(t));
    for (let k = 0; k < words.length; k++) {
      const t = words[k]!;
      if ((t === "-t" || t === "--target") && words[k + 1] === "upload")
        return `firmware flashing tool (${name} ${t} upload)`;
      if (t === "--target=upload" || t === "-t=upload" || t === "-tupload")
        return `firmware flashing tool (${name} ${t})`;
    }
  }

  const serial = matchExe(exeTok, SERIAL_DEVICE_TOOLS);
  if (serial) return `serial/hardware device tool (${serial})`;
  const bus = matchExe(exeTok, BUS_ACTUATOR_TOOLS);
  if (bus) return `hardware bus/actuator tool (${bus})`;

  const normRest = cleanRest.map((t) => stripBackslash(t));
  if (cands.includes("ros2")) {
    for (const seq of [
      ["topic", "pub"],
      ["action", "send_goal"],
      ["service", "call"],
    ]) {
      if (hasTokenSeq(normRest, seq)) return `hardware motion/bus command (ros2 ${seq.join(" ")})`;
    }
  }
  if (cands.includes("rostopic") && normRest.includes("pub")) return "hardware motion/bus command (rostopic pub)";
  if (cands.includes("rosservice") && normRest.includes("call")) return "hardware motion/bus command (rosservice call)";

  if (cands.includes("dd")) {
    const dd = judgeDeviceDd(cleanRest);
    if (dd) return dd;
    return scanDevicePaths(cleanRest, hereStrings);
  }
  if (cands.includes("eval")) {
    const start = cleanRest[0] && stripBackslash(cleanRest[0]) === "--" ? 1 : 0;
    const body = cleanRest.slice(start).join(" ");
    return body ? findDeviceCommand(body) : undefined;
  }
  if (cands.includes("find")) return judgeDeviceFind(cleanRest);
  if (cands.some((c) => POSIX_SHELLS[c] === true)) return judgeDevicePosixShell(cleanRest, hereStrings, prevPipeTokens);
  if (cands.includes("cmd")) return judgeDeviceCmd(cleanRest);
  if (cands.some((c) => POWERSHELLS[c] === true)) return judgeDevicePowerShell(cleanRest);

  if (cands.some((c) => SAFE_ENUMERATION_COMMANDS[c] === true)) return undefined;

  const direct = scanDevicePaths(cleanRest, hereStrings);
  if (direct) return direct;
  return scanDevicePaths([exeTok]);
}

function judgeDeviceSegment(
  seg: SegTok[],
  cleanTokens: string[],
  hereStrings: string[],
  prevPipeTokens?: string[],
): string | undefined {
  const redir = deviceRedirectionHit(seg);
  if (redir) return redir;
  return judgeDeviceTokens(cleanTokens, hereStrings, prevPipeTokens);
}

// Hardware/flashing/serial/motion/block-device commands, as a concise reason string, or undefined.
export function findDeviceCommand(command: string): string | undefined {
  return scanShellLine(command, findDeviceCommand, judgeDeviceSegment, (inner, kind) => {
    const dev = matchDevicePath(inner);
    if (!dev) return kind;
    if (kind === "$()") return `$(${dev})`;
    if (kind === "``") return `\`${dev}\``;
    if (kind === "<()") return `<(${dev})`;
    return `>(${dev})`;
  });
}

export const shell: Tool<string> = {
  name: "shell",
  description: POSIX_BASH
    ? "Run a shell command (bash) in the working directory. Returns stdout and stderr; a non-zero exit appends 'exit code: N'."
    : "Run a shell command (Bun Shell, a bash-like subset: pipes, &&, $(), 2>&1, if/then work; avoid for loops, heredocs, $(( )), >&2, and '> file 2>&1') in the working directory. Returns stdout and stderr; a non-zero exit appends 'exit code: N'.",
  dangerous: true,
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Command line to run" },
      timeout: { type: "number", description: "Seconds before the command is killed (default 120)" },
    },
    required: ["command"],
  },
  async run(args, { cwd, signal, protectedPaths, privacy }) {
    if (privacy) {
      const g = privacy.canUseShell();
      if (!g.allowed) throw new PrivacySafeError(g.code, g.message);
    }
    const command = str(args, "command");
    if (!command.trim()) throw new Error("command is empty");
    // Refused before any spawn: a deletion command must never run, even if the user picked [a]lways for shell.
    const hit = findDeleteCommand(command);
    if (hit)
      throw new Error(`blocked: file deletion is forbidden in xlr (${hit}). Ask the user to delete files manually.`);
    const deviceHit = findDeviceCommand(command);
    if (deviceHit)
      throw new Error(
        `blocked by policy: hardware/device/flashing access is disabled in xlr (${deviceHit}). Pending separate safety review.`,
      );
    // Models send 0 to mean "no limit"; anything but a positive number falls back to the default.
    const secs = typeof args.timeout === "number" && args.timeout > 0 ? Math.min(args.timeout, MAX_SECS) : 120;
    signal.throwIfAborted(); // a pre-aborted signal must never start the command
    // shortcut: a descendant that escapes the tree (`start /b`, `server &`, setsid) keeps running and may hold the pipes; run() then waits GRACE_MS and returns what it has (a success if the command itself exited). Upgrade by tracking such children (job object / cgroup).
    // POSIX: own process group so one SIGKILL reaches every descendant. Windows: `taskkill /T` walks the tree.
    const posix = process.platform !== "win32";
    // If the xlr config lives inside cwd (or a protected `.env*` exists in cwd or any ancestor), Bun would auto-load it
    // into the child, exposing the key. Disable env-file loading in that case only.
    const configInside = hasProtectedEnvFileAbove(cwd, protectedPaths);
    const noEnv = configInside ? { BUN_OPTIONS: stripBunEnvFileFlags(process.env.BUN_OPTIONS) } : undefined;
    const argv = POSIX_BASH
      ? [POSIX_BASH, "-c", "--", command]
      : [process.execPath, ...(configInside ? ["--no-env-file"] : []), "exec", "--", command];
    const proc = spawnTool(argv, { cwd, env: noEnv, stdout: "pipe", stderr: "pipe", stdin: "ignore", detached: posix });
    let killed: Promise<unknown> = Promise.resolve();
    const kill = () => {
      if (proc.exitCode !== null) return; // its PID may belong to someone else by now, and the tree is orphaned anyway
      try {
        if (posix) process.kill(-proc.pid, "SIGKILL");
        else
          killed = spawnTool(["taskkill", "/T", "/F", "/PID", String(proc.pid)], {
            stdout: "ignore",
            stderr: "ignore",
          }).exited.then((c) => {
            if (c && proc.exitCode === null) proc.kill();
          });
      } catch {
        proc.kill("SIGKILL"); // group kill or taskkill unavailable: at least take down the main process
      }
    };
    let why = "";
    let stopped!: () => void;
    const stopP = new Promise<void>((r) => (stopped = r));
    const stop = (reason: string, evenIfExited = false) => {
      if (why) return; // a second stop (the other pipe's cap, a late abort) must not kill again
      if (proc.exitCode !== null && !evenIfExited) return; // finished: a late timer or abort must not turn a success into a failure
      why = reason;
      if (proc.exitCode !== null) return; // a cut output still has to be reported, but there is nothing left to kill
      kill();
      stopped();
    };
    const timer = setTimeout(() => stop(`timed out after ${secs}s`), secs * 1000);
    const onAbort = () => stop("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    const budget = { chars: 0 };
    const over = () => stop(`output limit reached (${MAX_OUT} chars)`, true); // the text is cut: never silent
    const out = collect(proc.stdout, budget, over);
    const err = collect(proc.stderr, budget, over);
    try {
      // Drain both pipes while waiting, or 64 KB of output on one of them deadlocks the child.
      // An escaped descendant can hold them open forever, so after an exit or a stop wait only GRACE_MS more.
      await Promise.race([
        Promise.all([out.done, err.done, proc.exited]),
        proc.exited.then(() => Bun.sleep(GRACE_MS)),
        stopP.then(() => Bun.sleep(GRACE_MS)),
      ]).catch((e) => {
        kill(); // never leave the child running if reading failed
        throw e;
      });
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      await Promise.race([killed, Bun.sleep(GRACE_MS)]);
      await Promise.all([out.cancel(), err.cancel()]); // no-op on a closed pipe; frees one an escaped descendant holds
      // Keep what was printed before the kill: it shows the model where the command hung.
      const text = out.text + err.text; // already capped at MAX_OUT by the shared budget in collect()
      if (why)
        throw new Error(`command ${why}: ${command}
${text}`);
      return (
        text +
        (proc.exitCode
          ? `
exit code: ${proc.exitCode}`
          : "")
      );
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  },
};
