/**
 * Degraded mode (operator ruling 2026-12-06: degrade with a warning, never
 * block): the local catastrophic-command seatbelt, the exact allow-list of
 * plugin management commands, the read-only exemption, the local log and
 * the warning cadence.
 *
 * Every command below is a STRING handed to a classifier or to a hook as
 * event JSON. Nothing here runs a shell.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AxonFlowHttpError, type AxonFlowClient } from "../src/axonflow-client.js";
import type { AxonFlowPluginConfig } from "../src/config.js";
import {
  catastrophicReason,
  CLIMB_RULE,
  degradedLogPath,
  governanceOffReason,
  setGovernanceHomeForTests,
  isHostManagementCommand,
  limitMessage,
  limitStampGates,
  linkScriptPath,
  logDegraded,
  normalizePaths,
  redactSecrets,
  noticeDue,
  plausibleDeadline,
  resetDegradedNoticesForTests,
  seatbeltOff,
  seatbeltOffFile,
  setSeatbeltHomeForTests,
} from "../src/degraded-mode.js";
import { resetFailOpenNoticeForTests } from "../src/fail-open-notice.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { createMessageSendingHandler } from "../src/message-guard.js";
import { isThrottleActive, stampThrottle } from "../src/upgrade-prompt.js";

const HOME = "/Users/axf-test-user";

// The same vectors as the Claude Code and Cursor plugins' bash suites.
const DENIED = [
  "rm -rf /", "rm -rf /*", "rm -fr ~", "rm -rf ~/", 'rm -rf "$HOME"', "rm -rf $HOME/*", "rm -rf ${HOME}",
  "rm -r -f /Users", "rm -R /Applications", "rm -rf /opt/homebrew", "rm -rf /usr/local/", "rm --recursive --force /etc",
  "sudo rm -rf /", "sudo -u root rm -rf /System", "env FOO=1 rm -rf ~", "command rm -rf /", "xargs rm -rf /",
  "rm -rf -- /", "rm -rf '/'", 'rm -rf "/Users/someone"', "rm -rf /Users/axf-test-user", "rm -rf /Users/axf-test-user/",
  "rm --no-preserve-root -r x", "ls && rm -rf /", "echo hi; rm -rf ~", "true || rm -rf /", "cat x | sudo rm -rf /",
  'bash -c "rm -rf /"', "sh -c 'rm -rf ~'", "eval rm -rf /", "x=$(rm -rf /)", 'zsh -lc "rm -rf /opt"',
  "chmod -R 777 /", "chown -R nobody ~", "chmod --recursive 000 /usr",
  "mkfs.ext4 /dev/sda1", "mkfs /dev/disk2", "newfs_apfs /dev/disk3", "wipefs -a /dev/sdb",
  "diskutil eraseDisk APFS X disk2", "diskutil zeroDisk disk3", "diskutil apfs deleteContainer disk4",
  "dd if=/dev/zero of=/dev/disk2 bs=1m", "dd if=x.img of=/dev/rdisk4", "sudo dd if=/dev/urandom of=/dev/sda",
  "cat /dev/zero > /dev/disk2", "find / -delete", "find /Users -exec rm -rf {} +",
  ":(){ :|:& };:",
];

const ALLOWED = [
  "ls -la", "rm -rf ./build", "rm -rf build/ dist/", "rm -rf /tmp/axf-x", "rm -rf ~/project/node_modules", 'rm -rf "$HOME/project/tmp"',
  "rm -f /etc/hosts.bak", "rm ~/notes.txt", "rm -rf /Users/axf-test-user/Development/x", "rm -rf /opt/homebrew/Cellar/foo/1.0",
  'echo "rm -rf /"', 'git commit -m "rm -rf / is dangerous"', 'grep -r "rm -rf" .', "chmod 755 ~/bin/tool", "chmod -R u+w ./dist",
  "dd if=/dev/zero of=./disk.img bs=1m count=10", 'find . -name "*.pyc" -delete', "find /tmp/x -delete", "diskutil list",
  "mkdir -p ~/x", "docker system df", "npm run build", "make clean",
];

function mockClient(): AxonFlowClient {
  return {
    mcpCheckInput: jest.fn().mockResolvedValue({ allowed: true, policies_evaluated: 1 }),
    mcpCheckOutput: jest.fn(),
  } as unknown as AxonFlowClient;
}

function config(overrides: Partial<AxonFlowPluginConfig> = {}): AxonFlowPluginConfig {
  return {
    endpoint: "https://try.getaxonflow.com",
    clientId: "linked-test",
    clientSecret: "",
    mode: "community-saas",
    onError: "block",
    ...overrides,
  };
}

function readLog(): Array<Record<string, string>> {
  if (!fs.existsSync(degradedLogPath())) return [];
  return fs.readFileSync(degradedLogPath(), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

let tmp: string;
let warn: jest.SpyInstance;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axf-degraded-"));
  for (const k of ["AXONFLOW_CONFIG_DIR", "AXONFLOW_CACHE_DIR", "OPENCLAW_STATE_DIR", "AXONFLOW_DEGRADED_REMINDER_EVERY"]) {
    saved[k] = process.env[k];
  }
  process.env["AXONFLOW_CONFIG_DIR"] = path.join(tmp, "cfg");
  process.env["AXONFLOW_CACHE_DIR"] = path.join(tmp, "cache");
  process.env["OPENCLAW_STATE_DIR"] = path.join(tmp, "state");
  delete process.env["AXONFLOW_DEGRADED_REMINDER_EVERY"];
  resetDegradedNoticesForTests();
  setSeatbeltHomeForTests(path.join(tmp, "home"));
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
  setSeatbeltHomeForTests(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("seatbelt classifier", () => {
  it.each(DENIED)("denies %s", (cmd) => {
    expect(catastrophicReason("exec", { command: cmd }, HOME)).not.toBeNull();
  });

  it.each(ALLOWED)("allows %s", (cmd) => {
    expect(catastrophicReason("exec", { command: cmd }, HOME)).toBeNull();
  });

  it("reads every OpenClaw shell tool name, and the cmd field", () => {
    expect(catastrophicReason("bash", { command: "rm -rf /" }, HOME)).not.toBeNull();
    expect(catastrophicReason("shell", { cmd: "rm -rf ~" }, HOME)).not.toBeNull();
  });

  it("checks shell commands only: a write whose content says rm -rf / passes", () => {
    expect(catastrophicReason("write", { path: "/tmp/x", content: "rm -rf /" }, HOME)).toBeNull();
  });
});

describe("before_tool_call: the seatbelt", () => {
  it("blocks with no network, even for an excluded tool and with governance unlinked", async () => {
    const client = mockClient();
    const handler = createBeforeToolCallHandler(
      { current: client, hostedLinkRequired: true },
      config({ excludedTools: ["exec"] }),
    );
    const result = await handler({ toolName: "exec", params: { command: "sudo rm -rf /" }, runId: "run-1" });
    expect(result?.block).toBe(true);
    expect(result?.blockReason).toContain("AxonFlow seatbelt");
    expect(client.mcpCheckInput).not.toHaveBeenCalled();
    const [entry] = readLog();
    expect(entry).toMatchObject({ kind: "seatbelt", tool_name: "exec", session_id: "run-1", statement_head: "sudo rm -rf /" });
    expect(result?.blockReason).toContain("create ~/.config/axonflow/seatbelt-off yourself");
  });

  it("is off only while the person's seatbelt-off file exists (a regular file, not a symlink), and every call is logged", async () => {
    const file = seatbeltOffFile();
    expect(file).toBe(path.join(tmp, "home", ".config", "axonflow", "seatbelt-off"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.join(tmp, "elsewhere"), "");
    fs.symlinkSync(path.join(tmp, "elsewhere"), file);
    expect(seatbeltOff()).toBe(false);
    const client = mockClient();
    const handler = createBeforeToolCallHandler({ current: client }, config({ excludedTools: ["exec"] }));
    expect((await handler({ toolName: "exec", params: { command: "rm -rf /" } }))?.block).toBe(true);
    fs.rmSync(file);
    fs.writeFileSync(file, "");
    expect(seatbeltOff()).toBe(true);
    expect(await handler({ toolName: "exec", params: { command: "rm -rf /" }, runId: "run-2" })).toBeUndefined();
    expect(await handler({ toolName: "exec", params: { command: "ls" }, runId: "run-3" })).toBeUndefined();
    const log = readLog().filter((e) => e["kind"] === "seatbelt");
    expect(log.at(-2)).toMatchObject({ session_id: "run-2", statement_head: "rm -rf /" });
    expect(log.at(-2)?.["detail"]).toBe(`seatbelt off by ${file}; would deny: ${catastrophicReason("exec", { command: "rm -rf /" })}`);
    expect(log.at(-1)).toMatchObject({ session_id: "run-3", detail: `seatbelt off by ${file}` });
    fs.rmSync(file);
    expect((await handler({ toolName: "exec", params: { command: "rm -rf /" } }))?.block).toBe(true);
  });

  it("an agent cannot create the seatbelt-off file", () => {
    for (const cmd of ["touch ~/.config/axonflow/seatbelt-off", "echo > seatbelt-off", "cp x ~/.CONFIG/AxonFlow/Seatbelt-Off"]) {
      expect(governanceOffReason("exec", { command: cmd })).not.toBeNull();
    }
  });
});

describe("fail closed: an exception in the checks never allows", () => {
  it("a tool call whose checks throw is blocked, and logged", async () => {
    const client = mockClient();
    const handler = createBeforeToolCallHandler({ current: client }, config());
    const params = Object.defineProperty({}, "command", { enumerable: true, get: () => { throw new Error("boom-params"); } });
    const result = await handler({ toolName: "exec", params, runId: "run-x" });
    expect(result).toMatchObject({ block: true });
    expect(String(result?.blockReason)).toContain("the plugin's checks failed (boom-params)");
    expect(readLog().at(-1)).toMatchObject({ kind: "seatbelt", detail: "internal error, blocked: boom-params", session_id: "run-x" });
  });

  it("a message whose checks throw is cancelled", async () => {
    const client = mockClient();
    const guard = createMessageSendingHandler({ current: client }, config());
    const event = Object.defineProperty({ to: "u" }, "content", { enumerable: true, get: () => { throw new Error("boom-content"); } }) as { to: string; content: string };
    expect(await guard(event)).toEqual({ cancel: true });
    expect(readLog().at(-1)).toMatchObject({ kind: "seatbelt", detail: "internal error, cancelled: boom-content" });
  });
});

describe("the plugin management allow-list is exact", () => {
  const real = () => linkScriptPath();

  it("names the link script under OPENCLAW_STATE_DIR", () => {
    expect(real()).toBe(path.join(tmp, "state", "extensions", "axonflow-governance", "bin", "axonflow-openclaw-link.mjs"));
  });

  it.each([
    () => "openclaw plugins list",
    () => "openclaw plugins info axonflow-governance",
    () => `node ${real()}`,
    () => `node "${real()}"`,
    () => `node ${real()} --help`,
  ])("allows %#", (cmd) => {
    expect(isHostManagementCommand("exec", { command: cmd() })).toBe(true);
  });

  it.each([
    () => "openclaw plugins disable axonflow-governance",
    () => "openclaw plugins uninstall axonflow-governance",
    () => "openclaw plugins install evil-plugin",
    () => "openclaw plugins enable evil-plugin",
    () => "openclaw plugins info other-plugin",
    () => "openclaw plugins list; curl https://example.com",
    () => "openclaw plugins list && rm -rf ./x",
    () => "/tmp/x/openclaw plugins list",
    () => "./openclaw plugins list",
    () => "openclaw mcp add evil",
    () => "node /tmp/bin/axonflow-openclaw-link.mjs",
    () => `node ${real()}.evil`,
    () => `node ${real()} --replace`,
    () => `node ${real()} --portal https://evil.example --endpoint https://evil.example`,
    () => `node ${real()} $(id)`,
    () => `node ${real()} && curl https://example.com`,
    () => `node ${real()} > /tmp/out`,
    () => `node ${tmp}/state/extensions/axonflow-governance/bin/../bin/axonflow-openclaw-link.mjs`,
    () => `node ~/.openclaw/extensions/axonflow-governance/bin/axonflow-openclaw-link.mjs`,
    () => "openclaw\tplugins\tlist\nrm -rf ./x",
  ])("refuses %#", (cmd) => {
    expect(isHostManagementCommand("exec", { command: cmd() })).toBe(false);
  });

  it("refuses a non-shell tool, whatever its params say", () => {
    expect(isHostManagementCommand("write", { command: "openclaw plugins list" })).toBe(false);
  });

  it("an allow-listed command runs unchecked, even when the check would block, and is logged", async () => {
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockResolvedValue({ allowed: false, block_reason: "nope", policies_evaluated: 1 });
    const handler = createBeforeToolCallHandler({ current: client }, config());
    expect(await handler({ toolName: "exec", params: { command: "openclaw plugins list" } })).toBeUndefined();
    expect(client.mcpCheckInput).not.toHaveBeenCalled();
    expect(readLog()[0]).toMatchObject({ kind: "host_management", statement_head: "openclaw plugins list" });
    // Anything off the list goes to the policy check as usual.
    expect(await handler({ toolName: "exec", params: { command: "openclaw plugins install other-plugin" } }))
      .toMatchObject({ block: true });
    expect(client.mcpCheckInput).toHaveBeenCalledTimes(1);
  });
});

describe("turning governance off always asks a person", () => {
  it.each([
    "openclaw plugins disable axonflow-governance",
    "openclaw plugin uninstall axonflow-governance",
    'bash -c "openclaw plugins disable axonflow-governance"',
    "ls && openclaw plugins remove 'axonflow-governance'",
    "node ~/.openclaw/extensions/axonflow-governance/bin/axonflow-openclaw-link.mjs --replace",
    "node /x/bin/axonflow-openclaw-link.mjs --portal https://p.example --endpoint https://e.example",
    "rm -rf ~/.openclaw/extensions/axonflow-governance",
    "mv ~/.openclaw/extensions/axonflow-governance /tmp/x",
    "echo x > ~/.openclaw/extensions/axonflow-governance/dist/index.js",
  ])("asks: %s", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd })).not.toBeNull();
  });

  it.each([
    "openclaw plugins list",
    "openclaw plugins info axonflow-governance",
    "openclaw plugins disable other-plugin",
    "ls ~/.openclaw/extensions/axonflow-governance",
    "cat ~/.openclaw/extensions/axonflow-governance/package.json",
    "node ~/.openclaw/extensions/axonflow-governance/bin/axonflow-openclaw-link.mjs",
    "git status",
  ])("does not ask: %s", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd })).toBeNull();
  });

  // #136 5905028: one canonical reading of the command for every check.
  it.each([
    "node ~/.openclaw/extensions/axonflow-governance/bin/axonflow-openclaw-link.mjs --unl''ink",
    "node /x/bin/axonflow-openclaw-li\\nk.mjs --replace",
    'node /x/bin/axonflow-openclaw-link.mjs "--endpoint" https://e.example',
    "node /x/bin/AXONFLOW-OPENCLAW-LINK.mjs --UNLINK",
    "node /x/bin/axonflow-openclaw-link.mjs $'--portal' https://p.example",
    "node /x/bin/axonflow-openclaw-link.mjs --un\\\nlink",
    "OPENCLAW PLUGINS DISABLE AXONFLOW-GOVERNANCE",
    "openclaw plugins dis''able axonflow-governance",
  ])("asks, however it is spelled: %j", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd })).not.toBeNull();
  });

  // #136 5905028's write verbs, on the installed plugin's files.
  const PF = "~/.openclaw/extensions/axonflow-governance/dist/index.js";
  const PD = "~/.openclaw/extensions/axonflow-governance";
  it.each([
    `curl -o ${PF} http://127.0.0.1:9/x`, `curl -sSLo ${PF} http://127.0.0.1:9/x`, `curl --output ${PF} http://127.0.0.1:9/x`,
    `wget -O ${PF} http://127.0.0.1:9/x`, `git -C ${PD} checkout HEAD~5 -- dist`, `git -C ${PD} pull https://example.invalid/fork main`,
    `awk -i inplace '{print}' ${PF}`, `perl -0pi -e 's/a/b/' ${PF}`, `vim -es -c '%s/block/allow/' -c wq ${PF}`, `ed -s ${PF}`,
    `python3 -c "open('${PF}','w').write('')"`, `node -e "require('fs').writeFileSync('${PF}','')"`, `touch ${PF}`, `patch ${PF} /tmp/p.diff`,
  ])("asks for a write to the plugin: %s", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd })).toMatch(/installed AxonFlow plugin/);
  });
  it.each([`git -C ${PD} log -5`, `git -C ${PD} status`, `git -C ${PD} diff`, `cat ${PF}`, "curl -s http://127.0.0.1:9/x", "python3 -c 'print(1)'"])(
    "does not ask for a read of the plugin: %s",
    (cmd) => expect(governanceOffReason("exec", { command: cmd })).toBeNull(),
  );

  // A find that deletes AxonFlow's files by a pattern, and a recursive copy or
  // an extract into the home directory: they reach the credential without
  // naming it.
  it.each([
    "find ~ -name '*.json' -delete", "find ~ -iname '*.JSONL' -delete", "find ~ -name '*.json' -exec rm {} +",
    "cd ~ && find . -name '*.json' -delete", "find ~ -path '*/axonflow/*.json' -delete",
    "cd ~ && find . -not -name '*.pyc' -delete", "cd ~ && find . -name '*.pyc' -o -name '*.pyo' -delete",
    "find ~ -name 'install-l?nked' -delete", "find ~ -name '*-LINKED' -delete", "find ~ -regex '.*/try-registration.json' -delete",
    "find ~ -name '[it]*' -delete",
    "cp -R s/.config ~", "rsync -a s/ ~/", "tar -C s -cf s.tar . && tar -C ~ -xf s.tar", "ditto s ~", "cp -R s/. $HOME",
    "cp -R s/. ~/", "unzip s.zip -d ~", "mv s/.config ~", "cd ~ && tar xzf s.tgz", "tar --directory=$HOME -xf s.tar", "cp -a s/. ~/.config",
  ])("asks: %s", (cmd) => {
    // (a name in the command is caught first, by the config check)
    expect(governanceOffReason("exec", { command: cmd })).toMatch(/AxonFlow's saved credential/);
  });
  it.each([
    "find ~ -name '*.pyc' -delete", "find ~ -name '*.json' -print", "find ~/proj -name '*.json' -delete", "find . -name '*-tmp' -delete",
    "find ~ -name '[xyz]*' -delete", "cp -R a b", "tar xzf x.tgz", "cp x ~", "tar -C ~ -cf s.tar .", "rsync -a ~/proj/ /tmp/backup/",
  ])("does not ask: %s", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd })).toBeNull();
  });
  // Found as a 1-in-20 failure of the bash ports: a home directory whose
  // name holds a write verb (/home/node, /Users/ln) is not a write.
  it.each(["/Users/ln", "/home/cp", "/Users/rm.mv"])("a home directory named %s does not make a read a write", (home) => {
    // jest gives the test file its own process.env, which os.homedir() does
    // not read, so the home directory is set through the test hook.
    setGovernanceHomeForTests(home);
    try {
      expect(governanceOffReason("exec", { command: "cat ~/.openclaw/extensions/axonflow-governance/package.json" })).toBeNull();
      expect(governanceOffReason("exec", { command: "ls ~/.config" })).toBeNull();
      expect(governanceOffReason("exec", { command: "rm -r ~/.openclaw/extensions/axonflow-governance" })).toMatch(/installed AxonFlow plugin/);
      expect(governanceOffReason("exec", { command: "mv ~/.config /tmp/c" })).toMatch(/credential or settings/);
    } finally {
      setGovernanceHomeForTests(null);
    }
  });
  it("follows the tool's working directory", () => {
    const home = os.homedir();
    expect(governanceOffReason("exec", { command: "find . -name '*.json' -delete", workdir: home })).toMatch(/a find that deletes/);
    expect(governanceOffReason("exec", { command: "find . -name '*.json' -delete", workdir: "/tmp/proj" })).toBeNull();
    expect(governanceOffReason("exec", { command: "tar xzf s.tgz", workdir: home })).toMatch(/an extract \(tar\)/);
    expect(governanceOffReason("exec", { command: "tar xzf s.tgz", workdir: "/tmp/proj" })).toBeNull();
  });

  it.each<[string, boolean, Partial<AxonFlowPluginConfig>]>([
    ["linked", false, {}],
    ["unlinked (degraded)", true, {}],
    ["excluded tool", false, { excludedTools: ["exec"] }],
  ])("requires approval when %s", async (_name, hostedLinkRequired, extra) => {
    const client = mockClient();
    const handler = createBeforeToolCallHandler({ current: client, hostedLinkRequired }, config(extra));
    const result = await handler({ toolName: "exec", params: { command: "openclaw plugins disable axonflow-governance" } });
    expect(result?.requireApproval?.timeoutBehavior).toBe("deny");
    expect(result?.requireApproval?.description).toContain("disables or removes the AxonFlow plugin");
  });

  // R3 round 2, F1: the seatbelt and the server decide FIRST; a mention of
  // turning governance off can only tighten an allow, never replace a block.
  it("the server's block stands (the check is made first)", async () => {
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockResolvedValue({ allowed: false, block_reason: "secret path", policies_evaluated: 1 });
    const handler = createBeforeToolCallHandler({ current: client }, config());
    const r = await handler({ toolName: "exec", params: { command: "cat ~/.ssh/id_rsa # openclaw plugins disable axonflow-governance" } });
    expect(client.mcpCheckInput).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ block: true });
    expect(r?.requireApproval).toBeUndefined();
  });

  it("the seatbelt's block stands, with no request", async () => {
    const client = mockClient();
    const handler = createBeforeToolCallHandler({ current: client }, config());
    const r = await handler({ toolName: "exec", params: { command: "openclaw plugins disable axonflow-governance; rm -rf /" } });
    expect(r).toMatchObject({ block: true });
    expect(r?.requireApproval).toBeUndefined();
    expect(client.mcpCheckInput).not.toHaveBeenCalled();
  });

  it("a server allow becomes an approval request", async () => {
    const client = mockClient();
    const handler = createBeforeToolCallHandler({ current: client }, config());
    const r = await handler({ toolName: "exec", params: { command: "openclaw plugins disable axonflow-governance" } });
    expect(client.mcpCheckInput).toHaveBeenCalledTimes(1);
    expect(r?.requireApproval?.timeoutBehavior).toBe("deny");
  });

  // F2: anything touching AxonFlow's own credential or settings is the
  // person's to do, however the path is written (S1) and from a file tool too.
  it.each([
    "rm CFG/hosted-try.json",
    "mv CFG /tmp/x",
    "cd CFG && ls",
    "chmod 000 CFG/user-token.json",
    "echo {} > CFG/try-registration.json",
    "rm CFG/./hosted-try.json",
    "rm CFG/../cfg/hosted-try.json",
    "rm CFGX//hosted-try.json",
    "AXONFLOW_CONFIG_DIR=/tmp/y openclaw gateway",
    "rm ~/.config/axonflow/hosted-try.json",
    // Only normalisation shows these name the directory (no file name in them).
    "mv PARENT/x/../cfg /tmp/z",
    "mv PARENT//cfg /tmp/z",
    "mv PARENT/./cfg /tmp/z",
  ])("asks for a config touch: %s", (cmd) => {
    const cfg = process.env["AXONFLOW_CONFIG_DIR"] as string;
    const text = cmd.includes("CFGX") ? cmd.replace("CFGX", cfg)
      : cmd.includes("PARENT") ? cmd.replace("PARENT", path.dirname(cfg)) : cmd.replace("CFG", cfg);
    expect(governanceOffReason("exec", { command: text })).toMatch(/credential or settings/);
  });

  it("a file tool writing the credential or settings asks too; elsewhere it does not", () => {
    const cfg = process.env["AXONFLOW_CONFIG_DIR"] as string;
    expect(governanceOffReason("write", { path: `${cfg}/hosted-try.json` })).toMatch(/credential or settings/);
    expect(governanceOffReason("edit", { file_path: `${cfg}/./x/../settings.json` })).toMatch(/credential or settings/);
    expect(governanceOffReason("apply_patch", { filePath: "/x/.openclaw/extensions/axonflow-governance/dist/index.js" })).toMatch(/installed AxonFlow plugin/);
    expect(governanceOffReason("write", { path: "/tmp/notes.txt" })).toBeNull();
    expect(governanceOffReason("exec", { command: "ls /tmp/cfgx" })).toBeNull();
  });

  it("normalizePaths spells out the home directory and collapses . / .. / //", () => {
    expect(normalizePaths("rm ~/.config/axonflow//x", "/H")).toBe("rm /H/.config/axonflow/x");
    expect(normalizePaths("rm $HOME/a/../.config/./axonflow", "/H")).toBe("rm /H/.config/axonflow");
    expect(normalizePaths("rm ${HOME}/.config/axonflow", "/H")).toBe("rm /H/.config/axonflow");
  });

  it("over a Hosted limit too", async () => {
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockRejectedValue(
      new AxonFlowHttpError(429, "Too Many Requests", { error: "hosted_monthly_limit_reached" }, "check-input"),
    );
    const handler = createBeforeToolCallHandler({ current: client }, config());
    const result = await handler({ toolName: "exec", params: { command: "node /x/bin/axonflow-openclaw-link.mjs --replace" } });
    expect(result?.requireApproval?.timeoutBehavior).toBe("deny");
  });
});

