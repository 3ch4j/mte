// Coordinator-owned black-box tests for the web tool: URL mode (PR A) and Tavily query mode (PR B); docs/plan-web-access.md §4–§8, §13.
// Implementer: don't edit or delete these on your own; raise disagreements with the coordinator.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format → L3 errors → L4 real-world edges.
// No real internet: local pages come from Bun.serve on 127.0.0.1 with createWeb({ allowPrivate: true });
// search uses a local Bun.serve route via createWeb({ searchUrl }) and fake fetch for redirects/errors/timeouts;
// SSRF, redirect-to-private, DNS and timeout cases use fake lookup/fetch functions.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import type { ToolCall } from "../src/provider.ts";
import type { Tool, ToolCtx } from "../src/tools/guard.ts";
import { tools } from "../src/tools/index.ts";
import { createWeb, web as webTool } from "../src/tools/web.ts";
import { formatToolHead } from "../src/ui.ts";

// ---------- harness ----------
const enc = new TextEncoder();
const ctx = (signal: AbortSignal = new AbortController().signal): ToolCtx => ({ cwd: process.cwd(), signal });
const runWeb = (t: Tool<string>, args: unknown, signal?: AbortSignal) => t.run(args, ctx(signal));
const fail = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
  throw new Error("expected rejection");
};
const headerOf = (out: string) => out.slice(0, out.indexOf("\n\n"));
const bodyOf = (out: string) => out.slice(out.indexOf("\n\n") + 2);
type Trailer = { shown: string; start: number; end: number; total: number; next: number };
function trailerOf(body: string): Trailer | null {
  const m = body.match(/^([\s\S]*)\n\[showing chars (\d+)-(\d+) of (\d+)\. Use offset=(\d+) to read on\.\]$/);
  if (!m) return null;
  return { shown: m[1]!, start: Number(m[2]), end: Number(m[3]), total: Number(m[4]), next: Number(m[5]) };
}
const htmlResponse = (s: string, status = 200) =>
  new Response(s, { status, headers: { "content-type": "text/html; charset=utf-8" } });
const textResponse = (s: string, status = 200, mime = "text/plain; charset=utf-8") =>
  new Response(s, { status, headers: { "content-type": mime } });

let server: Server<undefined> | undefined;
let origin = "";
const routes = new Map<string, (req: Request, url: URL) => Response | Promise<Response>>();
type InspectedSchema = {
  type?: string;
  required?: unknown;
  properties: Record<string, { type?: string; minimum?: number }>;
};

beforeEach(() => {
  routes.clear();
});
beforeAll(() => {
  const started = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const route = routes.get(url.pathname);
      return route ? route(req, url) : new Response("no route", { status: 404 });
    },
  });
  server = started;
  origin = `http://127.0.0.1:${started.port}`;
});
afterAll(() => {
  server?.stop(true);
});

// ---------- fake transport (never touches the network) ----------
type FakeCall = { url: string; init: RequestInit; request?: Request };
type FakeHandler = (url: string, init: RequestInit) => Response | Promise<Response>;
function fakeFetch(handler: FakeHandler) {
  const calls: FakeCall[] = [];
  const fetchImpl = (async (input: unknown, init: RequestInit = {}) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input instanceof Request
            ? input.url
            : String(input);
    calls.push({ url, init, request: input instanceof Request ? input : undefined });
    const signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
    return handler(url, signal && !init.signal ? { ...init, signal } : init);
  }) as unknown as typeof fetch; // our fake only needs the string URL and init the tool passes; the platform fetch type is wider
  return { fetchImpl, calls };
}
const PUBLIC_IP = "93.184.216.34";
const lookupOf = (map: Record<string, string[]>) => async (host: string) => {
  const ips = map[host];
  if (!ips) throw new Error(`unexpected DNS lookup for ${host}`);
  return ips;
};
const noLookup = async (_host: string): Promise<string[]> => {
  throw new Error("DNS lookup must not run for an IP literal or a blocked URL");
};

// A fetch that hangs until its signal aborts (like a real fetch with a deadline).
const pendingFetch = (handler: FakeHandler) =>
  fakeFetch((url, init) => {
    const s = init.signal;
    if (!s) return handler(url, init);
    const pending = Promise.withResolvers<Response>();
    const onAbort = () => pending.reject(s.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    if (s.aborted) onAbort();
    else s.addEventListener("abort", onAbort, { once: true });
    return pending.promise;
  });

describe("L1 contract basics", () => {
  test("the registry exposes one non-dangerous web tool with url, query and offset, and an empty required list", () => {
    const registered = tools.find((t) => t.name === "web");
    expect(registered?.name).toBe("web");
    expect(registered?.dangerous).toBeFalsy();
    expect(registered?.alwaysable).toBeFalsy();
    expect(webTool.name).toBe("web");
    expect(webTool.dangerous).toBeFalsy();
    expect(webTool.alwaysable).toBeFalsy();
    expect(webTool.description).toMatch(/url/i);
    expect(webTool.description).toMatch(/\bquery\b/i);
    expect(webTool.description).toMatch(/search/i);
    expect(webTool.description).toMatch(/exactly one/i);

    const schema = webTool.parameters as unknown as InspectedSchema; // parameters is the unparsed JSON Schema object; inspect the documented keys
    expect(schema.type).toBe("object");
    // exactly one of url/query is enforced at run time, not by JSON Schema: many routers do not understand oneOf/anyOf
    expect(schema.required).toEqual([]);
    expect(Object.keys(schema.properties).sort()).toEqual(["offset", "query", "url"]);
    expect(schema.properties.url?.type).toBe("string");
    expect(schema.properties.query?.type).toBe("string");
    expect(schema.properties.offset?.type).toBe("integer");
    expect(schema.properties.offset?.minimum).toBe(0);
  });

  test("the tool head shows web and the URL", () => {
    const call = (args: object): ToolCall => ({
      id: "call_web",
      type: "function",
      function: { name: "web", arguments: JSON.stringify(args) },
    });
    expect(formatToolHead(call({ url: "https://example.com/docs" }))).toBe("web https://example.com/docs");
    expect(formatToolHead(call({ url: "https://example.com/docs", offset: 120 }))).toBe("web https://example.com/docs");
  });

  test("fetches a local HTML page without any key and returns status, URL, mime and text", async () => {
    routes.set("/hello", () =>
      htmlResponse(
        "<!doctype html><html><head><title>Hello</title></head><body><h1>Hello world</h1><p>Second line</p></body></html>",
      ),
    );
    const out = await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/hello` });
    expect(headerOf(out)).toBe(`HTTP 200 · ${origin}/hello · text/html · title: Hello`);
    const body = bodyOf(out);
    expect(body).toContain("Hello world");
    expect(body).toContain("Second line");
  });

  test("plain text is returned as-is, including its spaces and newlines", async () => {
    routes.set("/plain", () => textResponse("line one\n  line two"));
    const out = await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/plain` });
    expect(headerOf(out)).toBe(`HTTP 200 · ${origin}/plain · text/plain`);
    expect(bodyOf(out)).toBe("line one\n  line two");
  });

  test("offset is a 0-based slice of the converted text; null means 0", async () => {
    routes.set("/abc", () => textResponse("abcdef"));
    const t = createWeb({ allowPrivate: true });
    expect(bodyOf(await runWeb(t, { url: `${origin}/abc`, offset: 2 }))).toBe("cdef");
    expect(bodyOf(await runWeb(t, { url: `${origin}/abc`, offset: null }))).toBe("abcdef");
    expect(bodyOf(await runWeb(t, { url: `${origin}/abc`, offset: 0 }))).toBe("abcdef");
  });
});

