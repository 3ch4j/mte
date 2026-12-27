import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatNdjsonEvent } from "../src/print.ts";

const marker = "[REDACTED]";
const entry = join(import.meta.dir, "..", "src", "index.ts");

async function runPrint(opts: {
  key: string; chunks?: string[]; reasoning?: string[]; headers?: Record<string, string>;
  urlQuery?: string; json?: boolean;
}) {
  const cwd = mkdtempSync(join(tmpdir(), "mte-print-redaction-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "local" }] });
    const pieces = [
      ...(opts.reasoning ?? []).map((reasoning_content) => ({ reasoning_content })),
      ...(opts.chunks ?? []).map((content) => ({ content })),
    ];
    const sse = pieces.map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  } });
  try {
    const config = join(cwd, "settings.env");
    writeFileSync(config, [
      `OPENAI_BASE_URL=http://127.0.0.1:${server.port}/v1${opts.urlQuery ?? ""}`,
      `OPENAI_API_KEY=${opts.key}`, "MODEL=local", "SHOW_REASONING=on",
      `EXTRA_HEADERS=${JSON.stringify(opts.headers ?? {})}`,
    ].join("\n"), { mode: 0o600 });
    const proc = Bun.spawn([process.execPath, "--no-env-file", entry, "--config", config, "-p",
      "--no-session", ...(opts.json ? ["--json"] : []), "prompt"], {
      cwd, env: { ...process.env, HOME: cwd, USERPROFILE: cwd, NO_COLOR: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    return stdout;
  } finally {
    server.stop(true);
    rmSync(cwd, { recursive: true, force: true });
  }
}

function events(stdout: string) {
  return stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
}

describe("L1 print redaction basics", () => {
  test("keeps text and masks only standalone short tokens in a complete record", () => {
    const raw = "left pin spinning pin2 (pin)";
    const out = formatNdjsonEvent({ type: "error", message: raw }, ["pin"]);
    expect(JSON.parse(out)).toEqual({ type: "error", message: `left ${marker} spinning pin2 (${marker})` });
  });
});

describe("L2 print redaction framing", () => {
  test("plain and NDJSON produce the same answer for split short tokens and leave words intact", async () => {
    const opts = { key: "pin", chunks: ["spin", "ning ", "p", "in2 then: ", "p", "in", "!"] };
    const expected = `spinning pin2 then: ${marker}!`;
    expect(await runPrint(opts)).toBe(`${expected}\n`);
    const result = events(await runPrint({ ...opts, json: true }));
    expect(result.filter(({ type }) => type === "text").map(({ delta }) => delta).join("")).toBe(expected);
    expect(result.at(-1)).toMatchObject({ type: "result", ok: true, text: expected, exitCode: 0 });
  });
});

describe("L3 print redaction errors", () => {
  test("complete error records mask URI and JSON escaped credentials", () => {
    const key = 'synthetic/key"demo';
    const message = `router detail: ${encodeURIComponent(key)} / ${JSON.stringify(key).slice(1, -1)}`;
    const out = formatNdjsonEvent({ type: "error", message }, [key]);
    expect(JSON.parse(out)).toEqual({ type: "error", message: `router detail: ${marker} / ${marker}` });
  });
});

describe("L4 print redaction credential sources", () => {
  test("masks split URL and extra header credential parts in text and shown reasoning", async () => {
    const urlSecret = "example/credential+tail";
    const header = 'header"token/secret';
    const urlEncoded = encodeURIComponent(urlSecret);
    const jsonEscaped = JSON.stringify(header).slice(1, -1);
    const out = events(await runPrint({
      key: "stub", json: true, headers: { "X-Custom": `Bearer ${header}` }, urlQuery: `?api_key=${urlEncoded}`,
      chunks: ["text: ", urlEncoded.slice(0, 9), urlEncoded.slice(9), " end"],
      reasoning: ["reason: ", jsonEscaped.slice(0, 8), jsonEscaped.slice(8), " end"],
    }));
    expect(out.filter(({ type }) => type === "text").map(({ delta }) => delta).join("")).toBe(`text: ${marker} end`);
    expect(out.filter(({ type }) => type === "reasoning").map(({ delta }) => delta).join("")).toBe(`reason: ${marker} end`);
    expect(out.at(-1)?.text).toBe(`text: ${marker} end`);
  });
});