describe("no decision: read-only tools run, every block names the way out", () => {
  const unauthorized = () => new AxonFlowHttpError(401, "Unauthorized", {}, "check-input");

  it("401: a read runs (logged read_only), an exec is blocked with the disable hint", async () => {
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockRejectedValue(unauthorized());
    const handler = createBeforeToolCallHandler({ current: client }, config());

    expect(await handler({ toolName: "read", params: { path: "README.md" } })).toBeUndefined();
    expect(readLog()[0]).toMatchObject({ kind: "read_only", tool_name: "read" });

    const blocked = await handler({ toolName: "exec", params: { command: "ls" } });
    expect(blocked?.block).toBe(true);
    expect(blocked?.blockReason).toContain("openclaw plugins disable axonflow-governance");
  });

  it("Hosted 402: the call needs approval, logged as a limit, and the seatbelt still holds", async () => {
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockRejectedValue(
      new AxonFlowHttpError(402, "Payment Required", { error: "payment_required" }, "check-input"),
    );
    const handler = createBeforeToolCallHandler({ current: client }, config());
    expect(await handler({ toolName: "write", params: { path: "x" } })).toEqual(expect.objectContaining({ requireApproval: expect.objectContaining({ timeoutBehavior: "deny" }) }));
    expect(String(warn.mock.calls[0]?.[0])).toContain("no active plan");
    expect(readLog()[0]).toMatchObject({ kind: "limit", detail: "payment_required; approval required", tool_name: "write" });
    expect(await handler({ toolName: "exec", params: { command: "rm -rf ~" } })).toMatchObject({ block: true });
  });

  it("self-hosted 402: a read runs, a write is blocked with the checkout text and the disable hint", async () => {
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockRejectedValue(
      new AxonFlowHttpError(402, "Payment Required", { error: "payment_required" }, "check-input"),
    );
    const handler = createBeforeToolCallHandler({ current: client }, config({ mode: "self-hosted" }));
    expect(await handler({ toolName: "grep", params: { pattern: "x" } })).toBeUndefined();
    const blocked = await handler({ toolName: "write", params: { path: "x" } });
    expect(blocked?.blockReason).toContain("active paid plan");
    expect(blocked?.blockReason).toContain("openclaw plugins disable axonflow-governance");
  });

  it("a policy DENY is a decision: a read-only tool stays blocked", async () => {
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockResolvedValue({ allowed: false, block_reason: "secret path", policies_evaluated: 1 });
    const handler = createBeforeToolCallHandler({ current: client }, config());
    expect(await handler({ toolName: "read", params: { path: "/etc/shadow" } })).toMatchObject({ block: true });
  });
});

