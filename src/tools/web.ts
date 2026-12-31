// Fetch a URL or search the web. One job: egress checks, redirects, caps, HTML-to-text conversion, and Tavily search.
// See docs/plan-web-access.md §4-§7.
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { PrivacySafeError } from "../privacy.ts";
import { clip, cutAt, MAX_RESULT, type Tool } from "./guard.ts";

type PinnedAddress = { address: string; family: 4 | 6 };

export function pinnedFetch(
  url: URL,
  addresses: readonly PinnedAddress[],
  init: { method: string; headers: Record<string, string>; signal: AbortSignal },
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const mod = isHttps ? https : http;
    let host = url.hostname;
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    let settled = false;
    let streamEnded = false;
    let activeRes: http.IncomingMessage | undefined;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const cleanupAbort = () => init.signal.removeEventListener("abort", onAbort);
    const toErr = (r: unknown) => (r instanceof Error ? r : new Error(String(r)));
    // Reject pre-aborted signals BEFORE creating req/socket so req.destroy() can never emit an uncaught 'error'.
    if (init.signal.aborted) {
      fail(toErr(init.signal.reason ?? new Error("aborted")));
      return;
    }
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: host,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method: init.method,
        headers: { ...init.headers, host: url.host, "accept-encoding": "identity" },
        agent: false, // never reuse sockets across hosts/redirects
        ...(isHttps ? { ...(isIP(host) === 0 ? { servername: host } : {}), rejectUnauthorized: true } : {}),
        lookup(_h: string, lopts: unknown, cb: (...args: any[]) => void) {
          const all = typeof lopts === "object" && lopts !== null && (lopts as { all?: boolean }).all;
          if (all)
            cb(
              null,
              addresses.map((a) => ({ address: a.address, family: a.family })),
            );
          else cb(null, addresses[0]!.address, addresses[0]!.family);
        },
      },
      (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        res.pause(); // avoid buffering before open() checks MIME / redirect status
        try {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) for (const item of v) headers.append(k, item);
            else if (typeof v === "string") headers.set(k, v);
          }
          const status = res.statusCode ?? 500;
          const nullBody = status === 204 || status === 205 || status === 304;
          if (nullBody) {
            cleanupAbort();
            res.destroy();
            const response = new Response(null, { status, headers });
            settled = true;
            resolve(response);
            return;
          }
          activeRes = res;
          let attached = false;
          let hasEarlyError = false;
          let earlyError: unknown;
          // Always observe errors immediately so a pre-pull socket error cannot become unhandled.
          res.on("error", (e) => {
            if (!attached) {
              earlyError = e;
              hasEarlyError = true;
              return;
            }
            if (streamEnded) return;
            streamEnded = true;
            cleanupAbort();
            try {
              streamController?.error(e);
            } catch {}
          });
          const attach = (controller: ReadableStreamDefaultController<Uint8Array>) => {
            if (attached) return;
            attached = true;
            if (streamEnded) return;
            if (hasEarlyError) {
              streamEnded = true;
              cleanupAbort();
              try {
                controller.error(earlyError);
              } catch {}
              return;
            }
            if (init.signal.aborted) {
              onAbort();
              return;
            }
            if (res.readableEnded) {
              streamEnded = true;
              cleanupAbort();
              try {
                controller.close();
              } catch {}
              return;
            }
            if (res.destroyed && res.readableLength === 0) {
              streamEnded = true;
              cleanupAbort();
              try {
                controller.error(new Error("response stream closed"));
              } catch {}
              return;
            }
            res.on("data", (chunk: Buffer | Uint8Array) => {
              if (streamEnded) return;
              try {
                controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
                if ((controller.desiredSize ?? 0) <= 0) res.pause();
              } catch {
                streamEnded = true;
                cleanupAbort();
                res.destroy();
              }
            });
            res.on("end", () => {
              if (streamEnded) return;
              streamEnded = true;
              cleanupAbort();
              try {
                controller.close();
              } catch {}
            });
            res.on("close", () => {
              if (streamEnded || res.readableEnded || res.readableLength > 0) return;
              streamEnded = true;
              cleanupAbort();
              try {
                controller.error(new Error("response stream closed prematurely"));
              } catch {}
            });
          };
          const body = new ReadableStream<Uint8Array>(
            {
              start(controller) {
                streamController = controller;
              },
              pull(controller) {
                if (streamEnded) return;
                if (!attached) attach(controller);
                if (!streamEnded) res.resume();
              },
              cancel() {
                if (streamEnded) return;
                streamEnded = true;
                cleanupAbort();
                res.destroy();
              },
            },
            { highWaterMark: 0 },
          );
          const response = new Response(body, { status, headers });
          settled = true;
          resolve(response);
        } catch (e) {
          cleanupAbort();
          res.destroy();
          fail(e);
        }
      },
    );
    const onAbort = () => {
      const err = toErr(init.signal.reason ?? new Error("aborted"));
      if (activeRes) {
        if (streamEnded) return;
        streamEnded = true;
        cleanupAbort();
        activeRes.destroy(err);
        try {
          streamController?.error(err);
        } catch {}
        return;
      }
      req.destroy(err);
      fail(err);
    };
    req.on("error", (e) => {
      if (!settled) {
        cleanupAbort();
        fail(e);
      }
    });
    init.signal.addEventListener("abort", onAbort, { once: true });
    req.end();
  });
}

