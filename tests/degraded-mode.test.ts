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
  degradedLogPath,
  governanceOffReason,
  isHostManagementCommand,
  limitMessage,
  linkScriptPath,
  logDegraded,
  noticeDue,
  plausibleDeadline,
  resetDegradedNoticesForTests,
} from "../src/degraded-mode.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { stampThrottle } from "../src/upgrade-prompt.js";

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
  "cat /dev/zero > /dev/disk2", "find / -delete", "find ~ -name x -delete", "find /Users -exec rm -rf {} +",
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
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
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

  it.each<[string, boolean, Partial<AxonFlowPluginConfig>]>([
    ["linked", false, {}],
    ["unlinked (degraded)", true, {}],
    ["excluded tool", false, { excludedTools: ["exec"] }],
  ])("requires approval, with no check, when %s", async (_name, hostedLinkRequired, extra) => {
    const client = mockClient();
    const handler = createBeforeToolCallHandler({ current: client, hostedLinkRequired }, config(extra));
    const result = await handler({ toolName: "exec", params: { command: "openclaw plugins disable axonflow-governance" } });
    expect(result?.requireApproval?.timeoutBehavior).toBe("deny");
    expect(result?.requireApproval?.description).toContain("disables or removes the AxonFlow plugin");
    expect(client.mcpCheckInput).not.toHaveBeenCalled();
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

  it("Hosted 402: the call runs degraded, logged as a limit, and the seatbelt still holds", async () => {
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockRejectedValue(
      new AxonFlowHttpError(402, "Payment Required", { error: "payment_required" }, "check-input"),
    );
    const handler = createBeforeToolCallHandler({ current: client }, config());
    expect(await handler({ toolName: "write", params: { path: "x" } })).toBeUndefined();
    expect(String(warn.mock.calls[0]?.[0])).toContain("no active plan");
    expect(readLog()[0]).toMatchObject({ kind: "limit", detail: "payment_required", tool_name: "write" });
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
  it("a governed-limit envelope runs the call degraded, warned once, logged every time", async () => {
    const client = mockClient();
    (client.mcpCheckInput as jest.Mock).mockResolvedValue({ allowed: false, governed_limit: true, block_reason: "limit", policies_evaluated: 0 });
    const handler = createBeforeToolCallHandler({ current: client }, config());
    expect(await handler({ toolName: "web_fetch", params: { url: "https://example.com" } })).toBeUndefined();
    expect(await handler({ toolName: "web_fetch", params: { url: "https://example.org" } })).toBeUndefined();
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
    expect(await handler({ toolName: "web_fetch", params: {} })).toBeUndefined();
    const text = String(warn.mock.calls[0]?.[0]);
    expect(text).toContain("the limit resets");
    expect(text).not.toMatch(/20[3-9][0-9]-/);
    // And the check is made again on the next call: the stamp gates nothing.
    await handler({ toolName: "web_fetch", params: {} });
    expect(client.mcpCheckInput).toHaveBeenCalledTimes(2);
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
    expect(await handler({ toolName: "web_fetch", params: {} })).toBeUndefined();
    const text = String(warn.mock.calls[0]?.[0]);
    expect(text).toContain("per-minute request limit");
    expect(text).not.toContain("daily");
    expect(readLog()[0]?.detail).toBe("per_minute");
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
