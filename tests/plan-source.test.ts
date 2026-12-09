/**
 * The plugin never claims a plan it cannot know.
 *
 * Since the licence token was retired there is no local plan entitlement:
 * whether a Hosted account is on Free or Hosted Starter is resolved by
 * AxonFlow from the linked account, and an in-VPC / self-hosted deployment
 * has no Hosted plan at all. So `axonflow_get_tenant_id` and
 * `axonflow-openclaw-status --json` report a value derived from the mode
 * ("hosted" / "self-hosted") with `plan_source: "server"`, and never "free".
 *
 * Also pinned here:
 *   - `licenseToken` stays declared (deprecated) in the manifest's
 *     configSchema, because OpenClaw rejects unknown plugin config keys
 *     before the runtime loads, and has no uiHints entry;
 *   - `axonflow_list_pro_features` stays registered for the 2.x line as a
 *     deprecated alias of `axonflow_list_hosted_starter_features`.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { jest } from "@jest/globals";
import {
  buildAgentTools,
  buildGetTenantIdTool,
  HOSTED_STARTER_FEATURES_MCP_TOOL,
  LEGACY_FEATURES_MCP_TOOL,
} from "../src/agent-tools.js";
import { AxonFlowClient } from "../src/axonflow-client.js";
import type { ClientRef } from "../src/client-ref.js";
import { buildStatusReport } from "../src/status.js";

const SELF_HOSTED_URL = "http://axonflow.internal.example:8080";

function makeClientRef(): ClientRef {
  const client = new AxonFlowClient({
    endpoint: "http://localhost:8080",
    clientId: "test",
    clientSecret: "secret",
    mode: "self-hosted",
  } as ConstructorParameters<typeof AxonFlowClient>[0]);
  return { current: client };
}

describe("plan truth: no local claim of a plan", () => {
  let tmpDir: string;
  const savedConfigDir = process.env["AXONFLOW_CONFIG_DIR"];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "axonflow-plan-source-"));
    process.env["AXONFLOW_CONFIG_DIR"] = tmpDir;
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env["AXONFLOW_CONFIG_DIR"];
    else process.env["AXONFLOW_CONFIG_DIR"] = savedConfigDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("status report: a Hosted install reports tier hosted, plan_source server", () => {
    const report = buildStatusReport({ configDirOverride: tmpDir, mode: "community-saas" });
    expect(report.tier as string).toBe("hosted");
    expect((report as unknown as Record<string, unknown>)["plan_source"]).toBe("server");
  });

  it("status report: a self-hosted / in-VPC install reports tier self-hosted", () => {
    const report = buildStatusReport({
      configDirOverride: tmpDir,
      mode: "self-hosted",
      endpoint: SELF_HOSTED_URL,
      clientId: "acme",
    });
    expect(report.tier as string).toBe("self-hosted");
    expect((report as unknown as Record<string, unknown>)["plan_source"]).toBe("server");
  });

  it("status report: never free, with or without a retired licence token", () => {
    for (const mode of ["community-saas", "self-hosted"] as const) {
      for (const legacy of [false, true]) {
        const report = buildStatusReport({
          configDirOverride: tmpDir,
          mode,
          legacyLicenseTokenConfigured: legacy,
        });
        expect(report.tier).not.toBe("free");
      }
    }
  });

  it("axonflow_get_tenant_id: hosted, plan_source server, never free", async () => {
    const details = (await buildGetTenantIdTool({}).execute("c1", {})).details as Record<string, unknown>;
    expect(details["tier"]).toBe("hosted");
    expect(details["plan_source"]).toBe("server");
  });

  it("axonflow_get_tenant_id: self-hosted for an in-VPC configuration", async () => {
    const tool = buildGetTenantIdTool({ endpoint: SELF_HOSTED_URL, clientId: "acme-prod" });
    const details = (await tool.execute("c2", {})).details as Record<string, unknown>;
    expect(details["tier"]).toBe("self-hosted");
    expect(details["plan_source"]).toBe("server");
    expect(JSON.stringify(details)).not.toContain('"free"');
  });

  it("axonflow_get_tenant_id: the description does not promise a current tier", () => {
    const tool = buildGetTenantIdTool({});
    expect(tool.description.toLowerCase()).not.toContain("current tier");
  });
});

describe("manifest: the retired licenseToken key stays declared", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "openclaw.plugin.json"), "utf8"),
  ) as {
    configSchema: { additionalProperties: boolean; properties: Record<string, Record<string, unknown>> };
    uiHints: Record<string, unknown>;
    contracts: { tools: string[] };
  };

  it("configSchema still declares licenseToken (deprecated), so old configs load", () => {
    // OpenClaw validates plugins.entries.<id>.config strictly against this
    // schema; removing the key would make a config that still has it fail
    // validation and the gateway refuse to start.
    expect(manifest.configSchema.additionalProperties).toBe(false);
    const key = manifest.configSchema.properties["licenseToken"];
    expect(key).toBeDefined();
    expect(key?.["type"]).toBe("string");
    expect(key?.["deprecated"]).toBe(true);
  });

  it("uiHints no longer offers licenseToken", () => {
    expect(manifest.uiHints["licenseToken"]).toBeUndefined();
  });

  it("contracts.tools lists the new tool and the deprecated alias", () => {
    expect(manifest.contracts.tools).toContain("axonflow_list_hosted_starter_features");
    expect(manifest.contracts.tools).toContain("axonflow_list_pro_features");
  });
});

describe("axonflow_list_pro_features: deprecated alias for the 2.x line", () => {
  it("is registered beside the new name", () => {
    const names = buildAgentTools(makeClientRef()).map((t) => t.name);
    expect(names).toContain("axonflow_list_hosted_starter_features");
    expect(names).toContain("axonflow_list_pro_features");
  });

  it("is labelled deprecated and names its replacement and removal", () => {
    const alias = buildAgentTools(makeClientRef()).find((t) => t.name === "axonflow_list_pro_features");
    expect(alias?.description).toContain("axonflow_list_hosted_starter_features");
    expect(alias?.description).toMatch(/deprecated/i);
    expect(alias?.description).toContain("3.0.0");
  });

  it("calls the same server tool as the new name, with the same fallback", async () => {
    const ref = makeClientRef();
    const spy = jest
      .spyOn(ref.current, "callMCPTool")
      .mockResolvedValueOnce({ kind: "error", message: "Unknown tool: axonflow_list_hosted_starter_features", status: 200 })
      .mockResolvedValueOnce({ kind: "ok", result: { success: true } });
    const alias = buildAgentTools(ref).find((t) => t.name === "axonflow_list_pro_features");
    const res = await alias!.execute("c3", {});
    expect(spy).toHaveBeenNthCalledWith(1, HOSTED_STARTER_FEATURES_MCP_TOOL, {});
    expect(spy).toHaveBeenNthCalledWith(2, LEGACY_FEATURES_MCP_TOOL, {});
    expect(res.isError).toBeFalsy();
  });
});

describe("proxy tool results: limit facts only, never server upsell text", () => {
  const upsellEnvelope = {
    error: "SERVER-ERROR-TEXT Pro removes the cap.",
    limit_type: "active_policies",
    tier: "Free",
    limit: 4,
    remaining: 0,
    window: "rolling_7d",
    resets_at: "2099-12-31T23:59:59Z",
    upgrade: {
      tier: "Pro",
      wording: "SERVER-WORDING Pro removes the cap for $9.99.",
      compare_url: "https://buy.stripe.com/compare-link",
      buy_url: "https://buy.stripe.com/retired-link",
    },
  };

  it.each([
    "axonflow_request_approval",
    "axonflow_create_tenant_policy",
    "axonflow_get_cost_estimate",
    "axonflow_list_hosted_starter_features",
    "axonflow_list_pro_features",
  ])("%s hands the agent only the limit facts and the pricing URL", async (name) => {
    const ref = makeClientRef();
    jest.spyOn(ref.current, "callMCPTool").mockResolvedValue({
      kind: "envelope",
      envelope: upsellEnvelope as never,
    });
    const tool = buildAgentTools(ref).find((t) => t.name === name)!;
    const res = await tool.execute("c", { plan: "p", name: "n", pattern: "x", action: "warn" });
    const all = (res.content[0]?.text ?? "") + JSON.stringify(res.details ?? {});
    expect(all).not.toContain("SERVER-WORDING");
    expect(all).not.toContain("SERVER-ERROR-TEXT");
    expect(all).not.toContain("stripe.com");
    expect(all).not.toMatch(/\bPro\b|\$\d/);
    expect(all).not.toMatch(/buy_url|compare_url|wording/);
    expect(res.isError).toBe(true);
    expect(res.details).toEqual({
      error: expect.stringContaining("Free-tier limit reached"),
      limit_type: "active_policies",
      tier: "Free",
      limit: 4,
      remaining: 0,
      window: "rolling_7d",
      resets_at: "2099-12-31T23:59:59Z",
      pricing_url: "https://getaxonflow.com/saas-pricing/",
    });
    expect(res.content[0]?.text).toContain("active_policies");
    expect(res.content[0]?.text).toContain("2099-12-31T23:59:59Z");
  });

  it("the list_recent_decisions description no longer tells the agent to render server wording", () => {
    const tool = buildAgentTools(makeClientRef()).find((t) => t.name === "axonflow_list_recent_decisions")!;
    expect(tool.description).not.toMatch(/wording/i);
    expect(tool.description).not.toMatch(/compare_url/);
  });
});

describe("features tools: a successful payload is passed on neutral too", () => {
  // What a server before the Hosted Starter rename answered for the features
  // tool: a Pro plan, a price, a payment link and sales tone, beside the
  // feature facts.
  const oldServerFeatures = {
    success: true,
    current_tier: "Free",
    plan: "Plugin Pro",
    tier: "Pro",
    pricing: { price_usd: 9.99, duration_days: 90, renewal: "one-time" },
    price_usd: 9.99,
    upgrade_url: "https://payments.example.invalid/compare",
    buy_url: "https://payments.example.invalid/retired-link",
    tone: "Free validates the workflow. Pro raises the caps.",
    wording: "Pro raises this to 2,000/day.",
    differentiators: [
      { id: "audit_retention", capability: "Audit retention", hosted_starter: "30 days", wording: "nested sales line" },
    ],
    included: { audit_retention_days: 30, seats: 1 },
  };

  it.each(["axonflow_list_hosted_starter_features", "axonflow_list_pro_features"])(
    "%s drops wording, links, price and tone, and keeps the feature facts plus the pricing URL",
    async (name) => {
      const ref = makeClientRef();
      jest.spyOn(ref.current, "callMCPTool").mockResolvedValue({ kind: "ok", result: oldServerFeatures });
      const tool = buildAgentTools(ref).find((t) => t.name === name)!;
      const res = await tool.execute("c", {});
      expect(res.isError).toBeFalsy();
      const all = (res.content[0]?.text ?? "") + JSON.stringify(res.details ?? {});
      expect(all).not.toContain("payments.example.invalid");
      expect(all).not.toMatch(/raises|sales line|9\.99/);
      expect(all).not.toMatch(/"(wording|buy_url|upgrade_url|compare_url|tone|pricing|price_usd)"/);
      const d = res.details as Record<string, unknown>;
      expect(d["pricing_url"]).toBe("https://getaxonflow.com/saas-pricing/");
      expect(d["included"]).toEqual({ audit_retention_days: 30, seats: 1 });
      expect(d["differentiators"]).toEqual([
        { id: "audit_retention", capability: "Audit retention", hosted_starter: "30 days" },
      ]);
      expect(d["success"]).toBe(true);
    },
  );
});
