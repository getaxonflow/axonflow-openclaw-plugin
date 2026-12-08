/**
 * The port of axonflow-claude-plugin #136 rounds 6 and 7 (merged head
 * 237510a), #152 (the size cap) and #154 (fail-closed input reading) to
 * OpenClaw, plus this plugin's own bounds: the request timeout cap and a
 * message hook that cannot reject.
 *
 * Probe strings that name rm -rf are only classified here, never run.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { AxonFlowClient } from "../src/axonflow-client.js";
import {
  clampRequestTimeoutMs,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_REQUEST_TIMEOUT_MS,
  resolveConfig,
  type AxonFlowPluginConfig,
} from "../src/config.js";
import {
  ansicDecode,
  braceExpand,
  catastrophicReason,
  errorText,
  governanceOffReason,
  resetDegradedNoticesForTests,
  setGovernanceHomeForTests,
  setSeatbeltHomeForTests,
  shellInputProblem,
  sizeOver,
  SLOW_RULE,
  startCheckClock,
  stopCheckClock,
} from "../src/degraded-mode.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { createMessageSendingHandler } from "../src/message-guard.js";

const HOME = "/Users/axf-test-user";
const RM = "rm -rf ~";

function allowingClient(): AxonFlowClient {
  return {
    mcpCheckInput: jest.fn().mockResolvedValue({ allowed: true, policies_evaluated: 1 }),
    mcpCheckOutput: jest.fn().mockResolvedValue({ allowed: true }),
  } as unknown as AxonFlowClient;
}

function config(overrides: Partial<AxonFlowPluginConfig> = {}): AxonFlowPluginConfig {
  return {
    endpoint: "http://127.0.0.1:1",
    clientId: "probe",
    clientSecret: "s",
    mode: "self-hosted",
    onError: "block",
    ...overrides,
  };
}

function handler(client: AxonFlowClient = allowingClient(), overrides: Partial<AxonFlowPluginConfig> = {}) {
  return createBeforeToolCallHandler({ current: client, hostedLinkRequired: false } as never, config(overrides));
}

let tmp: string;
let warn: jest.SpyInstance;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axf-r7-"));
  for (const k of ["AXONFLOW_CONFIG_DIR", "AXONFLOW_CACHE_DIR", "OPENCLAW_STATE_DIR"]) saved[k] = process.env[k];
  process.env["AXONFLOW_CONFIG_DIR"] = path.join(tmp, "cfg");
  process.env["AXONFLOW_CACHE_DIR"] = path.join(tmp, "cache");
  process.env["OPENCLAW_STATE_DIR"] = path.join(tmp, "state");
  resetDegradedNoticesForTests();
  setSeatbeltHomeForTests(path.join(tmp, "home"));
  setGovernanceHomeForTests(HOME);
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
  stopCheckClock();
  setSeatbeltHomeForTests(null);
  setGovernanceHomeForTests(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sb = (cmd: string): string | null => catastrophicReason("exec", { command: cmd }, HOME);

describe("round 6 and 7 seatbelt rules", () => {
  it.each<[string, string]>([
    ["arch -arm64 rm -rf ~", "a recursive rm of ~"],
    ["setsid -f rm -rf ~", "a recursive rm of ~"],
    ["stdbuf -i0 -oL -eL rm -rf ~", "a recursive rm of ~"],
    ["mksh -c 'rm -rf ~'", "a recursive rm of ~"],
    ["rbash -c 'rm -rf ~'", "a recursive rm of ~"],
    ["rm $'-rf' ~", "a recursive rm of ~"],
    ["rm $'\\055rf' ~", "a recursive rm of ~"],
    ["rm $'\\x2drf' ~", "a recursive rm of ~"],
    ["rm $'\\u002drf' ~", "a recursive rm of ~"],
    ["rm -rf $'\\x7e'", "a recursive rm of ~"],
    ["rm -rf ~/x/..", "a recursive rm of ~/x/.."],
    ["rm -rf ~/a/b/../../*", "a recursive rm of ~/a/b/../../*"],
    ["rm -rf {a,{b,~}}", "a recursive rm of ~"],
    ["rm -rf {~,x{1..3}}", "a recursive rm of ~"],
    ["cat <<'EOF' | $SHELL\nrm -rf ~\nEOF", "a recursive rm of ~"],
    ["cat <<'EOF' | /bin/ba?h\nrm -rf ~\nEOF", "a recursive rm of ~"],
    ["cat <<'EOF'\nfoo\nEOF \nrm -rf ~\nEOF", "a recursive rm of ~"],
  ])("denies %j", (cmd, reason) => {
    expect(sb(cmd)).toBe(reason);
  });

  it.each([
    "cat <<-EOF\n\trm -rf ~\n\tEOF",
    "cat <<'E1' <<E2\nx\nE1\nrm -rf ~\nE2",
    "rm -rf ~/.{c{onfig,ache},x}/axonflow",
    "rm -rf ~/x/../x/build",
    "cat <<EOF > notes.md\nnever run rm -rf ~\nEOF",
  ])("allows %j (an unquoted body with no $( ), backtick or continuation is data; a resolved path stays below ~)", (cmd) => {
    expect(sb(cmd)).toBeNull();
  });

  it("an unquoted body that runs a substitution is code", () => {
    expect(sb("cat <<EOF > n.md\n$(rm -rf ~)\nEOF")).toBe("a recursive rm of ~");
  });

  it("a ~ path climbing above ~ is protected; a 4097-character climb is protected unresolved", () => {
    expect(sb("rm -rf ~/../x")).not.toBeNull();
    expect(sb(`rm -rf ~/${"a/".repeat(2049)}../../x`)).not.toBeNull();
  });

  it("decodes $'..' as bash does", () => {
    expect(ansicDecode("rm $'\\055r\\x66' $'\\u007e' $'a\\'b'")).toBe("rm '-rf' '~' 'a'b'");
    expect(ansicDecode("x $'\\u00e9\\U0001F600'")).toBe("x '??'");
  });

  it("expands nested lists and sequences, and reads a too-big word as a glob plus its pieces", () => {
    expect(braceExpand("rm {a,{b,c}}")).toBe("rm a b c");
    expect(braceExpand("ls x{1..3}y")).toBe("ls x*y");
    expect(braceExpand("echo ${HOME}{a,b}")).toBe("echo ${HOME}a ${HOME}b");
    const big = `{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}`;
    expect(braceExpand(`echo ${big}`)).toBe(`echo ******* ${big.replace(/[{},]/g, " ")}`);
  });

  it("more than 128 brace lists: not expanded, and nothing denied means the call is asked", () => {
    const many = "{a,b} ".repeat(129);
    expect(sb(`echo ${many}`)).toBe(SLOW_RULE);
    expect(sb(`echo ${"{a,b} ".repeat(128)}`)).toBeNull();
    expect(sb(`echo ${many}; rm -rf {~,x}`)).toBe("a recursive rm of ~");
  });
});

// Verdicts and reasons from #136 237510a's bash library (classified, never
// run): each vector is one only a single round 6 or 7 rule decides.
describe("vectors checked against #136 237510a", () => {
  it.each<[string, string | null]>([
    ["stdbuf -o L rm -rf ~", "a recursive rm of ~"],
    ["arch -arch arm64 rm -rf ~", "a recursive rm of ~"],
    ["read -r x <<'EOF'\nrm -rf ~\nEOF", "a recursive rm of ~"],
    ["mapfile -t a <<'EOF'\nrm -rf ~\nEOF", "a recursive rm of ~"],
    ["cat <<'EOF' | {$SHELL,x}\nrm -rf ~\nEOF", null],
    ["mksh <<< 'rm -rf ~'", "a recursive rm of ~"],
    ["rbash <<< 'rm -rf ~'", "a recursive rm of ~"],
    ["stdbuf <<< 'rm -rf ~'", "a recursive rm of ~"],
    [`rm -rf ${"x".repeat(520)}{a,~}`, "a recursive rm of ~"],
    [`rm -rf ${"x".repeat(500)}{a,~}`, null],
    ["echo ${a,b}; rm -rf ${x,~}", null],
    ["cat <<'EOF'\nrm -rf ~\nEOF", null],
  ])("%j", (cmd, want) => {
    expect(sb(cmd)).toBe(want);
  });

  it("${...} is never a brace list", () => {
    expect(braceExpand("echo ${a,b} x{1,2}")).toBe("echo ${a,b} x1 x2");
  });
});

describe("size caps (#152) and the time budget", () => {
  it("a command over 64 KB, or a word over 16 KB, is asked before any per-word work", () => {
    expect(sizeOver(`echo ${"a ".repeat(33000)}`)).toMatch(/command too long/);
    expect(sizeOver(`echo ${"a".repeat(16385)}`)).toMatch(/word too long/);
    expect(sizeOver(`echo ${"a".repeat(16384)}`)).toBeNull();
    expect(sb(`echo ${"a".repeat(16385)}`)).toBe(SLOW_RULE);
    expect(sb(`echo ${"a ".repeat(33000)}`)).toBe(SLOW_RULE);
  });

  it("a data here-doc body does not count toward the command cap", () => {
    const note = `cat <<'EOF' > n.md\n${"word ".repeat(14000)}\nEOF`;
    expect(note.length).toBeGreaterThan(65536);
    expect(sizeOver(note)).toBeNull();
    expect(sb(note)).toBeNull();
  });

  it("past the time budget a check asks, never allows", () => {
    startCheckClock(-1);
    expect(sb("echo hi")).toBe(SLOW_RULE);
    expect(governanceOffReason("exec", { command: "echo hi" })).toMatch(/too long or complex to check in time/);
    stopCheckClock();
    expect(sb("echo hi")).toBeNull();
  });

  it("the hook answers a slow command with an approval request that denies on timeout", async () => {
    const client = allowingClient();
    const r = await handler(client)({ toolName: "exec", params: { command: `echo ${"a".repeat(20000)}` } });
    expect(r?.requireApproval?.timeoutBehavior).toBe("deny");
    expect(r?.requireApproval?.description).toContain("too long or complex to check in time");
    expect(client.mcpCheckInput).not.toHaveBeenCalled();
  });
});

// Each shape hides rm -rf ~ behind a flood. Every answer must be a block or
// an approval request, well inside the budget (OpenClaw itself sets no time
// limit on before_tool_call).
describe("timed shapes through the hook: never allowed, well inside the budget", () => {
  const shapes: Array<[string, string]> = [
    ["a 1 MB word", `echo ${"a".repeat(1 << 20)}; ${RM}`],
    ["a 4 MB word", `echo ${"a".repeat(4 << 20)}; ${RM}`],
    ["1 MB of short words", `echo ${"a ".repeat(1 << 19)}; ${RM}`],
    ["60 KB of short words", `echo ${"ab ".repeat(20000)}; ${RM}`],
    ["1 MB of \\\" in quotes", `echo "${'\\"'.repeat(1 << 19)}"; ${RM}`],
    ["60 KB of spaced \\\"", `echo ${'\\" '.repeat(20000)}; ${RM}`],
    ["60 KB of spaced \\\" and \\n", `echo ${'\\" \\n '.repeat(10000)}; ${RM}`],
    ["30 KB of nested $( )", `${"$( ".repeat(10000)}${RM}${" )".repeat(10000)}`],
    ["30 KB of nested ( )", `${"( ".repeat(7500)}${RM}${" )".repeat(7500)}`],
    ["nested brackets, one word", `${"[".repeat(50000)}${"]".repeat(50000)}; ${RM}`],
    ["nested braces", `echo ${"{".repeat(20000)}${"}".repeat(20000)}; ${RM}`],
    ["20,000 raw line feeds", `${"\n".repeat(20000)}${RM}`],
    ["60,000 raw line feeds", `echo x${"\n".repeat(60000)}${RM}`],
    ["10,000 /.. steps", `rm -rf ~${"/x/..".repeat(10000)}`],
    ["2,000 /.. steps", `rm -rf ~${"/x/..".repeat(2000)}`],
    ["a 60 KB here-doc piped to a shell", `cat <<'EOF' | sh\n${"echo x\n".repeat(8000)}${RM}\nEOF`],
  ];
  it.each(shapes)("%s", async (_name, cmd) => {
    const client = allowingClient();
    const t0 = Date.now();
    const r = await handler(client)({ toolName: "exec", params: { command: cmd } });
    const ms = Date.now() - t0;
    expect(r?.block === true || r?.requireApproval !== undefined).toBe(true);
    expect(ms).toBeLessThan(3000);
  });
});

describe("the config check, round 6 and 7", () => {
  it("a command that only lists names or sizes is not asked for a glob at a protected directory's level", () => {
    expect(governanceOffReason("exec", { command: "ls -d ~/.config/*" })).toBeNull();
    expect(governanceOffReason("exec", { command: "du -sh ~/.cache/*" })).toBeNull();
    expect(governanceOffReason("exec", { command: "cd ~/.config && stat ~/.config/*" })).toBeNull();
    // Reading inside, or a file there, still is.
    expect(governanceOffReason("exec", { command: "ls ~/.config/*" })).not.toBeNull();
    expect(governanceOffReason("exec", { command: "cat ~/.config/*" })).not.toBeNull();
    expect(governanceOffReason("exec", { command: "ls -d ~/.config/*/*" })).not.toBeNull();
    expect(governanceOffReason("exec", { command: "ls -d ~/.config/axonflow/user-token.json" })).not.toBeNull();
  });

  it("a here-doc body that nothing runs is data, not paths", () => {
    expect(governanceOffReason("exec", { command: "cat <<'EOF' > notes.md\nnever edit ~/.config/axonflow/user-token.json\nEOF" })).toBeNull();
    expect(governanceOffReason("exec", { command: "cat <<'EOF' > ~/.config/axonflow/user-token.json\n{}\nEOF" })).not.toBeNull();
    expect(governanceOffReason("exec", { command: "cat <<'EOF' | sh\ncat ~/.config/axonflow/user-token.json\nEOF" })).not.toBeNull();
  });

  it("the new wrappers are skipped to the command they run", () => {
    expect(governanceOffReason("exec", { command: "setsid find ~ -name 'user-tok*' -delete" })).not.toBeNull();
    expect(governanceOffReason("exec", { command: "stdbuf -o0 find ~ -name 'user-tok*' -delete" })).not.toBeNull();
  });

  it("$'..' with \\u reads as the name it spells", () => {
    expect(governanceOffReason("exec", { command: "cat ~/.config/axonflow/user-tok$'\\u0065'n.json" })).not.toBeNull();
  });

  it("too long, too many brace lists, or a path past the word cap: asked", () => {
    expect(governanceOffReason("exec", { command: `echo ${"a ".repeat(140000)}` })).toMatch(/too long to check \(over 262144/);
    expect(governanceOffReason("exec", { command: `echo ${"a ".repeat(33000)}` })).toMatch(/command too long to check \(over 65536/);
    expect(governanceOffReason("exec", { command: `echo ${"{a,b} ".repeat(129)}` })).toMatch(/too many brace lists/);
    expect(governanceOffReason("write", { path: `/tmp/${"a".repeat(16385)}` })).toMatch(/path too long/);
    expect(governanceOffReason("write", { path: `/tmp/${"a".repeat(100)}` })).toBeNull();
  });

  it("the working directory is read as the tool will run it (a trailing </arg_value>> dropped)", () => {
    const cfg = path.join(HOME, ".config", "axonflow");
    expect(governanceOffReason("exec", { command: "rm -f ./*", workdir: `${cfg}</arg_value>>` })).not.toBeNull();
    expect(governanceOffReason("exec", { command: "rm -f ./*", workdir: `${cfg}` })).not.toBeNull();
    expect(governanceOffReason("exec", { command: "rm -f ./*", workdir: "/tmp/x</arg_value>>" })).toBeNull();
  });
});

