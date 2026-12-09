import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AxonFlowClient } from "../src/axonflow-client.js";
import type { AxonFlowPluginConfig } from "../src/config.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { createMessageSendingHandler } from "../src/message-guard.js";
import { stampThrottle } from "../src/upgrade-prompt.js";
import { degradedLogPath, resetDegradedNoticesForTests } from "../src/degraded-mode.js";

const baseConfig: AxonFlowPluginConfig = {
  endpoint: "https://try.getaxonflow.com",
  clientId: "linked-test",
  clientSecret: "test-secret",
  mode: "community-saas",
  onError: "block",
};

const legacyLimit = {
  error: "Free tier limit reached",
  limit_type: "feature_pro_only",
  tier: "Free",
  limit: 0,
  remaining: 0,
  resets_at: "2099-12-31T23:59:59Z",
  upgrade: {
    tier: "Pro",
    wording: "Upgrade to use this feature",
    compare_url: "https://getaxonflow.com/pricing/",
    buy_url: "https://buy.stripe.com/example",
  },
};

describe("legacy limit envelopes: Hosted degrades, self-hosted keeps its decision", () => {
  const originalFetch = globalThis.fetch;
  const priorCacheDir = process.env["AXONFLOW_CACHE_DIR"];
  let cacheDir: string;

  let warn: jest.SpyInstance;

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "axonflow-limit-governance-"));
    process.env["AXONFLOW_CACHE_DIR"] = cacheDir;
    resetDegradedNoticesForTests();
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    globalThis.fetch = originalFetch;
    fs.rmSync(cacheDir, { recursive: true, force: true });
    if (priorCacheDir === undefined) delete process.env["AXONFLOW_CACHE_DIR"];
    else process.env["AXONFLOW_CACHE_DIR"] = priorCacheDir;
  });

  it("checks tool policy and outbound content after an unrelated feature limit", async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(legacyLimit), { status: 429 }))
      .mockResolvedValueOnce(Response.json({ allowed: false, block_reason: "policy denied", policies_evaluated: 1 }))
      .mockResolvedValueOnce(Response.json({ allowed: false, block_reason: "PII denied", policies_evaluated: 1 }));
    globalThis.fetch = fetchMock as typeof fetch;
    const client = new AxonFlowClient(baseConfig);

    expect(await client.listRecentDecisionsStrict()).toMatchObject({ kind: "envelope" });
    expect(fs.existsSync(path.join(cacheDir, "throttle-until"))).toBe(true);

    const tool = createBeforeToolCallHandler({ current: client }, baseConfig);
    expect(await tool({ toolName: "web_fetch", params: { url: "https://example.com" } }))
      .toMatchObject({ block: true, blockReason: "policy denied" });
    const message = createMessageSendingHandler({ current: client }, baseConfig);
    expect(await message({ to: "user", content: "sensitive content" })).toEqual({ cancel: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retains configured high-risk approval after a persisted throttle stamp", async () => {
    stampThrottle(cacheDir, Date.now() + 3_600_000, "feature_pro_only");
    const fetchMock = jest.fn().mockResolvedValue(
      Response.json({ allowed: true, policies_evaluated: 1 }),
    );
    globalThis.fetch = fetchMock as typeof fetch;
    const config = { ...baseConfig, highRiskTools: ["payments_refund"] };
    const tool = createBeforeToolCallHandler({ current: new AxonFlowClient(config) }, config);

    expect(await tool({ toolName: "payments_refund", params: { amount: 100 } }))
      .toMatchObject({ requireApproval: { timeoutBehavior: "deny" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  for (const onError of ["allow", "block"] as const) {
    for (const status of [403, 429] as const) {
      it(`Hosted: a current ${status} limit with onError=${onError}: a tool call needs approval, a message goes out; both warned and logged`, async () => {
        const config = { ...baseConfig, onError };
        const fetchMock = jest.fn().mockImplementation(async () =>
          new Response(JSON.stringify(legacyLimit), { status }),
        );
        globalThis.fetch = fetchMock as typeof fetch;
        const client = new AxonFlowClient(config);
        const before = fs.existsSync(degradedLogPath()) ? fs.readFileSync(degradedLogPath(), "utf8").length : 0;

        const tool = createBeforeToolCallHandler({ current: client }, config);
        expect(await tool({ toolName: "web_fetch", params: {} })).toEqual(expect.objectContaining({ requireApproval: expect.objectContaining({ title: "AxonFlow: web_fetch requires approval", timeoutBehavior: "deny" }) }));
        const message = createMessageSendingHandler({ current: client }, config);
        expect(await message({ to: "user", content: "sensitive content" })).toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(2);
        // One full warning for the session (both calls share the limit kind).
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain("AxonFlow governance is OFF");
        const added = fs.readFileSync(degradedLogPath(), "utf8").slice(before).trim().split("\n");
        expect(added.map((l) => JSON.parse(l).kind)).toEqual(["limit", "limit"]);
      });

      it(`self-hosted: a current ${status} limit still blocks tools and cancels messages with onError=${onError}`, async () => {
        const config = { ...baseConfig, mode: "self-hosted" as const, onError };
        const fetchMock = jest.fn().mockImplementation(async () =>
          new Response(JSON.stringify(legacyLimit), { status }),
        );
        globalThis.fetch = fetchMock as typeof fetch;
        const client = new AxonFlowClient(config);

        const tool = createBeforeToolCallHandler({ current: client }, config);
        expect(await tool({ toolName: "web_fetch", params: {} })).toMatchObject({ block: true });
        const message = createMessageSendingHandler({ current: client }, config);
        expect(await message({ to: "user", content: "sensitive content" })).toEqual({ cancel: true });
        expect(warn).not.toHaveBeenCalled();
      });
    }
  }

  const planLimit = {
    ...legacyLimit,
    limit_type: "daily_quota",
    limit: 1000,
    plan: "free",
    plan_display_name: "Free",
    period_resets_at: "2099-06-16T00:00:00Z",
    upgrade_url: "https://getaxonflow.com/saas-pricing/",
  };

  it("Hosted: a plan-named limit envelope: the call needs approval, with a warning that names the plan", async () => {
    globalThis.fetch = jest.fn().mockImplementation(async () =>
      new Response(JSON.stringify(planLimit), { status: 429 })) as typeof fetch;
    const client = new AxonFlowClient(baseConfig);
    const info: string[] = [];
    client.setUpgradePromptLogger({ info: (m) => info.push(m), error: () => undefined });
    const tool = createBeforeToolCallHandler({ current: client }, baseConfig);

    const result = await tool({ toolName: "web_fetch", params: {} });
    expect(result).toEqual(expect.objectContaining({ requireApproval: expect.objectContaining({ title: "AxonFlow: web_fetch requires approval", timeoutBehavior: "deny" }) }));
    expect(result?.requireApproval?.description).toContain("Your Free plan reached its limit (daily governed-event limit, limit 1000).");
    expect(info).toEqual([
      "[AxonFlow] Your Free plan reached its limit (daily governed-event limit, limit 1000). AxonFlow is not governing calls until 2099-06-16T00:00:00Z or an upgrade: https://getaxonflow.com/saas-pricing/. Tool calls need your approval and are logged locally.",
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      "AxonFlow: Your Free plan reached its limit (daily governed-event limit, limit 1000). AxonFlow is not governing calls until 2099-06-16T00:00:00Z or an upgrade: https://getaxonflow.com/saas-pricing/. Each tool call needs your approval, and calls are logged locally to ",
    );
    const message = createMessageSendingHandler({ current: client }, baseConfig);
    expect(await message({ to: "user", content: "hello" })).toBeUndefined();
  });

  it("Hosted: the monthly-allowance 429 names the plan and the period reset in the warning", async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
      error: "hosted_monthly_limit_reached",
      plan: "hosted_team",
      plan_display_name: "Hosted Team",
      limit: 1500000,
      period_resets_at: "2099-07-01T00:00:00Z",
      upgrade_url: "https://getaxonflow.com/saas-pricing/",
    }), { status: 429 })) as typeof fetch;
    const tool = createBeforeToolCallHandler({ current: new AxonFlowClient(baseConfig) }, baseConfig);

    expect(await tool({ toolName: "web_fetch", params: {} })).toEqual(expect.objectContaining({ requireApproval: expect.objectContaining({ title: "AxonFlow: web_fetch requires approval", timeoutBehavior: "deny" }) }));
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      "AxonFlow: Your Hosted Team plan reached its limit (monthly governed-event allowance, limit 1500000). AxonFlow is not governing calls until 2099-07-01T00:00:00Z or an upgrade: https://getaxonflow.com/saas-pricing/.",
    );
  });

  it("Hosted: without plan_display_name the earlier warning is unchanged", async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ ...planLimit, plan_display_name: undefined }), { status: 429 })) as typeof fetch;
    const tool = createBeforeToolCallHandler({ current: new AxonFlowClient(baseConfig) }, baseConfig);

    expect(await tool({ toolName: "web_fetch", params: {} })).toEqual(expect.objectContaining({ requireApproval: expect.objectContaining({ title: "AxonFlow: web_fetch requires approval", timeoutBehavior: "deny" }) }));
    expect(String(warn.mock.calls[0]?.[0])).toContain("AxonFlow governance is OFF");
    expect(String(warn.mock.calls[0]?.[0])).not.toContain("plan reached its limit");
  });

  it("Hosted: a plan-named feature limit names the plan and never says governance stopped in its notice", async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ ...planLimit, limit_type: "active_policies", limit: 5, plan_display_name: "Hosted Starter" }), { status: 403 })) as typeof fetch;
    const client = new AxonFlowClient(baseConfig);
    const info: string[] = [];
    client.setUpgradePromptLogger({ info: (m) => info.push(m), error: () => undefined });
    await createBeforeToolCallHandler({ current: client }, baseConfig)({ toolName: "web_fetch", params: {} });
    expect(info).toEqual([
      "[AxonFlow] Your Hosted Starter plan reached its limit (active custom policy limit, limit 5). Upgrade: https://getaxonflow.com/saas-pricing/",
    ]);
  });

  it("self-hosted: a plan-named limit still blocks, with the pause wording, and an older server keeps the generic reason", async () => {
    const config = { ...baseConfig, mode: "self-hosted" as const };
    globalThis.fetch = jest.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(planLimit), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(legacyLimit), { status: 429 })) as typeof fetch;
    const client = new AxonFlowClient(config);
    const info: string[] = [];
    client.setUpgradePromptLogger({ info: (m) => info.push(m), error: () => undefined });
    const tool = createBeforeToolCallHandler({ current: client }, config);

    const first = await tool({ toolName: "web_fetch", params: {} });
    expect(first?.block).toBe(true);
    expect(first?.blockReason).toContain(
      "AxonFlow: Your Free plan reached its limit (daily governed-event limit, limit 1000). Governed tool calls pause until 2099-06-16T00:00:00Z or an upgrade: https://getaxonflow.com/saas-pricing/",
    );
    expect(info[0]).toBe(
      "[AxonFlow] Your Free plan reached its limit (daily governed-event limit, limit 1000). Governed tool calls pause until 2099-06-16T00:00:00Z or an upgrade: https://getaxonflow.com/saas-pricing/",
    );
    const second = await tool({ toolName: "web_fetch", params: {} });
    expect(second?.block).toBe(true);
    expect(second?.blockReason).toContain("AxonFlow tier limit reached; this action cannot proceed without governance.");
    expect(warn).not.toHaveBeenCalled();
  });

  it("Hosted: an ordinary unstructured 429 is a request limit too: the call needs approval", async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "temporary capacity limit" }), { status: 429 }),
    );
    globalThis.fetch = fetchMock as typeof fetch;
    const tool = createBeforeToolCallHandler({ current: new AxonFlowClient(baseConfig) }, baseConfig);

    expect(await tool({ toolName: "web_fetch", params: {} })).toEqual(expect.objectContaining({ requireApproval: expect.objectContaining({ title: "AxonFlow: web_fetch requires approval", timeoutBehavior: "deny" }) }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("self-hosted: an ordinary unstructured 429 is a failed check: approval, not a block and not an allow", async () => {
    const config = { ...baseConfig, mode: "self-hosted" as const };
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "temporary capacity limit" }), { status: 429 }),
    );
    globalThis.fetch = fetchMock as typeof fetch;
    const tool = createBeforeToolCallHandler({ current: new AxonFlowClient(config) }, config);

    const result = await tool({ toolName: "web_fetch", params: {} });
    expect(result?.block).toBeUndefined();
    expect(result?.requireApproval?.timeoutBehavior).toBe("deny");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