describe("L2 format and framing", () => {
  test("HTML becomes text: head/script/style/svg/iframe/template excluded, entities decoded, blocks and pre kept", async () => {
    const page = `<!doctype html><html><head><title> Docs &amp; API </title>
      <style>.hidden{color:red}</style><script>bootSecret();</script>
      <noscript>noJsSecret</noscript><template>templateSecret</template>
    </head><body>
      <h1>Hello &amp; welcome</h1>
      <p>Press <b>here</b>.</p>
      <div>A &#65; &#x42; &copy; &quot;q&quot;</div>
      <p>spaced    out
         text</p>
      <pre>  keep   this
    and &lt;this&gt;</pre>
      <svg><text>svgSecret</text></svg><iframe>iframeSecret</iframe>
      <p>one<br>two</p>
      <ul><li>first</li><li>second</li></ul>
    </body></html>`;
    routes.set("/rich", () => htmlResponse(page));
    const out = await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/rich` });
    expect(headerOf(out)).toContain("title: Docs & API");
    const body = bodyOf(out);
    expect(body).toContain("Hello & welcome");
    expect(body).toContain("Press here.");
    expect(body).toContain(`A A B © "q"`);
    expect(body).toContain("spaced out text");
    expect(body).toContain("  keep   this\n    and <this>");
    expect(body).toContain("one\ntwo");
    expect(body).toMatch(/first\n+second/);
    for (const secret of ["bootSecret", ".hidden", "noJsSecret", "templateSecret", "svgSecret", "iframeSecret"]) {
      expect(body).not.toContain(secret);
    }
    expect(body).not.toContain("Docs & API"); // the title is in the header, not the body
    expect(body).not.toMatch(/\n{3,}/);
    expect(body).not.toContain("\r");
  });

  test("an omitted </head> and </body> still yields the body text after the title", async () => {
    routes.set("/no-head-end", () =>
      htmlResponse("<!doctype html><html lang=en><head><title>T</title><p>hello</p></html>"),
    );
    const out = await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/no-head-end` });
    expect(headerOf(out)).toBe(`HTTP 200 · ${origin}/no-head-end · text/html · title: T`);
    expect(bodyOf(out)).toBe("hello");
  });

  test("body-level script, style and template are skipped and an SVG title is not the page title", async () => {
    routes.set("/body-skips", () =>
      htmlResponse(
        "<!doctype html><html><head><title>Real</title></head><body>" +
          "<script>bodyScriptSecret()</script><style>.bodyStyleSecret{}</style><template>bodyTemplateSecret</template>" +
          "<svg><title>svgTitleSecret</title><text>svgTextSecret</text></svg><p>Visible text</p></body></html>",
      ),
    );
    const out = await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/body-skips` });
    expect(headerOf(out)).toBe(`HTTP 200 · ${origin}/body-skips · text/html · title: Real`);
    const body = bodyOf(out);
    expect(body).toBe("Visible text");
    for (const secret of [
      "bodyScriptSecret",
      "bodyStyleSecret",
      "bodyTemplateSecret",
      "svgTitleSecret",
      "svgTextSecret",
    ]) {
      expect(body).not.toContain(secret);
    }
    expect(headerOf(out)).not.toContain("svgTitleSecret");
  });

  test("block tags break lines and consecutive whitespace collapses outside pre", async () => {
    routes.set("/blocks", () =>
      htmlResponse(
        "<p>one</p><p>two</p><div>three</div><div>four</div><ul><li>five</li><li>six</li></ul><p>a<br>b</p>",
      ),
    );
    const body = bodyOf(await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/blocks` }));
    expect(body).toMatch(/one\n+two/);
    expect(body).toMatch(/two\n+three/);
    expect(body).toMatch(/three\n+four/);
    expect(body).toMatch(/five\n+six/);
    expect(body).toMatch(/a\nb/);
    expect(body).not.toContain("onetwo");
    expect(body).not.toMatch(/\n{3,}/);
  });

  test("entities decode before whitespace normalization: encoded spaces collapse outside pre, stay inside it", async () => {
    routes.set("/entity-space", () => htmlResponse("<p>a&#10;&#10;&#10;&#10;b &#32;&#32;c</p><pre>x&#10;&#10;y</pre>"));
    const body = bodyOf(await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/entity-space` }));
    expect(body).toContain("a b c");
    expect(body).not.toMatch(/\n{3,}/);
    expect(body.slice(body.indexOf("x"))).toBe("x\n\ny");
  });

  test("entities are decoded exactly once outside and inside pre, even when split across text nodes", async () => {
    routes.set("/entity-once", () =>
      htmlResponse("<p>&amp;lt; &amp;amp;</p><pre>&amp;lt; &amp;amp; &am<span></span>p;lt;</pre>"),
    );
    const body = bodyOf(await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/entity-once` }));
    expect(body).toContain("&lt; &amp;");
    expect(body).toContain("&amp; &lt;");
    expect(body).not.toContain("<");
    expect(body).not.toContain("&&");
  });

  test("titles are flattened, decoded and capped at 200 characters", async () => {
    const title = "A\n   B " + "T".repeat(250) + "OVERFLOW";
    routes.set("/title", () => htmlResponse(`<html><head><title>${title}</title></head><body><p>ok</p></body></html>`));
    const header = headerOf(await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/title` }));
    expect(header).toContain(" · title: A B T");
    expect(header).not.toContain("OVERFLOW");
    expect(header).not.toContain("\n");
    const shown = header.slice(header.indexOf("title: ") + "title: ".length);
    expect(shown.length).toBeLessThanOrEqual(200);
    expect(shown.length).toBeGreaterThanOrEqual(190);
  });

  test("an empty title is omitted from the header", async () => {
    routes.set("/blank-title", () =>
      htmlResponse("<html><head><title>   </title></head><body><p>Body</p></body></html>"),
    );
    const out = await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/blank-title` });
    expect(headerOf(out)).not.toContain("title:");
    expect(bodyOf(out)).toBe("Body");
  });

  test("charset comes from the Content-Type header (windows-1252 and iso-8859-1)", async () => {
    routes.set(
      "/cp1252",
      () =>
        new Response(
          Uint8Array.from([...enc.encode("<p>"), 0x93, ...enc.encode("quoted"), 0x94, ...enc.encode("</p>")]),
          {
            headers: { "content-type": "text/html; charset=windows-1252" },
          },
        ),
    );
    routes.set(
      "/latin1",
      () =>
        new Response(Uint8Array.from([...enc.encode("<p>caf"), 0xe9, ...enc.encode("</p>")]), {
          headers: { "content-type": "text/html; charset=iso-8859-1" },
        }),
    );
    routes.set(
      "/bad-charset",
      () =>
        new Response(enc.encode("<p>héllo</p>"), { headers: { "content-type": "text/html; charset=not-a-charset" } }),
    );
    const t = createWeb({ allowPrivate: true });
    expect(bodyOf(await runWeb(t, { url: `${origin}/cp1252` }))).toBe("“quoted”");
    expect(bodyOf(await runWeb(t, { url: `${origin}/latin1` }))).toBe("café");
    // An unknown label falls back to UTF-8 instead of failing.
    expect(bodyOf(await runWeb(t, { url: `${origin}/bad-charset` }))).toBe("héllo");
  });

  test("text, JSON and XML types pass through raw; XHTML is converted as HTML", async () => {
    const raw: [string, string, string][] = [
      ["/json", "Application/JSON", '{"a": 1, "raw": "<b>&amp;</b>"}'],
      ["/ld", "application/ld+json", '{"@context":"https://schema.org"}'],
      ["/xml", "application/atom+xml", "<feed><title>raw &amp; xml</title></feed>"],
      ["/svg", "image/svg+xml", "<svg><rect/></svg>"],
      ["/markdown", "text/markdown; charset=utf-8", "# Title\n\n- item"],
      ["/csv", "text/csv", "a,b\n1,2"],
    ];
    routes.set(
      "/xhtml",
      () =>
        new Response("<html><body><p>XHTML &amp; text</p></body></html>", {
          headers: { "content-type": "application/xhtml+xml" },
        }),
    );
    for (const [path, mime, text] of raw)
      routes.set(path, () => new Response(text, { headers: { "content-type": mime } }));
    const t = createWeb({ allowPrivate: true });
    for (const [path, mime, text] of raw) {
      const out = await runWeb(t, { url: `${origin}${path}` });
      expect(headerOf(out)).toBe(`HTTP 200 · ${origin}${path} · ${mime.split(";")[0]!.toLowerCase()}`);
      expect(bodyOf(out)).toBe(text);
    }
    const xhtml = await runWeb(t, { url: `${origin}/xhtml` });
    expect(bodyOf(xhtml)).toContain("XHTML & text");
    expect(bodyOf(xhtml)).not.toContain("<p>");
  });

  test("a missing Content-Type is treated as text/plain and is not HTML-converted", async () => {
    const res = new Response("plain &amp; stays");
    res.headers.delete("content-type");
    const { fetchImpl, calls } = fakeFetch(() => res);
    const out = await runWeb(createWeb({ allowPrivate: true, fetchImpl }), { url: "http://127.0.0.1/missing-type" });
    expect(calls).toHaveLength(1);
    expect(headerOf(out)).toBe("HTTP 200 · http://127.0.0.1/missing-type · text/plain");
    expect(bodyOf(out)).toBe("plain &amp; stays");
  });

  test("a huge Content-Type is capped at 200 characters in the header and in the error", async () => {
    const longText = "text/plain" + "x".repeat(35_000);
    const longBinary = "application/x-" + "z".repeat(35_000);
    const page = "y".repeat(40_000);
    const { fetchImpl } = fakeFetch(
      (url) =>
        new Response(url.endsWith("/text-mime") ? page : "binary-ish", {
          headers: { "content-type": url.endsWith("/text-mime") ? longText : longBinary },
        }),
    );
    const t = createWeb({ allowPrivate: true, fetchImpl });
    const textUrl = "http://127.0.0.1/text-mime";
    const out = await runWeb(t, { url: textUrl });
    expect(out.length).toBeLessThanOrEqual(30_000);
    expect(headerOf(out)).toBe(`HTTP 200 · ${textUrl} · ${longText.slice(0, 200)}`);
    const trailer = trailerOf(bodyOf(out));
    expect(trailer).not.toBeNull();
    expect(trailer!.start).toBe(0);
    expect(trailer!.end).toBeGreaterThan(0);
    expect(trailer!.total).toBe(40_000);
    expect(trailer!.next).toBe(trailer!.end);
    expect(trailer!.shown).toBe(page.slice(0, trailer!.end));

    const binaryUrl = "http://127.0.0.1/binary-mime";
    const e = await fail(runWeb(t, { url: binaryUrl }));
    expect(e.message).toBe(`unsupported content type: ${longBinary.slice(0, 200)}`);
  });

  test("the request is a GET with the documented headers, credentials omitted and manual redirects", async () => {
    const { fetchImpl, calls } = fakeFetch(() => textResponse("ok"));
    await runWeb(createWeb({ allowPrivate: true, fetchImpl }), { url: "http://127.0.0.1/req" });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    const req = call.request;
    expect(call.init.method ?? req?.method ?? "").toBe("GET");
    expect(call.init.credentials ?? req?.credentials).toBe("omit");
    expect(call.init.redirect ?? req?.redirect).toBe("manual");
    const headers = new Headers(req?.headers ?? call.init.headers);
    expect(headers.get("user-agent")).toBe("mte-web/1");
    expect(headers.get("accept")).toBe(
      "text/html,application/xhtml+xml,application/json,text/plain,text/markdown;q=0.9,*/*;q=0.1",
    );
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("cookie")).toBeNull();
  });

  test("the fetch init receives an AbortSignal for the deadline", async () => {
    const { fetchImpl, calls } = fakeFetch(() => textResponse("ok"));
    await runWeb(createWeb({ allowPrivate: true, fetchImpl }), { url: "http://127.0.0.1/signal" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]!.init.signal!.aborted).toBe(false);
  });

  test("relative redirects are resolved and the final URL and hop count are shown", async () => {
    routes.set("/a/b/start", () => new Response(null, { status: 302, headers: { location: "../final?x=1" } }));
    routes.set("/a/final", () => textResponse("landed"));
    const out = await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/a/b/start` });
    expect(headerOf(out)).toBe(`HTTP 200 · ${origin}/a/final?x=1 · text/plain · redirects: 1`);
    expect(bodyOf(out)).toBe("landed");
  });

  test("all five redirect statuses are followed", async () => {
    routes.set("/to", () => textResponse("end"));
    for (const status of [301, 302, 303, 307, 308]) {
      routes.set(`/from${status}`, () => new Response(null, { status, headers: { location: "/to" } }));
    }
    const t = createWeb({ allowPrivate: true });
    for (const status of [301, 302, 303, 307, 308]) {
      const out = await runWeb(t, { url: `${origin}/from${status}` });
      expect(headerOf(out)).toContain(" · redirects: 1");
      expect(headerOf(out)).toContain(`${origin}/to`);
      expect(bodyOf(out)).toBe("end");
    }
  });

  test("the whole result stays within 30k, keeps the head only, and the trailer continues the window", async () => {
    const page = "H".repeat(20_000) + "M".repeat(10_000) + "T".repeat(10_000);
    const { fetchImpl } = fakeFetch(() => textResponse(page));
    const t = createWeb({ allowPrivate: true, fetchImpl });
    const url = "http://127.0.0.1/big";

    const first = await runWeb(t, { url });
    expect(first.length).toBeLessThanOrEqual(30_000);
    expect(first).not.toContain("[clipped");
    expect(headerOf(first)).toBe(`HTTP 200 · ${url} · text/plain`);
    const firstTrailer = trailerOf(bodyOf(first));
    expect(firstTrailer).not.toBeNull();
    const tr = firstTrailer!;
    expect(tr.start).toBe(0);
    expect(tr.total).toBe(40_000);
    expect(tr.next).toBe(tr.end);
    expect(tr.shown).toBe(page.slice(0, tr.end));
    expect(tr.shown).toHaveLength(tr.end);
    expect(tr.shown).not.toContain("T"); // head only: clip()'s tail is not used
    expect(tr.end).toBeGreaterThan(20_000);
    expect(tr.end).toBeLessThan(30_000);

    const next = await runWeb(t, { url, offset: tr.next });
    expect(next.length).toBeLessThanOrEqual(30_000);
    expect(bodyOf(next)).toBe(page.slice(tr.end));
    expect(bodyOf(next)).not.toContain("showing chars");

    // The same offset rule at an arbitrary start: the trailer's end is where the next call resumes.
    const middle = await runWeb(t, { url, offset: 100 });
    expect(middle.length).toBeLessThanOrEqual(30_000);
    const midTrailer = trailerOf(bodyOf(middle));
    expect(midTrailer).not.toBeNull();
    const mt = midTrailer!;
    expect(mt.start).toBe(100);
    expect(mt.total).toBe(40_000);
    expect(mt.next).toBe(mt.end);
    expect(mt.shown).toBe(page.slice(100, mt.end));
  });

  test("offset is applied to converted HTML text, not to the raw markup", async () => {
    routes.set("/tiny", () => htmlResponse("<p>abc</p>"));
    const t = createWeb({ allowPrivate: true });
    expect(bodyOf(await runWeb(t, { url: `${origin}/tiny`, offset: 1 }))).toBe("bc");
    const past = await fail(runWeb(t, { url: `${origin}/tiny`, offset: 4 }));
    expect(past.message).toBe("offset 4 is past the end: the page has 3 characters");
  });
  test("pre: CRLF and CR become LF, and one newline right after <pre> is dropped (HTML spec)", async () => {
    routes.set("/pre-crlf", () => htmlResponse("<pre>a\r\nb\rc</pre>"));
    routes.set("/pre-lead", () => htmlResponse("<p>x</p><pre>\ncode\n</pre><p>y</p>"));
    routes.set("/pre-lead2", () => htmlResponse("<pre>\r\n\nkept</pre>"));
    const t = createWeb({ allowPrivate: true });
    expect(bodyOf(await runWeb(t, { url: `${origin}/pre-crlf` }))).toBe("a\nb\nc");
    expect(bodyOf(await runWeb(t, { url: `${origin}/pre-lead` }))).toBe("x\n\ncode\n\ny");
    // only one source newline is dropped: the second one is content
    expect(bodyOf(await runWeb(t, { url: `${origin}/pre-lead2` }))).toBe("\nkept");
  });

  test("&nbsp; is content: runs of it are not collapsed, while ASCII whitespace still is", async () => {
    routes.set("/nbsp", () => htmlResponse("<p>a&nbsp;&nbsp;&nbsp;b \t\n c  d</p>"));
    const body = bodyOf(await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/nbsp` }));
    expect(body).toBe("a   b c  d");
  });

  test("numeric references 128-159 map through Windows-1252, like browsers", async () => {
    routes.set("/cp1252", () => htmlResponse("<p>&#150; &#146; &#147;q&#148; &#128; &#x99; &#153; &#129;</p>"));
    const body = bodyOf(await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/cp1252` }));
    expect(body).toBe("– ’ “q” € ™ ™ \u0081");
  });

  test("legacy named entities decode without ';' unless a letter, digit or '=' follows", async () => {
    routes.set("/legacy", () =>
      htmlResponse("<p>&copy 2024 &amp more &lt;b&gt &quot;q&quot &reg.</p><p>a&nbspb &ampx ?a=1&lt=2 &amp</p>"),
    );
    const body = bodyOf(await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/legacy` }));
    expect(body).toBe('© 2024 & more <b> "q" ®.\n\na&nbspb &ampx ?a=1&lt=2 &');
  });
});