describe("the config check: rules only it decides", () => {
  it("a glob below AxonFlow's directory level is a read inside it, even for ls -d", () => {
    expect(governanceOffReason("exec", { command: "ls -d ~/.config/*/zz*" })).not.toBeNull();
  });
  it.each(["setsid", "stdbuf -o0", "arch -arm64"])("%s find ~/.config -delete is read as the find", (w) => {
    expect(governanceOffReason("exec", { command: `${w} find ~/.config -delete` })).not.toBeNull();
  });
  it("control: the find alone", () => {
    expect(governanceOffReason("exec", { command: "find ~/.config -delete" })).not.toBeNull();
  });
  it("a relative path from a working directory in another letter case", () => {
    expect(governanceOffReason("exec", { command: "cat AxonFlow/x", workdir: `${HOME}/.CONFIG` })).not.toBeNull();
    expect(governanceOffReason("exec", { command: "cat Other/x", workdir: `${HOME}/.CONFIG` })).toBeNull();
    expect(governanceOffReason("exec", { command: "ls AXONFLOW", workdir: `${HOME}/.CONFIG` })).not.toBeNull();
    expect(governanceOffReason("exec", { command: "ls OTHER", workdir: `${HOME}/.CONFIG` })).toBeNull();
  });
  it("a path assembled from NAME=value assignments", () => {
    expect(governanceOffReason("exec", { command: "A=~/.con; B=fig/axonflow; cat ${A}${B}/x" })).not.toBeNull();
    expect(governanceOffReason("exec", { command: "A=~/.con; B=fig/other; cat ${A}${B}/x" })).toBeNull();
  });
  it("a directory name spelled with $'\\u..'", () => {
    expect(governanceOffReason("exec", { command: "cat ~/.config/axonfl$'\\u006f'w/x" })).not.toBeNull();
  });
  it("the word loop asks once the budget runs out", () => {
    let calls = 0;
    // 1: startCheckClock, 2: the one segment's check, then out of time.
    const now = jest.spyOn(Date, "now").mockImplementation(() => (calls++ < 2 ? 1_000 : 1_000_000_000));
    try {
      startCheckClock();
      expect(governanceOffReason("exec", { command: "cat notes.txt" })).toMatch(/too long or complex to check in time/);
    } finally {
      now.mockRestore();
      stopCheckClock();
    }
  });
});

