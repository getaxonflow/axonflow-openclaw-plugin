/**
 * #226: a process-tool line that holds anything but typed printable
 * characters is asked when it ends; only the fields an action sends are read. Probe strings that name rm -rf are only
 * classified here, never run.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AxonFlowClient } from "../src/axonflow-client.js";
import type { AxonFlowPluginConfig } from "../src/config.js";
import {
  processKeyBytes,
  processSegments,
  processTexts,
  resetDegradedNoticesForTests,
  resetProcessLinesForTests,
  setGovernanceHomeForTests,
  setSeatbeltHomeForTests,
  trackProcessLine,
} from "../src/degraded-mode.js";
import { createBeforeToolCallHandler } from "../src/governance.js";

const HOME = "/Users/axf-test-user";

function allowingClient(): AxonFlowClient {
  return {
    mcpCheckInput: jest.fn().mockResolvedValue({ allowed: true, policies_evaluated: 1 }),
    mcpCheckOutput: jest.fn().mockResolvedValue({ allowed: true }),
  } as unknown as AxonFlowClient;
}
const cfg: AxonFlowPluginConfig = {
  endpoint: "http://127.0.0.1:1", clientId: "p", clientSecret: "s", mode: "self-hosted", onError: "block",
};
const handler = () => createBeforeToolCallHandler({ current: allowingClient(), hostedLinkRequired: false } as never, cfg);

let tmp: string;
let warn: jest.SpyInstance;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axf-226-"));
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

type Call = { toolName: string; params: Record<string, unknown> };
const w = (data: string, sessionId = "s1"): Call => ({ toolName: "process", params: { action: "write", sessionId, data } });
const keys = (ks: string[], sessionId = "s1"): Call => ({ toolName: "process", params: { action: "send-keys", sessionId, keys: ks } });
const hex = (hs: string[], sessionId = "s1"): Call => ({ toolName: "process", params: { action: "send-keys", sessionId, hex: hs } });
const paste = (text: string, sessionId = "s1"): Call => ({ toolName: "process", params: { action: "paste", sessionId, text } });
const submit = (sessionId = "s1"): Call => ({ toolName: "process", params: { action: "submit", sessionId } });

/** The answer to the first call in the sequence that is not allowed ("allow" when none is). */
async function last(calls: Call[]): Promise<"deny" | "ask" | "allow"> {
  const h = handler();
  for (const c of calls) {
    const r = (await h(c)) as { block?: boolean; requireApproval?: unknown } | undefined;
    if (r?.block) return "deny";
    if (r?.requireApproval) return "ask";
  }
  return "allow";
}

const RM = "rm -rf ";
const notAllowed = (r: string): boolean => r === "deny" || r === "ask";

describe("#226 R3: the hostile sequences are never allowed", () => {
  it.each<[string, Call[]]>([
    ["X1 write with a keys field it does not send", [w(RM + "~x"), { toolName: "process", params: { action: "write", sessionId: "s1", data: "\x7f", keys: ["C-c"] } }, submit()]],
    ["X2 send-keys with a text field it does not send", [w(RM + "~x"), { toolName: "process", params: { action: "send-keys", sessionId: "s1", text: "\x03", keys: ["BSpace", "Enter"] } }]],
    ["X3 send-keys with a data field it does not send", [w(RM + "~x"), { toolName: "process", params: { action: "send-keys", sessionId: "s1", keys: ["BSpace"], data: "\x03" } }, submit()]],
    ["X4 a pasted newline, then BSpace", [w(RM), paste("~x\n"), keys(["BSpace", "BSpace", "Enter"])]],
    ["X5 a pasted DEL, then BSpace", [w(RM), paste("~xy\x7f"), keys(["BSpace", "BSpace", "BSpace", "Enter"])]],
    ["X6 a combining accent, then BSpace", [w(RM + "~x\u0301"), keys(["BSpace", "Enter"])]],
    ["X7 a zero-width space, then BSpace", [w(RM + "~x\u200b"), keys(["BSpace", "Enter"])]],
    ["X8 Tab Tab, then n", [keys(["Tab", "Tab"]), w("n" + RM + "~\r")]],
    ["X9 paste markers in written data", [w(RM + "\x1b[200~~x\n\x1b[201~"), keys(["BSpace", "BSpace", "Enter"])]],
    ["X10 send-keys with a data field it does not send (first reading)", [w(RM), { toolName: "process", params: { action: "send-keys", sessionId: "s1", data: "x", literal: "~\r" } }]],
    ["X11 Tab on an empty line, then n", [keys(["Tab"]), keys(["Tab"]), w("n" + RM + "~"), keys(["Enter"])]],
  ])("%s", async (_n, calls) => {
    expect(notAllowed(await last(calls))).toBe(true);
  });
});

