import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { cutAt, isInside, isProtectedReal, spawnTool, str, type Tool } from "./guard.ts";

const MAX_SECS = 2_147_483; // setTimeout overflows above 2^31-1 ms and fires at once
const GRACE_MS = 1_000; // after a stop, how long to wait for the pipes to close
const ENV_GLOB = new Bun.Glob(".env*"); // one directory's candidates for the env files Bun auto-loads (links and dangling links included)
const MAX_OUT = 1_000_000; // chars collected from both pipes together before the command is stopped
const POSIX_BASH = process.platform !== "win32" ? Bun.which("bash") : null;

// ---- file-deletion guard (docs/plan-glob-and-delete-guard.md §3.3) ----
// `shell` may be marked [a]lways, but "never delete files" is absolute: the command is refused before it spawns.
// Only direct command words are judged; hiding deletion behind an interpreter (`python -c`, `make clean`) is
// deliberately out of scope for V1 (approval plus the system prompt still cover it).
const DELETERS: Readonly<Record<string, true>> = {
  rm: true, rmdir: true, unlink: true, shred: true, del: true, erase: true, rd: true, "remove-item": true,
};
const POWERSHELL_DELETERS: Readonly<Record<string, true>> = { ...DELETERS, ri: true };
const WRAPPERS: Readonly<Record<string, true>> = {
  sudo: true, env: true, command: true, nohup: true, time: true, nice: true, exec: true, builtin: true,
  timeout: true, setsid: true, stdbuf: true, ionice: true, busybox: true, doas: true,
};
const RESERVED_KEYWORDS: Readonly<Record<string, true>> = {
  "!": true, if: true, then: true, elif: true, else: true, do: true, while: true, until: true, coproc: true,
};
const POSIX_SHELLS: Readonly<Record<string, true>> = { sh: true, bash: true, zsh: true, dash: true, ksh: true, ash: true };
const POWERSHELLS: Readonly<Record<string, true>> = { powershell: true, pwsh: true };
const FIND_EXEC_FLAGS: Readonly<Record<string, true>> = { "-exec": true, "-execdir": true, "-ok": true, "-okdir": true };
const NO_VALUE_FLAGS: Readonly<Record<string, true>> = {};
// A wrapper flag that takes the next token as its value, so `sudo -u root rm` judges `rm`, not `root`.
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, Readonly<Record<string, true>>>> = {
  sudo: {
    "-u": true, "--user": true, "-g": true, "--group": true, "-h": true, "--host": true, "-p": true, "--prompt": true,
    "-C": true, "--close-from": true, "-T": true, "--command-timeout": true, "-D": true, "--chdir": true,
    "-R": true, "--chroot": true, "-U": true, "--other-user": true, "-r": true, "--role": true, "-t": true, "--type": true,
  },
  env: { "-u": true, "--unset": true, "-C": true, "--chdir": true },
  time: { "-o": true, "--output": true, "-f": true, "--format": true },
  nice: { "-n": true, "--adjustment": true },
  exec: { "-a": true },
  timeout: { "-k": true, "--kill-after": true, "-s": true, "--signal": true },
  stdbuf: { "-i": true, "--input": true, "-o": true, "--output": true, "-e": true, "--error": true },
  ionice: { "-c": true, "--class": true, "-n": true, "--classdata": true, "-p": true, "--pid": true, "-P": true, "--pgid": true, "-u": true, "--uid": true },
  doas: { "-u": true, "-C": true },
};
const POSIX_SHELL_VALUE_FLAGS: Readonly<Record<string, true>> = {
  "-o": true, "+o": true, "-O": true, "+O": true, "--rcfile": true, "--init-file": true,
};
const XARGS_VALUE_FLAGS: Readonly<Record<string, true>> = {
  "-I": true, "-n": true, "-L": true, "-P": true, "-s": true, "-d": true, "-E": true, "-a": true,
  "--arg-file": true, "--delimiter": true, "--max-args": true, "--max-chars": true, "--max-lines": true, "--max-procs": true, "--replace": true, "--eof": true,
};
const GIT_VALUE_FLAGS: Readonly<Record<string, true>> = {
  "-C": true, "--git-dir": true, "--work-tree": true, "-c": true, "--namespace": true, "--super-prefix": true, "--exec-path": true, "--config-env": true,
};
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const REDIR_SELF = /^\d*(?:>&|<&)(?:\d+|-)$/;
const REDIR_OP = /^\d*(?:&>>?|<<<|<<-|<<|<>|>\||>>|>|<|>&|<&)$/;
const REDIR_TOKEN = /^(?:\d*(?:&>>?|<<<|<<-|<<|<>|>\||>>|>|<|>&|<&))(.*)$/;
const isEnvBasename = (p: string): boolean => {
  const b = basename(p);
  return b === ".env" || b.startsWith(".env.");
};

