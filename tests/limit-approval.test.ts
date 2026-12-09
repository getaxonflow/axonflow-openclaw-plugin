/**
 * Operator ruling 2026-12-09 (after the 2.13.0-rc.4 ClawHub verdict): on
 * Hosted, over a request limit (the monthly allowance, any bare 429, a limit
 * envelope) or without an active plan (402), a governed tool call needs native
 * OpenClaw approval instead of running. The prompt carries the warning: the
 * cause and the fix or reset time. Denied on timeout. Logged locally.
 *
 * Controls: a never-linked install still runs with the warning; a once-linked
 * install whose credential is gone still blocks; outbound messages keep their
 * behaviour (sent with the warning); self-hosted keeps its own handling.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AxonFlowHttpError } from "../src/axonflow-client.js";
import type { AxonFlowPluginConfig } from "../src/config.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { createMessageSendingHandler } from "../src/message-guard.js";
import { degradedLogPath, resetDegradedNoticesForTests } from "../src/degraded-mode.js";
import { getMetrics, resetMetrics } from "../src/metrics.js";

const HOSTED: AxonFlowPluginConfig = {
  endpoint: "https://try.getaxonflow.com",
  clientId: "linked-test",
  clientSecret: "test-secret",
  mode: "community-saas",
  onError: "allow",
};
const MONTHLY_429 = () => new AxonFlowHttpError(429, "Too Many Requests", { error: "hosted_monthly_limit_reached" }, "check-input");
const BARE_429 = () => new AxonFlowHttpError(429, "Too Many Requests", { error: "temporary capacity limit" }, "check-input");
const PAYMENT_402 = () => new AxonFlowHttpError(402, "Payment Required", { error: "payment_required" }, "check-input");
const ENVELOPE = { allowed: false, block_reason: "AxonFlow tier limit reached", policies_evaluated: 0, governed_limit: true };

type Answer = { reject?: () => Error; resolve?: Record<string, unknown> };
function stub(answer: Answer) {
  const call = () => (answer.reject ? Promise.reject(answer.reject()) : Promise.resolve(answer.resolve));
  return { mcpCheckInput: jest.fn(call), mcpCheckOutput: jest.fn(call), getEndpoint: () => HOSTED.endpoint } as any;
}
const tool = (a: Answer, cfg = HOSTED, unlinked = false) => createBeforeToolCallHandler({ current: stub(a), hostedLinkRequired: unlinked } as any, cfg);
const message = (a: Answer, cfg = HOSTED) => createMessageSendingHandler({ current: stub(a), hostedLinkRequired: false } as any, cfg);
const logLines = (): Array<Record<string, unknown>> =>
  fs.existsSync(degradedLogPath()) ? fs.readFileSync(degradedLogPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

describe("Hosted limit or no plan: a governed tool call needs approval, with the warning", () => {
  const saved: Record<string, string | undefined> = {};
  let tmp: string;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axonflow-limit-approval-"));
    for (const k of ["AXONFLOW_CONFIG_DIR", "AXONFLOW_CACHE_DIR"]) saved[k] = process.env[k];
    process.env["AXONFLOW_CONFIG_DIR"] = path.join(tmp, "cfg");
    process.env["AXONFLOW_CACHE_DIR"] = path.join(tmp, "cache");
    resetDegradedNoticesForTests();
    resetMetrics();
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

  const LOGGED = () => `Each tool call needs your approval, and calls are logged locally to ${degradedLogPath()}.`;
  const cases: Array<[string, Answer, () => RegExp, string]> = [
    ["the monthly-allowance 429", { reject: MONTHLY_429 },
      () => new RegExp(`^AxonFlow governance is OFF until the start of next month \\(\\d{4}-\\d\\d-01T00:00:00Z\\): the monthly governed-event allowance is used up\\. ${esc(LOGGED())} web_fetch needs your approval before it runs\\.$`),
      "monthly_governed_events; approval required"],
    ["a bare 429", { reject: BARE_429 },
      () => new RegExp(`^AxonFlow governance is OFF until the limit resets: an AxonFlow request limit was reached \\(rate_limited\\)\\. ${esc(LOGGED())} web_fetch needs your approval before it runs\\.$`),
      "rate_limited; approval required"],
    ["a recognised limit envelope", { resolve: ENVELOPE },
      () => new RegExp(`^AxonFlow governance is OFF until the limit resets: an AxonFlow request limit was reached \\(rate_limited\\)\\. ${esc(LOGGED())} web_fetch needs your approval before it runs\\.$`),
      "rate_limited; approval required"],
    ["no active plan (402)", { reject: PAYMENT_402 },
      () => new RegExp(`^AxonFlow governance is OFF: this Hosted account has no active plan\\. ${esc(LOGGED())} To turn governance on, complete checkout in the Hosted Portal: https://portal\\.try\\.getaxonflow\\.com/hosted/start\\. web_fetch needs your approval before it runs\\.$`),
      "payment_required; approval required"],
  ];

  it.each(cases)("%s: approval (critical, denied on timeout) carrying the cause and the fix; logged; warned", async (_n, answer, text, detail) => {
    const result = await tool(answer)({ toolName: "web_fetch", params: { url: "https://example.com" }, runId: "s1" });
    expect(result?.block).toBeUndefined();
    expect(result?.requireApproval).toMatchObject({
      title: "AxonFlow: web_fetch requires approval",
      severity: "critical",
      timeoutMs: 60_000,
      timeoutBehavior: "deny",
    });
    expect(result?.requireApproval?.description).toMatch(text());
    expect(logLines()).toEqual([expect.objectContaining({ kind: "limit", detail, tool_name: "web_fetch", session_id: "s1" })]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(getMetrics()).toMatchObject({ toolCallsApprovalRequired: 1, toolCallsAllowed: 0 });
  });

  it.each(cases)("%s: a read-only tool needs approval too (no exemption)", async (_n, answer) => {
    const result = await tool(answer)({ toolName: "read", params: { path: "README.md" } });
    expect(result?.requireApproval?.title).toBe("AxonFlow: read requires approval");
  });

  it.each(cases)("%s (control): an outbound message still goes out, with the warning", async (_n, answer) => {
    expect(await message(answer)({ to: "user", content: "hello" })).toBeUndefined();
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/^\[AxonFlow\] AxonFlow( governance is OFF|:)/);
  });

  it.each(cases)("%s (control): self-hosted keeps its own handling, never this approval", async (_n, answer) => {
    const result = await tool(answer, { ...HOSTED, mode: "self-hosted" })({ toolName: "web_fetch", params: {} });
    expect(result?.requireApproval?.description ?? "").not.toMatch(/needs your approval before it runs\.$/);
    expect(logLines().filter((l) => String(l["detail"]).endsWith("approval required"))).toEqual([]);
  });

  it("never linked (control): the call still runs with the warning, logged as unlinked", async () => {
    const result = await tool({ resolve: { allowed: true, policies_evaluated: 1 } }, HOSTED, true)({ toolName: "web_fetch", params: {} });
    expect(result).toBeUndefined();
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/^\[AxonFlow\] AxonFlow governance is OFF for this session: this install is not linked/);
    expect(logLines()).toEqual([expect.objectContaining({ kind: "unlinked", detail: "no linked Hosted credential" })]);
  });

  it("once linked, credential gone (control): blocked, not asked", async () => {
    fs.mkdirSync(process.env["AXONFLOW_CONFIG_DIR"] as string, { recursive: true });
    fs.writeFileSync(path.join(process.env["AXONFLOW_CONFIG_DIR"] as string, "install-linked"), "");
    const result = await tool({ resolve: { allowed: true } }, HOSTED, true)({ toolName: "web_fetch", params: {} });
    expect(result?.block).toBe(true);
    expect(result?.blockReason).toMatch(/was linked to AxonFlow Hosted/);
    expect(result?.requireApproval).toBeUndefined();
  });
});