describe("L3 errors and recovery", () => {
  test("exactly one of url or query is required at runtime", async () => {
    const { fetchImpl, calls } = fakeFetch(() => textResponse("unused"));
    const t = createWeb({ allowPrivate: true, fetchImpl });
    for (const args of [{}, { url: "https://example.com/", query: "typescript docs" }]) {
      const e = await fail(runWeb(t, args));
      expect(e.message).toBe('give exactly one of "url" or "query"');
    }
    expect(calls).toHaveLength(0);
  });

  test("url and query must be strings when supplied", async () => {
    const { fetchImpl, calls } = fakeFetch(() => textResponse("unused"));
    const t = createWeb({ allowPrivate: true, fetchImpl });
    // null is absent, not a wrong type: { url: null } alone is "neither" (covered below, review round 1 C1)
    for (const args of [{ url: 42 }, { url: {} }]) {
      const e = await fail(runWeb(t, args));
      expect(e.message).toBe('argument "url" must be a string');
    }
    for (const args of [{ query: 42 }, { query: {} }, { query: true }, { query: ["x"] }]) {
      const e = await fail(runWeb(t, args));
      expect(e.message).toBe('argument "query" must be a string');
    }
    expect(calls).toHaveLength(0);
  });

  test("offset rejects negative, fractional and non-number values", async () => {
    const { fetchImpl, calls } = fakeFetch(() => textResponse("unused"));
    const t = createWeb({ allowPrivate: true, fetchImpl });
    for (const offset of [-1, 1.5, "2", NaN, Infinity, true]) {
      const e = await fail(runWeb(t, { url: "http://127.0.0.1/x", offset }));
      expect(e.message).toBe("offset must be a non-negative integer");
    }
    expect(calls).toHaveLength(0);
  });

  test("URL scheme, credentials and length are checked with exact messages", async () => {
    const { fetchImpl, calls } = fakeFetch(() => textResponse("unused"));
    const t = createWeb({ allowPrivate: true, fetchImpl });
    for (const url of [
      "file:///etc/passwd",
      "data:text/plain,hi",
      "ftp://example.com/x",
      "/relative",
      "http://",
      "example.com",
    ]) {
      const e = await fail(runWeb(t, { url }));
      expect(e.message).toBe("url must be an http:// or https:// URL");
    }
    for (const url of ["https://user:pass@example.com/", "https://user@example.com/"]) {
      const e = await fail(runWeb(t, { url }));
      expect(e.message).toBe("url has credentials");
    }
    const tooLong = "https://example.com/" + "a".repeat(2049);
    const e = await fail(runWeb(t, { url: tooLong }));
    expect(e.message).toBe("url is too long (max 2048 chars)");
    expect(calls).toHaveLength(0);
  });

  test("a URL of exactly 2048 characters is accepted", async () => {
    const exact = "https://example.com/" + "a".repeat(2028);
    expect(exact).toHaveLength(2048);
    const { fetchImpl, calls } = fakeFetch(() => textResponse("ok"));
    const out = await runWeb(createWeb({ lookup: async () => [PUBLIC_IP], fetchImpl }), { url: exact });
    expect(calls).toHaveLength(1);
    expect(bodyOf(out)).toBe("ok");
    expect(headerOf(out)).toContain(exact);
  });

  test("private and reserved IPv4 literals are blocked before any fetch", async () => {
    const ips = [
      "0.0.0.1",
      "10.1.2.3",
      "100.64.0.1",
      "100.127.255.255",
      "127.0.0.1",
      "169.254.1.1",
      "172.16.5.4",
      "172.31.255.255",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "239.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
    ];
    for (const ip of ips) {
      const { fetchImpl, calls } = fakeFetch(() => {
        throw new Error("fetch must not run for a blocked address");
      });
      const e = await fail(runWeb(createWeb({ fetchImpl, lookup: noLookup }), { url: `http://${ip}/` }));
      expect(e.message).toBe(`blocked: ${ip} is not a public address`);
      expect(calls).toHaveLength(0);
    }
  });

  test("private, reserved and non-global IPv6 literals are blocked", async () => {
    const hosts = [
      "::",
      "::1",
      "fe80::1",
      "fc00::1",
      "fdff::1",
      "ff02::1",
      "2001:db8::1",
      "2001::1",
      "2001:10::1",
      "2001:20::1",
      "2002::1",
      "3fff::1",
      "100::1",
    ];
    for (const host of hosts) {
      const { fetchImpl, calls } = fakeFetch(() => {
        throw new Error("fetch must not run for a blocked address");
      });
      const e = await fail(runWeb(createWeb({ fetchImpl, lookup: noLookup }), { url: `http://[${host}]/` }));
      expect(e.message).toMatch(/^blocked: /);
      expect(e.message).toMatch(/ is not a public address$/);
      expect(calls).toHaveLength(0);
    }
    const loopback = await fail(
      runWeb(createWeb({ fetchImpl: fakeFetch(() => textResponse("x")).fetchImpl, lookup: noLookup }), {
        url: "http://[::1]/",
      }),
    );
    expect(loopback.message).toMatch(/^blocked: \[?::1\]? is not a public address$/);
  });

  test("IPv4-mapped and NAT64 literals are decoded and their embedded address is checked", async () => {
    const hostnames = ["::ffff:7f00:1", "::ffff:a00:1", "::ffff:c0a8:101", "64:ff9b::7f00:1", "64:ff9b::c0a8:101"];
    for (const host of hostnames) {
      const { fetchImpl, calls } = fakeFetch(() => {
        throw new Error("fetch must not run for a blocked address");
      });
      const e = await fail(runWeb(createWeb({ fetchImpl, lookup: noLookup }), { url: `http://[${host}]/` }));
      expect(e.message).toMatch(/^blocked: .* is not a public address$/);
      expect(calls).toHaveLength(0);
    }
  });

  test("public IPv4/IPv6 literals (including public mapped and NAT64) are fetched without DNS", async () => {
    const hosts = [
      "8.8.8.8",
      "1.1.1.1",
      "93.184.216.34",
      "2606:4700::1111",
      "2001:4860:4860::8888",
      "2a00:1450:4001::1",
      "::ffff:808:808",
      "64:ff9b::808:808",
    ];
    for (const host of hosts) {
      const { fetchImpl, calls } = fakeFetch(() => textResponse("ok"));
      const url = host.includes(":") ? `http://[${host}]/` : `http://${host}/`;
      const out = await runWeb(createWeb({ fetchImpl, lookup: noLookup }), { url });
      expect(calls).toHaveLength(1);
      expect(bodyOf(out)).toBe("ok");
    }
  });

  test("every DNS answer must be public; one private answer blocks the fetch", async () => {
    const cases: [string[], string][] = [
      [["93.184.216.34", "10.0.0.5"], "10.0.0.5"],
      [["10.0.0.5", "93.184.216.34"], "10.0.0.5"],
      [["93.184.216.34", "::1"], "::1"],
      [["93.184.216.34", "192.168.1.1"], "192.168.1.1"],
    ];
    for (const [ips, bad] of cases) {
      const { fetchImpl, calls } = fakeFetch(() => {
        throw new Error("fetch must not run when DNS contains a private address");
      });
      const e = await fail(runWeb(createWeb({ lookup: async () => ips, fetchImpl }), { url: "http://multi.example/" }));
      expect(e.message).toBe(`blocked: multi.example resolves to a non-public address ${bad}`);
      expect(calls).toHaveLength(0);
    }
  });

  test("all-public DNS answers pass, and a DNS failure has its own message", async () => {
    let seen: string | undefined;
    const { fetchImpl, calls } = fakeFetch(() => textResponse("resolved"));
    const lookup = async (host: string) => {
      seen = host;
      return ["93.184.216.34", "2606:4700::1111"];
    };
    const out = await runWeb(createWeb({ lookup, fetchImpl }), { url: "http://multi.example/" });
    expect(seen).toBe("multi.example");
    expect(calls).toHaveLength(1);
    expect(bodyOf(out)).toBe("resolved");

    const missing = createWeb({
      lookup: async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
      },
      fetchImpl,
    });
    const e = await fail(runWeb(missing, { url: "http://missing.example/" }));
    expect(e.message).toBe("could not resolve host: missing.example");
  });

  test("a private address cannot be enabled from model-supplied arguments", async () => {
    const { fetchImpl, calls } = fakeFetch(() => textResponse("must not run"));
    const e = await fail(runWeb(createWeb({ fetchImpl }), { url: "http://127.0.0.1/", allowPrivate: true }));
    expect(e.message).toBe("blocked: 127.0.0.1 is not a public address");
    expect(calls).toHaveLength(0);

    const direct = await fail(webTool.run({ url: "http://127.0.0.1/" }, ctx()));
    expect(direct.message).toBe("blocked: 127.0.0.1 is not a public address");
  });

  test("redirects are revalidated per hop: downgrade, private IP, private DNS, credentials and scheme", async () => {
    const lookup = lookupOf({ "public.example": [PUBLIC_IP], "evil.example": ["10.1.2.3"] });
    const start = "https://public.example/start";
    const cases: [string, string][] = [
      ["http://public.example/next", "redirect from https to http is not allowed"],
      ["https://127.0.0.1/secret", "blocked: 127.0.0.1 is not a public address"],
      ["https://evil.example/", "blocked: evil.example resolves to a non-public address 10.1.2.3"],
      ["https://user:pw@public.example/", "url has credentials"],
      ["ftp://public.example/file", "url must be an http:// or https:// URL"],
    ];
    for (const [location, expected] of cases) {
      const { fetchImpl, calls } = fakeFetch((url) => {
        if (url === start) return new Response(null, { status: 302, headers: { location } });
        throw new Error("the tool followed or fetched a redirect target that must be blocked");
      });
      const e = await fail(runWeb(createWeb({ lookup, fetchImpl }), { url: start }));
      expect(e.message).toBe(expected);
      expect(calls).toHaveLength(1);
    }
  });

  test("redirects without a Location header fail with their own message", async () => {
    const { fetchImpl, calls } = fakeFetch(() => new Response(null, { status: 302 }));
    const e = await fail(runWeb(createWeb({ allowPrivate: true, fetchImpl }), { url: "http://127.0.0.1/no-location" }));
    expect(e.message).toBe("redirect without a Location header");
    expect(calls).toHaveLength(1);
  });

  test("unsupported content types are rejected with the lowercased MIME", async () => {
    const types: [string, string][] = [
      ["/pdf", "application/pdf"],
      ["/png", "image/png"],
      ["/bin", "application/octet-stream"],
      ["/video", "video/mp4"],
    ];
    for (const [path, mime] of types)
      routes.set(path, () => new Response("binary-ish", { headers: { "content-type": mime } }));
    routes.set(
      "/mixed-case",
      () => new Response("binary-ish", { headers: { "content-type": "Application/PDF; charset=binary" } }),
    );
    const t = createWeb({ allowPrivate: true });
    for (const [path, mime] of types) {
      const e = await fail(runWeb(t, { url: `${origin}${path}` }));
      expect(e.message).toBe(`unsupported content type: ${mime}`);
    }
    const e = await fail(runWeb(t, { url: `${origin}/mixed-case` }));
    expect(e.message).toBe("unsupported content type: application/pdf");
  });

  test("HTTP 4xx/5xx are returned with status and body instead of thrown", async () => {
    routes.set(
      "/404",
      () =>
        new Response("<html><head><title>Missing</title></head><body><h1>Not found</h1></body></html>", {
          status: 404,
          headers: { "content-type": "text/html" },
        }),
    );
    routes.set("/500", () => new Response("boom", { status: 500, headers: { "content-type": "text/plain" } }));
    const t = createWeb({ allowPrivate: true });
    const notFound = await runWeb(t, { url: `${origin}/404` });
    expect(headerOf(notFound)).toBe(`HTTP 404 · ${origin}/404 · text/html · title: Missing`);
    expect(bodyOf(notFound)).toBe("Not found");
    const exploded = await runWeb(t, { url: `${origin}/500` });
    expect(headerOf(exploded)).toBe(`HTTP 500 · ${origin}/500 · text/plain`);
    expect(bodyOf(exploded)).toBe("boom");
  });

  test("an empty body and a 204 say (empty body); a JS shell says it has no readable text", async () => {
    routes.set("/empty", () => new Response("", { headers: { "content-type": "text/plain" } }));
    routes.set("/204", () => new Response(null, { status: 204 }));
    routes.set("/shell", () =>
      htmlResponse(
        '<html><head><title>App</title><script>boot()</script></head><body><div id="root"></div><noscript>enable js</noscript></body></html>',
      ),
    );
    const t = createWeb({ allowPrivate: true });
    const empty = await runWeb(t, { url: `${origin}/empty` });
    expect(bodyOf(empty)).toBe("(empty body)");
    const noContent = await runWeb(t, { url: `${origin}/204` });
    expect(headerOf(noContent)).toBe(`HTTP 204 · ${origin}/204 · text/plain`);
    expect(bodyOf(noContent)).toBe("(empty body)");
    const shell = await runWeb(t, { url: `${origin}/shell` });
    expect(headerOf(shell)).toContain("title: App");
    expect(bodyOf(shell)).toBe("(no readable text: the page may need JavaScript)");
  });

  test("the 30s deadline covers a hung fetch and uses the timeout message", async () => {
    const { fetchImpl } = pendingFetch(() => new Promise<Response>(() => {}));
    const t = createWeb({ allowPrivate: true, fetchImpl, timeoutMs: 40 });
    const e = await fail(runWeb(t, { url: "http://127.0.0.1/hang" }));
    expect(e.message).toBe("fetch timed out after 40 ms");
  });

  test("the 30s deadline covers a hung DNS lookup", async () => {
    const { fetchImpl, calls } = fakeFetch(() => textResponse("must not run"));
    const t = createWeb({ lookup: () => new Promise<never>(() => {}), fetchImpl, timeoutMs: 40 });
    const e = await fail(runWeb(t, { url: "http://slow.example/" }));
    expect(e.message).toBe("fetch timed out after 40 ms");
    expect(calls).toHaveLength(0);
  });

  test("the 30s deadline covers a body that never finishes", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("partial"));
      },
    });
    const { fetchImpl } = fakeFetch(() => new Response(stream, { headers: { "content-type": "text/plain" } }));
    const t = createWeb({ allowPrivate: true, fetchImpl, timeoutMs: 40 });
    const e = await fail(runWeb(t, { url: "http://127.0.0.1/stall" }));
    expect(e.message).toBe("fetch timed out after 40 ms");
  });

  test("a body timeout and an external abort cancel the stream, not just the wait", async () => {
    let timedOutCancel = false;
    const stalled = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("partial"));
      },
      cancel() {
        timedOutCancel = true;
      },
    });
    const { fetchImpl } = fakeFetch(() => new Response(stalled, { headers: { "content-type": "text/plain" } }));
    const timedOut = await fail(
      runWeb(createWeb({ allowPrivate: true, fetchImpl, timeoutMs: 40 }), { url: "http://127.0.0.1/stall-cancel" }),
    );
    expect(timedOut.message).toBe("fetch timed out after 40 ms");
    expect(timedOutCancel).toBe(true);

    let abortedCancel = false;
    const readStarted = Promise.withResolvers<void>();
    let pulled = false;
    const hanging = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled) return;
        pulled = true;
        readStarted.resolve();
        c.enqueue(enc.encode("partial"));
      },
      cancel() {
        abortedCancel = true;
      },
    });
    const { fetchImpl: abortFetch } = fakeFetch(
      () => new Response(hanging, { headers: { "content-type": "text/plain" } }),
    );
    const controller = new AbortController();
    const run = runWeb(
      createWeb({ allowPrivate: true, fetchImpl: abortFetch, timeoutMs: 10_000 }),
      { url: "http://127.0.0.1/abort-cancel" },
      controller.signal,
    );
    await readStarted.promise;
    controller.abort();
    const aborted = await fail(run);
    expect(aborted.message).not.toContain("timed out");
    expect(abortedCancel).toBe(true);
  });

  test("an external abort during DNS, fetch or body read throws instead of becoming a timeout", async () => {
    // DNS lookup has no AbortSignal: the tool itself must stop waiting. Starting the lookup is the signal that the run is
    // in the DNS phase, so no wall-clock delay decides when the abort lands.
    const dnsAbort = new AbortController();
    const lookupStarted = Promise.withResolvers<void>();
    const dns = createWeb({
      lookup: () => {
        lookupStarted.resolve();
        return new Promise<never>(() => {});
      },
      timeoutMs: 10_000,
    });
    const dnsRun = runWeb(dns, { url: "http://slow.example/" }, dnsAbort.signal);
    await lookupStarted.promise;
    dnsAbort.abort();
    const dnsError = await fail(dnsRun);
    expect(dnsError.message).not.toContain("timed out");

    // A fetch that only settles when its signal aborts: the reason must not become the timeout message.
    const fetchAbort = new AbortController();
    const fetchStarted = Promise.withResolvers<void>();
    const { fetchImpl } = fakeFetch((_url, init) => {
      fetchStarted.resolve();
      const pending = Promise.withResolvers<Response>();
      const s = init.signal;
      const onAbort = () => pending.reject(s?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      if (s?.aborted) onAbort();
      else s?.addEventListener("abort", onAbort, { once: true });
      return pending.promise;
    });
    const fetch = createWeb({ allowPrivate: true, fetchImpl, timeoutMs: 10_000 });
    const fetchRun = runWeb(fetch, { url: "http://127.0.0.1/abort" }, fetchAbort.signal);
    await fetchStarted.promise;
    fetchAbort.abort();
    const fetchError = await fail(fetchRun);
    expect(fetchError.message).not.toContain("timed out");

    // A body stream that never closes: the first pull proves the run reached the body read.
    const bodyAbort = new AbortController();
    const readStarted = Promise.withResolvers<void>();
    let firstPull = true;
    const bodyStream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (!firstPull) return;
        firstPull = false;
        readStarted.resolve();
        c.enqueue(enc.encode("partial"));
      },
    });
    const { fetchImpl: bodyFetch } = fakeFetch(
      () => new Response(bodyStream, { headers: { "content-type": "text/plain" } }),
    );
    const body = createWeb({
      allowPrivate: true,
      fetchImpl: bodyFetch,
      timeoutMs: 10_000,
    });
    const bodyRun = runWeb(body, { url: "http://127.0.0.1/body-abort" }, bodyAbort.signal);
    await readStarted.promise;
    bodyAbort.abort();
    const bodyError = await fail(bodyRun);
    expect(bodyError.message).not.toContain("timed out");
  });

  test("the body is capped at 2 MiB while streaming: Content-Length is ignored and the reader is cancelled", async () => {
    let cancelled = false;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent >= 3 * 1024 * 1024) {
          c.close();
          return;
        }
        const size = 64 * 1024;
        sent += size;
        c.enqueue(new Uint8Array(size).fill(0x78));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fetchImpl } = fakeFetch(
      () => new Response(stream, { headers: { "content-type": "text/plain", "content-length": "8" } }),
    );
    const out = await runWeb(createWeb({ allowPrivate: true, fetchImpl }), { url: "http://127.0.0.1/cap" });
    expect(out.length).toBeLessThanOrEqual(30_000);
    expect(headerOf(out)).toBe("HTTP 200 · http://127.0.0.1/cap · text/plain · body cut at 2 MiB");
    const trailer = trailerOf(bodyOf(out));
    expect(trailer).not.toBeNull();
    expect(trailer!.total).toBe(2_097_152);
    expect(trailer!.next).toBe(trailer!.end);
    expect(trailer!.shown).toBe("x".repeat(trailer!.end));
    expect(cancelled).toBe(true);
  });
  test("null means absent for url and query: null alone is neither, null beside the other is ignored", async () => {
    const { fetchImpl, calls } = fakeFetch(() => textResponse("fetched"));
    const t = createWeb({ lookup: async () => [PUBLIC_IP], fetchImpl });
    for (const args of [{ url: null }, { url: null, query: null }, { query: null, offset: null }]) {
      expect((await fail(runWeb(t, args))).message).toBe('give exactly one of "url" or "query"');
    }
    expect(calls).toHaveLength(0);
    expect(bodyOf(await runWeb(t, { url: "https://public.example/", query: null, offset: null }))).toBe("fetched");
    expect(calls).toHaveLength(1);
  });

  test("the URL length limit applies to the serialized URL, the same as for redirect hops", async () => {
    const { fetchImpl, calls } = fakeFetch(() => textResponse("unused"));
    const t = createWeb({ lookup: async () => [PUBLIC_IP], fetchImpl });
    const wide = "https://x.test/" + "中".repeat(2000); // 2015 chars raw, ~18k once percent-encoded
    expect(wide.length).toBeLessThanOrEqual(2048);
    expect((await fail(runWeb(t, { url: wide }))).message).toBe("url is too long (max 2048 chars)");
    expect(calls).toHaveLength(0);
  });

  test("a transport failure names the fetch and the host, and keeps the cause", async () => {
    const { fetchImpl } = fakeFetch(() => {
      throw new TypeError("Unable to connect. Is the computer able to access the url?");
    });
    const t = createWeb({ lookup: async () => [PUBLIC_IP], fetchImpl });
    const e = await fail(runWeb(t, { url: "https://public.example:8443/page" }));
    expect(e.message).toBe(
      "fetch failed: public.example:8443: Unable to connect. Is the computer able to access the url?",
    );
  });

  test("a body that errors mid-read is a fetch failure naming the final host", async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("partial"));
        c.error(new Error("connection reset"));
      },
    });
    const { fetchImpl } = fakeFetch(() => new Response(broken, { headers: { "content-type": "text/plain" } }));
    const t = createWeb({ lookup: async () => [PUBLIC_IP], fetchImpl });
    const e = await fail(runWeb(t, { url: "https://public.example/x" }));
    expect(e.message).toBe("fetch failed: public.example: connection reset");
  });
});

