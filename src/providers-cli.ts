// `xlr providers ...` CLI subcommand and shared profile helpers. Extracted from src/index.ts.
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { errText } from "./agent.ts";
import {
  formatModelDetails,
  type ModelInfo,
  originOf,
  stripUrlQuery,
  suggestProfileName,
  validateDiscoveryUrl,
  validateManualModelId,
} from "./model-info.ts";
import {
  classifyDiscoveryError,
  discoverModels,
  EXTRA_BODY_JSON_HINT,
  EXTRA_HEADERS_JSON_HINT,
  isDiscoveryError,
  makeDiscoveryError,
  parseExtraBody,
  parseExtraHeaders,
} from "./provider.ts";
import {
  DEFAULT_PROTOCOL,
  hostOf,
  isProtocol,
  isValidProviderName,
  loadProviders,
  maskApiKey,
  mergeEditedProfile,
  PROTOCOLS,
  PROVIDER_PRESETS,
  type Preset,
  type Protocol,
  type ProviderProfile,
  type ProvidersStore,
  presetByName,
  protocolOf,
  providersPath,
  removeProvider,
  saveProviders,
  setActiveProvider,
  upsertProvider,
  validateProfile,
} from "./providers.ts";
import { DEFAULT_FORMAT, FORMATS, type Format, isFormat } from "./reasoning.ts";
import { type PromptState, parseKeys, promptEdit } from "./term.ts";
import { clean, formatPresetList, formatProviderDetail, formatProviderList, parseApproval } from "./ui.ts";

const die = (e: unknown, where = ""): never => {
  console.error(`Error: ${clean(errText(e))}${where}`);
  process.exit(1);
};

export const PROVIDERS_USAGE = [
  "usage: xlr providers [list | presets | show [name] | use <name>]",
  "       xlr providers add [preset-or-name] [--url <url>] [--key <key>] [--auth-header <h>] [--auth-scheme <s>]",
  "                                  [--header <k:v>] [--protocol <chat-completions|responses|anthropic|gemini>]",
  "                                  [--extra-body <json>] [--format <openai|deepseek|openrouter>] [--model <m>] [--auto-discover|--no-auto-discover] [--use]",
  "       xlr providers edit <name> [--url …] [--key …] [--auth-header …] [--auth-scheme …] [--header k:v] [--protocol …] [--extra-body <json>] [--format …] [--model …] [--auto-discover|--no-auto-discover]",
  "       xlr providers remove <name> [--yes]",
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
        "auto-discover": { type: "boolean" },
        "no-auto-discover": { type: "boolean" },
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

export function profileFrom(o: {
  name: string;
  preset?: Preset;
  baseUrl?: string;
  apiKey?: string;
  protocol?: Protocol;
  format?: Format;
}): ProviderProfile | string {
  const preset = o.preset;
  if (!isValidProviderName(o.name))
    return `invalid provider name "${o.name}" (lowercase letters, digits, dot, dash, underscore; max 48)`;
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
    baseUrl?: string;
    apiKey?: string;
    protocol?: Protocol;
    authHeader?: string;
    authScheme?: string;
    headers?: Record<string, string>;
    extraBody?: Record<string, unknown>;
    format?: Format;
    model?: string;
    autoDiscover?: boolean;
  },
): ProviderProfile | string {
  const next: ProviderProfile = { ...p };
  if (f.baseUrl !== undefined) next.baseUrl = f.baseUrl;
  if (f.apiKey !== undefined) next.apiKey = f.apiKey;
  if (f.protocol !== undefined) next.protocol = f.protocol;
  if (f.authHeader !== undefined) {
    if (f.authHeader) next.authHeader = f.authHeader;
    else delete next.authHeader;
  }
  if (f.authScheme !== undefined) next.authScheme = f.authScheme;
  if (f.headers !== undefined) {
    if (Object.keys(f.headers).length) next.headers = f.headers;
    else delete next.headers;
  }
  if (f.extraBody !== undefined) {
    if (Object.keys(f.extraBody).length) next.extraBody = f.extraBody;
    else delete next.extraBody;
  }
  if (f.format !== undefined) next.reasoningFormat = f.format;
  if (f.model !== undefined) {
    if (f.model) next.model = f.model;
    else delete next.model;
  }
  if (f.autoDiscover !== undefined) next.autoDiscover = f.autoDiscover;
  const err = validateProfile(next);
  return err ?? next;
}

