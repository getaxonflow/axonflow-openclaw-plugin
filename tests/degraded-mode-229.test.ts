/**
 * #229: a typed process-tool line that bash's history expansion can rewrite
 * is asked when it ends. Probe strings that name rm -rf are only classified. Probe strings that name rm -rf are only
 * classified here, never run.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AxonFlowClient } from "../src/axonflow-client.js";
import type { AxonFlowPluginConfig } from "../src/config.js";
import {
  historyRewrites,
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

describe("#229: a typed line history expansion can rewrite is asked when it ends", () => {
  it.each<[string, Call[]]>([
    ["the issue: an allowed line, then ^x^", [w(RM + "/tmp/zz~x\n"), w("^x^\n")]],
    ["^x^y", [w("^x^y\n")]],
    ["^ after blanks", [w("  ^x^\n")]],
    ["!!", [w("!!\n")]],
    ["sudo !!", [w("sudo !!\n")]],
    ["!!:s/x/y/", [w("!!:s/x/y/\n")]],
    ["!!:gs/x//", [w("!!:gs/x//\n")]],
    ["!$", [w(RM + "!$\n")]],
    ["!-2", [w("!-2\n")]],
    ["!rm", [w("!rm\n")]],
    ["!?zz?", [w("!?zz?\n")]],
    ["!# (the line so far)", [w("echo !#\n")]],
    ["!! inside double quotes", [w('echo "!!"\n')]],
    ["!! after a single-quoted word", [w("echo 'a' !!\n")]],
    ["a single quote inside double quotes does not quote", [w('echo "it\'s !!"\n')]],
    ["fc", [w("fc\n")]],
    ["fc -s", [w("fc -s\n")]],
    ["fc -s with a substitution", [w("fc -s x= rm\n")]],
    ["fc after ;", [w("ls; fc -s\n")]],
    ["fc after &&", [w("ls && fc -s\n")]],
    ["fc after |", [w("ls | fc -s\n")]],
    ["fc in $( )", [w("echo $(fc -ln -1)\n")]],
    ["fc in a subshell", [w("(fc -s)\n")]],
    ["typed as keys", [keys(["!", "!", "Enter"])]],
    ["split across writes", [w("^x"), w("^\n")]],
    ["ended by submit", [w("!!"), submit()]],
    ["a send-keys literal", [{ toolName: "process", params: { action: "send-keys", sessionId: "s1", literal: "!!\r" } }]],
  ])("%s", async (_n, calls) => {
    expect(await last(calls)).toBe("ask");
  });

  it.each<string>([
    // fc behind prefixes, quotes and escapes (master's R3 round 2)
    "builtin fc -s", "command fc -s", "time fc", "! fc", "if true; then fc -s; fi", "x=1 fc",
    "\\fc", "'fc'", "\"fc\"", "f\\c", "f''c", "alias x=fc", "alias x=f\\c", "alias x='f'c", "echo fc", "echo f\\c", "eval \"fc -s\"",
    // zsh's r as the first word of a command
    "r", "r rm", "builtin r", "command -p r", "time -p r", "x=1 r", "ls; r", "ls && r x",
    "if true; then r; fi", "'r'", "\\r", "{ r; }", "(r)", "nocorrect r", "- r",
    // a command word built from an expansion
    "${x}c -s", "$'\\x66c' -s", "$EDITOR f", "ls; `printf fc`",
    // brace expansion and globs in the command word (master's R3 round 3)
    "{fc,-s,X=Y}", "{fc,-s} X=Y", "[f]c", "f?", "f*", "f[c]", "~/bin/x", "ls; {a,b}", "command f*", "x=1 f?",
  ])("asks %j", async (line) => {
    expect(await last([w(line + "\n")])).toBe("ask");
  });

  it.each<string>([
    "echo r", "ls -r", "rm -r build", "grep r f", "ruby x.rb", "echo $HOME", "x=$(pwd)", "fcgi-start", "echo fcx", "cd /tmp/rfc",
    // the whitelist: arguments may hold anything; command words of plain characters pass
    "ls *.txt", "cat {a,b}.md", "echo f?", "ls [ab]*", "./run.sh --x", "/usr/bin/env node x.js", "python3.12 -m pip list",
    "c++ a.cc", "node_modules/.bin/jest", "npm run build:prod", "git@x", "user%1", "ls ~/proj", "[ -d x ] && ls", "[[ -n x ]] && ls",
  ])("allows %j", async (line) => {
    expect(await last([w(line + "\n")])).toBe("allow");
  });

  it.each<string>([
    // text that runs later (master's R3 round 4): the 8 shapes
    "eval f? -s X=Y", "eval 'f*' -s X=Y", "builtin eval f? -s X=Y", "eval {fc,-s} X=Y",
    "alias q='f?'", "alias q='{fc,-s}'", "alias q=r", "PROMPT_COMMAND='f? -s X=Y echo'", "trap 'f? -s X=Y echo' USR1",
    // the same class through other spellings
    "command eval f?", "x=1 eval f?", "ls; eval f?", "export PROMPT_COMMAND='f?'", "PROMPT_COMMAND+='; f?'", "PS1='$(f?)'",
    "precmd() { f? -s; }", "preexec() { r; }", "precmd_functions+=(f?)", "TRAPUSR1() { f?; }", "bind -x '\"\\C-x\": f?'",
    "alias a=ls b='f*'", "trap 'r' EXIT", "eval r",
    // a later word that is not itself a command word still asks once the text runs later
    "PROMPT_COMMAND='ls x f?'", "precmd() { ls f?; }", "TRAPUSR1() { ls x f*; }", "precmd_functions+=(g x f?)",
  ])("text that runs later asks %j", async (line) => {
    expect(await last([w(line + "\n")])).toBe("ask");
  });

  it.each<string>([
    "alias ll='ls -la'", "alias gs=git", "trap 'rm -f tmp' EXIT", "trap - EXIT", "eval cd /tmp", "alias",
    // a lone quoted space splits into no words, so it stays allowed
    "alias sp=' '", "eval ' '",
    // eval and alias as arguments are plain words
    "echo eval f?", "grep alias f*.txt", "export PATH=/usr/bin:/bin",
  ])("text that runs later stays allowed %j", async (line) => {
    expect(await last([w(line + "\n")])).toBe("allow");
  });

  it("a tab before ^ makes the line unknown, so it is asked", async () => {
    expect(await last([w("\t^X^Y\n")])).toBe("ask");
    expect(await last([w(" ^X^Y\n")])).toBe("ask");
  });

  it("not asked before the line ends", async () => {
    expect(await last([w("!!")])).toBe("allow");
  });

  it("a catastrophic line is still denied", async () => {
    expect(await last([w(RM + "~; !!\n")])).toBe("deny");
  });

  it.each<[string, Call[]]>([
    ["! inside single quotes", [w("echo 'hi!!'\n")]],
    ["!$ inside single quotes", [w("echo 'a!$b'\n")]],
    ["an escaped !", [w("echo \\!\\!\n")]],
    ["! at the end of the line", [w("echo hi!\n")]],
    ["! before a blank", [w("[ ! -f x ] && ls\n")]],
    ["!=", [w("test a != b\n")]],
    ["!(", [w("ls !(x)\n")]],
    ["! before a closing double quote", [w('echo "hi!"\n')]],
    ["^ inside the line", [w("grep -c ^foo x\n")]],
    ["a word that starts with fc", [w("fcgi-start\n")]],
    ["a plain line", [w("ls -la\n")]],
  ])("%s: allowed", async (_n, calls) => {
    expect(await last(calls)).toBe("allow");
  });

  it("the check on its own", () => {
    for (const l of ["^a^b", "!!", "x !y", "!1", "echo \"!!\"", "a; fc", "{ fc -s; }", "`fc -s`", "echo \"'\" !!"]) expect(historyRewrites(l)).toBe(true);
    for (const l of ["", "echo a^b", "echo '!!'", "a \\!b", "a !", "echo a! b", "test a!=b", "!(x)", "echo \"a!\"", "echo afc -s", "echo fcx", "echo '!!' \"x\"", "echo r", "ls -r", "[ -f x ]", "[[ -n x ]]"]) expect(historyRewrites(l)).toBe(false);
  });

  it("is linear on a long line", () => {
    const t0 = Date.now();
    expect(historyRewrites("'" + "a".repeat(100000) + "'" + "\"".repeat(100000))).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