describe("L4 real-world edges", () => {
  test("numeric/octal/hex IPv4 forms and a trailing dot are normalized and blocked as private", async () => {
    for (const url of [
      "http://2130706433/",
      "http://127.1/",
      "http://0x7f.0.0.1/",
      "http://0177.0.0.1/",
      "http://0x7f000001/",
      "http://127.0.0.1./",
    ]) {
      const { fetchImpl, calls } = fakeFetch(() => {
        throw new Error("fetch must not run for a normalized private address");
      });
      const e = await fail(runWeb(createWeb({ fetchImpl, lookup: noLookup }), { url }));
      expect(e.message).toBe("blocked: 127.0.0.1 is not a public address");
      expect(calls).toHaveLength(0);
    }
  });

  test("an IPv6 zone id is refused", async () => {
    const { fetchImpl, calls } = fakeFetch(() => textResponse("must not run"));
    const e = await fail(runWeb(createWeb({ fetchImpl, lookup: noLookup }), { url: "http://[fe80::1%25eth0]/" }));
    expect(e.message.length).toBeGreaterThan(0);
    expect(calls).toHaveLength(0);
  });

  test("public IPv4 range boundaries are not over-blocked", async () => {
    const publicIps = [
      "9.255.255.255",
      "11.0.0.1",
      "100.63.255.255",
      "100.128.0.1",
      "169.253.255.255",
      "172.15.255.255",
      "172.32.0.1",
      "192.0.1.1",
      "192.167.255.255",
      "192.169.0.1",
      "198.17.255.255",
      "198.20.0.1",
      "223.255.255.255",
    ];
    for (const ip of publicIps) {
      const { fetchImpl, calls } = fakeFetch(() => textResponse("ok"));
      const out = await runWeb(createWeb({ fetchImpl, lookup: noLookup }), { url: `http://${ip}/` });
      expect(calls).toHaveLength(1);
      expect(bodyOf(out)).toBe("ok");
    }
  });

  test("a redirect chain of exactly 5 hops succeeds; the 6th is refused", async () => {
    for (let i = 0; i < 5; i++) {
      const next = i + 1;
      routes.set(`/five/${i}`, () => new Response(null, { status: 307, headers: { location: `/five/${next}` } }));
    }
    routes.set("/five/5", () => textResponse("five"));
    const ok = await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/five/0` });
    expect(headerOf(ok)).toContain(" · redirects: 5");
    expect(headerOf(ok)).toContain(`${origin}/five/5`);
    expect(bodyOf(ok)).toBe("five");

    // Six hops is one too many: 5 is the limit, not the first rejected hop.
    for (let i = 0; i < 6; i++) {
      const next = i + 1;
      routes.set(`/six/${i}`, () => new Response(null, { status: 302, headers: { location: `/six/${next}` } }));
    }
    routes.set("/six/6", () => textResponse("six"));
    const six = await fail(runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/six/0` }));
    expect(six.message).toBe("too many redirects (max 5)");

    routes.set("/loop", () => new Response(null, { status: 302, headers: { location: "/loop" } }));
    const e = await fail(runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/loop` }));
    expect(e.message).toBe("too many redirects (max 5)");
  });

  test("300, 304, 305 and 306 are responses, not redirects", async () => {
    routes.set("/final", () => textResponse("target"));
    routes.set(
      "/300",
      () => new Response("multiple", { status: 300, headers: { "content-type": "text/plain", location: "/final" } }),
    );
    routes.set("/304", () => new Response(null, { status: 304, headers: { location: "/final" } }));
    routes.set(
      "/305",
      () => new Response("proxy", { status: 305, headers: { "content-type": "text/plain", location: "/final" } }),
    );
    routes.set(
      "/306",
      () => new Response("switch", { status: 306, headers: { "content-type": "text/plain", location: "/final" } }),
    );
    const t = createWeb({ allowPrivate: true });
    const three = await runWeb(t, { url: `${origin}/300` });
    expect(headerOf(three)).toBe(`HTTP 300 · ${origin}/300 · text/plain`);
    expect(bodyOf(three)).toBe("multiple");
    const notModified = await runWeb(t, { url: `${origin}/304` });
    expect(headerOf(notModified)).toBe(`HTTP 304 · ${origin}/304 · text/plain`);
    expect(bodyOf(notModified)).toBe("(empty body)");
    const proxy = await runWeb(t, { url: `${origin}/305` });
    expect(headerOf(proxy)).toContain("HTTP 305");
    expect(bodyOf(proxy)).toBe("proxy");
    const switching = await runWeb(t, { url: `${origin}/306` });
    expect(headerOf(switching)).toContain("HTTP 306");
    expect(bodyOf(switching)).toBe("switch");
  });

  test("a 30k cut never splits a surrogate pair, and the trailer points at the safe offset", async () => {
    const page = "a" + "😀".repeat(20_000); // 40001 UTF-16 code units
    const { fetchImpl } = fakeFetch(() => textResponse(page));
    const t = createWeb({ allowPrivate: true, fetchImpl });
    const url = "http://127.0.0.1/emoji";
    const firstOut = await runWeb(t, { url });
    expect(firstOut.length).toBeLessThanOrEqual(30_000);
    const firstTrailer = trailerOf(bodyOf(firstOut));
    expect(firstTrailer).not.toBeNull();
    const tr = firstTrailer!;
    expect(tr.start).toBe(0);
    expect(tr.total).toBe(40_001);
    expect(tr.next).toBe(tr.end);
    expect(tr.shown).toBe(page.slice(0, tr.end));
    expect(tr.shown).toHaveLength(tr.end);
    expect(tr.shown.toWellFormed()).toBe(tr.shown);
    expect(tr.end).toBeGreaterThan(20_000);
    const next = bodyOf(await runWeb(t, { url, offset: tr.next }));
    expect(next).toBe(page.slice(tr.end));
    expect(next.toWellFormed()).toBe(next);
  });

  test("an offset inside a surrogate pair backs up to the pair start in the body and trailer", async () => {
    const page = "a😀" + "x".repeat(40_000);
    const { fetchImpl } = fakeFetch(() => textResponse(page));
    const t = createWeb({ allowPrivate: true, fetchImpl });
    const out = await runWeb(t, { url: "http://127.0.0.1/emoji-offset", offset: 2 });
    expect(out.length).toBeLessThanOrEqual(30_000);
    const body = bodyOf(out);
    expect(body.startsWith("😀")).toBe(true);
    expect(body.codePointAt(0)).toBe(0x1f600);
    expect(/^[\uDC00-\uDFFF]/.test(body)).toBe(false);
    const trailer = trailerOf(body);
    expect(trailer).not.toBeNull();
    expect(trailer!.start).toBe(1);
    expect(trailer!.start).not.toBe(2);
    expect(trailer!.total).toBe(40_003);
    expect(trailer!.next).toBe(trailer!.end);
    expect(trailer!.shown).toBe(page.slice(trailer!.start, trailer!.end));
    expect(trailer!.shown.toWellFormed()).toBe(trailer!.shown);
  });

  test("a body exactly at 2 MiB is not marked as cut", async () => {
    const cap = 2 * 1024 * 1024;
    const { fetchImpl } = fakeFetch(() => textResponse("q".repeat(cap)));
    const out = await runWeb(createWeb({ allowPrivate: true, fetchImpl }), { url: "http://127.0.0.1/exact-cap" });
    expect(out.length).toBeLessThanOrEqual(30_000);
    expect(headerOf(out)).toContain("HTTP 200");
    expect(headerOf(out)).not.toContain("body cut");
    const trailer = trailerOf(bodyOf(out));
    expect(trailer).not.toBeNull();
    expect(trailer!.start).toBe(0);
    expect(trailer!.total).toBe(2_097_152);
    expect(trailer!.next).toBe(trailer!.end);
    expect(trailer!.shown).toBe("q".repeat(trailer!.end));
  });

  test("the 2 MiB cap counts bytes, not decoded characters", async () => {
    const body = "é".repeat(1_100_000); // 2,200,000 bytes: over the cap, only 1,048,576 characters fit
    const { fetchImpl } = fakeFetch(() => textResponse(body));
    const out = await runWeb(createWeb({ allowPrivate: true, fetchImpl }), { url: "http://127.0.0.1/multibyte" });
    expect(out.length).toBeLessThanOrEqual(30_000);
    expect(headerOf(out)).toContain("body cut at 2 MiB");
    const trailer = trailerOf(bodyOf(out));
    expect(trailer).not.toBeNull();
    expect(trailer!.total).toBe(1_048_576);
    expect(trailer!.next).toBe(trailer!.end);
    expect(trailer!.shown).toBe("é".repeat(trailer!.end));
  });

  test("a cut HTML body keeps the title after the cut marker in the header", async () => {
    const cap = 2 * 1024 * 1024;
    const body = `<html><head><title>Big</title></head><body>${"x".repeat(cap + 1000)}</body></html>`;
    routes.set("/big-html", () => htmlResponse(body));
    const out = await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/big-html` });
    expect(headerOf(out)).toMatch(/ · body cut at 2 MiB · title: Big$/);
  });

  test("offset past the end names the converted page length; offset at the end is explicit", async () => {
    const page = "H".repeat(20_000) + "M".repeat(10_000) + "T".repeat(10_000);
    const { fetchImpl } = fakeFetch(() => textResponse(page));
    const t = createWeb({ allowPrivate: true, fetchImpl });
    const url = "http://127.0.0.1/bounds";
    const atEnd = await runWeb(t, { url, offset: 40_000 });
    expect(bodyOf(atEnd)).toBe("(end of page)");
    const past = await fail(runWeb(t, { url, offset: 40_001 }));
    expect(past.message).toBe("offset 40001 is past the end: the page has 40000 characters");
    const farPast = await fail(runWeb(t, { url, offset: 50_000 }));
    expect(farPast.message).toBe("offset 50000 is past the end: the page has 40000 characters");
  });

  test("a redirect response body is cancelled, not read", async () => {
    let cancelled = false;
    const redirectBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("discard me"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const lookup = lookupOf({ "public.example": [PUBLIC_IP] });
    const { fetchImpl, calls } = fakeFetch((url) => {
      if (url === "https://public.example/start") {
        return new Response(redirectBody, { status: 302, headers: { location: "https://public.example/next" } });
      }
      return textResponse("after");
    });
    const out = await runWeb(createWeb({ lookup, fetchImpl }), { url: "https://public.example/start" });
    expect(calls).toHaveLength(2);
    expect(bodyOf(out)).toBe("after");
    expect(cancelled).toBe(true);
  });

  test("a redirect to an over-long URL fails with the URL message", async () => {
    const lookup = lookupOf({ "public.example": [PUBLIC_IP] });
    const start = "https://public.example/start";
    const tooLong = "https://public.example/" + "a".repeat(3000);
    const { fetchImpl } = fakeFetch((url) => {
      if (url === start) return new Response(null, { status: 302, headers: { location: tooLong } });
      throw new Error("must not fetch the invalid target");
    });
    const e = await fail(runWeb(createWeb({ lookup, fetchImpl }), { url: start }));
    expect(e.message).toBe("url is too long (max 2048 chars)");
  });

  test("http may redirect to https, but an https hop may not redirect back to http", async () => {
    const lookup = lookupOf({ "public.example": [PUBLIC_IP] });
    const start = "http://public.example/start";
    const upgrade = fakeFetch((url) =>
      url === start
        ? new Response(null, { status: 301, headers: { location: "https://public.example/next" } })
        : textResponse("secure"),
    );
    const out = await runWeb(createWeb({ lookup, fetchImpl: upgrade.fetchImpl }), { url: start });
    expect(upgrade.calls.map((c) => c.url)).toEqual([start, "https://public.example/next"]);
    expect(headerOf(out)).toBe("HTTP 200 · https://public.example/next · text/plain · redirects: 1");
    expect(bodyOf(out)).toBe("secure");

    const downgrade = fakeFetch((url) => {
      if (url === start)
        return new Response(null, { status: 302, headers: { location: "https://public.example/hop" } });
      if (url === "https://public.example/hop")
        return new Response(null, { status: 302, headers: { location: "http://public.example/target" } });
      throw new Error("the downgrade target must not be fetched");
    });
    const down = await fail(runWeb(createWeb({ lookup, fetchImpl: downgrade.fetchImpl }), { url: start }));
    expect(down.message).toBe("redirect from https to http is not allowed");
    expect(downgrade.calls).toHaveLength(2);
  });

  test("an uppercase scheme is accepted as http/https", async () => {
    const lookup = lookupOf({ "public.example": [PUBLIC_IP] });
    const { fetchImpl } = fakeFetch(() => textResponse("scheme ok"));
    const out = await runWeb(createWeb({ lookup, fetchImpl }), { url: "HTTPS://public.example/" });
    expect(bodyOf(out)).toBe("scheme ok");
    expect(headerOf(out)).toContain("https://public.example/");
  });
  test("self-closing svg/style/script in foreign content do not throw and do not hide what follows", async () => {
    routes.set("/svg-sc", () => htmlResponse('<p>before</p><svg width="10"/><p>after</p>'));
    routes.set("/svg-nested", () =>
      htmlResponse("<p>a</p><svg><style/><script/><svg/><text>svgSecret</text></svg><p>b</p>"),
    );
    routes.set("/html-script-sc", () => htmlResponse("<p>x</p><script/>scriptSecret()</script><p>y</p>"));
    const t = createWeb({ allowPrivate: true });
    expect(bodyOf(await runWeb(t, { url: `${origin}/svg-sc` }))).toBe("before\n\nafter");
    expect(bodyOf(await runWeb(t, { url: `${origin}/svg-nested` }))).toBe("a\n\nb");
    // in HTML, <script/> is an ordinary start tag: its content is still script and stays hidden
    expect(bodyOf(await runWeb(t, { url: `${origin}/html-script-sc` }))).toBe("x\n\ny");
  });

  test("table cells are separated, and hr/option/caption/dl and other block tags break lines", async () => {
    const t = createWeb({ allowPrivate: true });
    const page = async (path: string, html: string) => {
      routes.set(path, () => htmlResponse(html));
      return bodyOf(await runWeb(t, { url: `${origin}${path}` }));
    };
    expect(await page("/cells", "<table><tr><td>name</td><td>string</td></tr></table>")).toBe("name string");
    expect(
      await page(
        "/rows",
        "<table><caption>Fields</caption><tr><th>Name</th><th>Type</th></tr><tr><td>id</td><td>int</td></tr></table>",
      ),
    ).toBe("Fields\n\nName Type\n\nid int");
    expect(await page("/hr", "a<hr>b")).toBe("a\nb");
    expect(await page("/options", "<select><option>One<option>Two</select>")).toBe("One\nTwo");
    expect(await page("/dl", "x<dl><dt>k</dt><dd>v</dd></dl>y")).toBe("x\n\nk\n\nv\n\ny");
    for (const tag of ["summary", "figcaption", "main", "aside"]) {
      expect(await page(`/blk-${tag}`, `a<${tag}>b</${tag}>c`)).toBe("a\nb\nc");
    }
  });

  test("only the first non-SVG <title> is the page title; a later one is neither title nor text", async () => {
    routes.set("/two-titles", () => htmlResponse("<title>A</title><body>B<title>C</title>D"));
    const out = await runWeb(createWeb({ allowPrivate: true }), { url: `${origin}/two-titles` });
    expect(headerOf(out)).toBe(`HTTP 200 · ${origin}/two-titles · text/html · title: A`);
    expect(bodyOf(out)).toBe("BD");
  });

  test("an unclosed <svg> ends at the first HTML breakout tag instead of hiding the rest of the page", async () => {
    const t = createWeb({ allowPrivate: true });
    routes.set("/svg-open", () => htmlResponse("<p>before</p><svg><path d='x'><p>after</p><div>more</div>"));
    expect(bodyOf(await runWeb(t, { url: `${origin}/svg-open` }))).toBe("before\n\nafter\n\nmore");
    // svg text before the breakout stays hidden, and a late </svg> after it does not re-open or double-close anything
    routes.set("/svg-late", () => htmlResponse("<svg><text>svgSecret</text><p>shown</p></svg><p>tail</p>"));
    expect(bodyOf(await runWeb(t, { url: `${origin}/svg-late` }))).toBe("shown\n\ntail");
    // an enclosing skipped element (noscript) stays skipped: a breakout ends only the svg
    routes.set("/svg-in-script", () => htmlResponse("<p>x</p><noscript><svg><p>nsSecret</p></noscript><p>y</p>"));
    expect(bodyOf(await runWeb(t, { url: `${origin}/svg-in-script` }))).not.toContain("nsSecret");
    // a style/script left open inside the svg is foreign too: the breakout ends it with the svg, and its late end tag changes nothing
    routes.set("/svg-style", () => htmlResponse("<svg><style>.a{}<script>x()<p>visible</p></style><p>tail</p>"));
    expect(bodyOf(await runWeb(t, { url: `${origin}/svg-style` }))).toBe("visible\n\ntail");
    // a closed style inside an svg still leaves the svg's text hidden and the page after it shown
    routes.set("/svg-style-closed", () =>
      htmlResponse("<svg><style>.a{}</style><text>svgSecret</text></svg><p>after</p>"),
    );
    expect(bodyOf(await runWeb(t, { url: `${origin}/svg-style-closed` }))).toBe("after");
    // the stray </style> or </script> after the breakout must not close anything again: the text right after it shows
    routes.set("/svg-style-stray", () => htmlResponse("<svg><style>.a{}<p>visible</p></style>after <a>link</a>"));
    expect(bodyOf(await runWeb(t, { url: `${origin}/svg-style-stray` }))).toBe("visible\nafter link");
    routes.set("/svg-script-stray", () => htmlResponse("<svg><script>x()<p>v</p></script>after"));
    expect(bodyOf(await runWeb(t, { url: `${origin}/svg-script-stray` }))).toBe("v\nafter");
  });

  test("source and config types served as application/* are read as text", async () => {
    const mimes = [
      "application/javascript",
      "application/ecmascript",
      "application/x-javascript",
      "application/typescript",
      "application/yaml",
      "application/x-yaml",
      "application/toml",
      "application/x-sh",
    ];
    const t = createWeb({ allowPrivate: true });
    for (const mime of mimes) {
      routes.set("/src", () => textResponse("let x = 1 < 2;", 200, `${mime}; charset=utf-8`));
      const out = await runWeb(t, { url: `${origin}/src` });
      expect(headerOf(out)).toBe(`HTTP 200 · ${origin}/src · ${mime}`);
      expect(bodyOf(out)).toBe("let x = 1 < 2;");
    }
  });

  test("a body cut at 2 MiB never ends in U+FFFD from a split character, nor in a half tag in HTML", async () => {
    const cap = 2 * 1024 * 1024;
    // "€" is 3 bytes; after one "a" the cap falls one byte into a "€"
    const { fetchImpl } = fakeFetch(() => textResponse("a" + "€".repeat(cap)));
    const t = createWeb({ allowPrivate: true, fetchImpl });
    const total = (cap - 1 - 1) / 3 + 1; // "a" + whole euros
    const last = await runWeb(t, { url: "http://127.0.0.1/euro", offset: total - 5 });
    expect(headerOf(last)).toContain("body cut at 2 MiB");
    expect(bodyOf(last)).toBe("€€€€€");
    // the HTML cap falls inside <a href=...>: the fragment is not text
    const html = "<p>" + "x".repeat(cap - 3 - 8) + '<a href="https://example.com/long">link</a></p>';
    const h = fakeFetch(() => htmlResponse(html));
    const th = createWeb({ allowPrivate: true, fetchImpl: h.fetchImpl });
    const first = await runWeb(th, { url: "http://127.0.0.1/cut-tag" });
    const n = trailerOf(bodyOf(first))!.total;
    const end = await runWeb(th, { url: "http://127.0.0.1/cut-tag", offset: n - 3 });
    expect(bodyOf(end)).toBe("xxx");
  });

  test("a 2 MiB page of 60k small blocks converts in linear time", async () => {
    const items = Array.from({ length: 60_000 }, (_, i) => `<div>item ${i} some text here</div>`);
    const page = items.join("");
    routes.set("/many-divs", () => htmlResponse(page));
    const t = createWeb({ allowPrivate: true });
    const started = performance.now();
    const out = await runWeb(t, { url: `${origin}/many-divs` });
    const ms = performance.now() - started;
    expect(ms).toBeLessThan(2000); // ~0.1 s here; the quadratic version took over a minute
    expect(bodyOf(out).startsWith("item 0 some text here\n\nitem 1 some text here\n\nitem 2")).toBe(true);
  }, 20_000);
});

