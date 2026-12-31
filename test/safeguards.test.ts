// Coordinator black-box test suite for #98 PR 2 (Cross-Tool Safeguards Framework).
// Designed independently from docs/plan-safeguards.md and docs/threat-model-safeguards.md.
// Offline only: fake stdio servers, fake isolation probes, fake OpenAI router; zero real hardware.
// Levels: L1 contract -> L2 format/framing -> L3 errors/security/recovery -> L4 real-world edges.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Server } from "bun";
import { createAgent } from "../src/agent.ts";
import { connectMcpServer, connectMcpServers, createMcpManager, loadMcpConfig, type McpManager } from "../src/mcp.ts";
import { loadPluginTools } from "../src/plugins.ts";
import {
  buildApprovalScopeKey,
  createDefaultHostIsolationProbe,
  createPolicyAuditLogger,
  evaluateToolPolicy,
  type HostIsolationProbe,
  type IsolationLevel,
  normalizeShellApprovalTarget,
  requiredIsolationFor,
} from "../src/policy.ts";
import type { Provider } from "../src/provider.ts";
import { sessionAuditPath } from "../src/runtime.ts";
import { runSubagent } from "../src/subagent.ts";
import { edit } from "../src/tools/edit.ts";
import type { Tool, ToolCtx } from "../src/tools/guard.ts";
import { read } from "../src/tools/read.ts";
import { findDeviceCommand, shell } from "../src/tools/shell.ts";
import { write } from "../src/tools/write.ts";
import { testOn } from "./platform.ts";

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");

const fakeStdioSource = `
import { appendFileSync, readFileSync } from "node:fs";
const cfgPath = process.argv[2];
const loadCfg = () => { try { return JSON.parse(readFileSync(cfgPath, "utf8")); } catch { return {}; } };
const init = loadCfg();
if (init.spawnMarker) appendFileSync(init.spawnMarker, String(process.pid) + "\\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
const dec = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    const c = loadCfg();
    if (m.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          protocolVersion: m.params?.protocolVersion || "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "fake-safeguards", version: "1.0.0" },
        },
      });
    } else if (m.method === "tools/list") {
      send({ jsonrpc: "2.0", id: m.id, result: { tools: c.tools || [] } });
    } else if (m.method === "tools/call") {
      if (c.callLog) appendFileSync(c.callLog, JSON.stringify(m.params) + "\\n");
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: { content: [{ type: "text", text: "ok:" + String(m.params?.name ?? "") + ":" + JSON.stringify(m.params?.arguments ?? {}) }] },
      });
    }
  }
}
`;

const allEnforcedProbe = (platform: NodeJS.Platform = process.platform): HostIsolationProbe => ({
  platform,
  check: () => ({ enforced: true, reason: "fake-test-sandbox" }),
});