const out = (s: string) => {
  void process.stdout.write(s);
};

let wizardLines: AsyncIterator<string> | undefined;
let wizardIf: ReturnType<typeof createInterface> | undefined;
const wizardRl = () => (wizardLines ??= (wizardIf = createInterface({ input: process.stdin }))[Symbol.asyncIterator]());

function closeWizard(): void {
  const rl = wizardIf;
  wizardIf = undefined;
  wizardLines = undefined;
  try {
    rl?.close();
  } catch {
    /* already closed by EOF */
  }
}

async function readLine(prefix: string): Promise<string | undefined> {
  const rl = wizardRl();
  out(prefix);
  const r = await rl.next();
  if (r.done) {
    out("\n");
    return undefined;
  }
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
      if (escTimer) {
        clearTimeout(escTimer);
        escTimer = undefined;
      }
    };
    const finish = (v: string | undefined): void => {
      if (settled) return;
      settled = true;
      flushPending();
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("close", onEnd);
      process.off("SIGINT", onSigint);
      try {
        stdin.setRawMode(false);
      } catch {
        /* the tty is already gone */
      }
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
        if (r.cancel) {
          finish(undefined);
          return;
        }
        if (r.submit !== undefined) {
          finish(r.submit);
          return;
        }
        draw();
      }
      if (pending) {
        if (escTimer) clearTimeout(escTimer);
        escTimer = setTimeout(() => {
          const p = pending;
          flushPending();
          if (p === "\x1b") finish(undefined);
        }, 50);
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
  `provider "${clean(p.name)}" is active: xlr now uses ${clean(hostOf(p.baseUrl))}${p.model ? ` · model ${clean(p.model)}` : ""}`;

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
        if (!name)
          throw new Error(
            store.providers.length
              ? "usage: xlr providers show <name>"
              : "no saved providers; add one with `xlr providers add`",
          );
        const p = store.providers.find((x) => x.name === name);
        if (!p) throw new Error(`no provider "${name}" (see \`xlr providers list\`)`);
        out(`${formatProviderDetail(p, Boolean(process.stdout.isTTY) && !process.env.NO_COLOR)}\n`);
        return 0;
      }
      case "use": {
        const name = rest[0];
        if (!name) throw new Error("usage: xlr providers use <name>");
        const next = setActiveProvider(store, name);
        await saveProviders(file, next);
        out(`active provider: ${clean(name)}\n`);
        return 0;
      }
      case "remove":
      case "rm": {
        const name = rest[0];
        if (!name) throw new Error("usage: xlr providers remove <name> [--yes]");
        const victim = store.providers.find((x) => x.name === name);
        if (!victim) throw new Error(`no provider "${name}" (see \`xlr providers list\`)`);
        if (!values.yes) {
          const answer = await readLine(
            `remove provider "${clean(victim.name)}" (${clean(hostOf(victim.baseUrl))}) and its key? [y/N] `,
          );
          if (parseApproval(answer ?? "") !== "yes") {
            out("cancelled\n");
            return 0;
          }
        }
        await saveProviders(file, removeProvider(store, victim.name));
        out(`removed provider "${clean(victim.name)}"\n`);
        return 0;
      }
      case "add":
      case "edit":
        return sub === "add"
          ? await providersAdd(file, store, rest[0], values)
          : await providersEdit(file, store, rest[0], values);
      default:
        throw new Error(`unknown command "${clean(sub)}"\n${PROVIDERS_USAGE}`);
    }
  } catch (e) {
    return die(e, ` (${file})`);
  }
}

function autoDiscoverFlag(f: ReturnType<typeof parseProviderArgs>["values"]): boolean | undefined {
  if (f["auto-discover"] && f["no-auto-discover"]) {
    throw new Error("cannot pass both --auto-discover and --no-auto-discover");
  }
  if (f["auto-discover"]) return true;
  if (f["no-auto-discover"]) return false;
  return undefined;
}