const MAX_URL = 2048;
const TIMEOUT_MS = 30_000;
const MAX_BODY = 2 * 1024 * 1024; // 2 MiB
const MAX_TITLE = 200;
const MAX_MIME = 200;
const SEARCH_URL = "https://api.tavily.com/search";
const MAX_QUERY = 500;
const MAX_SNIPPET = 300;
const ACCEPT = "text/html,application/xhtml+xml,application/json,text/plain,text/markdown;q=0.9,*/*;q=0.1";
const REDIRECTS = [301, 302, 303, 307, 308];
const HTML: Record<string, true> = { "text/html": true, "application/xhtml+xml": true };
// Text that servers label application/* (besides JSON and XML, which match by suffix below).
const TEXT_APP: Record<string, true> = {
  "application/json": true,
  "application/xml": true,
  "application/javascript": true,
  "application/ecmascript": true,
  "application/x-javascript": true,
  "application/typescript": true,
  "application/yaml": true,
  "application/x-yaml": true,
  "application/toml": true,
  "application/x-sh": true,
};
const isText = (mime: string) =>
  HTML[mime] === true ||
  TEXT_APP[mime] === true ||
  mime.startsWith("text/") ||
  mime.endsWith("+json") ||
  mime.endsWith("+xml");

type WebOptions = {
  allowPrivate?: boolean; // test-only: no SSRF check (a local test server)
  lookup?: (host: string) => Promise<string[]>; // test-only: a fake resolver
  fetchImpl?: typeof fetch; // test-only: a fake transport
  timeoutMs?: number; // test-only: shorten the 30s deadline
  searchUrl?: string; // test-only: a local fake Tavily endpoint (production is fixed)
};