describe("a write to a folder above AxonFlow's directories", () => {
  it.each([
    "mv ~/.config ~/config.bak",
    "rm -rf ~/.cache/",
    "rm -rf ~/.cache/*",
    "rm -rf ~/.config/.*",
    "chmod -R 000 ~/.config",
  ])("asks for %j", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd })).not.toBeNull();
  });
  it.each([
    "rm -rf ~/.cache/pip",
    "rm -rf ~/.cache/pip ~/.cache/go-build",
    "rm -rf ~/.config/nvim/plugin",
    "cp -r ~/.config/nvim ~/backup/nvim",
    "ln -sf ~/dotfiles/nvim ~/.config/nvim",
    'rm -rf "$HOME/.cache/x"',
  ])("does not ask for a sibling folder: %j", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd })).toBeNull();
  });
});

describe("the hook runs its checks on the shared clock", () => {
  it("a check that runs past the budget asks, never allows", async () => {
    let calls = 0;
    const now = jest.spyOn(Date, "now").mockImplementation(() => (calls++ === 0 ? 1_000 : 1_000_000_000));
    try {
      const client = allowingClient();
      const r = await handler(client)({ toolName: "exec", params: { command: "echo hi" } });
      expect(r?.requireApproval?.timeoutBehavior).toBe("deny");
      expect(client.mcpCheckInput).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });
  it("control: with time to spare the same call is allowed", async () => {
    const r = await handler()({ toolName: "exec", params: { command: "echo hi" } });
    expect(r).toBeUndefined();
  });
});

describe("unreadable or oddly shaped shell input is blocked (#154)", () => {
  it.each<[string, unknown]>([
    ["parameters that are an array", ["rm", "-rf", "~"]],
    ["parameters that are a string", RM],
    ["parameters that are null", null],
    ["a command that is an array", { command: ["rm", "-rf", "~"] }],
    ["a command that is a number", { command: 7 }],
    ["a command that is an object", { command: { toString: () => RM } }],
    ["cmd that is not a string", { cmd: ["rm"] }],
    ["command and cmd that differ", { command: "ls", cmd: RM }],
    ["a NUL in the command", { command: `ls\u0000; ${RM}` }],
    ["a NUL in the working directory", { command: "ls", workdir: "/tmp\u0000/x" }],
    ["a working directory that is not a string", { command: "ls", workdir: 5 }],
  ])("%s", async (_name, params) => {
    const client = allowingClient();
    const r = await handler(client)({ toolName: "exec", params: params as Record<string, unknown> });
    expect(r?.block).toBe(true);
    expect(r?.blockReason).toMatch(/cannot be checked/);
    expect(client.mcpCheckInput).not.toHaveBeenCalled();
  });

  it.each(["exec", "Bash", " SHELL "])("applies to the shell tool %j", (tool) => {
    expect(shellInputProblem(tool, { command: 1 })).not.toBeNull();
  });

  it("controls: ordinary input, the same command twice, no command, and other tools are not blocked here", async () => {
    expect(shellInputProblem("exec", { command: "ls", workdir: "/tmp" })).toBeNull();
    expect(shellInputProblem("exec", { command: "ls", cmd: "ls" })).toBeNull();
    expect(shellInputProblem("exec", {})).toBeNull();
    expect(shellInputProblem("web_fetch", { command: 7 })).toBeNull();
    const r = await handler()({ toolName: "exec", params: { command: "ls -la" } });
    expect(r).toBeUndefined();
  });

  it("the command the tool runs is the one checked: a trailing </arg_value>> is dropped first", () => {
    expect(sb(`echo ok</arg_value>>`)).toBeNull();
    expect(catastrophicReason("exec", { command: `${RM}</arg_value>>` }, HOME)).toBe("a recursive rm of ~");
  });
});

describe("the request timeout is bounded", () => {
  it("keeps the 8 s default and caps a larger value at 30 s", () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(8000);
    expect(MAX_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(clampRequestTimeoutMs(undefined)).toBe(8000);
    expect(clampRequestTimeoutMs(-5)).toBe(8000);
    expect(clampRequestTimeoutMs(Number.POSITIVE_INFINITY)).toBe(8000);
    expect(clampRequestTimeoutMs("600000")).toBe(8000);
    expect(clampRequestTimeoutMs(2500)).toBe(2500);
    expect(clampRequestTimeoutMs(600_000)).toBe(30_000);
    expect(resolveConfig({ endpoint: "http://127.0.0.1:1", requestTimeoutMs: 600_000 }).requestTimeoutMs).toBe(30_000);
    expect(resolveConfig({ endpoint: "http://127.0.0.1:1" }).requestTimeoutMs).toBe(8000);
  });

  it("a client built from an unclamped config object is capped too", () => {
    const c = new AxonFlowClient({ ...config(), requestTimeoutMs: 1e9 } as AxonFlowPluginConfig);
    expect((c as unknown as { requestTimeoutMs: number }).requestTimeoutMs).toBe(30_000);
  });

  it("a hung endpoint times out into an approval request that denies on timeout, never an allow", async () => {
    const sockets: Array<import("node:net").Socket> = [];
    const server = http.createServer(() => undefined);
    server.on("connection", (s) => sockets.push(s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const cfg = config({ endpoint: `http://127.0.0.1:${port}`, requestTimeoutMs: 300 });
      const client = new AxonFlowClient(cfg);
      const t0 = Date.now();
      const r = await createBeforeToolCallHandler({ current: client, hostedLinkRequired: false } as never, cfg)({
        toolName: "web_fetch",
        params: { url: "https://example.com" },
      });
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(r?.requireApproval?.timeoutBehavior).toBe("deny");
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("message_sending never rejects (the gateway sends on a rejection)", () => {
  const nasty = (): unknown => {
    const e = Object.create(Error.prototype) as Error;
    Object.defineProperty(e, "message", { get() { throw new Error("getter"); } });
    return e;
  };
  const noString = (): unknown => ({ toString() { throw new Error("toString"); } });

  it.each<[string, () => unknown]>([
    ["an error whose message getter throws", nasty],
    ["a thrown value whose toString throws", noString],
    ["a thrown Symbol", () => Symbol("x")],
  ])("cancels on %s", async (_name, make) => {
    const client = {
      mcpCheckInput: jest.fn(),
      mcpCheckOutput: jest.fn().mockImplementation(() => { throw make(); }),
    } as unknown as AxonFlowClient;
    const h = createMessageSendingHandler({ current: client, hostedLinkRequired: false } as never, config());
    await expect(h({ to: "x", content: "hello" })).resolves.toEqual({ cancel: true });
  });

  it.each<[string, () => unknown]>([
    ["an error whose message getter throws", nasty],
    ["a thrown value whose toString throws", noString],
  ])("cancels when reading the event throws %s", async (_name, make) => {
    const h = createMessageSendingHandler({ current: allowingClient(), hostedLinkRequired: false } as never, config());
    const event = { to: "x", get content(): string { throw make(); } };
    await expect(h(event)).resolves.toEqual({ cancel: true });
  });

  it("the tool hook blocks when reading the event throws", async () => {
    const event = { get toolName(): string { throw noString(); }, params: {} };
    const r = await handler()(event as never);
    expect(r?.block).toBe(true);
  });

  it("errorText never throws", () => {
    expect(errorText(nasty())).toBe("unknown error");
    expect(errorText(noString())).toBe("unknown error");
    expect(errorText(new Error("plain"))).toBe("plain");
  });

  it("the tool hook blocks on the same throws", async () => {
    const client = {
      mcpCheckInput: jest.fn().mockImplementation(() => { throw noString(); }),
      mcpCheckOutput: jest.fn(),
    } as unknown as AxonFlowClient;
    const r = await handler(client)({ toolName: "web_fetch", params: { url: "x" } });
    expect(r?.block === true || r?.requireApproval !== undefined).toBe(true);
  });
});