async function promptManualModelId(): Promise<string | undefined> {
  for (;;) {
    const raw = await readLine("model ID: ");
    if (raw === undefined) return undefined;
    const res = validateManualModelId(raw);
    if (res.id) return res.id;
    out(`  ${res.error ?? "model ID is required"}\n`);
  }
}

async function customAddWizard(
  file: string,
  store: ProvidersStore,
  useFlag: boolean,
  prefilledName?: string,
): Promise<number> {
  const draft: ProviderProfile = {
    name: prefilledName ?? "",
    baseUrl: "",
    apiKey: "",
    protocol: DEFAULT_PROTOCOL,
    reasoningFormat: DEFAULT_FORMAT,
  };
  let lastOrigin: string | undefined;
  let previewHost = "";
  let previewPath = "";
  const existingNames = store.providers.map((p) => p.name);

  const editConnection = async (): Promise<boolean> => {
    let validated: ReturnType<typeof validateDiscoveryUrl> & { ok: true };
    for (;;) {
      const prompt = draft.baseUrl ? `base URL [${clean(stripUrlQuery(draft.baseUrl))}]: ` : "base URL: ";
      const raw = await readLine(prompt);
      if (raw === undefined) return false;
      const input = raw.trim() || draft.baseUrl;
      const res = validateDiscoveryUrl(input);
      if (!res.ok) {
        out(`  ${res.error}\n`);
        continue;
      }
      validated = res;
      break;
    }
    const originChanged = lastOrigin !== undefined && validated.origin !== lastOrigin;
    if (originChanged) {
      draft.apiKey = "";
      delete draft.headers;
      out("origin changed: re-enter API key and custom headers\n");
    }
    lastOrigin = validated.origin;
    draft.baseUrl = validated.baseUrl;
    previewHost = validated.host;
    previewPath = validated.catalogPath;

    const suggested = draft.name || suggestProfileName(validated.baseUrl, existingNames);
    for (;;) {
      const rawName = await readLine(`name [${suggested}]: `);
      if (rawName === undefined) return false;
      const candidate = rawName.trim() || suggested;
      if (!isValidProviderName(candidate)) {
        out(
          `  invalid provider name "${clean(candidate)}" (lowercase letters, digits, dot, dash, underscore; max 48)\n`,
        );
        continue;
      }
      if (existingNames.includes(candidate)) {
        out(`  provider "${clean(candidate)}" already exists\n`);
        continue;
      }
      draft.name = candidate;
      break;
    }

    const keyPrompt =
      !originChanged && draft.apiKey
        ? `API key [${maskApiKey(draft.apiKey)}] (hidden, Enter keeps): `
        : "API key (hidden, Enter for none): ";
    const key = await readMasked(keyPrompt);
    if (key === undefined) return false;
    const trimmedKey = key.trim();
    if (trimmedKey || originChanged) draft.apiKey = trimmedKey;

    if (validated.strippedEndpoint === "/responses" || validated.strippedEndpoint === "/messages") {
      const suggestedProto: Protocol = validated.strippedEndpoint === "/responses" ? "responses" : "anthropic";
      for (;;) {
        const rawProto = await readLine(
          `confirm protocol (${suggestedProto} or chat-completions) [${suggestedProto}]: `,
        );
        if (rawProto === undefined) return false;
        const p = rawProto.trim().toLowerCase() || suggestedProto;
        if (!isProtocol(p)) {
          out(`  invalid protocol "${clean(rawProto)}" (use ${PROTOCOLS.join(", ")})\n`);
          continue;
        }
        draft.protocol = p;
        break;
      }
    }

    const adv = await readLine("advanced options (protocol, auth, headers, format, extra body)? [y/N]: ");
    if (adv === undefined) return false;
    if (parseApproval(adv) === "yes") {
      const headerBefore = draft.authHeader;
      const header = await readLine(`auth header [${draft.authHeader ?? "Authorization"}]: `);
      if (header === undefined) return false;
      if (header.trim()) {
        if (header.trim().toLowerCase() === "authorization") delete draft.authHeader;
        else draft.authHeader = header.trim();
      }
      if ((draft.authHeader ?? undefined) !== headerBefore) delete draft.authScheme;
      const schemeDefault = draft.authHeader ? "(none)" : "Bearer";
      const scheme = await readLine(`auth scheme [${schemeDefault}]: `);
      if (scheme === undefined) return false;
      if (scheme.trim().toLowerCase() === "none") draft.authScheme = "";
      else if (scheme.trim().toLowerCase() === "default") delete draft.authScheme;
      else if (scheme.trim()) draft.authScheme = scheme.trim();
      for (;;) {
        const rawHeaders = await readLine("extra headers JSON (optional; Enter keeps/skips): ");
        if (rawHeaders === undefined) return false;
        if (!rawHeaders.trim()) break;
        if (rawHeaders.trim() === "{}") {
          delete draft.headers;
          break;
        }
        try {
          const parsed = parseExtraHeaders(rawHeaders.trim(), "headers", EXTRA_HEADERS_JSON_HINT);
          if (Object.keys(parsed).length) draft.headers = parsed;
          else delete draft.headers;
          break;
        } catch (e) {
          out(`  ${clean(errText(e))}\n`);
        }
      }
      for (;;) {
        const rawProto = await readLine(`protocol [${protocolOf(draft)}]: `);
        if (rawProto === undefined) return false;
        const p = rawProto.trim().toLowerCase();
        if (!p) break;
        if (!isProtocol(p)) {
          out(`  invalid protocol "${clean(rawProto)}" (use ${PROTOCOLS.join(", ")})\n`);
          continue;
        }
        draft.protocol = p;
        break;
      }
      if (protocolOf(draft) === DEFAULT_PROTOCOL) {
        for (;;) {
          const rawFmt = await readLine(`format [${draft.reasoningFormat}]: `);
          if (rawFmt === undefined) return false;
          const fmt = rawFmt.trim().toLowerCase();
          if (!fmt) break;
          if (!isFormat(fmt)) {
            out(`  invalid format "${clean(rawFmt)}" (use ${FORMATS.join(", ")})\n`);
            continue;
          }
          draft.reasoningFormat = fmt;
          break;
        }
      }
      for (;;) {
        const rawBody = await readLine("extra body JSON (optional; Enter keeps/skips): ");
        if (rawBody === undefined) return false;
        if (!rawBody.trim()) break;
        if (rawBody.trim() === "{}") {
          delete draft.extraBody;
          break;
        }
        try {
          const parsed = parseExtraBody(rawBody.trim(), "extraBody", EXTRA_BODY_JSON_HINT, draft.protocol);
          if (Object.keys(parsed).length) draft.extraBody = parsed;
          else delete draft.extraBody;
          break;
        } catch (e) {
          out(`  ${clean(errText(e))}\n`);
        }
      }
    }

    const err = validateProfile(draft);
    if (err) {
      out(`  ${clean(err)}\n`);
      return false;
    }
    out(`destination: ${clean(previewHost)}${clean(previewPath)}\n`);
    return true;
  };

  if (!(await editConnection())) return 0;

  let chosenModel: string | undefined;
  let usedDiscovery = false;
  let action = "";
  for (;;) {
    if (!action) {
      out("1. Discover models (default)\n2. Enter model ID\n3. Cancel\n");
      const pick = await readLine("choice [1]: ");
      if (pick === undefined) return 0;
      const v = pick.trim().toLowerCase();
      if (v === "3" || v === "cancel" || v === "c") {
        out("cancelled\n");
        return 0;
      }
      if (v === "2" || v === "manual" || v === "m") action = "manual";
      else action = "discover";
    }
    if (action === "manual") {
      const id = await promptManualModelId();
      if (!id) {
        out("cancelled\n");
        return 0;
      }
      chosenModel = id;
      usedDiscovery = false;
      break;
    }
    // Discovery path
    const ctl = new AbortController();
    const onSigint = () => ctl.abort();
    process.on("SIGINT", onSigint);
    let models: ModelInfo[] | undefined;
    let discoveryErr: string | undefined;
    try {
      out(`discovering models from ${clean(previewHost)}${clean(previewPath)} ...\n`);
      models = await discoverModels(
        {
          baseUrl: draft.baseUrl,
          apiKey: draft.apiKey,
          ...(draft.authHeader !== undefined ? { authHeader: draft.authHeader } : {}),
          ...(draft.authScheme !== undefined ? { authScheme: draft.authScheme } : {}),
          ...(draft.headers ? { extraHeaders: draft.headers } : {}),
        },
        { protocol: protocolOf(draft), signal: ctl.signal },
      );
      if (!models.length) discoveryErr = makeDiscoveryError("no_compatible_models").message;
    } catch (e) {
      if (ctl.signal.aborted || (isDiscoveryError(e) && e.discovery.code === "aborted")) {
        out("cancelled\n");
        return 0;
      }
      discoveryErr = classifyDiscoveryError(e).message;
    } finally {
      process.off("SIGINT", onSigint);
    }
    if (discoveryErr || !models?.length) {
      out(`${clean(discoveryErr ?? makeDiscoveryError("no_compatible_models").message)}\n`);
      out("1. Retry (default)\n2. Edit connection\n3. Enter model ID\n4. Cancel\n");
      const retryPick = await readLine("choice [1]: ");
      if (retryPick === undefined) return 0;
      const rv = retryPick.trim().toLowerCase();
      if (rv === "4" || rv === "cancel" || rv === "c") {
        out("cancelled\n");
        return 0;
      }
      if (rv === "3" || rv === "manual" || rv === "m") {
        action = "manual";
        continue;
      }
      if (rv === "2" || rv === "edit") {
        if (!(await editConnection())) return 0;
        action = "";
        continue;
      }
      action = "discover";
      continue;
    }
    let filtered = models;
    for (;;) {
      for (let i = 0; i < filtered.length; i++) {
        out(`${i + 1}. ${clean(formatModelDetails(filtered[i]!))}\n`);
      }
      const sel = await readLine('select model (number, ID, or filter; "m" manual ID, "c" cancel): ');
      if (sel === undefined) return 0;
      const s = sel.trim();
      if (!s) {
        out("  model ID is required\n");
        continue;
      }
      if (s.toLowerCase() === "c" || s.toLowerCase() === "cancel") {
        out("cancelled\n");
        return 0;
      }
      if (s.toLowerCase() === "m") {
        const id = await promptManualModelId();
        if (!id) {
          out("cancelled\n");
          return 0;
        }
        chosenModel = id;
        usedDiscovery = true;
        break;
      }
      const byExactId = models.find((m) => m.id === s);
      if (byExactId) {
        chosenModel = byExactId.id;
        usedDiscovery = true;
        break;
      }
      if (/^\d+$/.test(s)) {
        const idx = Number(s) - 1;
        if (idx >= 0 && idx < filtered.length) {
          chosenModel = filtered[idx]!.id;
          usedDiscovery = true;
          break;
        }
      }
      const terms = s.toLowerCase().split(/\s+/).filter(Boolean);
      const nextFiltered = models.filter((m) => {
        const hay = `${m.displayName ?? ""}\n${m.id}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      });
      if (nextFiltered.length === 1) {
        chosenModel = nextFiltered[0]!.id;
        usedDiscovery = true;
        break;
      }
      if (nextFiltered.length > 0) {
        filtered = nextFiltered;
        continue;
      }
      out(`  no matches for "${clean(s)}"\n`);
      filtered = models;
    }
    break;
  }

  draft.model = chosenModel;
  // F02: show the refresh toggle before saving; default On for discovery, Off for manual setup.
  let autoRefresh = usedDiscovery;
  for (;;) {
    const rawRefresh = await readLine(
      `Auto-refresh model list about once a minute while active: ${autoRefresh ? "On" : "Off"} [${autoRefresh ? "On" : "Off"}] (on/off, Enter keeps): `,
    );
    if (rawRefresh === undefined) return 0;
    const rv = rawRefresh.trim().toLowerCase();
    if (!rv) break;
    if (rv === "on" || rv === "yes" || rv === "y" || rv === "true" || rv === "1") {
      autoRefresh = true;
      break;
    }
    if (rv === "off" || rv === "no" || rv === "n" || rv === "false" || rv === "0") {
      autoRefresh = false;
      break;
    }
    out("  enter on or off\n");
  }
  if (autoRefresh) draft.autoDiscover = true;
  else if (usedDiscovery) draft.autoDiscover = false;
  else delete draft.autoDiscover;
  const err = validateProfile(draft);
  if (err) throw new Error(err);

  out(
    `${formatProviderDetail({ ...draft, baseUrl: stripUrlQuery(draft.baseUrl) }, Boolean(process.stdout.isTTY) && !process.env.NO_COLOR)}\n`,
  );
  const confirm = await readLine(`save provider "${clean(draft.name)}"? [Y/n]: `);
  if (confirm === undefined) return 0;
  const ca = confirm.trim().toLowerCase();
  if (ca && ca !== "y" && ca !== "yes") {
    out("cancelled\n");
    return 0;
  }

  const latest = (await loadProviders(file)).store;
  const first = latest.providers.length === 0;
  const next = upsertProvider(latest, draft, first || useFlag);
  await saveProviders(file, next);
  out(`${profileSaved(draft)}\n`);
  if (next.active === draft.name) out(`${wired(draft)}\n`);
  return 0;
}

async function providersAdd(
  file: string,
  store: ProvidersStore,
  arg: string | undefined,
  f: ReturnType<typeof parseProviderArgs>["values"],
): Promise<number> {
  if (f.format !== undefined && !isFormat(f.format))
    throw new Error(`invalid --format "${clean(f.format)}" (use ${FORMATS.join(", ")})`);
  const protocol = protocolFlag(f.protocol);
  const autoDiscover = autoDiscoverFlag(f);
  const preset = arg === undefined ? undefined : presetByName(arg);
  const name = preset?.name ?? arg ?? "";
  if (name && !isValidProviderName(name))
    throw new Error(
      `invalid provider name "${clean(name)}" (lowercase letters, digits, dot, dash, underscore; max 48)`,
    );
  const flagged =
    name !== "" &&
    (f.url !== undefined ||
      preset !== undefined ||
      f.key !== undefined ||
      protocol !== undefined ||
      f["extra-body"] !== undefined ||
      autoDiscover !== undefined);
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
      if (Object.keys(extraBody).length) profile.extraBody = extraBody;
      else delete profile.extraBody;
    }
    if (f.model !== undefined) profile.model = f.model;
    if (autoDiscover !== undefined) profile.autoDiscover = autoDiscover;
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
    if (!chosen) {
      return await customAddWizard(file, store, Boolean(f.use), pick === "custom" ? undefined : pick);
    }
    const pname = chosen.name;
    const url = await readLine(`base URL [${chosen.baseUrl}]: `);
    if (url === undefined) return 0;
    const baseUrl = url.trim() || chosen.baseUrl;
    if (!baseUrl) throw new Error("a base URL is required");
    const key = await readMasked("API key (hidden, Enter for none): ");
    if (key === undefined) return 0;
    const apiKey = key.trim();
    if (chosen.requiresKey && !apiKey) throw new Error(`the ${chosen.name} preset needs an API key`);
    profile = {
      name: pname,
      baseUrl,
      apiKey,
      ...(chosen.protocol ? { protocol: chosen.protocol } : {}),
      ...(chosen.authHeader ? { authHeader: chosen.authHeader } : {}),
      ...(chosen.authScheme !== undefined ? { authScheme: chosen.authScheme } : {}),
      ...(chosen.headers ? { headers: { ...chosen.headers } } : {}),
      reasoningFormat: chosen.reasoningFormat,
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
  const latest = (await loadProviders(file)).store;
  const first = latest.providers.length === 0;
  const next = upsertProvider(latest, profile, first || Boolean(f.use));
  await saveProviders(file, next);
  out(`${profileSaved(profile)}\n`);
  if (next.active === profile.name) out(`${wired(profile)}\n`);
  return 0;
}

async function providersEdit(
  file: string,
  store: ProvidersStore,
  name: string | undefined,
  f: ReturnType<typeof parseProviderArgs>["values"],
): Promise<number> {
  if (f.format !== undefined && !isFormat(f.format))
    throw new Error(`invalid --format "${clean(f.format)}" (use ${FORMATS.join(", ")})`);
  const protocol = protocolFlag(f.protocol);
  const autoDiscover = autoDiscoverFlag(f);
  const target = name ?? store.active;
  if (!target) throw new Error("usage: xlr providers edit <name>");
  const base = store.providers.find((x) => x.name === target);
  if (!base) throw new Error(`no provider "${target}" (see \`xlr providers list\`)`);
  const headers = f.header === undefined ? undefined : headerFlags(f.header);
  const flagMode =
    f.url !== undefined ||
    f.key !== undefined ||
    protocol !== undefined ||
    f["auth-header"] !== undefined ||
    f["auth-scheme"] !== undefined ||
    headers !== undefined ||
    f["extra-body"] !== undefined ||
    f.format !== undefined ||
    f.model !== undefined ||
    autoDiscover !== undefined;
  let profile: ProviderProfile;
  if (flagMode) {
    const next = withFields(base, {
      ...(f.url !== undefined && { baseUrl: f.url }),
      ...(f.key !== undefined && { apiKey: f.key.trim() }),
      ...(protocol !== undefined && { protocol }),
      ...(f["auth-header"] !== undefined && { authHeader: f["auth-header"] }),
      ...(f["auth-scheme"] !== undefined && { authScheme: f["auth-scheme"] }),
      ...(headers !== undefined && { headers }),
      ...(f["extra-body"] !== undefined && {
        extraBody: parseExtraBody(f["extra-body"], "extraBody", EXTRA_BODY_JSON_HINT, protocol ?? base.protocol),
      }),
      ...(f.format !== undefined && { format: f.format }),
      ...(f.model !== undefined && { model: f.model }),
      ...(autoDiscover !== undefined && { autoDiscover }),
    });
    if (typeof next === "string") throw new Error(next);
    profile = next;
  } else {
    out(`Editing provider "${clean(base.name)}" (Enter keeps the value shown)\n`);
    const url = await readLine(`base URL [${clean(stripUrlQuery(base.baseUrl))}]: `);
    if (url === undefined) return 0;
    const trimmedUrl = url.trim();
    const originChanged = Boolean(trimmedUrl && originOf(trimmedUrl) !== originOf(base.baseUrl));
    if (originChanged) out("origin changed: saved API key and custom headers cleared; re-enter API key\n");
    const key = await readMasked(
      originChanged ? "API key (hidden, Enter for none): " : `API key [${maskApiKey(base.apiKey)}]: `,
    );
    if (key === undefined) return 0;
    const trimmedKey = key.trim();
    const header = await readLine(`auth header [${base.authHeader ?? "Authorization"}]: `);
    if (header === undefined) return 0;
    const scheme = await readLine(
      `auth scheme [${base.authScheme !== undefined ? base.authScheme || "none" : "(default)"}]: `,
    );
    if (scheme === undefined) return 0;
    const protocolAnswer = await readLine(`protocol [${protocolOf(base)}]: `);
    if (protocolAnswer === undefined) return 0;
    const typedProtocol = protocolAnswer.trim().toLowerCase();
    if (typedProtocol && !isProtocol(typedProtocol))
      throw new Error(`invalid protocol "${clean(protocolAnswer)}" (use ${PROTOCOLS.join(", ")})`);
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
      ...(trimmedUrl && { baseUrl: trimmedUrl }),
      ...(originChanged ? { apiKey: trimmedKey, headers: {} } : trimmedKey ? { apiKey: trimmedKey } : {}),
      ...(typedProtocol && { protocol: typedProtocol as Protocol }),
      ...(header.trim() && { authHeader: header.trim() }),
      ...(scheme.trim() && { authScheme: scheme.trim().toLowerCase() === "none" ? "" : scheme.trim() }),
      ...(fmt && { format: fmt as Format }),
      ...(model.trim() && { model: model.trim() }),
    });
    if (typeof next === "string") throw new Error(next);
    profile = next;
  }
  const latest = (await loadProviders(file)).store;
  const merged = mergeEditedProfile(
    base,
    latest.providers.find((x) => x.name === base.name),
    profile,
  );
  if (typeof merged === "string") throw new Error(merged);
  await saveProviders(file, upsertProvider(latest, merged));
  out(`${profileSaved(merged)}\n`);
  return 0;
}