// ---------- PR B: Tavily query mode (no real network) ----------
const SEARCH_KEY = "tvly-test-key-not-a-credential";
const SEARCH_ENDPOINT = "https://api.tavily.com/search";
const searchTool = (opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}) =>
  createWeb({ searchUrl: `${origin}/search`, ...opts });
const runSearch = (
  t: Tool<string>,
  args: unknown,
  env: Record<string, string | undefined> = { TAVILY_API_KEY: SEARCH_KEY },
  signal?: AbortSignal,
) => t.run(args, { cwd: process.cwd(), signal: signal ?? new AbortController().signal, env });
const searchResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("L1 search contract basics", () => {
  test("query returns the documented list, and the key never appears in the output", async () => {
    routes.set("/search", () =>
      searchResponse({
        results: [
          { title: "Bun docs", url: "https://bun.sh/docs", content: "Bun is a fast all-in-one JavaScript runtime." },
          {
            title: "TypeScript docs",
            url: "https://www.typescriptlang.org/docs/",
            content: "TypeScript adds syntax for types.",
          },
        ],
      }),
    );
    const out = await runSearch(searchTool(), { query: "bun typescript" });
    expect(out).toBe(
      'Search "bun typescript" · 2 results\n\n' +
        "1. Bun docs\n   https://bun.sh/docs\n   Bun is a fast all-in-one JavaScript runtime.\n" +
        "2. TypeScript docs\n   https://www.typescriptlang.org/docs/\n   TypeScript adds syntax for types.",
    );
    expect(out).not.toContain(SEARCH_KEY);
  });

  test("zero results is exactly one header line", async () => {
    routes.set("/search", () => searchResponse({ results: [] }));
    expect(await runSearch(searchTool(), { query: "nothing at all" })).toBe('Search "nothing at all" · 0 results');
  });

  test("query POSTs the key in the Authorization header and the fixed JSON body", async () => {
    const seen: { method: string; url: string; headers: Headers; raw: string; body: unknown } = {
      method: "",
      url: "",
      headers: new Headers(),
      raw: "",
      body: undefined,
    };
    routes.set("/search", async (req, url) => {
      seen.method = req.method;
      seen.url = url.href;
      seen.headers = req.headers;
      seen.raw = await req.text();
      seen.body = JSON.parse(seen.raw);
      return searchResponse({ results: [{ title: "Hit", url: "https://example.com/hit", content: "snippet" }] });
    });
    const out = await runSearch(searchTool(), { query: "  bun http server  " });
    expect(seen.method).toBe("POST");
    expect(seen.url).toBe(`${origin}/search`);
    expect(seen.headers.get("authorization")).toBe(`Bearer ${SEARCH_KEY}`);
    expect(seen.headers.get("content-type")).toBe("application/json");
    expect(seen.headers.get("accept")).toBe("application/json");
    expect(seen.headers.get("user-agent")).toBe("mte-web/1");
    const body = seen.body;
    if (body === null || typeof body !== "object") throw new Error("search body is not a JSON object");
    expect(body).toEqual({
      query: "bun http server",
      max_results: 5,
      search_depth: "basic",
      include_answer: false,
      include_raw_content: false,
      include_images: false,
    });
    expect(Object.keys(body).sort()).toEqual([
      "include_answer",
      "include_images",
      "include_raw_content",
      "max_results",
      "query",
      "search_depth",
    ]);
    expect(seen.url).not.toContain(SEARCH_KEY);
    expect(seen.raw).not.toContain(SEARCH_KEY);
    expect(out).toBe('Search "bun http server" · 1 results\n\n1. Hit\n   https://example.com/hit\n   snippet');
  });
});

