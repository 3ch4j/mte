// `mte providers ...` CLI subcommand and shared profile helpers. Extracted from src/index.ts.
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { errText } from "./agent.ts";
import { EXTRA_BODY_JSON_HINT, parseExtraBody, sanitizeUrlForError } from "./provider.ts";
import {
  DEFAULT_PROTOCOL, PROTOCOLS, PROVIDER_PRESETS, hostOf, isProtocol, isValidProviderName, loadProviders, maskApiKey,
  presetByName, protocolOf, providersPath, removeProvider, saveProviders, setActiveProvider, upsertProvider,
  validateProfile, type Preset, type Protocol, type ProviderProfile, type ProvidersStore,
} from "./providers.ts";
import { DEFAULT_FORMAT, FORMATS, isFormat, type Format } from "./reasoning.ts";
import { parseKeys, promptEdit, type PromptState } from "./term.ts";
import { clean, formatPresetList, formatProviderDetail, formatProviderList, parseApproval } from "./ui.ts";

const die = (e: unknown, where = ""): never => {
  console.error(`Error: ${clean(errText(e))}${where}`);
  process.exit(1);
};

export const PROVIDERS_USAGE = [
  "usage: mte providers [list | presets | show [name] | use <name>]",
  "       mte providers add [preset-or-name] [--url <url>] [--key <key>] [--auth-header <h>] [--auth-scheme <s>]",
  "                                  [--header <k:v>] [--protocol <chat-completions|responses|anthropic|gemini>]",
  "                                  [--extra-body <json>] [--format <openai|deepseek|openrouter>] [--model <m>] [--use]",
  "       mte providers edit <name> [--url …] [--key …] [--auth-header …] [--auth-scheme …] [--header k:v] [--protocol …] [--extra-body <json>] [--format …] [--model …]",
  "       mte providers remove <name> [--yes]",
].join("\n");

// The masked, header-free line every mutating CLI/REPL command ends with. The key is NEVER printed.
export const profileSaved = (p: ProviderProfile) =>
  `saved provider "${clean(p.name)}" (${clean(hostOf(p.baseUrl))} · key ${maskApiKey(p.apiKey)})`;

export function parseProviderArgs(argv: string[]) {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        url: { type: "string" },
        key: { type: "string" },
        "auth-header": { type: "string" },
        "auth-scheme": { type: "string" },
        header: { type: "string", multiple: true },
        protocol: { type: "string" },
        "extra-body": { type: "string" },
        format: { type: "string" },
        model: { type: "string" },
        use: { type: "boolean" },
        yes: { type: "boolean", short: "y" },
        help: { type: "boolean", short: "h" },
      },
    });
    return { values, positionals };
  } catch (e) {
    return die(e);
  }
}

export function headerFlags(list: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of list ?? []) {
    const i = raw.indexOf(":");
    if (i <= 0) throw new Error("invalid --header (use name:value)");
    const name = raw.slice(0, i).trim();
    const value = raw.slice(i + 1).trim();
    if (!name) throw new Error("invalid --header (the name is empty)");
    const lower = name.toLowerCase();
    for (const k of Object.keys(out)) if (k.toLowerCase() === lower) delete out[k];
    out[name] = value;
  }
  return out;
}

export function profileFrom(
  o: { name: string; preset?: Preset; baseUrl?: string; apiKey?: string; protocol?: Protocol; format?: Format },
): ProviderProfile | string {
  const preset = o.preset;
  if (!isValidProviderName(o.name)) return `invalid provider name "${o.name}" (lowercase letters, digits, dot, dash, underscore; max 48)`;
  if (preset && o.name !== preset.name) return `preset "${preset.name}" cannot be saved under the name "${o.name}"`;
  const baseUrl = o.baseUrl?.trim() || preset?.baseUrl;
  if (!baseUrl) return "a base URL is required (--url <url>)";
  const apiKey = o.apiKey ?? "";
  if (preset?.requiresKey && !apiKey) return `the ${preset.name} preset needs an API key (--key <key>)`;
  const protocol = o.protocol ?? preset?.protocol;
  const profile: ProviderProfile = {
    name: o.name,
    baseUrl,
    apiKey,
    ...(protocol ? { protocol } : {}),
    ...(preset?.authHeader ? { authHeader: preset.authHeader } : {}),
    ...(preset?.authScheme !== undefined ? { authScheme: preset.authScheme } : {}),
    ...(preset?.headers ? { headers: { ...preset.headers } } : {}),
    reasoningFormat: o.format ?? preset?.reasoningFormat ?? DEFAULT_FORMAT,
  };
  const err = validateProfile(profile);
  return err ?? profile;
}