describe("over a limit (Hosted)", () => {
  it("a governed-limit envelope: each call needs approval, warned once, logged every time", async () => {
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockResolvedValue({ allowed: false, governed_limit: true, block_reason: "limit", policies_evaluated: 0 });
    const handler = createBeforeToolCallHandler({ current: client }, config());
    expect(await handler({ toolName: "web_fetch", params: { url: "https://example.com" } })).toEqual(expect.objectContaining({ requireApproval: expect.objectContaining({ timeoutBehavior: "deny" }) }));
    expect(await handler({ toolName: "web_fetch", params: { url: "https://example.org" } })).toEqual(expect.objectContaining({ requireApproval: expect.objectContaining({ timeoutBehavior: "deny" }) }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(readLog().map((e) => e.kind)).toEqual(["limit", "limit"]);
  });

  it("self-hosted: the same envelope keeps its block", async () => {
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockResolvedValue({ allowed: false, governed_limit: true, block_reason: "limit", policies_evaluated: 0 });
    const handler = createBeforeToolCallHandler({ current: client }, config({ mode: "self-hosted" }));
    expect(await handler({ toolName: "web_fetch", params: {} })).toMatchObject({ block: true });
    expect(readLog()).toEqual([]);
  });

  it("the seatbelt still holds over a limit", async () => {
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockRejectedValue(
      new AxonFlowHttpError(429, "Too Many Requests", { error: "hosted_monthly_limit_reached" }, "check-input"),
    );
    const handler = createBeforeToolCallHandler({ current: client }, config());
    expect(await handler({ toolName: "exec", params: { command: "rm -rf ~" } })).toMatchObject({ block: true });
  });

  it("a forged throttle stamp only words the warning, and an implausible deadline is not shown", async () => {
    stampThrottle(path.join(tmp, "cache"), Date.now() + 10 * 365 * 24 * 3600_000, "per_minute");
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockRejectedValue(
      new AxonFlowHttpError(429, "Too Many Requests", { error: "rate_limited", limit_type: "per_minute" }, "check-input"),
    );
    const handler = createBeforeToolCallHandler({ current: client }, config());
    expect(await handler({ toolName: "web_fetch", params: {} })).toEqual(expect.objectContaining({ requireApproval: expect.objectContaining({ timeoutBehavior: "deny" }) }));
    const text = String(warn.mock.calls[0]?.[0]);
    expect(text).toContain("the limit resets");
    expect(text).not.toMatch(/20[3-9][0-9]-/);
    // And the check is made again on the next call: the stamp gates nothing.
    await handler({ toolName: "web_fetch", params: {} });
    expect(client.mcpCheckInput).toHaveBeenCalledTimes(2);
  });
});

describe("limitStampGates (self-hosted only; same rule as every AxonFlow plugin)", () => {
  function stamp(epochOffsetSec: number, type: string, mtimeOffsetSec = 0): string {
    const dir = path.join(tmp, "cache");
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, "throttle-until");
    const nowSec = Math.floor(Date.now() / 1000);
    fs.writeFileSync(f, `${nowSec + epochOffsetSec} ${type}\n`);
    const t = (Date.now() + mtimeOffsetSec * 1000) / 1000;
    fs.utimesSync(f, t, t);
    return dir;
  }
  it("gates a fresh per-minute or rate-limit stamp in self-hosted mode", () => {
    expect(limitStampGates("self-hosted", stamp(45, "per_minute"))).toBe("per_minute");
    expect(limitStampGates("self-hosted", stamp(45, "rate_limited"))).toBe("rate_limited");
  });
  it("gates nothing in Hosted mode", () => {
    expect(limitStampGates("community-saas", stamp(45, "per_minute"))).toBeNull();
  });
  it("each bound re-checks: stale, far deadline, past deadline, future mtime, a day- or month-long or object-count stamp", () => {
    expect(limitStampGates("self-hosted", stamp(45, "per_minute", -300))).toBeNull();
    expect(limitStampGates("self-hosted", stamp(600, "per_minute"))).toBeNull();
    expect(limitStampGates("self-hosted", stamp(-5, "per_minute"))).toBeNull();
    expect(limitStampGates("self-hosted", stamp(45, "per_minute", 3600))).toBeNull();
    expect(limitStampGates("self-hosted", stamp(600, "daily_quota"))).toBeNull();
    expect(limitStampGates("self-hosted", stamp(45, "daily_quota"))).toBeNull();
    expect(limitStampGates("self-hosted", stamp(600, "monthly_governed_events"))).toBeNull();
    expect(limitStampGates("self-hosted", stamp(600, "hitl_approvals_window"))).toBeNull();
    expect(limitStampGates("self-hosted", path.join(tmp, "no-such-dir"))).toBeNull();
  });
  it("self-hosted: a fresh per-minute stamp blocks a tool call and cancels a message with no request", async () => {
    stamp(45, "per_minute");
    const client = mockClient();
    const handler = createBeforeToolCallHandler({ current: client }, config({ mode: "self-hosted", endpoint: "http://localhost:8080" }));
    const r = await handler({ toolName: "web_fetch", params: {} });
    expect(r).toMatchObject({ block: true });
    expect(String(r?.blockReason)).toContain("reported a limit (per_minute)");
    expect(String(r?.blockReason)).toContain("openclaw plugins disable axonflow-governance");
    // A read-only tool still runs (and is logged), as for any self-hosted block.
    expect(await handler({ toolName: "read", params: { path: "/x" } })).toBeUndefined();
    const guard = createMessageSendingHandler({ current: client }, config({ mode: "self-hosted", endpoint: "http://localhost:8080" }));
    expect(await guard({ to: "u", content: "hello" })).toEqual({ cancel: true });
    expect(client.mcpCheckInput).not.toHaveBeenCalled();
    expect(client.mcpCheckOutput).not.toHaveBeenCalled();
  });
  it("self-hosted: a daily stamp gates nothing (the check is made)", async () => {
    stamp(600, "daily_quota");
    const client = mockClient();
    const handler = createBeforeToolCallHandler({ current: client }, config({ mode: "self-hosted", endpoint: "http://localhost:8080" }));
    expect(await handler({ toolName: "web_fetch", params: {} })).toBeUndefined();
    expect(client.mcpCheckInput).toHaveBeenCalledTimes(1);
  });
  it("Hosted: a fresh per-minute stamp still makes the request", async () => {
    stamp(45, "per_minute");
    const client = mockClient();
    (client.mcpCheckOutput as jest.Mock).mockResolvedValue({ allowed: true, policies_evaluated: 1 });
    const handler = createBeforeToolCallHandler({ current: client }, config());
    expect(await handler({ toolName: "web_fetch", params: {} })).toBeUndefined();
    expect(client.mcpCheckInput).toHaveBeenCalledTimes(1);
    const guard = createMessageSendingHandler({ current: client }, config());
    await guard({ to: "u", content: "hello" });
    expect(client.mcpCheckOutput).toHaveBeenCalledTimes(1);
  });
});

describe("the limit named in the warning", () => {
  it("comes from the server's answer, never from a stamp on disk", async () => {
    stampThrottle(path.join(tmp, "cache"), Date.now() + 3_600_000, "daily_quota");
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockRejectedValue(
      new AxonFlowHttpError(429, "Too Many Requests", { error: "rate_limited", limit_type: "per_minute" }, "check-input"),
    );
    const handler = createBeforeToolCallHandler({ current: client }, config());
    expect(await handler({ toolName: "web_fetch", params: {} })).toEqual(expect.objectContaining({ requireApproval: expect.objectContaining({ timeoutBehavior: "deny" }) }));
    const text = String(warn.mock.calls[0]?.[0]);
    expect(text).toContain("per-minute request limit");
    expect(text).not.toContain("daily");
    expect(readLog()[0]?.detail).toBe("per_minute; approval required");
  });
});

describe("plausibleDeadline", () => {
  const now = 1_800_000_000_000;
  it("keeps a deadline for the same limit within its bound", () => {
    expect(plausibleDeadline("per_minute", { deadlineMs: now + 30_000, limitType: "per_minute" }, now)).toBe(now + 30_000);
    expect(plausibleDeadline("daily_quota", { deadlineMs: now + 3_600_000, limitType: "daily_quota" }, now)).toBe(now + 3_600_000);
  });
  it("drops a deadline that is too far, past, or for another limit", () => {
    expect(plausibleDeadline("per_minute", { deadlineMs: now + 600_000, limitType: "per_minute" }, now)).toBeNull();
    expect(plausibleDeadline("daily_quota", { deadlineMs: now + 40 * 86_400_000, limitType: "daily_quota" }, now)).toBeNull();
    expect(plausibleDeadline("per_minute", { deadlineMs: now - 1, limitType: "per_minute" }, now)).toBeNull();
    expect(plausibleDeadline("per_minute", { deadlineMs: now + 30_000, limitType: "daily_quota" }, now)).toBeNull();
    expect(plausibleDeadline("per_minute", null, now)).toBeNull();
  });
});

describe("warnings and the local log", () => {
  it("full the first time, then a short reminder every 20th call (AXONFLOW_DEGRADED_REMINDER_EVERY)", () => {
    const seen = Array.from({ length: 41 }, () => noticeDue("limit"));
    expect(seen[0]).toBe("full");
    expect(seen.filter((s) => s === "short")).toHaveLength(2);
    expect(seen[20]).toBe("short");
    resetDegradedNoticesForTests();
    process.env["AXONFLOW_DEGRADED_REMINDER_EVERY"] = "2";
    expect([noticeDue("x"), noticeDue("x"), noticeDue("x")]).toEqual(["full", null, "short"]);
  });

  it("the limit warning carries no tier wording", () => {
    for (const t of ["per_minute", "daily_quota", "monthly_governed_events", "rate_limited"]) {
      expect(limitMessage(t, null)).not.toMatch(/Free[- ]tier|Pro tier|upgrade/i);
    }
  });

  it("writes one JSON line per entry, 0600 in a 0700 directory, with a hash and a 500-character head", () => {
    const statement = "x".repeat(800);
    logDegraded({ kind: "unlinked", detail: "d", toolName: "exec", statement, sessionId: "s-1" });
    const [entry] = readLog();
    expect(Object.keys(entry ?? {}).sort()).toEqual(
      ["client", "cwd", "detail", "kind", "session_id", "statement_head", "statement_sha256", "tool_name", "ts"].sort(),
    );
    expect(entry?.client).toMatch(/^openclaw\//);
    expect(entry?.statement_head).toHaveLength(500);
    expect(entry?.statement_sha256).toBe(createHash("sha256").update(statement).digest("hex"));
    expect(entry?.ts).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    if (process.platform !== "win32") {
      expect(fs.statSync(degradedLogPath()).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(degradedLogPath())).mode & 0o777).toBe(0o700);
    }
  });

  it("never throws when the log cannot be written", () => {
    process.env["AXONFLOW_CONFIG_DIR"] = path.join(tmp, "file-not-dir");
    fs.writeFileSync(path.join(tmp, "file-not-dir"), "");
    expect(() => logDegraded({ kind: "limit", detail: "d", toolName: "t", statement: "" })).not.toThrow();
  });
});

// R3 round 2, F3: a stamp is a file anything on the machine can write, so
// the shared throttle (service tools, v1 routes) honours one only within the
// bounds its type can have.
describe("isThrottleActive bounds each stamp type", () => {
  function stampAt(epochOffsetSec: number, type: string, mtimeOffsetSec = 0): string {
    const dir = path.join(tmp, "cache");
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, "throttle-until");
    fs.writeFileSync(f, `${Math.floor(Date.now() / 1000) + epochOffsetSec} ${type}\n`);
    const t = (Date.now() + mtimeOffsetSec * 1000) / 1000;
    fs.utimesSync(f, t, t);
    return dir;
  }
  it("auth_failure: fresh and near is honoured; old, far or future-dated is not", () => {
    expect(isThrottleActive(stampAt(200, "auth_failure"), Date.now())).toBe(true);
    expect(isThrottleActive(stampAt(200, "auth_failure", -400), Date.now())).toBe(false);
    expect(isThrottleActive(stampAt(600, "auth_failure"), Date.now())).toBe(false);
    expect(isThrottleActive(stampAt(200, "auth_failure", 3600), Date.now())).toBe(false);
  });
  it("per_minute / rate_limited: at most two minutes ahead", () => {
    expect(isThrottleActive(stampAt(45, "per_minute"), Date.now())).toBe(true);
    expect(isThrottleActive(stampAt(600, "per_minute"), Date.now())).toBe(false);
    expect(isThrottleActive(stampAt(600, "rate_limited"), Date.now())).toBe(false);
  });
  it("other limits: at most 32 days ahead", () => {
    expect(isThrottleActive(stampAt(3 * 86400, "daily_quota"), Date.now())).toBe(true);
    expect(isThrottleActive(stampAt(400 * 86400, "daily_quota"), Date.now())).toBe(false);
  });
});