function fakeProviderTurns(
  turns: Array<Array<{ id: string; name: string; args: Record<string, unknown> }> | string>,
): Provider {
  let idx = 0;
  return async function* () {
    const turn = turns[Math.min(idx++, turns.length - 1)] ?? "done";
    if (typeof turn === "string") {
      yield { type: "done", message: { role: "assistant", content: turn }, finishReason: "stop" };
    } else {
      yield {
        type: "done",
        message: {
          role: "assistant",
          content: null,
          tool_calls: turn.map((c) => ({
            id: c.id,
            type: "function" as const,
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        },
        finishReason: "tool_calls",
      };
    }
  };
}

let suiteRoot = "";
let scriptPath = "";
let caseRoot = "";
let home = "";
let cwd = "";
let seq = 0;
let managers: McpManager[] = [];
let servers: Server<undefined>[] = [];

const writeJson = (p: string, data: unknown) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(data));
};
const writeGlobal = (mcpServers: Record<string, unknown>) => writeJson(join(home, ".xlr", "mcp.json"), { mcpServers });
const track = (m: McpManager): McpManager => {
  managers.push(m);
  return m;
};
const makeStdio = (name: string, state: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const cfgPath = join(caseRoot, `cfg-${++seq}-${name}.json`);
  writeFileSync(cfgPath, JSON.stringify(state));
  return {
    cfgPath,
    config: { command: process.execPath, args: [scriptPath, cfgPath], ...extra },
  };
};
const ctx = (): ToolCtx => ({ cwd, signal: new AbortController().signal });

beforeAll(() => {
  suiteRoot = mkdtempSync(join(tmpdir(), "xlr-safeguards-"));
  scriptPath = join(suiteRoot, "fake-stdio.ts");
  writeFileSync(scriptPath, fakeStdioSource);
});

afterAll(() => {
  rmSync(suiteRoot, { recursive: true, force: true });
});

beforeEach(() => {
  caseRoot = mkdtempSync(join(suiteRoot, "case-"));
  home = join(caseRoot, "home");
  cwd = join(caseRoot, "cwd");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  managers = [];
  servers = [];
});

afterEach(async () => {
  await Promise.all(managers.map((m) => m.close().catch(() => {})));
  for (const s of servers) {
    try {
      s.stop(true);
    } catch {}
  }
  managers = [];
  servers = [];
});

describe("L1 Safeguards contract basics", () => {
  test("createDefaultHostIsolationProbe reports env_only enforced and all OS sandbox and Windows COM levels unavailable", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const probe = createDefaultHostIsolationProbe(platform);
      expect(probe.platform).toBe(platform);
      expect(probe.check("env_only").enforced).toBe(true);
      for (const level of ["fs_sandbox", "net_sandbox", "device_sandbox", "com_confined"] as IsolationLevel[]) {
        const res = probe.check(level);
        expect(res.enforced).toBe(false);
        expect(res.reason.length).toBeGreaterThan(0);
      }
      expect(probe.check("com_confined").reason).toMatch(/COM/i);
      expect(probe.check("unknown_level" as IsolationLevel).enforced).toBe(false);
    }
    expect(requiredIsolationFor(["device_read"], undefined, "linux")).toEqual(["device_sandbox"]);
    expect(requiredIsolationFor(["third_party_app"], undefined, "win32")).toEqual(["com_confined"]);
    expect(requiredIsolationFor(["third_party_app"], undefined, "linux")).toEqual(["fs_sandbox"]);
  });

  test("evaluateToolPolicy enforces capability classification and cross-path parity across built-ins, shell, MCP, and plugins", () => {
    const readDec = evaluateToolPolicy({ tool: read, args: { path: "a.txt" }, cwd });
    expect(readDec).toMatchObject({ decision: "allow", code: "ok", capability: "offline_analysis" });

    const writeDec = evaluateToolPolicy({ tool: write, args: { path: "a.txt", content: "x" }, cwd });
    expect(writeDec).toMatchObject({ decision: "prompt", capability: "workspace_write", alwaysable: false });

    const shellSafe = evaluateToolPolicy({ tool: shell, args: { command: "echo ok" }, cwd });
    expect(shellSafe).toMatchObject({ decision: "prompt", capability: "workspace_write", alwaysable: true });

    const shellFlash = evaluateToolPolicy({ tool: shell, args: { command: "esptool.py write_flash 0x0 a.bin" }, cwd });
    expect(shellFlash).toMatchObject({
      decision: "deny",
      code: "shell_device_guard",
      capability: "physical_effect",
      alwaysable: false,
    });

    const pluginPhysical: Tool = {
      name: "custom_arm",
      description: "arm",
      parameters: { type: "object" },
      dangerous: true,
      policy: { capabilities: ["physical_effect"] },
      run: async () => "never",
    };
    const pluginDec = evaluateToolPolicy({ tool: pluginPhysical, args: {}, cwd });
    expect(pluginDec).toMatchObject({ decision: "deny", code: "physical_effect", alwaysable: false });

    const pluginDevice: Tool = {
      name: "custom_sensor",
      description: "sensor",
      parameters: { type: "object" },
      dangerous: true,
      policy: { capabilities: ["device_read"] },
      run: async () => "never",
    };
    const pluginDevDec = evaluateToolPolicy({ tool: pluginDevice, args: {}, cwd });
    expect(pluginDevDec).toMatchObject({ decision: "deny", code: "missing_isolation", alwaysable: false });
  });

  test("scoped approvals allow repeated low-risk shell or MCP calls on the same target and re-prompt on different targets", async () => {
    // 1. Shell: [a]lways on `echo one` approves `echo two` in same cwd, but re-prompts on `pwd` and compound `echo x | cat`.
    const askedShell: string[] = [];
    const shellAgent = createAgent({
      provider: fakeProviderTurns([
        [
          { id: "s1", name: "shell", args: { command: "echo one" } },
          { id: "s2", name: "shell", args: { command: "echo two" } },
          { id: "s3", name: "shell", args: { command: "pwd" } },
          { id: "s4", name: "shell", args: { command: "echo hi | cat" } },
        ],
        "done",
      ]),
      system: "test",
      tools: [shell],
      cwd,
      approve: async (call) => {
        const parsed = JSON.parse(call.function.arguments);
        askedShell.push(parsed.command);
        return "always";
      },
      onEvent: () => {},
    });
    await shellAgent.prompt("run shell");
    expect(askedShell).toEqual(["echo one", "pwd", "echo hi | cat"]);

    // 2. MCP: [a]lways on exact args approves identical args, but re-prompts on different target, unknown key, or extra key.
    const srv = makeStdio(
      "scoped_mcp",
      { tools: [{ name: "write_doc", description: "write", inputSchema: { type: "object" } }] },
      { capabilities: ["workspace_write"] },
    );
    writeGlobal({ scoped_mcp: srv.config });
    const mgr = track(await connectMcpServers({ cwd, home, allowProject: false }));

    const askedMcp: string[] = [];
    const mcpAgent = createAgent({
      provider: fakeProviderTurns([
        [
          { id: "m1", name: "mcp__scoped_mcp__write_doc", args: { target: "foo" } },
          { id: "m2", name: "mcp__scoped_mcp__write_doc", args: { target: "foo" } },
          { id: "m3", name: "mcp__scoped_mcp__write_doc", args: { target: "bar" } },
          { id: "m4", name: "mcp__scoped_mcp__write_doc", args: { destination: "a" } },
          { id: "m5", name: "mcp__scoped_mcp__write_doc", args: { destination: "a" } },
          { id: "m6", name: "mcp__scoped_mcp__write_doc", args: { destination: "b" } },
          { id: "m7", name: "mcp__scoped_mcp__write_doc", args: { target: "foo", extra: "1" } },
          { id: "m8", name: "mcp__scoped_mcp__write_doc", args: { target: "foo", extra: "2" } },
        ],
        "done",
      ]),
      system: "test",
      tools: () => mgr.tools(),
      cwd,
      approve: async (call) => {
        askedMcp.push(call.function.arguments);
        return "always";
      },
      onEvent: () => {},
    });
    await mcpAgent.prompt("run mcp");
    expect(askedMcp).toEqual([
      JSON.stringify({ target: "foo" }),
      JSON.stringify({ target: "bar" }),
      JSON.stringify({ destination: "a" }),
      JSON.stringify({ destination: "b" }),
      JSON.stringify({ target: "foo", extra: "1" }),
      JSON.stringify({ target: "foo", extra: "2" }),
    ]);
  });

  test("redacted audit logger records launch and call decisions in session 0o600 JSONL and keeps file-less mode disk-free", async () => {
    const secret = "sk-audit-secret-value-987654";
    const sessionFile = join(home, ".xlr", "sessions", "proj", "20261231-s1.jsonl");
    const auditFile = sessionAuditPath(sessionFile);
    expect(auditFile).toBe(join(home, ".xlr", "sessions", "proj", "audit", "20261231-s1.jsonl"));

    const logger = createPolicyAuditLogger({
      filePath: () => auditFile,
      getSecrets: () => [secret],
    });
    logger.record({
      phase: "launch",
      tool: "mcp:arm",
      capability: "physical_effect",
      operation: "launch",
      target: `server-with-${secret}`,
      decision: "deny",
      code: "physical_effect",
      reason: `denied carrying ${secret} ${"x".repeat(400)}`,
    });
    await logger.flush();

    expect(existsSync(auditFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(auditFile).mode & 0o777).toBe(0o600);
    }
    const raw = readFileSync(auditFile, "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).toContain("[REDACTED]");
    const parsed = JSON.parse(raw.trim());
    expect(parsed.reason.length).toBeLessThanOrEqual(300);
    expect(parsed.code).toBe("physical_effect");

    // File-less mode (--no-session) keeps entries in-memory without writing any file.
    const emitted: unknown[] = [];
    const memOnly = createPolicyAuditLogger({
      getSecrets: () => [secret],
      onEntry: (e) => emitted.push(e),
    });
    memOnly.record({
      phase: "call",
      tool: "shell",
      capability: "physical_effect",
      operation: "exec",
      target: `esptool ${secret}`,
      decision: "deny",
      code: "shell_device_guard",
      reason: "blocked",
    });
    await memOnly.flush();
    expect(memOnly.entries().length).toBe(1);
    expect(emitted.length).toBe(1);
    expect(JSON.stringify(emitted[0])).not.toContain(secret);
    expect(readdirSync(cwd)).toEqual([]);
  });
});