export function protocolFlag(raw: string | undefined): Protocol | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (!isProtocol(v)) throw new Error(`invalid protocol "${clean(raw)}" (use ${PROTOCOLS.join(", ")})`);
  return v;
}

export function withFields(
  p: ProviderProfile,
  f: {
    baseUrl?: string; apiKey?: string; protocol?: Protocol; authHeader?: string; authScheme?: string;
    headers?: Record<string, string>; extraBody?: Record<string, unknown>; format?: Format; model?: string;
  },
): ProviderProfile | string {
  const next: ProviderProfile = { ...p };
  if (f.baseUrl !== undefined) next.baseUrl = f.baseUrl;
  if (f.apiKey !== undefined) next.apiKey = f.apiKey;
  if (f.protocol !== undefined) next.protocol = f.protocol;
  if (f.authHeader !== undefined) { if (f.authHeader) next.authHeader = f.authHeader; else delete next.authHeader; }
  if (f.authScheme !== undefined) next.authScheme = f.authScheme;
  if (f.headers !== undefined) { if (Object.keys(f.headers).length) next.headers = f.headers; else delete next.headers; }
  if (f.extraBody !== undefined) { if (Object.keys(f.extraBody).length) next.extraBody = f.extraBody; else delete next.extraBody; }
  if (f.format !== undefined) next.reasoningFormat = f.format;
  if (f.model !== undefined) { if (f.model) next.model = f.model; else delete next.model; }
  const err = validateProfile(next);
  return err ?? next;
}

const out = (s: string) => { void process.stdout.write(s); };

let wizardLines: AsyncIterator<string> | undefined;
let wizardIf: ReturnType<typeof createInterface> | undefined;
const wizardRl = () => (wizardLines ??= (wizardIf = createInterface({ input: process.stdin }))[Symbol.asyncIterator]());

function closeWizard(): void {
  const rl = wizardIf;
  wizardIf = undefined;
  wizardLines = undefined;
  try { rl?.close(); } catch { /* already closed by EOF */ }
}

async function readLine(prefix: string): Promise<string | undefined> {
  const rl = wizardRl();
  out(prefix);
  const r = await rl.next();
  if (r.done) { out("\n"); return undefined; }
  return r.value;
}

async function readMasked(prefix: string): Promise<string | undefined> {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return readLine(prefix);
  closeWizard();
  out(prefix);
  let state: PromptState = { text: "", cursor: 0 };
  const bullets = (s: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)].length;
  const draw = () => out(`\r${prefix}${"•".repeat(bullets(state.text))}\x1b[K`);
  const decoder = new TextDecoder();
  let pending = "";
  return await new Promise<string | undefined>((resolve) => {
    let settled = false;
    let escTimer: ReturnType<typeof setTimeout> | undefined;
    const flushPending = () => {
      pending = "";
      if (escTimer) { clearTimeout(escTimer); escTimer = undefined; }
    };
    const finish = (v: string | undefined): void => {
      if (settled) return;
      settled = true;
      flushPending();
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("close", onEnd);
      process.off("SIGINT", onSigint);
      try { stdin.setRawMode(false); } catch { /* the tty is already gone */ }
      stdin.pause();
      out("\n");
      resolve(v);
    };
    const feed = (): void => {
      const par = parseKeys(pending);
      pending = par.rest;
      for (const k of par.events) {
        const r = promptEdit(state, k);
        state = r.state;
        if (r.cancel) { finish(undefined); return; }
        if (r.submit !== undefined) { finish(r.submit); return; }
        draw();
      }
      if (pending) {
        if (escTimer) clearTimeout(escTimer);
        escTimer = setTimeout(() => { const p = pending; flushPending(); if (p === "\x1b") finish(undefined); }, 50);
      }
    };
    function onData(chunk: Buffer): void {
      pending += decoder.decode(chunk, { stream: true });
      feed();
    }
    const onEnd = () => finish(undefined);
    const onSigint = () => finish(undefined);
    stdin.setRawMode(true);
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("close", onEnd);
    process.on("SIGINT", onSigint);
    stdin.resume();
    draw();
  });
}