const isPublicIPv4 = (ip: string): boolean => {
  const b = ip.split(".");
  if (b.length !== 4) return false;
  const n = b.map(Number);
  if (n.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return false;
  const [a, c, d] = n as [number, number, number, number];
  return !(
    a === 0 || // 0/8
    a === 10 || // 10/8
    a === 127 || // 127/8
    (a === 100 && (c & 0xc0) === 64) || // 100.64/10
    (a === 169 && c === 254) || // 169.254/16
    (a === 172 && (c & 0xf0) === 16) || // 172.16/12
    (a === 192 && c === 0 && d === 0) || // 192.0.0/24
    (a === 192 && c === 0 && d === 2) || // 192.0.2/24 (TEST-NET-1)
    (a === 192 && c === 88 && d === 99) || // 192.88.99/24 (6to4 relay)
    (a === 192 && c === 168) || // 192.168/16
    (a === 198 && (c & 0xfe) === 18) || // 198.18/15
    (a === 198 && c === 51 && d === 100) || // 198.51.100/24 (TEST-NET-2)
    (a === 203 && c === 0 && d === 113) || // 203.0.113/24 (TEST-NET-3)
    (a & 0xf0) === 224 || // 224/4 multicast
    (a & 0xf0) === 240 // 240/4 reserved
  );
};

// 8 groups of 16 bits, or null. The URL parser has already normalized any literal, but the IPv4 tail of
// ::ffff:0:0/96 and 64:ff9b::/96 still needs decoding before those addresses get judged.
const ipv6Words = (ip: string): number[] | null => {
  if (ip.includes("%")) return null; // a zone id is interface-local
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const parse = (s: string): number[] | null => {
    if (!s) return [];
    const out: number[] = [];
    for (const part of s.split(":")) {
      if (part.includes(".")) {
        const b = part.split(".");
        if (b.length !== 4) return null;
        const v = b.map(Number);
        if (v.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
        out.push((v[0]! << 8) | v[1]!, (v[2]! << 8) | v[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
        out.push(parseInt(part, 16));
      }
    }
    return out;
  };
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  if (!head || !tail) return null;
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    return [...head, ...new Array<number>(missing).fill(0), ...tail];
  }
  return head.length === 8 ? head : null;
};

const embeddedIPv4 = (a: number, b: number) => `${a >> 8}.${a & 0xff}.${b >> 8}.${b & 0xff}`;

const isPublicIPv6 = (ip: string): boolean => {
  const w = ipv6Words(ip);
  if (!w) return false;
  const [a, b, c, d, e, f, g, h] = w as [number, number, number, number, number, number, number, number];
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) return isPublicIPv4(embeddedIPv4(g, h)); // ::ffff:0:0/96
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return isPublicIPv4(embeddedIPv4(g, h)); // 64:ff9b::/96
  if (a === 0x2001 && (b === 0xdb8 || b === 0 || (b & 0xfff0) === 0x10 || (b & 0xfff0) === 0x20)) return false; // 2001:db8::/32, 2001::/32, ORCHID
  if (a === 0x2002) return false; // 2002::/16 (6to4)
  if (a === 0x3fff && (b & 0xf000) === 0) return false; // 3fff::/20
  return (a & 0xe000) === 0x2000; // only global unicast 2000::/3 (::, ::1, fe80::/10, fc00::/7, ff00::/8 are outside)
};

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  hellip: "\u2026",
  mdash: "\u2014",
  ndash: "\u2013",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  bull: "\u2022",
  middot: "\u00b7",
  times: "\u00d7",
  divide: "\u00f7",
  laquo: "\u00ab",
  raquo: "\u00bb",
  deg: "\u00b0",
  plusmn: "\u00b1",
  para: "\u00b6",
  sect: "\u00a7",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  frac12: "\u00bd",
  frac14: "\u00bc",
  frac34: "\u00be",
  sup2: "\u00b2",
  sup3: "\u00b3",
  micro: "\u00b5",
  eacute: "\u00e9",
  egrave: "\u00e8",
  agrave: "\u00e0",
  ccedil: "\u00e7",
  uuml: "\u00fc",
  ouml: "\u00f6",
  auml: "\u00e4",
  szlig: "\u00df",
  ntilde: "\u00f1",
  alpha: "\u03b1",
  beta: "\u03b2",
  gamma: "\u03b3",
  delta: "\u03b4",
  pi: "\u03c0",
  omega: "\u03c9",
  sigma: "\u03c3",
  lambda: "\u03bb",
  mu: "\u03bc",
  larr: "\u2190",
  rarr: "\u2192",
  uarr: "\u2191",
  darr: "\u2193",
  harr: "\u2194",
  le: "\u2264",
  ge: "\u2265",
  ne: "\u2260",
  asymp: "\u2248",
  infin: "\u221e",
  sum: "\u2211",
  radic: "\u221a",
  spades: "\u2660",
  clubs: "\u2663",
  hearts: "\u2665",
  diams: "\u2666",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  zwnj: "\u200c",
  zwj: "\u200d",
  lrm: "\u200e",
  rlm: "\u200f",
};

// HTML maps numeric references 0x80-0x9F through Windows-1252 (the five holes stay as they are).
const CP1252: Record<number, number> = {
  128: 0x20ac,
  130: 0x201a,
  131: 0x0192,
  132: 0x201e,
  133: 0x2026,
  134: 0x2020,
  135: 0x2021,
  136: 0x02c6,
  137: 0x2030,
  138: 0x0160,
  139: 0x2039,
  140: 0x0152,
  142: 0x017d,
  145: 0x2018,
  146: 0x2019,
  147: 0x201c,
  148: 0x201d,
  149: 0x2022,
  150: 0x2013,
  151: 0x2014,
  152: 0x02dc,
  153: 0x2122,
  154: 0x0161,
  155: 0x203a,
  156: 0x0153,
  158: 0x017e,
  159: 0x0178,
};

// Named references need ";", except the common legacy ones old pages still write bare ("&copy 2024", "&amp more"),
// which decode when no letter, digit or "=" follows (so "&ampx" and "?a=1&lt=2" stay as written).
const decodeEntities = (s: string): string =>
  s.includes("&")
    ? s.replace(
        /&(?:#(\d+);|#[xX]([0-9a-fA-F]+);|([a-zA-Z][a-zA-Z0-9]+);|(amp|lt|gt|quot|nbsp|copy|reg)(?![a-zA-Z0-9=]))/g,
        (m, dec: string, hex: string, name: string, legacy: string) => {
          if (legacy) return NAMED[legacy]!;
          if (name) return Object.hasOwn(NAMED, name) ? NAMED[name]! : m;
          const cp = dec ? Number(dec) : parseInt(hex, 16);
          if (!Number.isInteger(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\ufffd";
          return String.fromCodePoint(CP1252[cp] ?? cp);
        },
      )
    : s;

const SKIP = ["script", "style", "noscript", "template", "iframe"]; // svg is skipped too, with its own rules below
const BLOCK = [
  "p",
  "div",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "tr",
  "blockquote",
  "section",
  "article",
  "header",
  "footer",
  "nav",
  "ul",
  "ol",
  "table",
  "dt",
  "dd",
  "dl",
  "hr",
  "caption",
  "summary",
  "figcaption",
  "figure",
  "details",
  "main",
  "aside",
  "address",
  "fieldset",
  "legend",
  "option",
];
const CELL = ["td", "th"]; // a space between cells, so "<td>name</td><td>string</td>" does not read "namestring"
// HTML start tags that end foreign content (HTML spec, "in foreign content"): an <svg> a page never closes ends there.
const BREAKOUT = [
  "b",
  "big",
  "blockquote",
  "body",
  "br",
  "center",
  "code",
  "dd",
  "div",
  "dl",
  "dt",
  "em",
  "embed",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "hr",
  "i",
  "img",
  "li",
  "listing",
  "menu",
  "meta",
  "nobr",
  "ol",
  "p",
  "pre",
  "ruby",
  "s",
  "small",
  "span",
  "strike",
  "strong",
  "sub",
  "sup",
  "table",
  "tt",
  "u",
  "ul",
  "var",
];

// Outside <pre>: ASCII whitespace (space, tab, newline, CR, form feed) collapses to one space; a no-break space is
// content, so it becomes a plain space that never collapses. Block breaks are separate pieces, so they become line
// breaks without turning source formatting into lines. Inside <pre>: CRLF/CR become LF, one newline right after the
// start tag is dropped (HTML spec), everything else is kept.
const htmlToText = async (html: string): Promise<{ text: string; title: string }> => {
  const pieces: { pre: boolean; br: boolean; text: string }[] = [];
  let title = "";
  let skip = 0; // inside script/style/noscript/template/svg/iframe
  let svg = 0; // the part of `skip` opened as or inside an <svg>: everything a breakout tag ends
  let svgGen = 0; // bumped when a breakout tag ends every open svg, so their late end tags change nothing
  let titles = 0; // non-SVG <title> elements seen: only the first is the page title
  let head = false; // inside <head> (title is captured separately, everything else there is ignored)
  let inTitle = 0;
  let pre = 0;
  let preStart = false; // the next pre text is the first one after a <pre> start tag
  const emit = (text: string, isPre: boolean, br = false) => {
    if (text) pieces.push({ pre: isPre, br, text });
  };
  // A self-closing foreign element (<svg/>, <style/> inside svg) has no end tag, and onEndTag throws for it: such an
  // element encloses nothing, so it opens nothing either. (An HTML <script/> still has content: canHaveContent, not selfClosing.)
  const onEnd = (el: HTMLRewriterTypes.Element, fn: () => void): boolean => {
    if (!el.canHaveContent) return false;
    el.onEndTag(fn);
    return true;
  };
  // A missing </head> is common: <body> closes it for us even when the parser does not emit an end tag, and body
  // content in its place (a block tag, <pre>, <br> or real text) closes it too. Whitespace between head elements stays ignored.
  const closeHead = () => {
    if (head && !inTitle) head = false;
  };
  let rw = new HTMLRewriter();
  // A skipped element opened inside an svg is foreign content too: it counts in `svg`, so a breakout releases it with the svg.
  for (const tag of SKIP) {
    rw = rw.on(tag, {
      element(el) {
        const inSvg = svg > 0;
        const gen = svgGen;
        if (
          onEnd(el, () => {
            if (inSvg && gen !== svgGen) return;
            skip--;
            if (inSvg) svg--;
          })
        ) {
          skip++;
          if (inSvg) svg++;
        }
      },
    });
  }
  rw = rw.on("svg", {
    element(el) {
      const gen = svgGen;
      if (
        onEnd(el, () => {
          if (gen === svgGen) {
            skip--;
            svg--;
          }
        })
      ) {
        skip++;
        svg++;
      }
    },
  });
  // Registered before the block handlers, so the breakout tag itself is already outside the svg.
  for (const tag of BREAKOUT)
    rw = rw.on(tag, {
      element() {
        if (svg) {
          skip -= svg;
          svg = 0;
          svgGen++;
        }
      },
    });
  rw = rw.on("head", {
    element(el) {
      if (
        onEnd(el, () => {
          head = false;
        })
      )
        head = true;
    },
  });
  rw = rw.on("body", {
    element() {
      head = false;
      inTitle = 0;
    },
  });
  rw = rw.on("title", {
    element(el) {
      if (skip) return; // an SVG <title> is not the page title
      titles++;
      if (
        onEnd(el, () => {
          inTitle--;
        })
      )
        inTitle++;
    },
    text(t) {
      if (!skip && inTitle && titles === 1) title += t.text;
    },
  });
  for (const tag of BLOCK) {
    rw = rw.on(tag, {
      element(el) {
        if (skip) return;
        closeHead();
        emit("\n", false, true);
        onEnd(el, () => {
          if (!skip && !head) emit("\n", false, true);
        });
      },
    });
  }
  for (const tag of CELL) {
    rw = rw.on(tag, {
      element() {
        if (skip) return;
        closeHead();
        emit(" ", false);
      },
    });
  }
  rw = rw.on("pre", {
    element(el) {
      if (skip) return;
      closeHead();
      emit("\n", false, true);
      if (
        onEnd(el, () => {
          if (!skip && !head) emit("\n", false, true);
          pre--;
          preStart = false;
        })
      ) {
        pre++;
        preStart = true;
      }
    },
  });
  rw = rw.on("br", {
    element() {
      if (skip) return;
      closeHead();
      emit("\n", false, true);
    },
  });
  // onDocument sees every text node, including a bare fragment outside any element (`*` misses those).
  rw = rw.onDocument({
    text(t) {
      if (skip || inTitle) return;
      if (head) {
        if (!/\S/.test(t.text)) return; // whitespace between head elements belongs to head
        head = false;
      }
      let text = t.text;
      if (pre && preStart && text) {
        preStart = false;
        text = text.replace(/^\r?\n|^\r/, "");
      }
      emit(text, pre > 0);
    },
  });
  await rw.transform(new Response(html)).text();

  // The output is a list of chunks with its tail tracked in place: rescanning one growing string at every block break
  // is quadratic (a 2 MiB page of small divs would block the event loop for a minute).
  const parts: string[] = [];
  let len = 0;
  const add = (s: string) => {
    parts.push(s);
    len += s.length;
  };
  const endsWith = (s: string): boolean => {
    let tail = "";
    for (let i = parts.length - 1; i >= 0 && tail.length < s.length; i--)
      tail = parts[i]!.slice(-(s.length - tail.length)) + tail;
    return tail.endsWith(s);
  };
  const trimBlankTail = () => {
    // drops trailing spaces/tabs, touching only the blank tail
    while (parts.length) {
      const last = parts[parts.length - 1]!;
      let i = last.length;
      while (i > 0 && (last[i - 1] === " " || last[i - 1] === "\t")) i--;
      len -= last.length - i;
      if (i) {
        parts[parts.length - 1] = last.slice(0, i);
        return;
      }
      parts.pop();
    }
  };
  let pending = "";
  let prePending = "";
  let seen = false;
  let firstContentPre = false;
  let lastContentPre = false;
  let lastPreEnd = 0;
  // Decode before collapsing, or an entity newline/space would survive the collapse rules outside pre. Adjacent
  // pre text is concatenated first so an entity split across text nodes still decodes as one character.
  const flushPre = () => {
    if (!prePending) return;
    if (!seen) {
      seen = true;
      firstContentPre = true;
    }
    lastContentPre = true;
    add(decodeEntities(prePending.replace(/\r\n?/g, "\n")).replace(/ /g, " "));
    prePending = "";
    lastPreEnd = len;
  };
  const flush = () => {
    if (!pending) return;
    let text = decodeEntities(pending)
      .replace(/[ \t\n\r\f]+/g, " ")
      .replace(/ /g, " ");
    pending = "";
    if (!len) text = text.replace(/^ +/, "");
    else if ((endsWith(" ") || endsWith("\n")) && text.startsWith(" ")) text = text.slice(1);
    if (!text) return;
    if (!seen) {
      seen = true;
      firstContentPre = false;
    }
    lastContentPre = false;
    add(text);
  };
  const line = () => {
    flushPre();
    flush();
    if (!len) return;
    if (!lastContentPre) trimBlankTail();
    if (!endsWith("\n\n")) add("\n");
  };
  for (const piece of pieces) {
    if (piece.br) line();
    else if (piece.pre) {
      flush();
      prePending += piece.text;
    } else {
      flushPre();
      pending += piece.text;
    }
  }
  flushPre();
  flush();
  let out = parts.join("");
  if (!firstContentPre) out = out.replace(/^\s+/, "");
  const shift = len - out.length; // what the leading trim removed, for the pre end offset
  if (lastContentPre) out = out.slice(0, lastPreEnd - shift) + out.slice(lastPreEnd - shift).replace(/\s+$/, "");
  else out = out.replace(/\s+$/, "");
  const flat = decodeEntities(title).replace(/\s+/g, " ").trim();
  return { text: out, title: flat.length > MAX_TITLE ? flat.slice(0, cutAt(flat, MAX_TITLE)) : flat };
};

export function createWeb(opts: WebOptions = {}): Tool<string> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const resolve = opts.lookup ?? (async (host: string) => (await dnsLookup(host, { all: true })).map((a) => a.address));
  const searchUrl = opts.searchUrl ?? SEARCH_URL;

  // One deadline for both modes: 30s covers DNS, response and body; the message names the mode that timed out.
  const startDeadline = (signal: AbortSignal, what: "fetch" | "search") => {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort(new Error(`${what} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const onAbort = () => ctl.abort(signal.reason);
    if (signal.aborted) ctl.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
    const stopWait = Promise.withResolvers<never>();
    if (ctl.signal.aborted) stopWait.reject(ctl.signal.reason);
    else ctl.signal.addEventListener("abort", () => stopWait.reject(ctl.signal.reason), { once: true });
    stopWait.promise.catch(() => {}); // the race below consumes it; this keeps a late timeout from being unhandled
    const race = <T>(p: Promise<T>): Promise<T> => Promise.race([p, stopWait.promise]);
    const stop = (): never => {
      if (signal.aborted) throw new Error("web aborted");
      if (timedOut) throw new Error(`${what} timed out after ${timeoutMs} ms`);
      throw new Error("web aborted");
    };
    const close = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    return { ctl, race, stop, close };
  };

  // Search snippets are plain text: strip stray tags, decode entities, collapse all whitespace. Only real tag shapes go:
  // a closing tag, or an opening tag not glued to a word, so code like Map<K, V> and Promise<void> survives.
  const flatten = (s: string): string =>
    decodeEntities(s.replace(/<\/[a-zA-Z][^<>]*>|(?<![\w$])<[a-zA-Z][^<>]*>/g, " "))
      .replace(/\s+/g, " ")
      .trim();

  // A network-level failure names its mode (and host for a fetch), so the model can tell them apart; the message of an
  // error thrown by the transport is never trusted to be free of the key.
  const failure = (prefix: string, e: unknown, key = ""): Error => {
    const msg = e instanceof Error ? e.message : String(e);
    return new Error(`${prefix}: ${key ? msg.split(key).join("***") : msg}`);
  };

  // A result URL is untrusted: print the parser's serialization, never the raw API string (which may carry CR/LF).
  const httpUrl = (s: string): string | null => {
    try {
      const u = new URL(s);
      return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
    } catch {
      return null;
    }
  };

  const search = async (query: string, key: string, signal: AbortSignal): Promise<string> => {
    const { ctl, race, stop, close } = startDeadline(signal, "search");
    try {
      let res: Response;
      try {
        res = await race(
          fetchImpl(searchUrl, {
            method: "POST",
            redirect: "manual",
            headers: {
              authorization: `Bearer ${key}`,
              "content-type": "application/json",
              accept: "application/json",
              "user-agent": "mte-web/1",
            },
            body: JSON.stringify({
              query,
              max_results: 5,
              search_depth: "basic",
              include_answer: false,
              include_raw_content: false,
              include_images: false,
            }),
            signal: ctl.signal,
          }),
        );
      } catch (e) {
        if (signal.aborted || ctl.signal.aborted) stop();
        throw failure("search failed", e, key);
      }
      const cancel = () => {
        res.body?.cancel().catch(() => {});
      };
      if (res.status >= 300 && res.status < 400) {
        cancel();
        throw new Error(`search failed: HTTP ${res.status} (redirect refused)`);
      }
      if (res.status === 401) {
        cancel();
        throw new Error("search failed: HTTP 401 (Tavily rejected TAVILY_API_KEY; check the mte .env)");
      }
      if (res.status === 403) {
        cancel();
        throw new Error("search failed: HTTP 403 (Tavily key or plan does not allow search)");
      }
      if (res.status === 429) {
        cancel();
        throw new Error("search failed: HTTP 429 (rate limited)");
      }
      if (res.status === 432) {
        cancel();
        throw new Error(
          "search failed: HTTP 432 (Tavily key or plan credit limit reached; upgrade the plan or use another TAVILY_API_KEY)",
        );
      }
      if (res.status === 433) {
        cancel();
        throw new Error(
          "search failed: HTTP 433 (Tavily pay-as-you-go limit reached; raise the limit or use another TAVILY_API_KEY)",
        );
      }
      if (!res.ok) {
        cancel();
        throw new Error(`search failed: HTTP ${res.status}`);
      }

      const readBodyBounded = async (
        body: ReadableStream<Uint8Array> | null,
      ): Promise<{ bytes: Uint8Array; cut: boolean }> => {
        if (!body) return { bytes: new Uint8Array(0), cut: false };
        const chunks: Uint8Array[] = [];
        let size = 0;
        let cut = false;
        const reader = body.getReader();
        try {
          for (;;) {
            const { done, value } = await race(reader.read());
            if (done) break;
            const room = MAX_BODY - size;
            if (value.byteLength > room) {
              if (room > 0) {
                chunks.push(value.subarray(0, room));
                size = MAX_BODY;
              }
              cut = true;
              reader.cancel().catch(() => {});
              break;
            }
            chunks.push(value);
            size += value.byteLength;
          }
        } catch (e) {
          reader.cancel().catch(() => {});
          throw e;
        }
        const bytes = new Uint8Array(size);
        let at = 0;
        for (const c of chunks) {
          bytes.set(c, at);
          at += c.byteLength;
        }
        return { bytes, cut };
      };

      let text: string;
      try {
        const body = await readBodyBounded(res.body);
        if (body.cut) throw new Error("search response exceeds maximum size (2 MiB)");
        text = new TextDecoder("utf-8").decode(body.bytes);
      } catch (e) {
        if (signal.aborted || ctl.signal.aborted) stop();
        if (e instanceof Error && e.message.includes("exceeds maximum size")) throw e;
        throw failure("search failed", e, key);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("search returned invalid JSON");
      }
      if (typeof parsed !== "object" || parsed === null || !("results" in parsed) || !Array.isArray(parsed.results))
        throw new Error("search returned invalid JSON");
      const items: unknown[] = parsed.results;

      const lines: string[] = [];
      let count = 0;
      for (const item of items) {
        if (typeof item !== "object" || item === null) continue;
        const url = httpUrl("url" in item && typeof item.url === "string" ? item.url : "");
        if (!url) continue;
        const title = "title" in item && typeof item.title === "string" ? flatten(item.title) : "";
        const content = "content" in item && typeof item.content === "string" ? flatten(item.content) : "";
        const snippet = content.length > MAX_SNIPPET ? content.slice(0, cutAt(content, MAX_SNIPPET)) : content;
        count++;
        lines.push(`${count}. ${title}`.trimEnd(), `   ${url}`);
        if (snippet) lines.push(`   ${snippet}`);
      }
      const header = `Search ${JSON.stringify(query)} · ${count} results`;
      return clip(count ? `${header}\n\n${lines.join("\n")}` : header, MAX_RESULT);
    } catch (e) {
      if (signal.aborted || ctl.signal.aborted) stop();
      throw e;
    } finally {
      close();
    }
  };

  return {
    name: "web",
    dangerous: false, // no approval: reading a public page is not a local change; SSRF checks still apply
    description:
      "Open a URL as text or search the web. Give exactly one of url or query (search returns titles, URLs, and snippets; open the official URL with url to read full docs).",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "http:// or https:// URL to open" },
        query: { type: "string", description: "Search query (1-500 chars); requires TAVILY_API_KEY" },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Character offset into the page text (0-based, default 0)",
        },
      },
      required: [],
    },
    async run(args, { signal, env, privacy }) {
      if (privacy) {
        const g = privacy.canUseWeb();
        if (!g.allowed) throw new PrivacySafeError(g.code, g.message);
      }
      // Models send null for an omitted optional field: null is absent, the same as ui.ts formatToolHead reads it.
      const hasUrl = args?.url != null;
      const hasQuery = args?.query != null;
      if (hasUrl === hasQuery) throw new Error('give exactly one of "url" or "query"');

      if (hasQuery) {
        const raw = args.query;
        if (typeof raw !== "string") throw new Error('argument "query" must be a string');
        if (args?.offset != null && args.offset !== 0) throw new Error("offset only applies to url"); // 0 is the default, not a choice
        const query = raw.trim();
        if (!query) throw new Error("query must not be empty");
        if (query.length > MAX_QUERY) throw new Error(`query is too long (max ${MAX_QUERY} chars)`);
        const key = typeof env?.TAVILY_API_KEY === "string" ? env.TAVILY_API_KEY.trim() : "";
        if (!key) throw new Error("web search is not configured: set TAVILY_API_KEY in the mte .env");
        if (signal.aborted) throw new Error("web aborted");
        return search(query, key, signal);
      }

      const url = args.url;
      if (typeof url !== "string") throw new Error('argument "url" must be a string');
      const offsetArg = args?.offset;
      if (offsetArg != null && (typeof offsetArg !== "number" || !Number.isInteger(offsetArg) || offsetArg < 0))
        throw new Error("offset must be a non-negative integer");
      const offset = offsetArg ?? 0;
      if (url.length > MAX_URL) throw new Error(`url is too long (max ${MAX_URL} chars)`); // cheap bound before parsing

      let current: URL;
      try {
        current = new URL(url);
      } catch {
        throw new Error("url must be an http:// or https:// URL");
      }
      // The limit is on what is sent: the parser's serialization (percent-encoding can triple a non-ASCII URL), as for redirects.
      if (current.href.length > MAX_URL) throw new Error(`url is too long (max ${MAX_URL} chars)`);
      const check = (u: URL) => {
        if (u.protocol !== "http:" && u.protocol !== "https:")
          throw new Error("url must be an http:// or https:// URL");
        if (u.username || u.password) throw new Error("url has credentials");
      };
      check(current);

      if (signal.aborted) throw new Error("web aborted");
      const { ctl, race, stop, close } = startDeadline(signal, "fetch");

      const assertPublic = async (u: URL): Promise<PinnedAddress[]> => {
        if (opts.allowPrivate) return [];
        let host = u.hostname;
        if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
        if (host.includes("%")) throw new Error(`blocked: ${host} is not a public address`);
        const v = isIP(host);
        if (v === 4) {
          if (!isPublicIPv4(host)) throw new Error(`blocked: ${host} is not a public address`);
          return [{ address: host, family: 4 }];
        }
        if (v === 6) {
          if (!isPublicIPv6(host)) throw new Error(`blocked: ${host} is not a public address`);
          return [{ address: host, family: 6 }];
        }
        let addresses: string[];
        try {
          addresses = await race(resolve(host));
        } catch (e) {
          if (signal.aborted || ctl.signal.aborted) stop();
          throw new Error(`could not resolve host: ${host}`);
        }
        if (!addresses.length) throw new Error(`could not resolve host: ${host}`);
        const pinned: PinnedAddress[] = [];
        for (const address of addresses) {
          const version = isIP(address);
          const ok = version === 4 ? isPublicIPv4(address) : version === 6 ? isPublicIPv6(address) : false;
          if (!ok) throw new Error(`blocked: ${host} resolves to a non-public address ${address}`);
          pinned.push({ address, family: version as 4 | 6 });
        }
        return pinned;
      };

      const readBody = async (
        body: ReadableStream<Uint8Array> | null,
      ): Promise<{ bytes: Uint8Array; cut: boolean }> => {
        if (!body) return { bytes: new Uint8Array(0), cut: false };
        const chunks: Uint8Array[] = [];
        let size = 0;
        let cut = false;
        const reader = body.getReader();
        try {
          for (;;) {
            const { done, value } = await race(reader.read());
            if (done) break;
            const room = MAX_BODY - size;
            if (value.byteLength > room) {
              if (room > 0) {
                chunks.push(value.subarray(0, room));
                size = MAX_BODY;
              }
              cut = true;
              reader.cancel().catch(() => {});
              break;
            }
            chunks.push(value);
            size += value.byteLength;
          }
        } catch (e) {
          reader.cancel().catch(() => {});
          throw e;
        }
        const bytes = new Uint8Array(size);
        let at = 0;
        for (const c of chunks) {
          bytes.set(c, at);
          at += c.byteLength;
        }
        return { bytes, cut };
      };

      const open = async (start: URL): Promise<{ res: Response; finalUrl: string; redirects: number }> => {
        let current = start;
        let redirects = 0;
        for (;;) {
          const pinned = await assertPublic(current);
          const usePinned = opts.fetchImpl === undefined && !opts.allowPrivate && pinned.length > 0;
          const reqHeaders = { accept: ACCEPT, "user-agent": "mte-web/1" };
          const res = await race(
            usePinned
              ? pinnedFetch(current, pinned, { method: "GET", headers: reqHeaders, signal: ctl.signal })
              : fetchImpl(current.href, {
                  method: "GET",
                  redirect: "manual",
                  credentials: "omit",
                  headers: reqHeaders,
                  signal: ctl.signal,
                }),
          ).catch((e) => {
            if (signal.aborted || ctl.signal.aborted) stop();
            throw failure(`fetch failed: ${current.host}`, e);
          });
          if (!REDIRECTS.includes(res.status)) return { res, finalUrl: current.href, redirects };
          const location = res.headers.get("location");
          res.body?.cancel().catch(() => {});
          if (!location) throw new Error("redirect without a Location header");
          if (redirects >= 5) throw new Error("too many redirects (max 5)");
          const next = (() => {
            try {
              return new URL(location, current);
            } catch {
              throw new Error("url must be an http:// or https:// URL");
            }
          })();
          if (next.href.length > MAX_URL) throw new Error(`url is too long (max ${MAX_URL} chars)`);
          check(next);
          if (current.protocol === "https:" && next.protocol === "http:")
            throw new Error("redirect from https to http is not allowed");
          redirects++;
          current = next;
        }
      };

      try {
        const { res, finalUrl, redirects } = await open(current);
        const contentType = res.headers.get("content-type");
        const rawMime = contentType?.split(";")[0]?.trim().toLowerCase() || "text/plain";
        const mime = rawMime.length > MAX_MIME ? rawMime.slice(0, MAX_MIME) : rawMime;
        if (!isText(mime)) {
          res.body?.cancel().catch(() => {});
          throw new Error(`unsupported content type: ${mime}`);
        }
        const body = await readBody(res.body).catch((e) => {
          if (signal.aborted || ctl.signal.aborted) stop();
          throw failure(`fetch failed: ${new URL(finalUrl).host}`, e);
        });
        const charsetMatch = contentType && /;\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]*))/i.exec(contentType);
        const charset = (charsetMatch?.[1] ?? charsetMatch?.[2] ?? charsetMatch?.[3])?.trim() || null;
        // A body cut at 2 MiB may end inside a multi-byte character: stream mode holds the incomplete tail back instead of
        // turning it into U+FFFD, in any charset. (A cut HTML body that ends inside a tag needs nothing here: HTMLRewriter
        // drops an unfinished tag at the end of input, quoted ">" included.)
        let decoder: TextDecoder;
        try {
          decoder = new TextDecoder((charset ?? "utf-8") as ConstructorParameters<typeof TextDecoder>[0]);
        } catch {
          decoder = new TextDecoder("utf-8");
        }
        const text = decoder.decode(body.bytes, { stream: body.cut });
        const page = HTML[mime] === true ? await race(htmlToText(text)) : { text, title: "" };
        let header = `HTTP ${res.status} · ${finalUrl} · ${mime}`;
        if (redirects) header += ` · redirects: ${redirects}`;
        if (body.cut) header += " · body cut at 2 MiB";
        if (page.title) header += ` · title: ${page.title}`;
        const prefix = `${header}\n\n`;

        const total = page.text.length;
        if (!total) {
          if (offset > 0) throw new Error(`offset ${offset} is past the end: the page has 0 characters`);
          return prefix + (body.bytes.length ? "(no readable text: the page may need JavaScript)" : "(empty body)");
        }
        if (offset > total) throw new Error(`offset ${offset} is past the end: the page has ${total} characters`);
        if (offset === total) return prefix + "(end of page)";

        const start = cutAt(page.text, offset);
        const rest = page.text.slice(start);
        const trailerFor = (end: number) =>
          end < rest.length
            ? `\n[showing chars ${start}-${start + end} of ${total}. Use offset=${start + end} to read on.]`
            : "";
        // The whole result, header and trailer included, must fit MAX_RESULT. Start with room for the longest
        // trailer and shrink if the actual numbers are longer (or a surrogate cut backs off a unit).
        let end = Math.min(rest.length, Math.max(0, MAX_RESULT - prefix.length - 160));
        if (end < rest.length) {
          end = cutAt(rest, end);
          for (let i = 0; i < 4; i++) {
            const over = prefix.length + end + trailerFor(end).length - MAX_RESULT;
            if (over <= 0) break;
            end = cutAt(rest, Math.max(0, end - over));
          }
        }
        const trailer = trailerFor(end);
        return prefix + rest.slice(0, end) + trailer;
      } catch (e) {
        if (signal.aborted || ctl.signal.aborted) stop();
        throw e;
      } finally {
        close();
      }
    },
  };
}

export const web = createWeb();