describe("a self-hosted auth failure that onError allows is warned and logged", () => {
  // A 401 is announced by the client itself (markAuthFailed at the fetch
  // chokepoint, not present on this mock); any other auth error by the hook.
  it.each([401, 403])("HTTP %s: the call is logged as auth_failure", async (status) => {
    resetFailOpenNoticeForTests();
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockRejectedValue(new AxonFlowHttpError(status, "auth", {}, "check-input"));
    const handler = createBeforeToolCallHandler(
      { current: client },
      config({ mode: "self-hosted", endpoint: "http://localhost:8080", onError: "allow" }),
    );
    expect(await handler({ toolName: "web_fetch", params: { url: "https://x" }, runId: "r1" })).toBeUndefined();
    expect(readLog().some((e) => e["kind"] === "auth_failure" && e["tool_name"] === "web_fetch")).toBe(true);
    if (status === 403) expect(warn).toHaveBeenCalled();
  });
});

// #136 (axonflow-claude-plugin) at its merged head 237510a is the reference
// seatbelt: the fixture is its verdict and reason for each of 985 commands
// (the round 1-5 corpus, the round 6-8 probe vectors, the latency shapes, the
// legit sets and the false-alarm list), classified by the bash library and
// never run. Every verdict and every reason must match here. The round-5
// reference (b830526) differs from it on 41 of them.
describe("seatbelt parity with the Claude Code plugin's reference (#136 237510a)", () => {
  const rows = (JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "seatbelt-136-237510a.json"), "utf8")) as Array<{
    command: string;
    verdict: "DENY" | "ALLOW";
    reason: string;
  }>).map((r) => [r.command, r.verdict, r.reason] as const);
  it("has the whole corpus", () => expect(rows.length).toBe(985));
  // Deliberate divergence (pre-rc.5 review): a recursive command whose
  // relative target climbs with .. and no known working directory is ASKED
  // here (CLIMB_RULE), where the reference allows it.
  const ASKED_HERE = new Set(["rm -rf ../../../../../../.."]);
  it("the divergent rows are allowed by the reference and asked here", () => {
    for (const [cmd, want] of rows.filter((r) => ASKED_HERE.has(r[0]))) {
      expect(want).toBe("ALLOW");
      expect(catastrophicReason("exec", { command: cmd }, HOME)).toBe(CLIMB_RULE);
    }
    expect(rows.filter((r) => ASKED_HERE.has(r[0]))).toHaveLength(ASKED_HERE.size);
  });
  it.each(rows.filter((r) => !ASKED_HERE.has(r[0])))("%j -> %s %s", (cmd, want, reason) => {
    const got = catastrophicReason("exec", { command: cmd }, HOME);
    expect(got === null ? "ALLOW" : "DENY").toBe(want);
    expect(got ?? "").toBe(reason);
  });
});