const wired = (p: ProviderProfile) =>
  `provider "${clean(p.name)}" is active: mte now uses ${clean(hostOf(p.baseUrl))}${p.model ? ` · model ${clean(p.model)}` : ""}`;

export async function providersCli(argv: string[]): Promise<number> {
  const { values, positionals } = parseProviderArgs(argv);
  const [sub = "list", ...rest] = positionals;
  const file = providersPath();
  try {
    if (values.help || sub === "help") {
      out(`${PROVIDERS_USAGE}\n`);
      return 0;
    }
    const loaded = await loadProviders(file);
    if (loaded.warning) out(`⚠ ${loaded.warning}\n`);
    const store = loaded.store;
    switch (sub) {
      case "list":
        out(`${formatProviderList(store, undefined, Boolean(process.stdout.isTTY) && !process.env.NO_COLOR)}\n`);
        return 0;
      case "presets":
        out(`${formatPresetList(Boolean(process.stdout.isTTY) && !process.env.NO_COLOR)}\n`);
        return 0;
      case "show": {
        const name = rest[0] ?? store.active;
        if (!name) throw new Error(store.providers.length ? "usage: mte providers show <name>" : "no saved providers; add one with `mte providers add`");
        const p = store.providers.find((x) => x.name === name);
        if (!p) throw new Error(`no provider "${name}" (see \`mte providers list\`)`);
        out(`${formatProviderDetail(p, Boolean(process.stdout.isTTY) && !process.env.NO_COLOR)}\n`);
        return 0;
      }
      case "use": {
        const name = rest[0];
        if (!name) throw new Error("usage: mte providers use <name>");
        const next = setActiveProvider(store, name);
        await saveProviders(file, next);
        out(`active provider: ${clean(name)}\n`);
        return 0;
      }
      case "remove":
      case "rm": {
        const name = rest[0];
        if (!name) throw new Error("usage: mte providers remove <name> [--yes]");
        const victim = store.providers.find((x) => x.name === name);
        if (!victim) throw new Error(`no provider "${name}" (see \`mte providers list\`)`);
        if (!values.yes) {
          const answer = await readLine(`remove provider "${clean(victim.name)}" (${clean(hostOf(victim.baseUrl))}) and its key? [y/N] `);
          if (parseApproval(answer ?? "") !== "yes") { out("cancelled\n"); return 0; }
        }
        await saveProviders(file, removeProvider(store, victim.name));
        out(`removed provider "${clean(victim.name)}"\n`);
        return 0;
      }
      case "add":
      case "edit":
        return sub === "add" ? await providersAdd(file, store, rest[0], values) : await providersEdit(file, store, rest[0], values);
      default:
        throw new Error(`unknown command "${clean(sub)}"\n${PROVIDERS_USAGE}`);
    }
  } catch (e) {
    return die(e, ` (${file})`);
  }
}