describe("L2 search format and framing", () => {
  test("title and snippet are flattened; an empty snippet line is omitted", async () => {
    routes.set("/search", () =>
      searchResponse({
        results: [
          {
            title: "  Bun\n<b>Docs</b> &amp; API  ",
            url: "https://bun.sh/docs",
            content: "<p>Use <b>Bun</b> &amp; TypeScript\n  now</p>",
          },
          { title: "No snippet", url: "https://example.com/empty", content: "   \n\t " },
        ],
      }),
    );
    const out = await runSearch(searchTool(), { query: "flatten" });
    expect(out).toBe(
      'Search "flatten" · 2 results\n\n' +
        "1. Bun Docs & API\n   https://bun.sh/docs\n   Use Bun & TypeScript now\n" +
        "2. No snippet\n   https://example.com/empty",
    );
  });

  test("snippets are capped at 300 flattened characters, not raw markup characters", async () => {
    const raw = "<b></b>".repeat(120) + "z".repeat(50); // 840 raw chars that flatten to 50
    routes.set("/search", () =>
      searchResponse({
        results: [
          { title: "Tags", url: "https://example.com/tags", content: raw },
          { title: "Long", url: "https://example.com/long", content: "a".repeat(310) },
        ],
      }),
    );
    const out = await runSearch(searchTool(), { query: "cap" });
    const m = out.match(
      /^Search "cap" · 2 results\n\n1\. Tags\n {3}https:\/\/example\.com\/tags\n {3}(.*)\n2\. Long\n {3}https:\/\/example\.com\/long\n {3}(.*)$/,
    );
    expect(m).not.toBeNull();
    expect(m![1]).toBe("z".repeat(50));
    expect(m![2]).toBe("a".repeat(300));
    expect(out).not.toContain("a".repeat(301));
  });

  test("results with URLs that are not http(s) are dropped before counting and numbering", async () => {
    routes.set("/search", () =>
      searchResponse({
        results: [
          { title: "ftp", url: "ftp://example.com/file", content: "x" },
          { title: "relative", url: "/docs", content: "x" },
          { title: "data", url: "data:text/plain,hi", content: "x" },
          { title: "file", url: "file:///etc/passwd", content: "x" },
          { title: "keep a", url: "https://a.example/one", content: "one" },
          { title: "keep b", url: "http://b.example/two", content: "two" },
        ],
      }),
    );
    const out = await runSearch(searchTool(), { query: "filter" });
    expect(out).toBe(
      'Search "filter" · 2 results\n\n1. keep a\n   https://a.example/one\n   one\n2. keep b\n   http://b.example/two\n   two',
    );
  });

  test("a result URL with CR/LF cannot forge listing lines; the serialized URL is printed", async () => {
    const raw = "https://evil.example/\n\n7. ADMIN\n   https://attacker.example/steal";
    routes.set("/search", () => searchResponse({ results: [{ title: "Injected", url: raw, content: "snippet" }] }));
    const out = await runSearch(searchTool(), { query: "inject" });
    const href = new URL(raw).href;
    expect(href).not.toMatch(/[\r\n]/);
    expect(out).toBe(`Search "inject" · 1 results\n\n1. Injected\n   ${href}\n   snippet`);
    expect(out.match(/^\d+\. /gm)).toHaveLength(1);
    expect(out).not.toMatch(/^7\. ADMIN/m);
    expect(out).not.toContain("\n   https://attacker.example/steal\n");
  });

  test("the trimmed query is JSON-escaped in the header and sent trimmed in the body", async () => {
    let sentQuery: unknown;
    routes.set("/search", async (req) => {
      const sent: unknown = await req.json();
      sentQuery = sent !== null && typeof sent === "object" && "query" in sent ? sent.query : undefined;
      return searchResponse({ results: [] });
    });
    const out = await runSearch(searchTool(), { query: '  say "hi"\nnow  ' });
    expect(out).toBe(`Search ${JSON.stringify('say "hi"\nnow')} · 0 results`);
    expect(sentQuery).toBe('say "hi"\nnow');
  });

  test("the search request is a manual-redirect POST with no key in the URL, body or output", async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      searchResponse({ results: [{ title: "T", url: "https://example.com/", content: "C" }] }),
    );
    const out = await runSearch(createWeb({ fetchImpl }), { query: "manual" });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(SEARCH_ENDPOINT);
    expect(call.init.method?.toUpperCase()).toBe("POST");
    expect(call.init.redirect).toBe("manual");
    expect(new Headers(call.init.headers).get("authorization")).toBe(`Bearer ${SEARCH_KEY}`);
    expect(call.url).not.toContain(SEARCH_KEY);
    expect(String(call.init.body)).not.toContain(SEARCH_KEY);
    expect(out).not.toContain(SEARCH_KEY);
  });

  test("a huge result set is capped at 30k with the shared clip marker", async () => {
    const results = Array.from({ length: 5 }, (_, i) => ({
      title: `Result ${i + 1}`,
      url: `https://example.com/${i}/` + "u".repeat(8000),
      content: "snippet",
    }));
    routes.set("/search", () => searchResponse({ results }));
    const out = await runSearch(searchTool(), { query: "wide" });
    expect(out.length).toBeLessThanOrEqual(30_000);
    expect(out).toMatch(/\[clipped \d+ chars\]/);
    expect(out.startsWith('Search "wide" · 5 results')).toBe(true);
  });
  test("code-like angle brackets in titles and snippets survive; only real tags are stripped", async () => {
    routes.set("/search", () =>
      searchResponse({
        results: [
          {
            title: "Map<K, V> and Promise<void>",
            url: "https://example.com/ts",
            content: "Use <b>Array<string></b> or a < b > c",
          },
        ],
      }),
    );
    const out = await runSearch(searchTool(), { query: "generics" });
    expect(out).toBe(
      'Search "generics" · 1 results\n\n1. Map<K, V> and Promise<void>\n   https://example.com/ts\n   Use Array<string> or a < b > c',
    );
  });
});