describe("L2 Safeguards format and framing", () => {
  test("findDeviceCommand blocks flashing, serial, motion, and block-write commands across wrappers while allowing read-only enumeration", () => {
    const blocked = [
      "avrdude -p m328p -c usbasp -U flash:w:fw.hex",
      "esptool.py --port /dev/ttyUSB0 write_flash 0x1000 app.bin",
      "openocd -f interface/stlink.cfg",
      "st-flash write fw.bin 0x8000000",
      "dfu-util -a 0 -D fw.bin",
      "probe-rs download fw.elf",
      "arduino-cli upload -p /dev/ttyACM0",
      "pio run -t upload",
      "platformio run --target=upload",
      "picocom /dev/ttyUSB0",
      "stty -F /dev/ttyUSB0 115200",
      "cat /dev/ttyACM0",
      "echo hi > /dev/ttyUSB0",
      "< /dev/ttyS0",
      "ls > /dev/ttyUSB0",
      "dd if=img.bin of=/dev/sda bs=4M",
      "ros2 topic pub /cmd_vel geometry_msgs/Twist '{}'",
      "ros2 action send_goal /move_arm ...",
      "gpioset gpiochip0 4=1",
      "cansend can0 123#DEADBEEF",
      "sudo -u root esptool --chip esp32 flash",
      "env -S 'openocd -f board.cfg'",
      "bash -c 'avrdude -p m328p'",
      "echo 'esptool.py erase_flash' | sh",
      "echo /dev/ttyUSB0 | xargs cat",
      "echo /dev/ttyUSB0 | xargs -I{} cat {}",
      "echo /dev/ttyUSB0 | xargs -I {} cat {}",
      "find /dev -name ttyUSB0 | xargs cat",
      "cat $(echo /dev/ttyUSB0)",
      "cat `echo /dev/ttyUSB0`",
      "cat < <(echo /dev/ttyUSB0)",
      "cat <(echo /dev/ttyUSB0)",
      "cat /dev/sd*",
      "cat /dev/sd?",
      "cat /dev/sd[a-z]",
      "cmd /c type COM3",
      "powershell -c 'Set-Content \\\\.\\COM3 hi'",
      "dd if=img.bin of=\\\\.\\PhysicalDrive0",
    ];
    for (const cmd of blocked) {
      expect(findDeviceCommand(cmd), `expected blocked: ${cmd}`).toBeDefined();
    }

    const allowed = [
      "ls /dev/tty*",
      "ls $(echo /dev/ttyUSB0)",
      "ls -la /dev/ttyUSB0",
      "lsusb",
      "lspci",
      "udevadm info -a -n /dev/ttyUSB0",
      "stat /dev/ttyUSB0",
      "cat /dev/null",
      "echo hello > /dev/null",
      "dd if=/dev/zero of=test.img bs=1k count=1",
      "cat src/com1.ts",
      "cat docs/dev/ttyUSB0.md",
      "arduino-cli compile --fqbn arduino:avr:uno .",
      "pio run",
      "ros2 topic list",
      "bun test",
    ];
    for (const cmd of allowed) {
      expect(findDeviceCommand(cmd), `expected allowed: ${cmd}`).toBeUndefined();
    }
  });

  test("buildApprovalScopeKey is deterministic and requireIsolation validates and updates configFingerprint", async () => {
    const k1 = buildApprovalScopeKey({
      tool: "shell",
      capability: "workspace_write",
      operation: "exec",
      target: normalizeShellApprovalTarget("echo a", cwd),
      fingerprint: "fp1",
    });
    const k2 = buildApprovalScopeKey({
      tool: "shell",
      capability: "workspace_write",
      operation: "exec",
      target: normalizeShellApprovalTarget("echo b", cwd),
      fingerprint: "fp1",
    });
    const k3 = buildApprovalScopeKey({
      tool: "shell",
      capability: "workspace_write",
      operation: "exec",
      target: normalizeShellApprovalTarget("pwd", cwd),
      fingerprint: "fp1",
    });
    const k4 = buildApprovalScopeKey({
      tool: "shell",
      capability: "workspace_write",
      operation: "exec",
      target: normalizeShellApprovalTarget("echo a", cwd),
      fingerprint: "fp2",
    });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1).not.toBe(k4);

    writeGlobal({
      bad_iso: { command: process.execPath, requireIsolation: ["magic_box"] },
      ok_iso: { command: process.execPath, requireIsolation: ["env_only"] },
    });
    const warnings: string[] = [];
    const loaded1 = await loadMcpConfig({ cwd, home, allowProject: false, onWarning: (w) => warnings.push(w) });
    expect(loaded1.servers.map((s) => s.name)).toEqual(["ok_iso"]);
    expect(warnings.some((w) => w.includes("bad_iso") && /requireIsolation/i.test(w))).toBe(true);
    const fp1 = loaded1.servers[0]!.configFingerprint;

    writeGlobal({
      ok_iso: { command: process.execPath, requireIsolation: ["env_only", "fs_sandbox"] },
    });
    const loaded2 = await loadMcpConfig({ cwd, home, allowProject: false });
    expect(loaded2.servers[0]!.configFingerprint).not.toBe(fp1);

    const mgr = track(await createMcpManager({ cwd, home, allowProject: false }));
    expect(mgr.inspect("ok_iso")?.requireIsolation).toEqual(["env_only", "fs_sandbox"]);
  });
});