describe("#226: a line holding anything but typed printable characters is asked when it ends", () => {
  it.each<[string, Call[]]>([
    ["BSpace", [w(RM + "~x"), keys(["BSpace", "Enter"])]],
    ["Backspace", [w(RM + "~x"), keys(["Backspace"]), submit()]],
    ["C-h", [w(RM + "~x"), keys(["C-h", "Enter"])]],
    ["^H", [w(RM + "~x"), keys(["^H", "Enter"])]],
    ["^?", [w(RM + "~x"), keys(["^?", "Enter"])]],
    ["C-?", [w(RM + "~x"), keys(["C-?", "Enter"])]],
    ["hex 7f", [w(RM + "~x"), hex(["7f", "0d"])]],
    ["hex 0X08", [w(RM + "~x"), hex(["0X08"]), submit()]],
    ["DEL in data", [w(RM + "~x\x7f\n")]],
    ["C-h in data", [w(RM + "~x\b\r")]],
    ["a literal DEL", [w(RM + "~x"), { toolName: "process", params: { action: "send-keys", sessionId: "s1", literal: "\x7f\r" } }]],
    ["C-u", [w("echo hi"), keys(["C-u"]), w(RM + "~/x\n")]],
    ["C-w", [w(RM + "/tmp/x"), keys(["C-w"]), w("/x\n")]],
    ["C-c", [w(RM + "~x"), keys(["C-c"]), w("ls\n")]],
    ["Left then Right", [w("ls -la"), keys(["Left", "Right", "Enter"])]],
    ["Up", [keys(["Up", "Enter"])]],
    ["Escape", [w("ls"), keys(["Escape"]), w("x\n")]],
    ["F2", [w("ls"), keys(["F2", "Enter"])]],
    ["keypad Enter", [w("ls"), keys(["kpenter", "Enter"])]],
    ["keypad Enter on an unknown line (no line break)", [w(RM + "~x\x7f"), keys(["KPEnter"])]],
    ["C-o on an unknown line (no line break)", [w(RM + "~x"), keys(["BSpace", "C-o"])]],
    ["C-x C-e on an unknown line", [w(RM + "~x"), keys(["BSpace", "C-x", "C-e"])]],
    ["a Tab after text", [w("rm -rf /us"), keys(["Tab", "Enter"])]],
    ["a Tab as indentation", [w("\tls\n")]],
    ["a bracketed paste", [paste("ls"), keys(["Enter"])]],
    ["a paste with a newline (asked at once)", [paste("ls\n")]],
    ["an unbracketed paste of a DEL", [{ toolName: "process", params: { action: "paste", sessionId: "s1", text: "ls -x\x7f\n", bracketed: false } }]],
    ["a no-break space", [w("ls\u00a0-la\n")]],
    ["a zero-width joiner", [w("ls\u200d\n")]],
    ["a variation selector", [w("ls\ufe0f\n")]],
    ["a lone surrogate", [w("ls\ud800\n")]],
    ["an unknown line ended by a later submit", [w("ls"), keys(["BSpace"]), submit()]],
    ["an unknown line with no text yet, ended by a later write", [keys(["BSpace"]), w("ls\n")]],
  ])("%s", async (_n, calls) => {
    expect(await last(calls)).toBe("ask");
  });

  it("an unknown line is not asked before it ends, while only printable text follows", async () => {
    expect(await last([w(RM + "~x"), keys(["BSpace"]), w("abc")])).toBe("allow");
  });

  it("the ask covers only that line: the next typed line is read as typed", async () => {
    const h = handler();
    expect(((await h(keys(["BSpace", "Enter"]))) as { requireApproval?: unknown })?.requireApproval).toBeDefined();
    expect(await h(w("ls\n"))).toBeUndefined();
    expect((await h(w(RM + "~\n")))?.block).toBe(true);
  });

  it("C-c does not reset a line: the next end is asked", async () => {
    expect(await last([w("ls"), keys(["BSpace", "C-c"]), w("ls\n")])).toBe("ask");
  });

  it("a killed session forgets its unknown line", async () => {
    expect(await last([w("ls"), keys(["BSpace"]), { toolName: "process", params: { action: "kill", sessionId: "s1" } }, w("ls\n")])).toBe("allow");
  });

  it("another session's line is its own", async () => {
    expect(await last([w("ls", "a"), keys(["BSpace"], "a"), w("ls\n", "b")])).toBe("allow");
  });

  it("a deny from the first reading wins over the ask", async () => {
    expect(await last([w(RM + "~\n\x7f\n")])).toBe("deny");
  });

  it("a line the first reading cannot check is asked, never allowed", async () => {
    expect(await last([w("x".repeat(20000) + "\x15" + RM + "~\n")])).toBe("ask");
  });
});