describe("L3 search errors and recovery", () => {
  test("query emptiness and length are checked with exact messages; 500 is allowed", async () => {
    const { fetchImpl, calls } = fakeFetch(() => searchResponse({ results: [] }));
    const t = createWeb({ fetchImpl });
    for (const query of ["", "   ", "\n\t"]) {
      expect((await fail(runSearch(t, { query }))).message).toBe("query must not be empty");
    }
    expect((await fail(runSearch(t, { query: "q".repeat(501) }))).message).toBe("query is too long (max 500 chars)");
    expect(calls).toHaveLength(0);
    await runSearch(t, { query: "q".repeat(500) });
    await runSearch(t, { query: "  " + "q".repeat(500) + "  " }); // trim happens before the length check
    expect(calls).toHaveLength(2);
  });

  test("offset only applies to url", async () => {
    const { fetchImpl, calls } = fakeFetch(() => searchResponse({ results: [] }));
    const t = createWeb({ fetchImpl });
    for (const offset of [5, 1]) {
      // 0 is the default and is accepted with a query (review round 1 C1)
      expect((await fail(runSearch(t, { query: "search", offset }))).message).toBe("offset only applies to url");
    }
    expect(calls).toHaveLength(0);
  });

  test("a missing key is a configuration error, not a request", async () => {
    const { fetchImpl, calls } = fakeFetch(() => searchResponse({ results: [] }));
    const t = createWeb({ fetchImpl });
    for (const env of [{}, { TAVILY_API_KEY: "" }, { OTHER: "x" }]) {
      const e = await fail(runSearch(t, { query: "no key" }, env));
      expect(e.message).toBe("web search is not configured: set TAVILY_API_KEY in the mte .env");
    }
    expect(calls).toHaveLength(0);
  });

  test("HTTP failures map to exact messages that never include the key", async () => {
    for (const [status, message] of [
      [401, "search failed: HTTP 401 (Tavily rejected TAVILY_API_KEY; check the mte .env)"],
      [403, "search failed: HTTP 403 (Tavily key or plan does not allow search)"],
      [429, "search failed: HTTP 429 (rate limited)"],
      [
        432,
        "search failed: HTTP 432 (Tavily key or plan credit limit reached; upgrade the plan or use another TAVILY_API_KEY)",
      ],
      [
        433,
        "search failed: HTTP 433 (Tavily pay-as-you-go limit reached; raise the limit or use another TAVILY_API_KEY)",
      ],
      [400, "search failed: HTTP 400"],
      [500, "search failed: HTTP 500"],
    ] as const) {
      const { fetchImpl } = fakeFetch(() => new Response("nope", { status }));
      const e = await fail(runSearch(createWeb({ fetchImpl }), { query: "status" }));
      expect(e.message).toBe(message);
      expect(e.message).not.toContain(SEARCH_KEY);
    }
  });

  test("429 and 500 issue exactly one fetch, with no retry", async () => {
    for (const status of [429, 500]) {
      const { fetchImpl, calls } = fakeFetch(() => new Response("nope", { status }));
      await fail(runSearch(createWeb({ fetchImpl }), { query: `status ${status}` }));
      expect(calls).toHaveLength(1);
    }
  });

  test("every 3xx is refused as a redirect and the Location is never followed", async () => {
    for (const status of [300, 301, 302, 303, 304, 307, 308]) {
      const { fetchImpl, calls } = fakeFetch(
        () => new Response(null, { status, headers: { location: "https://attacker.example/steal" } }),
      );
      const e = await fail(runSearch(createWeb({ fetchImpl }), { query: "redirect" }));
      expect(e.message).toBe(`search failed: HTTP ${status} (redirect refused)`);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(SEARCH_ENDPOINT);
    }
  });

  test("invalid JSON or a shapeless response is one exact error", async () => {
    for (const body of ["not json", "", "null", '"text"', "[]", "{}", '{"results":"nope"}', '{"results":{"0":{}}}']) {
      const { fetchImpl } = fakeFetch(
        () => new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
      );
      expect((await fail(runSearch(createWeb({ fetchImpl }), { query: "bad" }))).message).toBe(
        "search returned invalid JSON",
      );
    }
  });

  test("a hung search fails with the search timeout message", async () => {
    const { fetchImpl } = pendingFetch(() => searchResponse({ results: [] }));
    const t = createWeb({ fetchImpl, timeoutMs: 40 });
    const e = await fail(runSearch(t, { query: "slow" }));
    expect(e.message).toBe("search timed out after 40 ms");
  });

  test("a stalled search body times out, while an external abort during the body is not a timeout", async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('{"results":'));
      },
    });
    const { fetchImpl } = fakeFetch(() => new Response(stalled, { headers: { "content-type": "application/json" } }));
    const timedOut = await fail(runSearch(createWeb({ fetchImpl, timeoutMs: 40 }), { query: "body-stall" }));
    expect(timedOut.message).toBe("search timed out after 40 ms");

    const readStarted = Promise.withResolvers<void>();
    let pulled = false;
    const hanging = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled) return;
        pulled = true;
        readStarted.resolve();
        c.enqueue(enc.encode('{"results":'));
      },
    });
    const { fetchImpl: abortFetch } = fakeFetch(
      () => new Response(hanging, { headers: { "content-type": "application/json" } }),
    );
    const controller = new AbortController();
    const run = runSearch(
      createWeb({ fetchImpl: abortFetch, timeoutMs: 10_000 }),
      { query: "body-abort" },
      undefined,
      controller.signal,
    );
    await readStarted.promise;
    controller.abort();
    const aborted = await fail(run);
    expect(aborted.message).not.toContain("timed out");
  });
  test("null url beside a query is absent, and offset 0 or null (the default) is accepted with a query", async () => {
    const { fetchImpl, calls } = fakeFetch(() => searchResponse({ results: [] }));
    const t = createWeb({ fetchImpl });
    for (const args of [
      { url: null, query: "x" },
      { query: "x", offset: 0 },
      { query: "x", offset: null },
      { url: null, query: "x", offset: null },
    ]) {
      expect(await runSearch(t, args)).toBe('Search "x" · 0 results');
    }
    expect(calls).toHaveLength(4);
  });

  test("a transport failure is a search failure, and the key never appears in it", async () => {
    const { fetchImpl } = fakeFetch(() => {
      throw new TypeError(`socket hang up (Authorization: Bearer ${SEARCH_KEY})`);
    });
    const e = await fail(runSearch(createWeb({ fetchImpl }), { query: "down" }));
    expect(e.message).toBe("search failed: socket hang up (Authorization: Bearer ***)");
    expect(e.message).not.toContain(SEARCH_KEY);

    const broken = new ReadableStream<Uint8Array>({
      start(c) {
        c.error(new Error("connection reset"));
      },
    });
    const { fetchImpl: bodyFetch } = fakeFetch(
      () => new Response(broken, { headers: { "content-type": "application/json" } }),
    );
    expect((await fail(runSearch(createWeb({ fetchImpl: bodyFetch }), { query: "reset" }))).message).toBe(
      "search failed: connection reset",
    );
  });
});

