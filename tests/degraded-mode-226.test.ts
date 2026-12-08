/**
 * #226: line-editing keys sent through the process tool are applied to the
 * session's line before it is read. Probe strings that name rm -rf are only
 * classified here, never run.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AxonFlowClient } from "../src/axonflow-client.js";
import type { AxonFlowPluginConfig } from "../src/config.js";
import {
  editProcessLine,
  processKeyBytes,
  processSegments,
  resetDegradedNoticesForTests,
  resetProcessLinesForTests,
  setGovernanceHomeForTests,
  setSeatbeltHomeForTests,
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

describe("#226: each line-editing key is applied to the saved line", () => {
  it.each<[string, Call[]]>([
    ["BSpace", [w("rm -rf ~x"), keys(["BSpace", "Enter"])]],
    ["Backspace", [w("rm -rf ~x"), keys(["Backspace", "Enter"])]],
    ["C-h", [w("rm -rf ~x"), keys(["C-h", "Enter"])]],
    ["^H", [w("rm -rf ~x"), keys(["^H", "Enter"])]],
    ["^? (DEL)", [w("rm -rf ~x"), keys(["^?", "Enter"])]],
    ["DEL as a hex byte", [w("rm -rf ~x"), hex(["7f", "0d"])]],
    ["DEL in written data", [w("rm -rf ~x\x7f\n")]],
    ["C-h in written data", [w("rm -rf ~x\b\n")]],
    ["two backspaces", [w("rm -rf /xy"), keys(["BSpace", "BSpace"]), submit()]],
    ["BSpace, then the line is ended by a later write", [w("rm -rf ~x"), keys(["BSpace"]), w("\n")]],
    ["BSpace with nothing submitted yet", [w("rm -rf ~x"), keys(["BSpace"])]],
    ["C-u", [w("echo hi"), keys(["C-u"]), w("rm -rf ~\n")]],
    ["C-u clears a harmless prefix", [w("echo rm -rf ~"), keys(["C-u"]), w("rm -rf ~\n")]],
    ["C-w", [w("rm -rf /tmp/x"), keys(["C-w"]), w("/\n")]],
    ["C-w past trailing spaces", [w("rm -rf ~/x/ y  "), keys(["C-w", "C-w"]), w("~\n")]],
    ["C-w in written data", [w("rm -rf /tmpdir\x17/\n")]],
    ["an edit in a bracketed paste", [paste("rm -rf ~x\x7f\n")]],
    ["C-c, then a fresh line", [w("echo "), keys(["C-c"]), w("rm -rf ~\n")]],
    ["Left then End: the cursor is back at the end", [w("rm -rf ~x"), keys(["Left", "End", "BSpace", "Enter"])]],
    ["Left then C-e", [w("rm -rf ~x"), keys(["Left", "C-e", "BSpace", "Enter"])]],
    ["Home then End", [w("rm -rf ~x"), keys(["Home", "End", "BSpace", "Enter"])]],
    ["M-b then C-e", [w("rm -rf ~x"), keys(["M-b", "C-e", "BSpace", "Enter"])]],
  ])("%s: blocked", async (_n, calls) => {
    expect(await last(calls)).toBe("deny");
  });

  it.each<[string, Call[]]>([
    ["BSpace", [w("ls -lx"), keys(["BSpace", "a", "Enter"])]],
    ["C-h", [w("ls -lx"), keys(["C-h", "Enter"])]],
    ["DEL", [w("git statsu\x7f\x7fus\n")]],
    ["C-u", [w("rm -rf ~/x"), keys(["C-u", "Enter"])]],
    ["C-u then a harmless line", [w("echo x"), keys(["C-u"]), w("ls\n")]],
    ["C-w", [w("rm -rf ./build ~/x"), keys(["C-w", "Enter"])]],
    ["C-c", [w("rm -rf "), keys(["C-c"]), w("~/build\n")]],
    ["Left alone, then Enter", [w("ls -la"), keys(["Left", "Left", "Enter"])]],
    ["a history recall, then Enter", [keys(["Up", "Enter"])]],
    ["a tab as indentation", [w("\tgcc -o x x.c\n")]],
    ["a tab inside a bracketed paste", [paste("a\tb\n")]],
  ])("%s: a harmless edited line stays allowed", async (_n, calls) => {
    expect(await last(calls)).toBe("allow");
  });

  it.each<[string, Call[]]>([
    ["Left then BSpace", [w("rm -rf ~/x"), keys(["Left", "BSpace", "Enter"])]],
    ["Left then a character", [w("ls ~"), keys(["Left", "x", "Enter"])]],
    ["Home then text", [w("-rf ~/x"), keys(["Home"]), w("rm \n")]],
    ["C-a then C-k", [w("rm -rf ~/x"), keys(["C-a", "C-k", "Enter"])]],
    ["M-b then an edit", [w("rm -rf ~/x y"), keys(["M-b", "BSpace", "Enter"])]],
    ["C-Left (a modified arrow) then an edit", [w("rm -rf ~/x y"), keys(["C-Left", "BSpace", "Enter"])]],
    ["Left then Delete", [w("rm -rf ~/x"), keys(["Left", "Delete", "Enter"])]],
    ["Up then an edit", [keys(["Up", "BSpace", "Enter"])]],
    ["Up, then an edit in a later call", [keys(["Up"]), keys(["BSpace", "Enter"])]],
    ["Left then C-u", [w("rm -rf ~/x"), keys(["Left", "C-u", "Enter"])]],
    ["an edit after a yank", [keys(["C-y"]), w("rm -rf ~x"), keys(["BSpace", "Enter"])]],
    ["a completion", [w("rm -rf /us"), keys(["Tab", "Enter"])]],
    ["a yank", [w("echo "), keys(["C-y", "Enter"])]],
    ["an undo", [w("ls"), keys(["C-_", "Enter"])]],
    ["a meta edit", [w("rm -rf ~/x"), keys(["M-BSpace", "Enter"])]],
    ["a bare ESC", [w("ls"), keys(["Escape"]), w("x\n")]],
    ["a function key", [w("ls"), keys(["F2", "Enter"])]],
    ["the keypad Enter", [w("ls"), keys(["kpenter"])]],
    ["an edit that cannot be modelled, then submit in a later call", [w("rm -rf ~/x"), keys(["Left", "BSpace"]), submit()]],
  ])("%s: an edit that cannot be modelled exactly is asked", async (_n, calls) => {
    expect(await last(calls)).toBe("ask");
  });

  it("an unmodelled edit is asked only for its own line", async () => {
    const h = handler();
    expect((await h(keys(["Left", "x", "Enter"])))).toBeUndefined();
    expect((await h(w("ls"))) ).toBeUndefined();
    expect(((await h(keys(["Left", "x", "Enter"]))) as { requireApproval?: unknown })?.requireApproval).toBeDefined();
    expect(await h(w("ls\n"))).toBeUndefined();
  });

  it("C-c resets an unmodelled line", async () => {
    expect(await last([w("ls"), keys(["Left", "x", "C-c"]), w("ls\n")])).toBe("allow");
  });

  it.each<[string, Call[]]>([
    ["a long word the first reading asks about", [w("x".repeat(20000) + "\x15rm -rf ~\n")]],
    ["a line the first reading finds too long", [w("rm -rf ~" + "y".repeat(40000) + "\x7f".repeat(40000) + "\n")]],
  ])("a deny from the edited reading wins over an ask from the first: %s", async (_n, calls) => {
    expect(await last(calls)).toBe("deny");
  });

  it("an edited line past the 64 KB cap is asked", async () => {
    expect(await last([w("echo " + "a ".repeat(33000) + "\x7f")])).toBe("ask");
  });

  it("a killed session forgets its edits", async () => {
    expect(await last([w("ls"), keys(["Left", "x"]), { toolName: "process", params: { action: "kill", sessionId: "s1" } }, w("ls\n")])).toBe("allow");
  });

  it("another session's edits do not apply", async () => {
    expect(await last([w("rm -rf ~x", "a"), keys(["BSpace", "Enter"], "b")])).toBe("allow");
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

  it("the segments: data, text, literal + hex + keys, submit", () => {
    expect(processSegments({ data: "a", text: "b", literal: "c", hex: ["0x64", "zz"], keys: ["BSpace"] })).toEqual([
      { bytes: "a", paste: false }, { bytes: "b", paste: true }, { bytes: "cd\x7f", paste: false },
    ]);
    expect(processSegments({ text: "b", bracketed: false })).toEqual([{ bytes: "b", paste: false }]);
    expect(processSegments({ action: "submit" })).toEqual([{ bytes: "\r", paste: false }]);
  });

  it("the line model", () => {
    const empty = { line: "", away: false, lost: false, unknown: false };
    const seg = (bytes: string) => [{ bytes, paste: false }];
    expect(editProcessLine(empty, seg("ab\x7fc")).text).toBe("ac");
    expect(editProcessLine(empty, seg("x 😀\x7f")).text).toBe("x ");
    expect(editProcessLine(empty, seg("a b\x17")).text).toBe("a ");
    expect(editProcessLine(empty, seg("a b   \x17")).text).toBe("a ");
    expect(editProcessLine(empty, seg("a\x7f\x7f\x7f")).text).toBe("");
    expect(editProcessLine(empty, seg("one\rtwo\x15three")).text).toBe("one\nthree");
    expect(editProcessLine({ ...empty, line: "keep" }, seg("\x1b[200~x\x1b[201~")).text).toBe("keepx");
    expect(editProcessLine(empty, seg("ab\x1b[D")).edit.away).toBe(true);
    expect(editProcessLine(empty, seg("\x1b[D")).edit.away).toBe(false);
    expect(editProcessLine(empty, seg("ab\x1bOD\x1bOF")).edit.away).toBe(false);
    expect(editProcessLine(empty, seg("\x1b[A")).edit.lost).toBe(true);
    expect(editProcessLine(empty, seg("\x1b[A\x15")).edit).toEqual(empty);
    expect(editProcessLine(empty, seg("ls\x1b")).edit.unknown).toBe(true);
    expect(editProcessLine(empty, seg("a b\t\x17")).edit.unknown).toBe(true);
    expect(editProcessLine(empty, seg("ls\x0f")).text).toBe("ls\n");
    expect(editProcessLine(empty, seg("ls\x0fx")).askOnEnd).toBe(false);
    expect(editProcessLine(empty, seg("ls\x0fx")).edit.unknown).toBe(true);
    const long = editProcessLine(empty, seg("a".repeat(70000)));
    expect(long.edit.line.length).toBe(65537);
    expect(long.edit.unknown).toBe(true);
  });

  it("C-w on a long line is linear", () => {
    const t0 = Date.now();
    const r = editProcessLine({ line: "", away: false, lost: false, unknown: false }, [{ bytes: "a".repeat(60000) + " b" + "\x17".repeat(2000), paste: false }]);
    expect(r.text).toBe("");
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