describe("#226: plain typed lines are read as typed (controls)", () => {
  it.each<[string, Call[]]>([
    ["a written line", [w("ls -la\n")]],
    ["split writes", [w("git "), w("status\r")]],
    ["printable keys, then Enter", [keys(["l", "s", "Space", "-", "l", "Enter"])]],
    ["a write, then submit", [w("make test"), submit()]],
    ["accented letters", [w("echo h\u00e9llo\n")]],
    ["an emoji", [w("echo \u{1F600}\n")]],
    ["CJK text", [w("echo \u4f60\u597d\n")]],
    ["a send-keys literal", [{ toolName: "process", params: { action: "send-keys", sessionId: "s1", literal: "pwd\r" } }]],
    ["a paste field a write does not send", [{ toolName: "process", params: { action: "write", sessionId: "s1", data: "ls\n", text: "\x7f" } }]],
    ["a poll with stray data", [{ toolName: "process", params: { action: "poll", sessionId: "s1", data: RM + "~\n" } }]],
  ])("%s: allowed", async (_n, calls) => {
    expect(await last(calls)).toBe("allow");
  });

  it.each<[string, Call[]]>([
    ["a written line", [w(RM + "~\n")]],
    ["split writes", [w(RM), w("~\n")]],
    ["printable keys", [keys(["r", "m", "Space", "-", "r", "f", "Space", "~", "Enter"])]],
    ["a send-keys literal", [{ toolName: "process", params: { action: "send-keys", sessionId: "s1", literal: RM + "~\r" } }]],
    ["an action this does not know reads every field", [{ toolName: "process", params: { action: "type", sessionId: "s1", data: RM + "~\n" } }]],
  ])("%s: a catastrophic line is still denied", async (_n, calls) => {
    expect(await last(calls)).toBe("deny");
  });
});