async function providersAdd(file: string, store: ProvidersStore, arg: string | undefined, f: ReturnType<typeof parseProviderArgs>["values"]): Promise<number> {
  if (f.format !== undefined && !isFormat(f.format)) throw new Error(`invalid --format "${clean(f.format)}" (use ${FORMATS.join(", ")})`);
  const protocol = protocolFlag(f.protocol);
  const preset = arg === undefined ? undefined : presetByName(arg);
  const name = preset?.name ?? arg ?? "";
  if (name && !isValidProviderName(name)) throw new Error(`invalid provider name "${clean(name)}" (lowercase letters, digits, dot, dash, underscore; max 48)`);
  const flagged = name !== "" && (f.url !== undefined || preset !== undefined || f.key !== undefined || protocol !== undefined || f["extra-body"] !== undefined);
  let profile: ProviderProfile;
  if (flagged) {
    const made = profileFrom({ name, preset, baseUrl: f.url, apiKey: f.key?.trim(), protocol, format: f.format });
    if (typeof made === "string") throw new Error(made);
    profile = made;
    if (f["auth-header"] !== undefined) profile.authHeader = f["auth-header"];
    if (f["auth-scheme"] !== undefined) profile.authScheme = f["auth-scheme"];
    const headers = headerFlags(f.header);
    if (f.header !== undefined) profile.headers = headers;
    if (f["extra-body"] !== undefined) {
      const extraBody = parseExtraBody(f["extra-body"], "extraBody", EXTRA_BODY_JSON_HINT, profile.protocol);
      if (Object.keys(extraBody).length) profile.extraBody = extraBody; else delete profile.extraBody;
    }
    if (f.model !== undefined) profile.model = f.model;
    if (profile.authHeader === "") delete profile.authHeader;
    if (profile.headers && !Object.keys(profile.headers).length) delete profile.headers;
    const err = validateProfile(profile);
    if (err) throw new Error(err);
  } else {
    out(`Adding a provider (Enter keeps the value shown, Ctrl+C stops)\n`);
    let pick = arg;
    if (!pick) {
      out(`presets: ${PROVIDER_PRESETS.map((p) => p.name).join(", ")}\n`);
      const answer = await readLine("preset or name [custom]: ");
      if (answer === undefined) return 0;
      pick = answer.trim() || "custom";
    }
    const chosen = presetByName(pick);
    let pname = chosen?.name ?? (pick === "custom" ? "" : pick);
    if (!pname) {
      const answer = await readLine("name: ");
      if (answer === undefined) return 0;
      pname = answer.trim();
    }
    if (!isValidProviderName(pname)) throw new Error(`invalid provider name "${clean(pname)}" (lowercase letters, digits, dot, dash, underscore; max 48)`);
    const url = await readLine(`base URL [${chosen?.baseUrl ?? ""}]: `);
    if (url === undefined) return 0;
    const baseUrl = url.trim() || chosen?.baseUrl;
    if (!baseUrl) throw new Error("a base URL is required");
    const key = await readMasked("API key (hidden, Enter for none): ");
    if (key === undefined) return 0;
    const apiKey = key.trim();
    if (chosen?.requiresKey && !apiKey) throw new Error(`the ${chosen.name} preset needs an API key`);
    profile = {
      name: pname,
      baseUrl,
      apiKey,
      ...(chosen?.protocol ? { protocol: chosen.protocol } : {}),
      ...(chosen?.authHeader ? { authHeader: chosen.authHeader } : {}),
      ...(chosen?.authScheme !== undefined ? { authScheme: chosen.authScheme } : {}),
      ...(chosen?.headers ? { headers: { ...chosen.headers } } : {}),
      reasoningFormat: chosen?.reasoningFormat ?? DEFAULT_FORMAT,
    };
    const headerBefore = profile.authHeader;
    const header = await readLine(`auth header [${profile.authHeader ?? "Authorization"}]: `);
    if (header === undefined) return 0;
    if (header.trim()) {
      if (header.trim().toLowerCase() === "authorization") delete profile.authHeader;
      else profile.authHeader = header.trim();
    }
    if ((profile.authHeader ?? undefined) !== headerBefore) delete profile.authScheme;
    const schemeDefault = profile.authHeader ? "(none)" : "Bearer";
    const scheme = await readLine(`auth scheme [${schemeDefault}]: `);
    if (scheme === undefined) return 0;
    if (scheme.trim().toLowerCase() === "none") profile.authScheme = "";
    else if (scheme.trim()) profile.authScheme = scheme.trim();
    const protocolAnswer = await readLine(`protocol [${protocolOf(profile)}]: `);
    if (protocolAnswer === undefined) return 0;
    if (protocolAnswer.trim()) {
      const p = protocolAnswer.trim().toLowerCase();
      if (!isProtocol(p)) throw new Error(`invalid protocol "${clean(protocolAnswer)}" (use ${PROTOCOLS.join(", ")})`);
      profile.protocol = p;
    }
    if (protocolOf(profile) === DEFAULT_PROTOCOL) {
      const format = await readLine(`format [${profile.reasoningFormat}]: `);
      if (format === undefined) return 0;
      const fmt = format.trim();
      if (fmt) {
        if (!isFormat(fmt)) throw new Error(`invalid format "${clean(fmt)}" (use ${FORMATS.join(", ")})`);
        profile.reasoningFormat = fmt;
      }
    }
    const model = await readLine("default model [none]: ");
    if (model === undefined) return 0;
    if (model.trim()) profile.model = model.trim();
    const err = validateProfile(profile);
    if (err) throw new Error(err);
  }
  const first = store.providers.length === 0;
  const next = upsertProvider(store, profile, first || Boolean(f.use));
  await saveProviders(file, next);
  out(`${profileSaved(profile)}\n`);
  if (next.active === profile.name) out(`${wired(profile)}\n`);
  return 0;
}