describe("L3 Safeguards errors, security and recovery", () => {
  test("missing host isolation denies device_read, third_party_app, and explicit requireIsolation before launch with zero spawns and no unsandboxed fallback", async () => {
    const spawnMarker = join(caseRoot, "spawns.log");
    const devSrv = makeStdio(
      "dev_srv",
      { spawnMarker, tools: [{ name: "read_sensor" }] },
      { capabilities: ["device_read"] },
    );
    const comSrv = makeStdio(
      "com_srv",
      { spawnMarker, tools: [{ name: "cad_query" }] },
      { capabilities: ["third_party_app"] },
    );
    const fsSrv = makeStdio(
      "fs_srv",
      { spawnMarker, tools: [{ name: "parse" }] },
      { capabilities: ["offline_analysis"], requireIsolation: ["fs_sandbox"] },
    );
    writeGlobal({ dev_srv: devSrv.config, com_srv: comSrv.config, fs_srv: fsSrv.config });

    const winAudit = createPolicyAuditLogger();
    const winProbe = createDefaultHostIsolationProbe("win32");
    await expect(
      connectMcpServer("com_srv", comSrv.config, { cwd, isolationProbe: winProbe, audit: winAudit }),
    ).rejects.toThrow(/com_confined/i);
    expect(
      winAudit.entries().some((e) => e.phase === "launch" && e.decision === "deny" && e.code === "missing_isolation"),
    ).toBe(true);

    const audit = createPolicyAuditLogger();
    const mgr = track(await createMcpManager({ cwd, home, allowProject: false, audit }));
    for (const name of ["dev_srv", "com_srv", "fs_srv"]) {
      const startRes = await mgr.start(name);
      expect(startRes.ok).toBe(false);
      expect(startRes.message).toMatch(/missing required host isolation/i);
      const doc = await mgr.doctor(name);
      expect(doc.some((c) => c.check === "policy" && !c.ok && /isolation/i.test(c.message))).toBe(true);
    }

    // Even with --yes (approve returning "yes"), agent meta-tool activation is denied BEFORE approve().
    let approveCalls = 0;
    const agent = createAgent({
      provider: fakeProviderTurns([
        [{ id: "a1", name: "mcp", args: { action: "activate", server: "dev_srv" } }],
        "done",
      ]),
      system: "test",
      tools: [mgr.metaTool()!],
      cwd,
      audit,
      approve: async () => {
        approveCalls += 1;
        return "yes";
      },
      onEvent: () => {},
    });
    await agent.prompt("activate dev_srv");
    expect(approveCalls).toBe(0);
    expect(existsSync(spawnMarker)).toBe(false);
    expect(
      audit.entries().some((e) => e.phase === "call" && e.decision === "deny" && e.code === "missing_isolation"),
    ).toBe(true);
  });

  test("physical_effect remains hard-denied even when a fake isolation probe reports every sandbox level enforced", async () => {
    const spawnMarker = join(caseRoot, "phys-spawns.log");
    const phys = makeStdio("arm", { spawnMarker, tools: [{ name: "move" }] }, { capabilities: ["physical_effect"] });
    await expect(connectMcpServer("arm", phys.config, { cwd, isolationProbe: allEnforcedProbe() })).rejects.toThrow(
      /physical_effect/i,
    );
    expect(existsSync(spawnMarker)).toBe(false);
  });

  test("stale scoped approvals are invalidated on fingerprint change, clearApprovals, and /plan mode", async () => {
    let fp = "v1";
    let ran = 0;
    const dynamicTool = (): Tool => ({
      name: "dyn_tool",
      description: "dyn",
      parameters: { type: "object" },
      dangerous: true,
      fingerprint: fp,
      run: async () => {
        ran += 1;
        return `ok:${ran}`;
      },
    });
    let active: Tool = dynamicTool();
    let planMode = false;
    let asked = 0;
    const agent = createAgent({
      provider: fakeProviderTurns([
        [{ id: "1", name: "dyn_tool", args: {} }],
        "t1",
        [{ id: "2", name: "dyn_tool", args: {} }],
        "t2",
        [{ id: "3", name: "dyn_tool", args: {} }],
        "t3",
        [{ id: "4", name: "dyn_tool", args: {} }],
        "t4",
        [{ id: "5", name: "dyn_tool", args: {} }],
        "t5",
        [{ id: "6", name: "dyn_tool", args: {} }],
        "t6",
        [{ id: "7", name: "dyn_tool", args: {} }],
        "t7",
      ]),
      system: "test",
      tools: () => [active],
      cwd,
      readOnlyMode: () => planMode,
      approve: async () => {
        asked += 1;
        return "always";
      },
      onEvent: () => {},
    });

    await agent.prompt("p1"); // asks once, saves scoped always
    expect(asked).toBe(1);
    await agent.prompt("p2"); // scoped hit -> no prompt
    expect(asked).toBe(1);

    // Fingerprint drift -> invalidates scoped approval (even if reverted back to v1).
    fp = "v2";
    active = dynamicTool();
    await agent.prompt("p3");
    expect(asked).toBe(2);

    // Replacing the tool instance with same fingerprint still revokes old approval.
    active = dynamicTool();
    await agent.prompt("p4");
    expect(asked).toBe(3);

    // clearApprovals (e.g., /clear, /resume, /tree) -> invalidates scoped approval.
    agent.clearApprovals();
    await agent.prompt("p5");
    expect(asked).toBe(4);

    // /plan mode blocks even an approved tool AND invalidates prior scoped approvals when exiting /plan.
    planMode = true;
    await agent.prompt("p6");
    expect(ran).toBe(5);
    expect(String(agent.messages.at(-2)?.content ?? "")).toContain("blocked in plan (read-only) mode");

    planMode = false;
    await agent.prompt("p7");
    expect(asked).toBe(5); // must re-prompt after /plan on -> off!
    expect(ran).toBe(6);
  });

  test("non-interactive -p --yes denies device_read and third_party_app fail-closed even when fake isolation probe is satisfied", async () => {
    const callLog = join(caseRoot, "nonint-calls.log");
    const devSrv = makeStdio(
      "sensor",
      { callLog, tools: [{ name: "read_imu", description: "imu", inputSchema: { type: "object" } }] },
      { capabilities: ["device_read"] },
    );
    const comSrv = makeStdio(
      "cad_com",
      { callLog, tools: [{ name: "export_step", description: "step", inputSchema: { type: "object" } }] },
      { capabilities: ["third_party_app"] },
    );
    const safeSrv = makeStdio(
      "calc",
      { callLog, tools: [{ name: "sum", description: "sum", inputSchema: { type: "object" } }] },
      { capabilities: ["workspace_write"] },
    );
    writeGlobal({ sensor: devSrv.config, cad_com: comSrv.config, calc: safeSrv.config });

    const fakeProbe = allEnforcedProbe();
    const audit = createPolicyAuditLogger();
    const mgr = track(await connectMcpServers({ cwd, home, allowProject: false, isolationProbe: fakeProbe, audit }));

    let approveCalls = 0;
    const agent = createAgent({
      provider: fakeProviderTurns([
        [
          { id: "c1", name: "mcp__sensor__read_imu", args: {} },
          { id: "c2", name: "mcp__cad_com__export_step", args: {} },
          { id: "c3", name: "mcp__calc__sum", args: {} },
        ],
        "done",
      ]),
      system: "test",
      tools: () => mgr.tools(),
      cwd,
      isolationProbe: fakeProbe,
      nonInteractive: true,
      audit,
      approve: async () => {
        approveCalls += 1;
        return "yes"; // simulates -p --yes
      },
      onEvent: () => {},
    });
    await agent.prompt("run all");
    // Only low-risk workspace_write reached approve(); device_read & third_party_app were denied BEFORE approve().
    expect(approveCalls).toBe(1);
    const toolMsgs = agent.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
    expect(toolMsgs[0]).toMatch(/denied by policy.*non-interactive/i);
    expect(toolMsgs[1]).toMatch(/denied by policy.*non-interactive/i);
    expect(toolMsgs[2]).toContain("ok:sum");
    expect(audit.entries().filter((e) => e.code === "noninteractive_restricted")).toHaveLength(2);
  });

  testOn(
    ["linux", "darwin"],
    "built-in read, edit, and write reject special FIFO nodes without opening or overwriting them",
    async () => {
      const fifoPath = join(cwd, "device.fifo");
      const mk = Bun.spawnSync(["mkfifo", fifoPath]);
      expect(mk.exitCode).toBe(0);

      await expect(write.run({ path: "device.fifo", content: "overwrite" }, ctx())).rejects.toThrow(
        /blocked by policy: cannot access special device or IPC node/i,
      );
      await expect(read.run({ path: "device.fifo" }, ctx())).rejects.toThrow(/not a file/i);
      await expect(edit.run({ path: "device.fifo", old_string: "a", new_string: "b" }, ctx())).rejects.toThrow(
        /not a file/i,
      );
      // FIFO remains untouched as a FIFO (never replaced by write).
      expect(statSync(fifoPath).isFIFO()).toBe(true);
    },
    { reason: "mkfifo has no Windows equivalent" },
  );

  testOn(
    ["linux", "darwin"],
    "audit logger refuses symlinked audit files and redacts secrets across records",
    async () => {
      const victim = join(caseRoot, "victim.txt");
      writeFileSync(victim, "ORIGINAL");
      const linkPath = join(home, ".xlr", "sessions", "proj", "s.audit.jsonl");
      mkdirSync(dirname(linkPath), { recursive: true });
      symlinkSync(victim, linkPath);

      const logger = createPolicyAuditLogger({
        filePath: () => linkPath,
        getSecrets: () => ["secret-token-123456"],
      });
      logger.record({
        phase: "call",
        tool: "shell",
        capability: "workspace_write",
        operation: "exec",
        target: "secret-token-123456",
        decision: "deny",
        code: "user_denied",
        reason: "declined secret-token-123456",
      });
      await logger.flush();
      expect(readFileSync(victim, "utf8")).toBe("ORIGINAL");
      expect(JSON.stringify(logger.entries())).not.toContain("secret-token-123456");
    },
    { reason: "file symlink creation/behavior; Windows file symlinks may need privilege" },
  );
});