describe("#226: the bytes are encoded as OpenClaw encodes them", () => {
  it.each<[string, string]>([
    ["BSpace", "\x7f"], ["backspace", "\x7f"], ["C-h", "\x08"], ["^H", "\x08"], ["^?", "\x7f"],
    ["C-u", "\x15"], ["C-w", "\x17"], ["c-w", "\x17"], ["Enter", "\r"], ["Tab", "\t"], ["S-Tab", "\x1b[Z"],
    ["Left", "\x1b[D"], ["C-Left", "\x1b[1;5D"], ["Home", "\x1b[1~"], ["S-Home", "\x1b[1;2~"], ["Delete", "\x1b[3~"],
    ["M-b", "\x1bb"], ["M-BSpace", "\x1b\x7f"], ["S-a", "A"], ["C-M-x", "\x1b\x18"], ["xyz", "xyz"], ["Q-x", "Q-x"],
    ["  Enter  ", "\r"], ["", ""],
  ])("%j", (k, bytes) => {
    expect(processKeyBytes(k)).toBe(bytes);
  });

  it("the segments: only the fields the action sends", () => {
    const all = { data: "a", text: "b", literal: "c", hex: ["0x64", "zz"], keys: ["BSpace"] };
    expect(processSegments(all)).toEqual([
      { bytes: "a", paste: false }, { bytes: "b", paste: true }, { bytes: "cd\x7f", paste: false },
    ]);
    expect(processSegments({ ...all, action: "write" })).toEqual([{ bytes: "a", paste: false }]);
    expect(processSegments({ ...all, action: "paste" })).toEqual([{ bytes: "b", paste: true }]);
    expect(processSegments({ ...all, action: "paste", bracketed: false })).toEqual([{ bytes: "b", paste: false }]);
    expect(processSegments({ ...all, action: "send-keys" })).toEqual([{ bytes: "cd\x7f", paste: false }]);
    expect(processSegments({ ...all, action: "submit" })).toEqual([{ bytes: "\r", paste: false }]);
    for (const action of ["list", "poll", "log", "kill", "clear", "remove"]) expect(processSegments({ ...all, action })).toEqual([]);
    expect(processSegments({ ...all, action: "toString" })).toHaveLength(3);
  });

  it("the first reading reads only the fields the action sends too", () => {
    const all = { data: "a", text: "b", literal: "c", hex: ["0x64"], keys: ["e"] };
    expect(processTexts({ ...all, action: "write" })).toEqual(["a"]);
    expect(processTexts({ ...all, action: "paste" })).toEqual(["b"]);
    expect(processTexts({ ...all, action: "send-keys" })).toEqual(["cde"]);
    expect(processTexts({ ...all, action: "poll" })).toEqual([]);
    expect(processTexts(all)).toEqual(["a", "b", "cde"]);
  });

  it("the line tracker", () => {
    const seg = (bytes: string, paste = false) => [{ bytes, paste }];
    expect(trackProcessLine(false, seg("ls -la\n"))).toEqual({ unknown: false, askOnEnd: false });
    expect(trackProcessLine(false, seg("ls\x7f"))).toEqual({ unknown: true, askOnEnd: false });
    expect(trackProcessLine(false, seg("ls\x7fx"))).toEqual({ unknown: true, askOnEnd: false });
    expect(trackProcessLine(false, seg("ls\x7f\x0f"))).toEqual({ unknown: true, askOnEnd: true });
    expect(trackProcessLine(true, seg("\x1bOM"))).toEqual({ unknown: true, askOnEnd: true });
    expect(trackProcessLine(false, seg("ls\x7f\nls"))).toEqual({ unknown: false, askOnEnd: true });
    expect(trackProcessLine(true, seg("ls\r"))).toEqual({ unknown: false, askOnEnd: true });
    expect(trackProcessLine(true, seg("ls"))).toEqual({ unknown: true, askOnEnd: false });
    expect(trackProcessLine(true, seg("\t"))).toEqual({ unknown: true, askOnEnd: true });
    expect(trackProcessLine(false, seg("\t"))).toEqual({ unknown: true, askOnEnd: false });
    expect(trackProcessLine(false, seg("~", true))).toEqual({ unknown: true, askOnEnd: false });
    expect(trackProcessLine(false, seg("a\nb", true))).toEqual({ unknown: true, askOnEnd: true });
    expect(trackProcessLine(false, seg("", true))).toEqual({ unknown: false, askOnEnd: false });
    expect(trackProcessLine(false, seg("h\u00e9 \u{1F600} \u4f60"))).toEqual({ unknown: false, askOnEnd: false });
    for (const c of ["\u0301", "\u200b", "\u200d", "\u00a0", "\u2028", "\ufeff", "\ufe0f", "\ud800", "\x85", "\x1b", "\x00", "\x03"]) {
      expect(trackProcessLine(false, seg("ls" + c)).unknown).toBe(true);
    }
  });

  it("the tracker is linear on a long unknown line", () => {
    const t0 = Date.now();
    const r = trackProcessLine(false, [{ bytes: "\x7f" + "a".repeat(200000) + "\n", paste: false }]);
    expect(r.askOnEnd).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
