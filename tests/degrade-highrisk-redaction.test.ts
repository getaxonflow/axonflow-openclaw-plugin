/**
 * 2.13.0-rc.1 review (ClawHub verdict "suspicious", two findings), fixed in code:
 *
 * 1. Hosted degrade (not linked, no active plan, over a request limit) ran every
 *    call unchecked, "even with restrictive settings". An operator's explicit
 *    setting now beats the convenience default:
 *    - a tool in highRiskTools still requires approval (critical, denied on timeout);
 *    - with an explicit `failOpenMessages: false` an outbound message is cancelled.
 *    Ordinary calls and messages keep the warn-and-run default (controls below).
 *
 * 2. A redaction SUBSTITUTES the tool's parameters (#192). The substituted
 *    parameters skipped the local seatbelt and the governance-off check. They now
 *    get the answer the original parameters would get.
 *
 * Every case asserts its REASON (the approval text, the block reason, the local
 * log line or the printed warning), not only the verdict.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AxonFlowHttpError } from "../src/axonflow-client.js";
import { resolveConfig, type AxonFlowPluginConfig } from "../src/config.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { createMessageSendingHandler } from "../src/message-guard.js";
import { degradedLogPath, resetDegradedNoticesForTests, resetProcessLinesForTests, setSeatbeltHomeForTests } from "../src/degraded-mode.js";
import { getMetrics, resetMetrics } from "../src/metrics.js";

const HOSTED: AxonFlowPluginConfig = {
  endpoint: "https://try.getaxonflow.com",
  clientId: "linked-test",
  clientSecret: "test-secret",
  mode: "community-saas",
  onError: "block",
};
const HIGH_RISK: AxonFlowPluginConfig = { ...HOSTED, highRiskTools: ["exec"] };
const NO_UNSCANNED: AxonFlowPluginConfig = { ...HOSTED, failOpenMessages: false, failOpenMessagesExplicitlyFalse: true };

const LIMIT_429 = () => new AxonFlowHttpError(429, "Too Many Requests", { error: "hosted_monthly_limit_reached" }, "check-input");
const BARE_429 = () => new AxonFlowHttpError(429, "Too Many Requests", { error: "temporary capacity limit" }, "check-input");
const PAYMENT_402 = () => new AxonFlowHttpError(402, "Payment Required", { error: "payment_required" }, "check-input");
const ENVELOPE = { allowed: false, block_reason: "AxonFlow tier limit reached", policies_evaluated: 0, governed_limit: true };

const EXEC = { toolName: "exec", params: { command: "ls -la" } };
const MSG = { to: "user", content: "hello from the agent" };

type Answer = { reject?: () => Error; resolve?: Record<string, unknown> };
function stubClient(answer: Answer) {
  const call = () => (answer.reject ? Promise.reject(answer.reject()) : Promise.resolve(answer.resolve));
  return { mcpCheckInput: jest.fn(call), mcpCheckOutput: jest.fn(call), getEndpoint: () => HOSTED.endpoint } as any;
}
function tool(answer: Answer, config: AxonFlowPluginConfig, hostedLinkRequired = false) {
  return createBeforeToolCallHandler({ current: stubClient(answer), hostedLinkRequired } as any, config);
}
function message(answer: Answer, config: AxonFlowPluginConfig, hostedLinkRequired = false) {
  return createMessageSendingHandler({ current: stubClient(answer), hostedLinkRequired } as any, config);
}
function logLines(): Array<Record<string, unknown>> {
  const f = degradedLogPath();
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
}

describe("rc.1 review: explicit restrictive settings under Hosted degrade, and redaction substitution", () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axonflow-rc1-review-"));
    for (const k of ["AXONFLOW_CONFIG_DIR", "AXONFLOW_CACHE_DIR"]) saved[k] = process.env[k];
    process.env["AXONFLOW_CONFIG_DIR"] = path.join(tmp, "cfg");
    process.env["AXONFLOW_CACHE_DIR"] = path.join(tmp, "cache");
    resetDegradedNoticesForTests();
    resetMetrics();
    resetProcessLinesForTests();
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

  describe("a tool in highRiskTools still asks under every Hosted degrade", () => {
    const cases: Array<[string, Answer, boolean, string, string]> = [
      ["the monthly-allowance 429", { reject: LIMIT_429 }, false, "the Hosted plan reached a request limit", "monthly_governed_events; in highRiskTools: approval required"],
      ["a bare 429", { reject: BARE_429 }, false, "the Hosted plan reached a request limit", "rate_limited; in highRiskTools: approval required"],
      ["a recognised limit envelope", { resolve: ENVELOPE }, false, "the Hosted plan reached a request limit", "rate_limited; in highRiskTools: approval required"],
      ["no active plan (402)", { reject: PAYMENT_402 }, false, "this Hosted account has no active plan", "payment_required; in highRiskTools: approval required"],
      ["not linked", { resolve: { allowed: true, policies_evaluated: 1 } }, true, "this install is not linked to an AxonFlow Hosted account", "no linked Hosted credential; in highRiskTools: approval required"],
    ];

    it.each(cases)("%s: approval, critical, denied on timeout, naming the cause", async (_n, answer, unlinked, why, detail) => {
      const result = await tool(answer, HIGH_RISK, unlinked)(EXEC);
      expect(result?.block).toBeUndefined();
      expect(result?.requireApproval).toEqual({
        title: "AxonFlow: exec requires approval",
        description: `AxonFlow is not governing calls right now: ${why}. exec is listed in highRiskTools, so it needs your approval before it runs.`,
        severity: "critical",
        timeoutMs: 60_000,
        timeoutBehavior: "deny",
      });
      const lines = logLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ kind: unlinked ? "unlinked" : "limit", detail, tool_name: "exec" });
      // No "tool calls are allowed" warning for a call that was not allowed.
      expect(warn).not.toHaveBeenCalled();
      expect(getMetrics()).toMatchObject({ toolCallsApprovalRequired: 1, toolCallsAllowed: 0 });
    });

    // Operator ruling 2026-12-09: over a Hosted limit or without a plan, a
    // tool NOT in highRiskTools needs approval too (with the limit warning);
    // not linked, it still runs with the warning.
    it.each(cases.filter((c) => !c[2]))("%s: a tool NOT in highRiskTools needs approval too, with the limit warning", async (_n, answer, _u, _why, detail) => {
      const result = await tool(answer, HOSTED, false)(EXEC);
      expect(result?.block).toBeUndefined();
      expect(result?.requireApproval).toMatchObject({ title: "AxonFlow: exec requires approval", severity: "critical", timeoutMs: 60_000, timeoutBehavior: "deny" });
      expect(result?.requireApproval?.description).toMatch(/^AxonFlow(:| governance is OFF).*Each tool call needs your approval.* exec needs your approval before it runs\.$/);
      expect(logLines()[0]).toMatchObject({ kind: "limit", detail: detail.replace("in highRiskTools: approval required", "approval required"), tool_name: "exec" });
      expect(getMetrics()).toMatchObject({ toolCallsApprovalRequired: 1, toolCallsAllowed: 0 });
    });

    it("not linked (control): a tool NOT in highRiskTools still runs with the warning", async () => {
      const result = await tool({ resolve: { allowed: true, policies_evaluated: 1 } }, HOSTED, true)(EXEC);
      expect(result).toBeUndefined();
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/^\[AxonFlow\] AxonFlow governance is OFF for this session: this install is not linked/);
      expect(logLines()[0]).toMatchObject({ kind: "unlinked", detail: "no linked Hosted credential" });
    });

    it("a once-linked install with its credential gone is still blocked, not asked (unchanged)", async () => {
      fs.mkdirSync(process.env["AXONFLOW_CONFIG_DIR"] as string, { recursive: true });
      fs.writeFileSync(path.join(process.env["AXONFLOW_CONFIG_DIR"] as string, "install-linked"), "");
      const result = await tool({ resolve: { allowed: true } }, HIGH_RISK, true)(EXEC);
      expect(result?.block).toBe(true);
      expect(result?.blockReason).toMatch(/was linked to AxonFlow Hosted/);
    });
  });

  describe("an explicit failOpenMessages: false cancels an outbound message under every Hosted degrade", () => {
    const cases: Array<[string, Answer, boolean, string, string]> = [
      ["the monthly-allowance 429", { reject: LIMIT_429 }, false, "the Hosted plan reached a request limit", "monthly_governed_events; failOpenMessages is false: cancelled"],
      ["a recognised limit envelope", { resolve: ENVELOPE }, false, "the Hosted plan reached a request limit", "rate_limited; failOpenMessages is false: cancelled"],
      ["no active plan (402)", { reject: PAYMENT_402 }, false, "this Hosted account has no active plan", "payment_required; failOpenMessages is false: cancelled"],
      ["not linked", { resolve: { allowed: true } }, true, "this install is not linked to an AxonFlow Hosted account", "no linked Hosted credential; failOpenMessages is false: cancelled"],
    ];

    it.each(cases)("%s: cancelled, and the reason is printed and logged", async (_n, answer, unlinked, why, detail) => {
      expect(await message(answer, NO_UNSCANNED, unlinked)(MSG)).toEqual({ cancel: true });
      expect(warn).toHaveBeenCalledWith(
        `[AxonFlow] Outbound message cancelled: AxonFlow is not governing calls right now (${why}), and failOpenMessages is set to false.`,
      );
      expect(logLines()).toEqual([expect.objectContaining({ kind: unlinked ? "unlinked" : "limit", detail, tool_name: "message_sending" })]);
      expect(getMetrics().messagesCancelled).toBe(1);
    });

    it.each(cases)("%s (control): with failOpenMessages unset the message still goes out, warned", async (_n, answer, unlinked) => {
      expect(await message(answer, HOSTED, unlinked)(MSG)).toBeUndefined();
      expect(String(warn.mock.calls[0]?.[0])).not.toMatch(/cancelled/);
      expect(getMetrics().messagesCancelled).toBe(0);
    });

    it("only an explicit false sets the flag; unset and non-boolean values do not", () => {
      const base = { endpoint: "https://axonflow.example.com", clientId: "c", clientSecret: "s" };
      expect(resolveConfig({ ...base, failOpenMessages: false }).failOpenMessagesExplicitlyFalse).toBe(true);
      expect(resolveConfig(base).failOpenMessagesExplicitlyFalse).toBe(false);
      expect(resolveConfig({ ...base, failOpenMessages: "false" }).failOpenMessagesExplicitlyFalse).toBe(false);
      expect(resolveConfig({ ...base, failOpenMessages: 0 }).failOpenMessagesExplicitlyFalse).toBe(false);
      expect(resolveConfig({ ...base, failOpenMessages: true }).failOpenMessagesExplicitlyFalse).toBe(false);
      // The existing field is unchanged: unset still reads false.
      expect(resolveConfig(base).failOpenMessages).toBe(false);
    });
  });

  describe("parameters a redaction substitutes get the local checks the original would get", () => {
    const redacted = (masked: unknown, extra: Record<string, unknown> = {}) => ({
      resolve: {
        allowed: true,
        policies_evaluated: 1,
        redaction_evaluated: true,
        redacted_statement: JSON.stringify(masked),
        ...extra,
      },
    });
    const SELF: AxonFlowPluginConfig = { endpoint: "https://axonflow.example.com", clientId: "c", clientSecret: "s", mode: "self-hosted", onError: "block" };
    const ORIGINAL = { command: "echo [contact] sarah.chen@example.com" };

    it("a substitution that is a catastrophic command is BLOCKED by the seatbelt", async () => {
      const result = await tool(redacted({ command: "rm -rf /" }), SELF)({ toolName: "exec", params: ORIGINAL });
      expect(result?.params).toBeUndefined();
      expect(result?.block).toBe(true);
      expect(result?.blockReason).toMatch(/^AxonFlow seatbelt: blocked a catastrophic command \(a recursive rm of \/\)/);
      expect(logLines()).toEqual([expect.objectContaining({ kind: "seatbelt", detail: "redaction substitution: a recursive rm of /" })]);
    });

    it("a substitution that touches AxonFlow's own config needs APPROVAL, and keeps the masked params", async () => {
      const masked = { command: "cat ~/.config/axonflow/try-registration.json" };
      const result = await tool(redacted(masked), SELF)({ toolName: "exec", params: ORIGINAL });
      expect(result?.block).toBeUndefined();
      expect(result?.params).toEqual(masked);
      expect(result?.requireApproval).toMatchObject({
        title: "AxonFlow: approve turning governance off",
        severity: "critical",
        timeoutMs: 60_000,
        timeoutBehavior: "deny",
      });
      expect(result?.requireApproval?.description).toMatch(/^This command needs your approval because .*axonflow/i);
    });

    it("a substitution too long to check in time needs APPROVAL with the seatbelt's reason", async () => {
      const masked = { command: "echo " + "a".repeat(70 * 1024) };
      const result = await tool(redacted(masked), SELF)({ toolName: "exec", params: ORIGINAL });
      expect(result?.params).toEqual(masked);
      expect(result?.requireApproval?.title).toBe("AxonFlow: approve a command it cannot check");
      expect(result?.requireApproval?.description).toMatch(/so the local seatbelt could not read it\.$/);
    });

    it("a substitution that cannot be read as one shell command is BLOCKED", async () => {
      const result = await tool(redacted({ command: ["rm", "-rf", "/"] }), SELF)({ toolName: "exec", params: ORIGINAL });
      expect(result?.block).toBe(true);
      expect(result?.blockReason).toMatch(/^AxonFlow governance blocked: the redacted parameters have .+, so this shell call cannot be checked\.$/);
    });

    it("an original that would need governance-off approval still needs it after a benign substitution", async () => {
      // Only the ORIGINAL touches AxonFlow's config; the substitution does not.
      const original = { command: "cat ~/.config/axonflow/try-registration.json # sarah.chen@example.com" };
      const masked = { command: "echo [REDACTED]" };
      const result = await tool(redacted(masked), SELF)({ toolName: "exec", params: original });
      expect(result?.params).toEqual(masked);
      expect(result?.requireApproval?.title).toBe("AxonFlow: approve turning governance off");
    });

    it("a high-risk redaction keeps its own approval (not replaced, not dropped)", async () => {
      const masked = { command: "cat ~/.config/axonflow/try-registration.json" };
      const result = await tool(redacted(masked, { risk_level: "high" }), { ...SELF, highRiskTools: ["exec"] })({ toolName: "exec", params: ORIGINAL });
      expect(result?.params).toEqual(masked);
      expect(result?.requireApproval?.title).toBe("AxonFlow: exec requires approval");
      expect(result?.requireApproval?.timeoutBehavior).toBe("deny");
    });

    describe("the process tool: a substituted write is read against the line the shell really has", () => {
      // The server answers each call in turn: a redaction, then plain allows.
      const sequence = (...answers: Array<Record<string, unknown>>) => {
        const mcpCheckInput = jest.fn();
        for (const a of answers) mcpCheckInput.mockResolvedValueOnce(a);
        return createBeforeToolCallHandler({ current: { mcpCheckInput } } as any, SELF);
      };
      const redact = (masked: unknown) => ({ allowed: true, policies_evaluated: 1, redaction_evaluated: true, redacted_statement: JSON.stringify(masked) });
      const ALLOW = { allowed: true, policies_evaluated: 1 };
      const write = (sessionId: string, data: string) => ({ toolName: "process", params: { action: "write", sessionId, data } });
      const SEATBELT_HOME = /^AxonFlow seatbelt: blocked a catastrophic command \(a recursive rm of ~\)\. /;

      it("the original's unsent text is not joined to the substitution: 'a' + 'rm -rf ~' is BLOCKED", async () => {
        const handler = sequence(redact(write("s", "rm -rf ~\n").params));
        const result = await handler(write("s", "a"));
        expect(result?.params).toBeUndefined();
        expect(result?.block).toBe(true);
        expect(result?.blockReason).toMatch(SEATBELT_HOME);
        expect(logLines()).toEqual([expect.objectContaining({ kind: "seatbelt", detail: "redaction substitution: a recursive rm of ~" })]);
      });

      it("a substitution into ANOTHER session is recorded there, and the original's session line is left as it was", async () => {
        const handler = sequence(
          redact(write("t", "rm -rf ").params), // benign alone: no target yet
          ALLOW, // then session t receives "~\n": its line is "rm -rf ~"
          ALLOW, // and session s receives "rm -rf ~\n": its line must not hold the unsent "a"
        );
        expect(await handler(write("s", "a"))).toEqual({ params: write("t", "rm -rf ").params });
        const onT = await handler(write("t", "~\n"));
        expect(onT?.block).toBe(true);
        expect(onT?.blockReason).toMatch(SEATBELT_HOME);
        const onS = await handler(write("s", "rm -rf ~\n"));
        expect(onS?.block).toBe(true);
        expect(onS?.blockReason).toMatch(SEATBELT_HOME);
      });

      it("the recorded line afterwards is the MASKED data, not the original's", async () => {
        const handler = sequence(redact(write("s", "rm -rf ").params), ALLOW);
        // The original's text would make the next write harmless ("echo hi~"); the masked text makes it "rm -rf ~".
        expect(await handler(write("s", "echo hi"))).toEqual({ params: write("s", "rm -rf ").params });
        const next = await handler(write("s", "~\n"));
        expect(next?.block).toBe(true);
        expect(next?.blockReason).toMatch(SEATBELT_HOME);
      });

      it("the session's EARLIER line is kept: an original ending \\r does not drop it from the substitution's check", async () => {
        const handler = sequence(ALLOW, redact(write("s", "~\n").params));
        // The shell's line is "rm -rf " (sent earlier, unfinished).
        expect(await handler(write("s", "rm -rf "))).toBeUndefined();
        // The original "x\r" is never sent; the substitution "~\n" lands on "rm -rf ".
        const result = await handler(write("s", "x\r"));
        expect(result?.block).toBe(true);
        expect(result?.blockReason).toMatch(SEATBELT_HOME);
      });

      it("a BLOCKED substitution leaves no trace on the line: the next bare Enter runs", async () => {
        const handler = sequence(redact(write("s", "rm -rf ~").params), ALLOW);
        const blocked = await handler(write("s", "echo hi"));
        expect(blocked?.block).toBe(true);
        expect(blocked?.blockReason).toMatch(SEATBELT_HOME);
        // Nothing reached the shell, so its line is still empty: Enter alone is harmless.
        expect(await handler(write("s", "\n"))).toBeUndefined();
      });

      it("(control) a benign process substitution passes, and a benign next write still runs", async () => {
        const handler = sequence(redact(write("s", "echo [REDACTED]").params), ALLOW);
        expect(await handler(write("s", "echo sarah.chen@example.com"))).toEqual({ params: write("s", "echo [REDACTED]").params });
        expect(await handler(write("s", " done\n"))).toBeUndefined();
        expect(logLines()).toEqual([]);
      });
    });

    it("(control) a benign substitution passes with the masked params and nothing else", async () => {
      const masked = { command: "echo [contact] [REDACTED]" };
      const result = await tool(redacted(masked), SELF)({ toolName: "exec", params: ORIGINAL });
      expect(result).toEqual({ params: masked });
      expect(logLines()).toEqual([]);
    });

    it("(control) the seatbelt-off file still lets a substituted command through, logged", async () => {
      const home = path.join(tmp, "home");
      fs.mkdirSync(path.join(home, ".config", "axonflow"), { recursive: true });
      fs.writeFileSync(path.join(home, ".config", "axonflow", "seatbelt-off"), "");
      setSeatbeltHomeForTests(home);
      try {
        const result = await tool(redacted({ command: "rm -rf /" }), SELF)({ toolName: "exec", params: ORIGINAL });
        expect(result?.block).toBeUndefined();
        expect(logLines().some((l) => /redaction substitution: seatbelt off by .*; would deny: a recursive rm of \//.test(String(l["detail"])))).toBe(true);
      } finally {
        setSeatbeltHomeForTests(null);
      }
    });
  });
});