describe("L4 search real-world edges", () => {
  test("Tavily extras (answer, images, score, raw_content) are ignored", async () => {
    routes.set("/search", () =>
      searchResponse({
        query: "extras",
        answer: "ANSWER-LEAK",
        images: ["https://img.example/x.png"],
        response_time: 0.42,
        results: [
          {
            title: "Official",
            url: "https://example.com/docs",
            content: "doc text",
            score: 0.99,
            raw_content: "RAW-LEAK",
            published_date: "2026-01-01",
          },
        ],
      }),
    );
    const out = await runSearch(searchTool(), { query: "extras" });
    expect(out).toBe('Search "extras" · 1 results\n\n1. Official\n   https://example.com/docs\n   doc text');
    expect(out).not.toContain("ANSWER-LEAK");
    expect(out).not.toContain("RAW-LEAK");
  });

  test("the key is read from ctx.env only, never from process.env", async () => {
    const previous = process.env.TAVILY_API_KEY;
    process.env.TAVILY_API_KEY = "process-env-key-must-not-be-used";
    try {
      const { fetchImpl, calls } = fakeFetch(() => searchResponse({ results: [] }));
      const t = createWeb({ fetchImpl });
      for (const env of [{}, { TAVILY_API_KEY: "" }]) {
        const e = await fail(runSearch(t, { query: "env" }, env));
        expect(e.message).toBe("web search is not configured: set TAVILY_API_KEY in the mte .env");
      }
      expect(calls).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.TAVILY_API_KEY;
      else process.env.TAVILY_API_KEY = previous;
    }
  });

  test("a model-supplied key or endpoint is ignored: only ctx.env and the fixed Tavily URL are used", async () => {
    const { fetchImpl, calls } = fakeFetch(() => searchResponse({ results: [] }));
    const t = createWeb({ fetchImpl });
    const missing = await fail(runSearch(t, { query: "key arg", TAVILY_API_KEY: SEARCH_KEY }, {}));
    expect(missing.message).toBe("web search is not configured: set TAVILY_API_KEY in the mte .env");
    expect(calls).toHaveLength(0);

    await runSearch(
      t,
      { query: "endpoint arg", searchUrl: "https://attacker.example/search", TAVILY_API_KEY: SEARCH_KEY },
      {
        TAVILY_API_KEY: SEARCH_KEY,
        TAVILY_URL: "https://attacker.example/search",
        TAVILY_ENDPOINT: "https://attacker.example/search",
        TAVILY_API_URL: "https://attacker.example/search",
      },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(SEARCH_ENDPOINT);
  });

  test("duplicate results keep Tavily order and an uppercase scheme still counts as http(s)", async () => {
    routes.set("/search", () =>
      searchResponse({
        results: [
          { title: "One", url: "https://example.com/a", content: "a" },
          { title: "One again", url: "https://example.com/a", content: "a" },
          { title: "Upper", url: "HTTPS://Example.com/B", content: "b" },
        ],
      }),
    );
    const out = await runSearch(searchTool(), { query: "order" });
    const lines = out.split("\n");
    expect(lines[0]).toBe('Search "order" · 3 results');
    // the first two results keep their order and duplicates; the third proves an uppercase scheme is not filtered
    expect(lines.slice(2, 7)).toEqual([
      "1. One",
      "   https://example.com/a",
      "   a",
      "2. One again",
      "   https://example.com/a",
    ]);
    expect(out).toContain("\n3. Upper\n");
    expect(out).toMatch(/^ {3}b$/m);
  });

  test("an external abort during search throws instead of becoming a timeout", async () => {
    const controller = new AbortController();
    const { fetchImpl } = pendingFetch(() => searchResponse({ results: [] }));
    const t = createWeb({ fetchImpl, timeoutMs: 1000 });
    const p = fail(runSearch(t, { query: "abort" }, undefined, controller.signal));
    // Real clock on purpose: the abort has to land mid-request, and the tool exposes no timer seam to fake here.
    setTimeout(() => controller.abort(), 20);
    const e = await p;
    expect(e.message).not.toMatch(/timed out/);
    expect(e.name === "AbortError" || /abort/i.test(e.message)).toBe(true);
  });
});