const stripBackslash = (token: string) => token.replaceAll("\\", "");
const baseNameOf = (token: string) => token.slice(Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\")) + 1).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");

// Candidate executable names: both backslash-unescaped (`/bin/r\m`, `r\m`) and Windows-path basename (`.\rm.exe`, `bin\rm.exe`,
// `System32\cmd.exe`) are inspected so neither POSIX escapes nor Windows relative paths bypass the guard.
const executableCandidates = (token: string): string[] => {
  const unescaped = baseNameOf(stripBackslash(token));
  const winBase = baseNameOf(token);
  return winBase === unescaped ? [unescaped] : [unescaped, winBase];
};

const executable = (token: string) => baseNameOf(token.includes("/") && !/^[A-Za-z]:\\|^\\\\/.test(token) ? stripBackslash(token) : token);

// Skip a run of leading options; `values` names those whose value is the next token. `--` ends the options.
// Follows POSIX getopt for short-flag clusters: the FIRST flag in a cluster that takes a value stops scanning the
// cluster (any remaining chars in the same token are its attached argument, e.g. `sudo -uroot`, `git -Csrc`, `timeout -k1s`).
function skipFlags(tokens: string[], start: number, values: Readonly<Record<string, true>>): number {
  let i = start;
  while (i < tokens.length) {
    const t = stripBackslash(tokens[i]!);
    if (t === "--") return i + 1;
    if (!t.startsWith("-") || t === "-") return i;
    if (values[t] === true) { i += 2; continue; }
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

function judgeEnv(tokens: string[]): string | undefined {
  let i = 0;
  while (i < tokens.length) {
    const t = stripBackslash(tokens[i]!);
    if (t === "--") { i++; break; }
    if (t === "-S" || t === "--split-string") {
      if (i + 1 < tokens.length) {
        const hit = findDeleteCommand(tokens[i + 1]!);
        if (hit) return hit;
      }
      i += 2;
      continue;
    }
    if (t.startsWith("--split-string=")) {
      const hit = findDeleteCommand(t.slice("--split-string=".length));
      if (hit) return hit;
      i++;
      continue;
    }
    if (t === "-u" || t === "--unset" || t === "-C" || t === "--chdir") { i += 2; continue; }
    if (!t.startsWith("-") || t === "-") break;
    if (!t.startsWith("--") && t.length > 1) {
      let step = 1;
      for (let k = 1; k < t.length; k++) {
        const ch = t[k]!;
        if (ch === "S") {
          const payload = k < t.length - 1 ? t.slice(k + 1) : tokens[i + 1];
          if (payload !== undefined) {
            const hit = findDeleteCommand(payload);
            if (hit) return hit;
          }
          step = k < t.length - 1 ? 1 : 2;
          break;
        }
        if (ch === "u" || ch === "C") {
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
  return i < tokens.length ? judgeSegment(tokens.slice(i)) : undefined;
}

function matchExe(token: string, table: Readonly<Record<string, true>>): string | undefined {
  for (const name of executableCandidates(token)) {
    if (table[name] === true) return name;
  }
  return undefined;
}

// Consume one redirection starting at tokens[i] (if present). Returns tokens consumed (0 if not a redirection).
function consumeRedir(tokens: string[], i: number, hereStrings?: string[]): number {
  const norm = stripBackslash(tokens[i]!);
  if (REDIR_SELF.test(norm)) return 1;
  if (REDIR_OP.test(norm)) {
    const isHereStr = norm.startsWith("<<<") || /^\d+<<</.test(norm);
    if (isHereStr && hereStrings && i + 1 < tokens.length) hereStrings.push(tokens[i + 1]!);
    return i + 1 < tokens.length ? 2 : 1;
  }
  const redir = REDIR_TOKEN.exec(norm);
  if (redir) {
    const isHereStr = norm.startsWith("<<<") || /^\d+<<</.test(norm);
    const rest = redir[1] ?? "";
    if (rest.length > 0) {
      if (isHereStr && hereStrings) hereStrings.push(rest);
      return 1;
    }
    if (isHereStr && hereStrings && i + 1 < tokens.length) hereStrings.push(tokens[i + 1]!);
    return i + 1 < tokens.length ? 2 : 1;
  }
  return 0;
}

// One command's words, judged for the executable and for the forms that hide it (`xargs`, git/find subcommands).
// Returns the blocked command as the model wrote it, or undefined when the command is unrelated to deletion.
function judgeSegment(tokens: string[], prevPipeTokens?: string[]): string | undefined {
  let i = 0;
  const hereStrings: string[] = [];
  const skipPrefixes = () => {
    while (i < tokens.length) {
      const norm = stripBackslash(tokens[i]!);
      if (ASSIGNMENT.test(norm)) { i++; continue; }
      if (RESERVED_KEYWORDS[norm] === true) { i++; continue; }
      const redirLen = consumeRedir(tokens, i, hereStrings);
      if (redirLen > 0) { i += redirLen; continue; }
      break;
    }
  };
  skipPrefixes();
  while (i < tokens.length) {
    const cands = executableCandidates(tokens[i]!);
    if (cands.includes("xargs")) return judgeXargs(tokens.slice(i + 1));
    if (cands.includes("env")) return judgeEnv(tokens.slice(i + 1));
    const wrapper = matchExe(tokens[i]!, WRAPPERS);
    if (!wrapper) break;
    i++;
    i = skipFlags(tokens, i, WRAPPER_VALUE_FLAGS[wrapper] ?? NO_VALUE_FLAGS);
    if (wrapper === "timeout" && i < tokens.length) i++; // skip timeout duration token
    skipPrefixes(); // `env FOO=1 rm` or `sudo if ...`
  }
  if (i >= tokens.length) return undefined;
  const exeTok = tokens[i]!;
  const rest = tokens.slice(i + 1);
  // Strip mid/trailing redirections and collect here-strings (e.g. `bash 2>&1 <<< "rm foo"`).
  const cleanRest: string[] = [];
  for (let j = 0; j < rest.length; ) {
    const redirLen = consumeRedir(rest, j, hereStrings);
    if (redirLen > 0) { j += redirLen; continue; }
    cleanRest.push(rest[j]!);
    j++;
  }
  const cleanPrev = prevPipeTokens ? (() => {
    const out: string[] = [];
    for (let j = 0; j < prevPipeTokens.length; ) {
      const redirLen = consumeRedir(prevPipeTokens, j);
      if (redirLen > 0) { j += redirLen; continue; }
      out.push(prevPipeTokens[j]!);
      j++;
    }
    return out;
  })() : undefined;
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
  if (cands.some((c) => POSIX_SHELLS[c] === true)) return judgePosixShell(cleanRest, hereStrings, cleanPrev);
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

function judgePosixShell(tokens: string[], hereStrings: string[] = [], prevPipeTokens?: string[]): string | undefined {
  let sawScript = false;
  let readStdin = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = stripBackslash(tokens[i]!);
    if (t === "--" || t === "-") {
      if (!readStdin && i + 1 < tokens.length) sawScript = true;
      break;
    }
    if (POSIX_SHELL_VALUE_FLAGS[t] === true) {
      i++;
      continue;
    }
    if (/^-[a-zA-Z]+$/.test(t)) {
      if (t.includes("s")) readStdin = true;
      let valArgs = 0;
      for (let k = 1; k < t.length; k++) {
        if (t[k] === "o" || t[k] === "O") valArgs++;
      }
      if (t.includes("c")) {
        let next = i + 1 + valArgs;
        while (next < tokens.length) {
          const opt = stripBackslash(tokens[next]!);
          if (opt === "--" || opt === "-") next++;
          else break;
        }
        if (next < tokens.length) return findDeleteCommand(tokens[next]!);
        return undefined;
      }
      i += valArgs;
      continue;
    }
    if (t.startsWith("+")) continue;
    if (!readStdin) sawScript = true;
    break;
  }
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
      if (args.length === 1) {
        const hit = findDeleteCommand(args[0]!);
        if (hit) return hit;
      } else if (args.length >= 2) {
        const joined = args.slice(1).join(" ");
        const hitJoined = findDeleteCommand(joined);
        if (hitJoined) return hitJoined;
        for (const a of args.slice(1)) {
          const hit = findDeleteCommand(a);
          if (hit) return hit;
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

function judgePowerShell(tokens: string[]): string | undefined {
  let cmdParts: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i]!;
    const lower = stripBackslash(raw).toLowerCase();
    if (lower === "-command" || lower === "-c") {
      cmdParts = tokens.slice(i + 1);
      break;
    }
    if (lower.startsWith("-command:")) {
      cmdParts = [raw.slice("-command:".length), ...tokens.slice(i + 1)];
      break;
    }
    if (lower.startsWith("-c:")) {
      cmdParts = [raw.slice("-c:".length), ...tokens.slice(i + 1)];
      break;
    }
    if (lower === "-noprofile" || lower === "-noninteractive" || lower === "-nologo") continue;
    if (lower === "-executionpolicy" || lower === "-ep" || lower === "-windowstyle" || lower === "-outputformat") { i++; continue; }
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
  for (const part of rest.split(/[;\n|&{}()]+/)) {
    const first = part.trim().split(/\s+/)[0];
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
    else if (caseDepth > 0 && word === "esac") { caseDepth--; inCasePattern = caseDepth > 0; }
    word = "";
  };
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\") {
      if (s[i + 1] === "\n") { i += 2; continue; }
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
        else if (s[j] === "'") { j++; break; }
        else j++;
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
        else if (s[j] === c) { j++; break; }
        else j++;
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

// The deletion commands in a shell line, as written (e.g. "rm", "git rm", "find -delete"), or undefined.
// Segments split on unquoted `; && || | & \n ( ) { }`; quotes hide words, but `$(...)` and backticks still run.
export function findDeleteCommand(command: string): string | undefined {
  let tokens: string[] = [];
  let prevPipeTokens: string[] | undefined;
  let word = "";
  let hasWord = false;
  const endWord = () => {
    if (!hasWord) return;
    tokens.push(word);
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
    const hit = judgeSegment(seg, prevPipeTokens);
    prevPipeTokens = isSinglePipe ? seg : undefined;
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
        if (d === "'") { i++; break; }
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
          if (n === "\n") { i += 2; continue; }
          word += n === "$" || n === "`" || n === '"' || n === "\\" ? n : d + n; // keep Windows path separators
          i += 2;
          continue;
        }
        if (d === "$" && command[i + 1] === "(") {
          const [inner, next] = readDollarParen(command, i);
          const hit = findDeleteCommand(inner); // a substitution runs even inside double quotes
          if (hit) return hit;
          word += "$()"; // unknown until run; only the subcommand itself is judged
          i = next;
          continue;
        }
        if (d === "`") {
          const [inner, next] = readBacktick(command, i);
          const hit = findDeleteCommand(inner);
          if (hit) return hit;
          word += "``";
          i = next;
          continue;
        }
        word += d;
        i++;
      }
    } else if (c === "\\") {
      if (command[i + 1] === "\n") { i += 2; continue; } // line continuation
      word += c + (command[i + 1] ?? ""); // `\rm` reaches the basename check, `C:\bin\rm` keeps its separators
      hasWord = true;
      i += 2;
    } else if (c === "$" && command[i + 1] === "(") {
      const [inner, next] = readDollarParen(command, i);
      const hit = findDeleteCommand(inner);
      if (hit) return hit;
      word += "$()";
      hasWord = true;
      i = next;
    } else if (c === "`") {
      const [inner, next] = readBacktick(command, i);
      const hit = findDeleteCommand(inner);
      if (hit) return hit;
      word += "``";
      hasWord = true;
      i = next;
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
    } else if (!hasWord && c === "#") {
      const nl = command.indexOf("\n", i + 1);
      i = nl === -1 ? command.length : nl;
    } else if (
      c === ">" || c === "<" || (c === "&" && command[i + 1] === ">")
    ) {
      // Tokenize redirection operators atomically BEFORE `&`/`|` segment splitting so `2>&1`, `>&2`, `>|`, `&>`, `<<<`
      // never break the segment apart.
      let op = "";
      for (const cand of ["&>>", "&>", "<<<", "<<-", "<<", ">>", "<>", ">|", ">&", "<&", ">", "<"]) {
        if (command.startsWith(cand, i)) { op = cand; break; }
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
        let j = i;
        while (j < command.length && /[0-9-]/.test(command[j]!)) j++;
        if (j > i) { tok += command.slice(i, j); i = j; }
      }
      tokens.push(tok);
    } else if (c === "|") {
      const isDouble = command[i + 1] === "|";
      const hit = endSegment(!isDouble);
      if (hit) return hit;
      i += isDouble ? 2 : 1;
    } else if (c === ";" || c === "&" || c === "\n" || c === "(" || c === ")" || c === "{" || c === "}") {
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
  return { done, get text() { return text; }, cancel: () => reader.cancel().catch(() => {}) };
}

export const shell: Tool = {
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
  async run(args, { cwd, signal, protectedPaths }) {
    const command = str(args, "command");
    if (!command.trim()) throw new Error("command is empty");
    // Refused before any spawn: a deletion command must never run, even if the user picked [a]lways for shell.
    const hit = findDeleteCommand(command);
    if (hit) throw new Error(`blocked: file deletion is forbidden in mte (${hit}). Ask the user to delete files manually.`);
    // Models send 0 to mean "no limit"; anything but a positive number falls back to the default.
    const secs = typeof args.timeout === "number" && args.timeout > 0 ? Math.min(args.timeout, MAX_SECS) : 120;
    signal.throwIfAborted(); // a pre-aborted signal must never start the command
    // shortcut: a descendant that escapes the tree (`start /b`, `server &`, setsid) keeps running and may hold the pipes; run() then waits GRACE_MS and returns what it has (a success if the command itself exited). Upgrade by tracking such children (job object / cgroup).
    // POSIX: own process group so one SIGKILL reaches every descendant. Windows: `taskkill /T` walks the tree.
    const posix = process.platform !== "win32";
    // If the mte config lives inside cwd, Bun would auto-load it (and any cwd `.env`) into the child, exposing the
    // key. Disable env-file loading in that case only: a config elsewhere leaves the project's own `.env` behavior alone.
    const root = (() => { try { return realpathSync.native(cwd); } catch { return cwd; } })();
    // `bun run <script>` also loads the `.env` files next to the nearest package.json above cwd, so an env file in cwd
    // or any ancestor counts. It can be the config itself or a link to a config kept outside (dotfile managers,
    // `--config` through a link): Bun loads the linked file just the same, so a Bun env-file name that resolves to a
    // protected real path counts too.
    const envFileAbove = () => {
      if (!protectedPaths?.length) return false;
      for (let dir = root, up = ""; dir !== up; up = dir, dir = dirname(dir)) {
        let names: string[];
        try { names = [...ENV_GLOB.scanSync({ cwd: dir, dot: true, onlyFiles: false })]; } catch { continue; } // absent or unreadable dir: nothing to load from it
        const hit = names.some((n) => {
          if (n !== ".env" && !n.startsWith(".env.")) return false;
          try { return isProtectedReal(realpathSync.native(join(dir, n)), protectedPaths); } catch { return false; } // a dangling link loads nothing
        });
        if (hit) return true;
      }
      return false;
    };
    const configInside = (protectedPaths ?? []).some((p) => isInside(root, p) && isEnvBasename(p)) || envFileAbove();
    const stripEnvFile = (opts: string | undefined): string => {
      if (!opts) return "--no-env-file";
      const kept: string[] = [];
      const tokens = opts.split(/\s+/).filter(Boolean);
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i]!;
        if (t === "--env-file") { i++; continue; }
        if (t.startsWith("--env-file=")) continue;
        if (t === "--no-env-file") continue;
        kept.push(t);
      }
      kept.push("--no-env-file");
      return kept.join(" ");
    };
    const noEnv = configInside ? { BUN_OPTIONS: stripEnvFile(process.env.BUN_OPTIONS) } : undefined;
    const argv = POSIX_BASH
      ? [POSIX_BASH, "-c", "--", command]
      : [process.execPath, ...(configInside ? ["--no-env-file"] : []), "exec", "--", command];
    const proc = spawnTool(argv, { cwd, env: noEnv, stdout: "pipe", stderr: "pipe", stdin: "ignore", detached: posix });
    let killed: Promise<unknown> = Promise.resolve();
    const kill = () => {
      if (proc.exitCode !== null) return; // its PID may belong to someone else by now, and the tree is orphaned anyway
      try {
        if (posix) process.kill(-proc.pid, "SIGKILL");
        else killed = spawnTool(["taskkill", "/T", "/F", "/PID", String(proc.pid)], { stdout: "ignore", stderr: "ignore" }).exited.then((c) => { if (c && proc.exitCode === null) proc.kill(); });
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
      if (why) throw new Error(`command ${why}: ${command}
${text}`);
      return text + (proc.exitCode ? `
exit code: ${proc.exitCode}` : "");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  },
};