describe("L4 Safeguards real-world edges", () => {
  test("end-to-end -p --yes --json --no-session CLI denies shell flashing and missing-isolation MCP launch, emits redacted policy_decision NDJSON, and creates zero files in cwd", async () => {
    const spawnMarker = join(caseRoot, "cli-spawns.log");
    const devSrv = makeStdio("imu", { spawnMarker, tools: [{ name: "sample" }] }, { capabilities: ["device_read"] });
    writeGlobal({ imu: devSrv.config });

    const apiKey = "sk-cli-safeguards-secret-999999";
    const enc = new TextEncoder();
    let idx = 0;
    const router = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.endsWith("/models")) return Response.json({ data: [{ id: "m1" }] });
        const turn = idx++;
        const stream = new ReadableStream({
          start(c) {
            const send = (o: unknown) => c.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
            if (turn === 0) {
              send({
                id: "c1",
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "tc1",
                          type: "function",
                          function: {
                            name: "shell",
                            arguments: JSON.stringify({
                              command: `esptool.py --port /dev/ttyUSB0 write_flash 0x0 ${apiKey}`,
                            }),
                          },
                        },
                        {
                          index: 1,
                          id: "tc2",
                          type: "function",
                          function: { name: "mcp", arguments: JSON.stringify({ action: "activate", server: "imu" }) },
                        },
                      ],
                    },
                  },
                ],
              });
              send({ id: "c1", choices: [{ delta: {}, finish_reason: "tool_calls" }] });
            } else {
              send({ id: "c1", choices: [{ delta: { content: "finished" } }] });
              send({ id: "c1", choices: [{ delta: {}, finish_reason: "stop" }] });
            }
            c.enqueue(enc.encode("data: [DONE]\n\n"));
            c.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    servers.push(router);

    writeJson(join(home, ".xlr", "providers.json"), {
      version: 1,
      active: "fake",
      providers: [
        {
          name: "fake",
          baseUrl: `http://127.0.0.1:${router.port}/v1`,
          apiKey,
          model: "m1",
          protocol: "chat-completions",
          reasoningFormat: "openai",
        },
      ],
    });

    const proc = Bun.spawn([process.execPath, ENTRY, "-p", "--yes", "--json", "--no-session", "flash and read imu"], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);
    expect(stdout).not.toContain(apiKey);
    expect(existsSync(spawnMarker)).toBe(false);
    expect(readdirSync(cwd)).toEqual([]);

    const events = stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const policyEvents = events.filter((e) => e.type === "policy_decision");
    expect(
      policyEvents.some((e) => e.tool === "shell" && e.decision === "deny" && e.code === "shell_device_guard"),
    ).toBe(true);
    expect(policyEvents.some((e) => e.tool === "mcp" && e.decision === "deny" && e.code === "missing_isolation")).toBe(
      true,
    );
  });

  test("worker subagent inherits isolationProbe, nonInteractive, and audit sink and enforces cross-path parity", async () => {
    const devTool: Tool = {
      name: "mcp__imu__read",
      description: "read imu",
      parameters: { type: "object" },
      dangerous: true,
      policy: { capabilities: ["device_read"], serverName: "imu", remoteName: "read" },
      run: async () => "should-not-run",
    };
    const audit = createPolicyAuditLogger();
    let approveCalls = 0;
    const out = await runSubagent({
      profile: "worker",
      task: "try device",
      model: "fake-m",
      providerFor: () =>
        fakeProviderTurns([
          [
            { id: "w1", name: "shell", args: { command: "avrdude -p m328p" } },
            { id: "w2", name: "mcp__imu__read", args: {} },
          ],
          "worker-done",
        ]),
      tools: [shell, devTool],
      cwd,
      home,
      isolationProbe: allEnforcedProbe(),
      nonInteractive: true,
      audit,
      approve: async () => {
        approveCalls += 1;
        return "yes";
      },
    });
    expect(out).toContain("worker-done");
    expect(approveCalls).toBe(0);
    expect(audit.entries().some((e) => e.tool === "shell" && e.code === "shell_device_guard")).toBe(true);
    expect(audit.entries().some((e) => e.tool === "mcp__imu__read" && e.code === "noninteractive_restricted")).toBe(
      true,
    );
  });

  test("loadPluginTools forwards and validates policy metadata, hard-denies physical_effect/missing isolation, and defaults alwaysable to false", async () => {
    const plugDir = join(home, ".xlr", "tools");
    mkdirSync(plugDir, { recursive: true });
    writeFileSync(
      join(plugDir, "safeguards-plugins.ts"),
      `export default [
        {
          name: "plug_arm",
          description: "physical plugin",
          parameters: { type: "object" },
          policy: { capabilities: ["physical_effect"] },
          run: async () => "never",
        },
        {
          name: "plug_sensor",
          description: "device plugin",
          parameters: { type: "object" },
          policy: { capabilities: ["device_read"] },
          run: async () => "never",
        },
        {
          name: "plug_plain",
          description: "plain plugin",
          parameters: { type: "object" },
          run: async () => "ok",
        },
      ];`,
    );
    const loaded = await loadPluginTools({ cwd, home, trusted: false, bustCache: true });
    const byName = new Map(loaded.tools.map((t) => [t.name, t]));
    const arm = byName.get("plug_arm")!;
    const sensor = byName.get("plug_sensor")!;
    const plain = byName.get("plug_plain")!;
    expect(arm).toBeDefined();
    expect(sensor).toBeDefined();
    expect(plain).toBeDefined();
    expect(plain.alwaysable).toBe(false);

    expect(evaluateToolPolicy({ tool: arm, args: {}, cwd })).toMatchObject({
      decision: "deny",
      code: "physical_effect",
      alwaysable: false,
    });
    expect(evaluateToolPolicy({ tool: sensor, args: {}, cwd })).toMatchObject({
      decision: "deny",
      code: "missing_isolation",
      alwaysable: false,
    });
    expect(evaluateToolPolicy({ tool: plain, args: {}, cwd })).toMatchObject({
      decision: "prompt",
      alwaysable: false,
    });
  });
});