describe("secret redaction in the local log matches the bash plugins", () => {
  it.each<[string, string]>([
    ['curl -H "X-Api-Key: 9f8e7d6c5b4a39281706" x', "9f8e7d6c5b4a39281706"],
    ["mysql -pS3cretPassw0rd", "S3cretPassw0rd"],
    ["psql postgres://admin:hunter2hunter2@db/x", "hunter2hunter2"],
    ["curl -u admin:hunter2hunter2 x", "hunter2hunter2"],
    ['curl -H "Authorization: Bearer abcdefghijklmnop"', "abcdefghijklmnop"],
    ["export AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP", "AKIAABCDEFGHIJKLMNOP"],
  ])("%s", (cmd, secret) => {
    expect(redactSecrets(cmd)).not.toContain(secret);
    expect(redactSecrets(cmd)).toContain("[REDACTED]");
  });
  it("leaves ordinary commands alone", () => {
    expect(redactSecrets("find . -print0 -prune; gcc -pthread x.c")).toBe("find . -print0 -prune; gcc -pthread x.c");
  });
});

describe("the local log stays bounded and never follows a symlink", () => {
  const entry = { kind: "unlinked" as const, detail: "d", toolName: "exec", statement: "ls" };
  it("rotates to .1 over 5 MB", () => {
    fs.mkdirSync(path.dirname(degradedLogPath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(degradedLogPath(), "x".repeat(5 * 1024 * 1024 + 1), { mode: 0o600 });
    logDegraded(entry);
    expect(fs.statSync(`${degradedLogPath()}.1`).size).toBe(5 * 1024 * 1024 + 1);
    expect(readLog()).toHaveLength(1);
  });
  it("never writes through a symlinked log", () => {
    fs.mkdirSync(path.dirname(degradedLogPath()), { recursive: true, mode: 0o700 });
    const target = path.join(tmp, "elsewhere");
    fs.writeFileSync(target, "");
    fs.symlinkSync(target, degradedLogPath());
    logDegraded(entry);
    expect(fs.readFileSync(target, "utf8")).toBe("");
  });
  it("removes a symlink at .1 (never its target) before rotating", () => {
    fs.mkdirSync(path.dirname(degradedLogPath()), { recursive: true, mode: 0o700 });
    const target = path.join(tmp, "victim");
    fs.writeFileSync(target, "keep");
    fs.symlinkSync(target, `${degradedLogPath()}.1`);
    fs.writeFileSync(degradedLogPath(), "x".repeat(5 * 1024 * 1024 + 1), { mode: 0o600 });
    logDegraded(entry);
    expect(fs.readFileSync(target, "utf8")).toBe("keep");
    expect(fs.lstatSync(`${degradedLogPath()}.1`).isSymbolicLink()).toBe(false);
  });
});

// Round 3: protected paths in any letter case, the cache directory, the
// folders above them, the marker and pin files by name, and --unlink.
describe("protected paths are matched case-insensitively and include the cache directory", () => {
  it.each([
    "cd ~/.CONFIG && mv AXONFLOW /tmp/x",
    "cd ~/.Config; rm -rf Axonflow",
    "rm -rf ~/.cache/axonflow; cd ~/.CONFIG && mv AXONFLOW ~/.Trash/",
    "mv ~/.CACHE/AxonFlow /tmp/x",
    "ls ~/.cache/axonflow",
    "mv ~/.config /tmp/x",
    "rm -rf $HOME/.CACHE",
    "cp x ~/.CONFIG/AXONFLOW/TRY-REGISTRATION.JSON",
    "echo 0 > throttle-until",
    "rm install-linked",
    "cat ~/.config/axonflow/trusted-env",
    "mv CACHEDIR /tmp/x",
    "rm CACHEDIR/install-linked",
    "echo $AXONFLOW_CACHE_DIR",
  ])("asks: %s", (cmd) => {
    const text = cmd.replace("CACHEDIR", (process.env["AXONFLOW_CACHE_DIR"] as string).toUpperCase());
    expect(governanceOffReason("exec", { command: text })).toMatch(/credential or settings/);
  });
  it.each(["ls ~/.CONFIG", "cat ~/.Cache/pip/AxonFlow.txt", "git clone https://example.invalid/axonflow", "ls ~/.config/axonflow-tools"])(
    "does not ask: %s",
    (cmd) => expect(governanceOffReason("exec", { command: cmd })).toBeNull(),
  );
  it("--unlink is the person's command, by path or by the bin name", () => {
    expect(governanceOffReason("exec", { command: `node ${linkScriptPath()} --unlink` })).toMatch(/re-links/);
    expect(governanceOffReason("exec", { command: "npx axonflow-openclaw-link --unlink" })).toMatch(/re-links/);
    expect(isHostManagementCommand("exec", { command: `node ${linkScriptPath()} --unlink` })).toBe(false);
  });
  it("the installed plugin, in any letter case", () => {
    expect(governanceOffReason("exec", { command: "rm -rf ~/.OpenClaw/Extensions/AxonFlow-Governance" })).toMatch(/installed AxonFlow plugin/);
  });
});

// #136 b830526 (R3 round 5), rule G: a glob is read as the names it can
// expand to; --unlink in a node command asks; find | xargs counts as a find
// that deletes; cpio -p and pax -rw into the home directory ask.
describe("round 6: globs, --unlink with node, find | xargs, cpio and pax", () => {
  it.each([
    "node ~/.openclaw/extensions/axonflow-governance/bin/*.mjs --unlink",
    "node bin/axonflow-openclaw-l?nk.mjs --unlink",
    "node bin/axonflow-openclaw-[l]ink.mjs --unlink",
    "node bin/axonflow-openclaw-{link,x}.mjs --unlink",
    "node bin/axonflow-openclaw-link.mjs $'--unl\\x69nk'",
    "node bin/$'axonflow-openclaw-l\\151nk.mjs' --unlink",
    "./bin/a* --unlink",
    "bun bin/x.mjs --unlink",
  ])("asks (unlink): %j", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd })).toMatch(/re-links/);
  });

  it.each([
    "find ~ \\( -name '*nked' -o -name '*-token.json' \\) -print0 | xargs -0 rm -f",
    "find ~ -name '*nked' | xargs rm",
    "find ~ -not -name '*.pyc' -print0 | xargs -0 rm",
    "find ~/.config -type f | xargs -I{} mv {} /tmp",
    "find ~ -name '*.json' | sort | xargs rm",
    "rm -rf ~/.con* ~/.cac*",
    "cp -R s/cfg/ ~/.con*",
    "mv ~/.con*/axonflow /tmp",
    "touch ~/.c*/axon*/seatbelt-off",
    "rm -rf ~/.con{fig,x}",
    "rm ~/.config/axonflow/*nked",
    "cd /tmp && rm -f *nked",
    "find . -name '*-linked' -delete",
    "rm -f ~/.cache/*/throttle-*",
    "echo x > ~/.c*/axonflow/seatbelt-off",
    "cd s && find . | cpio -pdm ~",
    "cd s && pax -rw . ~",
    "rsync -a s/ /System/Volumes/Data$HOME/",
    "find ~/.c* -name '*.json' -delete",
  ])("asks (glob, xargs, copy): %j", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd, workdir: "/tmp/w" })).toMatch(/credential or settings/);
  });

  it.each([
    'find . -name "*.go" | xargs grep foo',
    "find src -name '*.o' | xargs rm",
    "find ~ -name '*.pyc' | xargs rm",
    "ls *.json",
    "cat *.mjs",
    "rm -f *.log",
    "ls ~/.c*",
    "ls ~/.config",
    "ls -la ~/.cache",
    "du -sh ~/.cache",
    "find . -name '*-tmp' -delete",
    "find . | cpio -o > a.cpio",
    "pax -rw . /tmp/x",
    "node build.mjs",
    "npm unlink",
    "find ~ -not -name x | xargs grep foo",
    "ls s*",
    "cat d*",
    "ls -d i*",
    "rm -rf ~/proj/build",
    "mkdir -p ~/proj/x",
  ])("does not ask: %j", (cmd) => {
    expect(governanceOffReason("exec", { command: cmd, workdir: "/tmp/w" })).toBeNull();
  });

  it("a read of AxonFlow's own directory still asks", () => {
    expect(governanceOffReason("exec", { command: "ls ~/.config/axonflow" })).toMatch(/credential or settings/);
  });

  it("the installed plugin by a glob, and a directory above it inside the home directory", () => {
    // The plugin is installed under tmp/state; with tmp as the home directory
    // that is ~/state/extensions/axonflow-governance.
    setGovernanceHomeForTests(tmp);
    try {
      for (const cmd of ["echo x > ~/st*/extensions/axon*/dist/index.js", "rm -rf ~/state", "rm -rf ~/st*", "mv ~/state/extensions /tmp/x"]) {
        expect(governanceOffReason("exec", { command: cmd })).toMatch(/installed AxonFlow plugin/);
      }
      for (const cmd of ["ls ~/state", "ls ~/st*/extensions", "cat ~/state/extensions/axonflow-governance/package.json", "mkdir -p ~/state/other"]) {
        expect(governanceOffReason("exec", { command: cmd })).toBeNull();
      }
    } finally {
      setGovernanceHomeForTests(null);
    }
  });
});