async function providersEdit(file: string, store: ProvidersStore, name: string | undefined, f: ReturnType<typeof parseProviderArgs>["values"]): Promise<number> {
  if (f.format !== undefined && !isFormat(f.format)) throw new Error(`invalid --format "${clean(f.format)}" (use ${FORMATS.join(", ")})`);
  const protocol = protocolFlag(f.protocol);
  const target = name ?? store.active;
  if (!target) throw new Error("usage: mte providers edit <name>");
  const base = store.providers.find((x) => x.name === target);
  if (!base) throw new Error(`no provider "${target}" (see \`mte providers list\`)`);
  const headers = f.header === undefined ? undefined : headerFlags(f.header);
  const flagMode = f.url !== undefined || f.key !== undefined || protocol !== undefined || f["auth-header"] !== undefined
    || f["auth-scheme"] !== undefined || headers !== undefined || f["extra-body"] !== undefined || f.format !== undefined || f.model !== undefined;
  let profile: ProviderProfile;
  if (flagMode) {
    const next = withFields(base, {
      ...(f.url !== undefined && { baseUrl: f.url }),
      ...(f.key !== undefined && { apiKey: f.key.trim() }),
      ...(protocol !== undefined && { protocol }),
      ...(f["auth-header"] !== undefined && { authHeader: f["auth-header"] }),
      ...(f["auth-scheme"] !== undefined && { authScheme: f["auth-scheme"] }),
      ...(headers !== undefined && { headers }),
      ...(f["extra-body"] !== undefined && { extraBody: parseExtraBody(f["extra-body"], "extraBody", EXTRA_BODY_JSON_HINT, protocol ?? base.protocol) }),
      ...(f.format !== undefined && { format: f.format }),
      ...(f.model !== undefined && { model: f.model }),
    });
    if (typeof next === "string") throw new Error(next);
    profile = next;
  } else {
    out(`Editing provider "${clean(base.name)}" (Enter keeps the value shown)\n`);
    const url = await readLine(`base URL [${clean(sanitizeUrlForError(base.baseUrl))}]: `);
    if (url === undefined) return 0;
    const key = await readMasked(`API key [${maskApiKey(base.apiKey)}]: `);
    if (key === undefined) return 0;
    const trimmedKey = key.trim();
    const header = await readLine(`auth header [${base.authHeader ?? "Authorization"}]: `);
    if (header === undefined) return 0;
    const scheme = await readLine(`auth scheme [${base.authScheme !== undefined ? base.authScheme || "none" : "(default)"}]: `);
    if (scheme === undefined) return 0;
    const protocolAnswer = await readLine(`protocol [${protocolOf(base)}]: `);
    if (protocolAnswer === undefined) return 0;
    const typedProtocol = protocolAnswer.trim().toLowerCase();
    if (typedProtocol && !isProtocol(typedProtocol)) throw new Error(`invalid protocol "${clean(protocolAnswer)}" (use ${PROTOCOLS.join(", ")})`);
    const nextProtocol = typedProtocol || protocolOf(base);
    let fmt = "";
    if (nextProtocol === DEFAULT_PROTOCOL) {
      const format = await readLine(`format [${base.reasoningFormat}]: `);
      if (format === undefined) return 0;
      fmt = format.trim();
      if (fmt && !isFormat(fmt)) throw new Error(`invalid format "${clean(fmt)}" (use ${FORMATS.join(", ")})`);
    }
    const model = await readLine(`default model [${base.model ?? "none"}]: `);
    if (model === undefined) return 0;
    const next = withFields(base, {
      ...(url.trim() && { baseUrl: url.trim() }),
      ...(trimmedKey && { apiKey: trimmedKey }),
      ...(typedProtocol && { protocol: typedProtocol as Protocol }),
      ...(header.trim() && { authHeader: header.trim() }),
      ...(scheme.trim() && { authScheme: scheme.trim().toLowerCase() === "none" ? "" : scheme.trim() }),
      ...(fmt && { format: fmt as Format }),
      ...(model.trim() && { model: model.trim() }),
    });
    if (typeof next === "string") throw new Error(next);
    profile = next;
  }
  await saveProviders(file, upsertProvider(store, profile));
  out(`${profileSaved(profile)}\n`);
  return 0;
}
