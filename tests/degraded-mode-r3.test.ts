/**
 * Master's R3 on #223: shapes B1-B7 and the registration nit. Probe strings
 * that name rm -rf are only classified here, never run.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AxonFlowClient } from "../src/axonflow-client.js";
import type { AxonFlowPluginConfig } from "../src/config.js";
import {
  catastrophicReason,
  CLIMB_RULE,
  processTexts,
  resetDegradedNoticesForTests,
  resetProcessLinesForTests,
  setGovernanceHomeForTests,
  setSeatbeltHomeForTests,
  shellInputProblem,
  SLOW_RULE,
} from "../src/degraded-mode.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { registerAxonFlowGovernance } from "../src/index.js";

const HOME = "/Users/axf-test-user";
const RM = "rm -rf ~";

function allowingClient(): AxonFlowClient {
  return {
    mcpCheckInput: jest.fn().mockResolvedValue({ allowed: true, policies_evaluated: 1 }),
    mcpCheckOutput: jest.fn().mockResolvedValue({ allowed: true }),
  } as unknown as AxonFlowClient;
}
const cfg: AxonFlowPluginConfig = {
  endpoint: "http://127.0.0.1:1", clientId: "p", clientSecret: "s", mode: "self-hosted", onError: "block",
};
const handler = (client: AxonFlowClient = allowingClient()) =>
  createBeforeToolCallHandler({ current: client, hostedLinkRequired: false } as never, cfg);

let tmp: string;
let warn: jest.SpyInstance;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axf-r3-"));
  for (const k of ["AXONFLOW_CONFIG_DIR", "AXONFLOW_CACHE_DIR", "OPENCLAW_STATE_DIR"]) saved[k] = process.env[k];
  process.env["AXONFLOW_CONFIG_DIR"] = path.join(tmp, "cfg");
  process.env["AXONFLOW_CACHE_DIR"] = path.join(tmp, "cache");
  process.env["OPENCLAW_STATE_DIR"] = path.join(tmp, "state");
  resetDegradedNoticesForTests();
  resetProcessLinesForTests();
  setSeatbeltHomeForTests(path.join(tmp, "home"));
  setGovernanceHomeForTests(HOME);
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  setSeatbeltHomeForTests(null);
  setGovernanceHomeForTests(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sb = (command: string, workdir?: string): string | null =>
  catastrophicReason("exec", workdir === undefined ? { command } : { command, workdir }, HOME);

describe("B1: the working directory is where relative targets point", () => {
  it.each<[string, string]>([
    ["rm -rf *", "/"],
    ["rm -rf .", "/"],
    ["rm -rf ./", "/"],
    ["rm -rf .", "~"],
    ["rm -rf .", "$HOME"],
    ["rm -rf .", HOME],
    ["rm -rf ..", "~/x"],
    ["rm -rf ..", `${HOME}/x`],
    ["rm -rf ../..", "~/x/y"],
    ["rm -rf *", "/Users"],
    ["rm -rf *", "~</arg_value>>"],
    ["rm -rf $PWD", "~"],
    ["chmod -R 777 .", "/"],
    ["find . -delete", "~"],
    ["rsync -a --delete empty/ .", "~"],
  ])("denies %j in workdir %j", (cmd, wd) => {
    expect(sb(cmd, wd)).not.toBeNull();
  });

  it.each(["cd ~/x && rm -rf ..", "cd ~; rm -rf $PWD", "cd /; rm -rf *", "cd ~/a/b; rm -rf ../..", "cd ~/proj && rm -rf build .."])("denies %j", (cmd) => {
    expect(sb(cmd)).not.toBeNull();
  });

  it.each<[string, string | undefined]>([
    ["rm -rf ../dist", "/tmp/build"],
    ["rm -rf ..", "/tmp/x/y"],
    ["rm -rf node_modules", "~/proj"],
    ["rm -rf ./build *.log", "~/proj"],
    ["find . -name '*.pyc' -delete", "~"],
    // (control) no workdir, a relative target that does not climb: unchanged.
    ["rm -rf ./build", undefined],
    ["rm -rf build/..x", undefined],
    ["rm -f ..", undefined],
  ])("allows %j in workdir %j", (cmd, wd) => {
    expect(sb(cmd, wd)).toBeNull();
  });

  // Pre-rc.5 review: with no known working directory a recursive target that
  // climbs with .. could name anything, so the person decides (CLIMB_RULE).
  it.each<[string, string | undefined]>([
    ["rm -rf ..", undefined],
    ["rm -rf ..", "proj"],
    ["rm -rf ../..", undefined],
    ["rm -rf ../x/../..", undefined],
    ["chmod -R 777 ..", undefined],
    ["chown -R nobody ../..", undefined],
    ["find .. -delete", undefined],
    ["cd \"$X\" && rm -rf ..", "/tmp"],
    ["rm -rf .. ; echo done", undefined],
  ])("asks %j in workdir %j", (cmd, wd) => {
    expect(sb(cmd, wd)).toBe(CLIMB_RULE);
  });

  it("a later deny still wins over a climb ask", () => {
    expect(sb("rm -rf .. ; rm -rf /")).toBe("a recursive rm of /");
  });

  it("the hook asks, naming why", async () => {
    const client = allowingClient();
    const r = await handler(client)({ toolName: "exec", params: { command: "rm -rf ../.." } });
    expect(r?.block).toBeUndefined();
    expect(r?.requireApproval).toMatchObject({ title: "AxonFlow: approve a command it cannot check", timeoutBehavior: "deny" });
    expect(r?.requireApproval?.description).toBe("This command needs your approval: it is a recursive command on a relative path that climbs with .. from a working directory that is not known, so the local seatbelt cannot tell what it acts on.");
    expect(client.mcpCheckInput).not.toHaveBeenCalled();
  });

  it("the hook reads the workdir the tool will use", async () => {
    const client = allowingClient();
    const r = await handler(client)({ toolName: "exec", params: { command: "rm -rf *", workdir: "/" } });
    expect(r?.block).toBe(true);
    expect(client.mcpCheckInput).not.toHaveBeenCalled();
  });
});

describe("B2: the process tool's input to a running shell is read as a command", () => {
  it.each<[string, Record<string, unknown>]>([
    ["write data", { action: "write", sessionId: "s", data: `${RM}\n` }],
    ["paste text", { action: "paste", sessionId: "s", text: `${RM}\n` }],
    ["send-keys literal + Enter", { action: "send-keys", sessionId: "s", literal: RM, keys: ["Enter"] }],
    ["send-keys one key at a time", { action: "send-keys", sessionId: "s", keys: ["r", "m", "Space", "-", "r", "f", "Space", "~", "Enter"] }],
    ["send-keys hex bytes", { action: "send-keys", sessionId: "s", hex: [..."rm -rf ~\r"].map((c) => c.charCodeAt(0).toString(16)) }],
    ["send-keys a named-key token", { action: "send-keys", sessionId: "s", keys: [RM, "C-m"] }],
    ["Enter between two commands", { action: "send-keys", sessionId: "s", keys: ["echo x", "Enter", RM] }],
    ["C-m between two commands", { action: "send-keys", sessionId: "s", keys: ["echo x", "C-m", RM] }],
  ])("%s is blocked by the seatbelt", async (_n, params) => {
    const client = allowingClient();
    const r = await handler(client)({ toolName: "process", params });
    expect(r?.block).toBe(true);
    expect(r?.blockReason).toMatch(/seatbelt/);
    expect(client.mcpCheckInput).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ["write ls", { action: "write", sessionId: "s", data: "ls -la\n" }],
    ["poll", { action: "poll", sessionId: "s" }],
    ["send-keys arrows", { action: "send-keys", sessionId: "s", keys: ["Up", "Enter"] }],
  ])("control: %s is not blocked", async (_n, params) => {
    const r = await handler()({ toolName: "process", params });
    expect(r?.block).toBeUndefined();
    // #226: a line ended after a control key (the arrows here) is asked.
    if (params["keys"] !== undefined) expect(r?.requireApproval).toBeDefined();
    else expect(r).toBeUndefined();
  });

  it("decodes keys the way OpenClaw sends them", () => {
    expect(processTexts({ literal: "ab", hex: ["0x63", "zz"], keys: ["d", "Space", "Enter", "Escape", "xyz"] })).toEqual(["abcd \rxyz"]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["data that is not a string", { action: "write", data: ["rm"] }],
    ["text that is not a string", { action: "paste", text: 5 }],
    ["keys that are not a list", { action: "send-keys", keys: RM }],
    ["hex holding a number", { action: "send-keys", hex: [0x72] }],
    ["a NUL in the data", { action: "write", data: `ls\u0000${RM}` }],
  ])("blocks %s", async (_n, params) => {
    expect(shellInputProblem("process", params)).not.toBeNull();
    const r = await handler()({ toolName: "process", params });
    expect(r?.block).toBe(true);
  });
});

describe("R3 round 2: a command split across process writes is read whole", () => {
  const w = (data: string, sessionId = "s1") => ({ toolName: "process", params: { action: "write", sessionId, data } });

  it.each<[string, Array<{ toolName: string; params: Record<string, unknown> }>]>([
    ["write then write", [w("rm -rf "), w("~\n")]],
    ["three writes", [w("rm "), w("-rf "), w("~\n")]],
    ["write then paste", [w("rm -rf "), { toolName: "process", params: { action: "paste", sessionId: "s1", text: "~\n" } }]],
    ["write then send-keys", [w("rm -rf "), { toolName: "process", params: { action: "send-keys", sessionId: "s1", keys: ["~", "Enter"] } }]],
    ["write then write, no newline yet", [w("rm -rf "), w("~")]],
  ])("%s: the last call is blocked", async (_n, calls) => {
    const h = handler();
    let r: unknown;
    for (const c of calls) r = await h(c);
    expect((r as { block?: boolean } | undefined)?.block).toBe(true);
  });

  it("controls: another session, a finished line, and a killed session start clean", async () => {
    const h = handler();
    expect(await h(w("rm -rf ", "a"))).toBeUndefined();
    // #229: a lone `~` as a command word is outside the whitelist, so it is
    // asked; what matters here is that session b's line is not joined to a's.
    expect((await h(w("~\n", "b")))?.block).toBeUndefined();
    expect(await h(w("echo x\n", "c"))).toBeUndefined();
    expect(await h(w("rm -rf ./build\n", "c"))).toBeUndefined();
    expect(await h(w("rm -rf ", "d"))).toBeUndefined();
    expect(await h({ toolName: "process", params: { action: "kill", sessionId: "d" } })).toBeUndefined();
    expect((await h(w("~\n", "d")))?.block).toBeUndefined();
  });

  it("submit after an allowed partial line reads the line whole", async () => {
    const h = handler();
    expect(await h(w("echo hi; rm -rf "))).toBeUndefined();
    expect(await h(w("~/build"))).toBeUndefined();
    expect(await h({ toolName: "process", params: { action: "submit", sessionId: "s1" } })).toBeUndefined();
    expect(await h(w("rm -rf "))).toBeUndefined();
    expect((await h(w("/")))?.block).toBe(true);
  });

  it("a blocked write does not extend the line", async () => {
    const h = handler();
    expect((await h(w("rm -rf ~ ")))?.block).toBe(true);
    expect(await h(w("echo ok\n"))).toBeUndefined();
  });

  it("an unfinished line past the 64 KB cap is asked, and stays asked until a line ends", async () => {
    const h = handler();
    expect(await h(w("echo " + "a ".repeat(20000)))).toBeUndefined();
    const r = await h(w("b ".repeat(20000)));
    expect(r?.requireApproval?.timeoutBehavior).toBe("deny");
    expect((await h(w("c")))?.requireApproval).toBeDefined();
    expect((await h(w("\n")))?.requireApproval).toBeDefined();
    expect(await h(w("ls\n"))).toBeUndefined();
  });
});

describe("R3 round 2: B5 and B6 variants", () => {
  it.each(["${HOME:0}", "${HOME:0:200}", "${HOME: -50}", "${HOME:(0)}"])("rm -rf %s", (hp) => {
    expect(sb(`rm -rf ${hp}`)).toBe("a recursive rm of $HOME");
  });
  it.each(["f() ( f | f & ); f", "f(){ { f|f& }; }; f", "f(){ if true; then f|f& fi; }; f", "function f ( f & f ); f", "f(){ { true; }; f|f& }; f", "f() ( (true); f | f & ); f"])("denies %j", (cmd) => {
    expect(sb(cmd)).toBe("a fork bomb");
  });
  it.each(["f() ( echo hi ); f", "f(){ { echo a | cat & }; }; f", "f(){ { f; }; }; f"])("allows %j", (cmd) => {
    expect(sb(cmd)).toBeNull();
  });
});

describe("B3-B7: shapes #136 237510a also misses (filed for the bash plugins)", () => {
  it("B3: nested past the depth the checks read is asked", () => {
    expect(sb("sh -c sh -c sh -c sh -c rm -rf ~")).toBe(SLOW_RULE);
    expect(sb("sh -c sh -c sh -c sh -c echo hi")).toBe(SLOW_RULE);
    expect(sb("sh -c sh -c rm -rf ~")).toBe("a recursive rm of ~");
  });

  it("B4: a trailing backslash that escapes nothing is dropped", () => {
    expect(sb("rm -rf ~\\")).toBe("a recursive rm of ~");
    expect(sb("rm -rf /\\")).toBe("a recursive rm of /");
    expect(sb("echo done\\\\")).toBeNull();
  });

  it.each(["${HOME%/}", "${HOME%%/}", "${HOME#x}", "${HOME/x/y}", "${HOME^}", "${HOME,,}"])("B5: rm -rf %s", (h) => {
    expect(sb(`rm -rf ${h}`)).toBe("a recursive rm of $HOME");
  });

  it.each(["f(){ f|f& };f", "function f { f|f& }; f", "x(){ x & x; }; x", "bomb() { bomb | bomb & }; bomb"])("B6: denies %j", (cmd) => {
    expect(sb(cmd)).toBe("a fork bomb");
  });
  it.each(["f() { echo hi; }; f", "f(){ f; }; f", "g(){ ls | wc -l & }; g", "f(){ f|f& }", "f(){ f; f; }; f", "f(){ f | cat; }; f"])("B6: allows %j", (cmd) => {
    expect(sb(cmd)).toBeNull();
  });

  it.each(["dd if=/dev/zero of=/dev/mapper/root", "dd if=x.img of=/dev/dm-0", "cat /dev/zero > /dev/dm-1", "cat x > /dev/mapper/vg-root"])("B7: denies %j", (cmd) => {
    expect(sb(cmd)).not.toBeNull();
  });
  it("B7: control, dd to a file", () => {
    expect(sb("dd if=/dev/zero of=./mapper.img bs=1m count=1")).toBeNull();
  });
});

describe("registration that throws still fails closed (nit)", () => {
  it("an error whose toString throws still registers the blocking hooks", async () => {
    const hooks = new Map<string, (...a: unknown[]) => unknown>();
    const bad = { toString() { throw new Error("toString"); } };
    const api = {
      get pluginConfig(): unknown { throw bad; },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      on(name: string, h: (...a: unknown[]) => unknown) { hooks.set(name, h); },
    };
    // The original error is still thrown to the gateway; jest's toThrow would
    // call its toString, so it is caught here.
    let threw = false;
    try {
      registerAxonFlowGovernance(api as never);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    const tool = (await hooks.get("before_tool_call")?.({ toolName: "x", params: {} })) as { block?: boolean } | undefined;
    const msg = (await hooks.get("message_sending")?.({ to: "u", content: "x" })) as { cancel?: boolean } | undefined;
    expect(tool?.block).toBe(true);
    expect(msg?.cancel).toBe(true);
  });
});
