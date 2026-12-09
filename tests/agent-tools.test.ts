/**
 * Unit tests for the agent-callable tool definitions registered with
 * OpenClaw via `api.registerTool` (governance tools).
 *
 * Tests exercise each tool's `execute()` end-to-end against a stubbed
 * AxonFlowClient so we cover happy path, validation rejections, and
 * the AxonFlowHttpError surfacing path. Runtime e2e (against a live
 * stack) is in tests/e2e/runtime-tools-smoke.mjs.
 */

import {
  buildAgentTools,
  buildAuditSearchTool,
  buildExplainDecisionTool,
  buildListRecentDecisionsTool,
  buildListOverridesTool,
  buildCreateOverrideTool,
  buildRevokeOverrideTool,
  buildListHostedStarterFeaturesTool,
  HOSTED_STARTER_FEATURES_MCP_TOOL,
  LEGACY_FEATURES_MCP_TOOL,
  PRICING_URL,
} from "../src/agent-tools.js";
import { AxonFlowClient, AxonFlowHttpError } from "../src/axonflow-client.js";
import type { ClientRef } from "../src/client-ref.js";
import type { V1RateLimitEnvelope } from "../src/upgrade-prompt.js";

function makeClientRef(): ClientRef {
  // Use a real client only for type compatibility — every method is
  // stubbed below per-test.
  const client = new AxonFlowClient({
    endpoint: "http://localhost:8080",
    clientId: "test",
    clientSecret: "secret",
    mode: "self-hosted",
  });
  return { current: client };
}

describe("agent-tools — buildAgentTools", () => {
  it("returns 12 tools with axonflow_ prefixed names (W2 governance + V1.1 list + Hosted plan proxies)", () => {
    const ref = makeClientRef();
    const tools = buildAgentTools(ref);
    expect(tools).toHaveLength(12);
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "axonflow_audit_search",
      "axonflow_create_override",
      "axonflow_create_tenant_policy",
      "axonflow_explain_decision",
      "axonflow_get_cost_estimate",
      "axonflow_get_tenant_id",
      "axonflow_list_hosted_starter_features",
      "axonflow_list_overrides",
      "axonflow_list_pro_features",
      "axonflow_list_recent_decisions",
      "axonflow_request_approval",
      "axonflow_revoke_override",
    ]);
  });

  it("each tool exposes label, description, parameters object, and execute", () => {
    const ref = makeClientRef();
    for (const tool of buildAgentTools(ref)) {
      expect(typeof tool.label).toBe("string");
      expect(tool.label.length).toBeGreaterThan(0);
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.parameters).toMatchObject({ type: "object" });
      expect(typeof tool.execute).toBe("function");
    }
  });
});

describe("axonflow_audit_search", () => {
  it("forwards mapped args to client.searchAuditEvents", async () => {
    const ref = makeClientRef();
    const spy = jest
      .spyOn(ref.current, "searchAuditEventsStrict")
      .mockResolvedValue({ entries: [{ id: "evt-1" }], total: 1 });

    const tool = buildAuditSearchTool(ref);
    const result = await tool.execute("call-1", {
      start_time: "2026-05-01T00:00:00Z",
      end_time: "2026-05-02T00:00:00Z",
      request_type: "tool_call_audit",
      limit: 50,
    });

    expect(spy).toHaveBeenCalledWith({
      startTime: "2026-05-01T00:00:00Z",
      endTime: "2026-05-02T00:00:00Z",
      requestType: "tool_call_audit",
      limit: 50,
    });
    expect(result.isError).toBeUndefined();
    expect(result.details).toEqual({ entries: [{ id: "evt-1" }], total: 1 });
    expect(result.content[0]?.type).toBe("text");
  });

  it("passes only present args when caller omits fields", async () => {
    const ref = makeClientRef();
    const spy = jest
      .spyOn(ref.current, "searchAuditEventsStrict")
      .mockResolvedValue({ entries: [], total: 0 });

    const tool = buildAuditSearchTool(ref);
    await tool.execute("call-1", {});
    expect(spy).toHaveBeenCalledWith({
      startTime: undefined,
      endTime: undefined,
      requestType: undefined,
      limit: undefined,
    });
  });

  it("returns isError when the client throws", async () => {
    const ref = makeClientRef();
    jest.spyOn(ref.current, "searchAuditEventsStrict").mockRejectedValue(new Error("boom"));
    const tool = buildAuditSearchTool(ref);
    const result = await tool.execute("call-1", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Error: boom");
  });

  it("surfaces a 503 transport failure as isError, not as 'no audit events'", async () => {
    // Regression: the previous implementation called the lossy
    // searchAuditEvents which collapses non-2xx into {entries:[], total:0}.
    // An agent reading that during a platform outage would say "no audit
    // events" and move on. The strict variant must surface it as isError.
    const ref = makeClientRef();
    jest
      .spyOn(ref.current, "searchAuditEventsStrict")
      .mockRejectedValue(
        new AxonFlowHttpError(503, "Service Unavailable", { error: "down" }, "audit search"),
      );
    const tool = buildAuditSearchTool(ref);
    const result = await tool.execute("call-1", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("HTTP 503");
    expect((result.details as { status: number }).status).toBe(503);
  });
});

describe("axonflow_explain_decision", () => {
  it("rejects empty decision_id", async () => {
    const ref = makeClientRef();
    const tool = buildExplainDecisionTool(ref);
    const result = await tool.execute("call-1", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("decision_id is required");
  });

  it("returns ok payload when client returns explanation", async () => {
    const ref = makeClientRef();
    jest.spyOn(ref.current, "explainDecisionStrict").mockResolvedValue({
      kind: "ok",
      explanation: {
        decision_id: "dec-42",
        timestamp: "2026-05-03T00:00:00Z",
        policy_matches: [],
        decision: "deny",
        reason: "matched policy X",
        override_available: false,
        historical_hit_count_session: 0,
      },
    });
    const tool = buildExplainDecisionTool(ref);
    const result = await tool.execute("call-1", { decision_id: "dec-42" });
    expect(result.isError).toBeUndefined();
    expect((result.details as { decision_id: string }).decision_id).toBe("dec-42");
  });

  it("returns isError with not_found:true on a 404", async () => {
    const ref = makeClientRef();
    jest
      .spyOn(ref.current, "explainDecisionStrict")
      .mockResolvedValue({ kind: "not_found" });
    const tool = buildExplainDecisionTool(ref);
    const result = await tool.execute("call-1", { decision_id: "missing" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("No explanation found");
    expect((result.details as { not_found: boolean }).not_found).toBe(true);
  });

  it("surfaces transport / non-2xx as isError (not as 'no explanation available')", async () => {
    const ref = makeClientRef();
    jest
      .spyOn(ref.current, "explainDecisionStrict")
      .mockRejectedValue(
        new AxonFlowHttpError(503, "Service Unavailable", { error: "down" }, "explain decision"),
      );
    const tool = buildExplainDecisionTool(ref);
    const result = await tool.execute("call-1", { decision_id: "dec-42" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("HTTP 503 Service Unavailable");
    expect((result.details as { status: number }).status).toBe(503);
  });

  it("forwards AxonFlowHttpError details on 403", async () => {
    const ref = makeClientRef();
    jest
      .spyOn(ref.current, "explainDecisionStrict")
      .mockRejectedValue(
        new AxonFlowHttpError(403, "Forbidden", { error: "denied" }, "explain"),
      );
    const tool = buildExplainDecisionTool(ref);
    const result = await tool.execute("call-1", { decision_id: "dec-42" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("HTTP 403 Forbidden");
    expect((result.details as { status: number }).status).toBe(403);
  });

  it("surfaces network errors (no AxonFlowHttpError) as isError", async () => {
    const ref = makeClientRef();
    jest
      .spyOn(ref.current, "explainDecisionStrict")
      .mockRejectedValue(new Error("ECONNREFUSED"));
    const tool = buildExplainDecisionTool(ref);
    const result = await tool.execute("call-1", { decision_id: "dec-42" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("ECONNREFUSED");
  });
});

describe("axonflow_list_recent_decisions", () => {
  it("forwards mapped args to client.listRecentDecisionsStrict", async () => {
    const ref = makeClientRef();
    const spy = jest
      .spyOn(ref.current, "listRecentDecisionsStrict")
      .mockResolvedValue({
        kind: "ok",
        decisions: [
          {
            decision_id: "dec-1",
            timestamp: "2026-05-07T12:00:00Z",
            decision: "deny",
            policy_id: "pol-sqli",
            tool_signature: "postgres.query",
          },
        ],
      });

    const tool = buildListRecentDecisionsTool(ref);
    const result = await tool.execute("call-1", {
      since: "2026-05-01T00:00:00Z",
      decision: "deny",
      policy_id: "pol-sqli",
      tool_signature: "postgres.query",
      limit: 25,
    });

    expect(spy).toHaveBeenCalledWith({
      since: "2026-05-01T00:00:00Z",
      decision: "deny",
      policyId: "pol-sqli",
      toolSignature: "postgres.query",
      limit: 25,
    });
    expect(result.isError).toBeUndefined();
    const details = result.details as { decisions: unknown[] };
    expect(details.decisions).toHaveLength(1);
  });

  it("rejects unknown decision filter with structured error", async () => {
    const ref = makeClientRef();
    const tool = buildListRecentDecisionsTool(ref);
    const result = await tool.execute("call-1", { decision: "maybe" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/decision must be allow\|deny\|require_approval/);
  });

  it("on a Free cap-hit (429) returns the limit facts and the public pricing URL, never server wording or a payment link", async () => {
    // The host still gets a structured "limit reached" result rather than a
    // generic error, but only facts: which limit, its numbers, when it
    // resets, and at most https://getaxonflow.com/saas-pricing/. The server's
    // wording (on older servers it sells a retired plan) and its buy_url
    // never reach the agent.
    const ref = makeClientRef();
    const envelope: V1RateLimitEnvelope = {
      error: "Free tier shows the last 5 decisions in 24h. Pro raises this to 100 decisions in the last 30 days.",
      limit_type: "decision_list_size",
      tier: "Free",
      limit: 5,
      remaining: 0,
      upgrade: {
        tier: "Pro",
        wording: "Free tier shows the last 5 decisions in 24h. Pro raises this to 100 decisions in the last 30 days.",
        compare_url: "https://getaxonflow.com/pricing/",
        buy_url: "https://payments.example.invalid/retired-link",
      },
    };
    jest.spyOn(ref.current, "listRecentDecisionsStrict").mockResolvedValue({
      kind: "envelope",
      envelope,
    });

    const tool = buildListRecentDecisionsTool(ref);
    const result = await tool.execute("call-1", { limit: 10 });

    expect(result.isError).toBeUndefined();
    const text = result.content[0]?.text ?? "";
    const all = text + JSON.stringify(result.details);
    expect(all).not.toContain("Pro raises this");
    expect(all).not.toContain("payments.example.invalid");
    expect(all).not.toContain("wording");
    expect(all).not.toContain("buy_url");
    expect(text).toContain("decision_list_size");
    expect(text).toContain("https://getaxonflow.com/saas-pricing/");
    const details = result.details as Record<string, unknown>;
    expect(details).toEqual({
      upgrade_required: true,
      limit_type: "decision_list_size",
      tier: "Free",
      limit: 5,
      remaining: 0,
      pricing_url: "https://getaxonflow.com/saas-pricing/",
    });
  });

  it("returns isError on transport failure (non-429 non-2xx)", async () => {
    const ref = makeClientRef();
    jest.spyOn(ref.current, "listRecentDecisionsStrict").mockRejectedValue(
      new AxonFlowHttpError(500, "Internal Server Error", { error: "boom" }, "list recent decisions"),
    );
    const tool = buildListRecentDecisionsTool(ref);
    const result = await tool.execute("call-1", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("HTTP 500");
  });
});

describe("axonflow_list_overrides", () => {
  it("forwards optional filters", async () => {
    const ref = makeClientRef();
    const spy = jest
      .spyOn(ref.current, "listOverridesStrict")
      .mockResolvedValue({ overrides: [], count: 0 });
    const tool = buildListOverridesTool(ref);
    await tool.execute("call-1", { policy_id: "POL-1", include_revoked: true });
    expect(spy).toHaveBeenCalledWith({ policyId: "POL-1", includeRevoked: true });
  });

  it("calls client without filters when args empty", async () => {
    const ref = makeClientRef();
    const spy = jest
      .spyOn(ref.current, "listOverridesStrict")
      .mockResolvedValue({ overrides: [], count: 0 });
    const tool = buildListOverridesTool(ref);
    await tool.execute("call-1", {});
    expect(spy).toHaveBeenCalledWith({ policyId: undefined, includeRevoked: undefined });
  });

  it("surfaces client errors as isError", async () => {
    const ref = makeClientRef();
    jest.spyOn(ref.current, "listOverridesStrict").mockRejectedValue(new Error("net down"));
    const tool = buildListOverridesTool(ref);
    const result = await tool.execute("call-1", {});
    expect(result.isError).toBe(true);
  });

  it("surfaces a 503 transport failure as isError, not as 'no overrides'", async () => {
    // Regression: previous implementation called the lossy listOverrides
    // which collapses non-2xx into {overrides:[], count:0}. An agent
    // reading that during an outage would conclude "no active overrides"
    // and possibly retry a previously-blocked tool call. The strict
    // variant must surface it as isError.
    const ref = makeClientRef();
    jest
      .spyOn(ref.current, "listOverridesStrict")
      .mockRejectedValue(
        new AxonFlowHttpError(503, "Service Unavailable", { error: "down" }, "list overrides"),
      );
    const tool = buildListOverridesTool(ref);
    const result = await tool.execute("call-1", {});
    expect(result.isError).toBe(true);
    expect((result.details as { status: number }).status).toBe(503);
  });

  it("ignores unknown arg types (numeric policy_id, string include_revoked)", async () => {
    const ref = makeClientRef();
    const spy = jest
      .spyOn(ref.current, "listOverridesStrict")
      .mockResolvedValue({ overrides: [], count: 0 });
    const tool = buildListOverridesTool(ref);
    await tool.execute("call-1", { policy_id: 42, include_revoked: "true" });
    expect(spy).toHaveBeenCalledWith({ policyId: undefined, includeRevoked: undefined });
  });
});

describe("axonflow_create_override", () => {
  it("rejects missing required fields", async () => {
    const ref = makeClientRef();
    const tool = buildCreateOverrideTool(ref);

    let result = await tool.execute("call-1", { policy_type: "static", override_reason: "x" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("policy_id is required");

    result = await tool.execute("call-1", { policy_id: "P", policy_type: "static" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("override_reason is required");
  });

  it("rejects invalid policy_type", async () => {
    const ref = makeClientRef();
    const tool = buildCreateOverrideTool(ref);
    const result = await tool.execute("call-1", {
      policy_id: "P",
      policy_type: "garbage",
      override_reason: "test",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("policy_type must be");
  });

  it("forwards mapped fields including optional tool_signature + ttl_seconds", async () => {
    const ref = makeClientRef();
    const spy = jest.spyOn(ref.current, "createOverride").mockResolvedValue({
      id: "ovr-1",
      policy_id: "P",
      policy_type: "static",
      expires_at: "2026-05-03T01:00:00Z",
      ttl_seconds: 3600,
      created_at: "2026-05-03T00:00:00Z",
    });
    const tool = buildCreateOverrideTool(ref);
    const result = await tool.execute("call-1", {
      policy_id: "P",
      policy_type: "dynamic",
      override_reason: "demo",
      tool_signature: "Bash",
      ttl_seconds: 600,
    });
    expect(spy).toHaveBeenCalledWith({
      policyId: "P",
      policyType: "dynamic",
      overrideReason: "demo",
      toolSignature: "Bash",
      ttlSeconds: 600,
    });
    expect(result.isError).toBeUndefined();
  });

  it("surfaces 403 from server as isError with status detail", async () => {
    const ref = makeClientRef();
    jest.spyOn(ref.current, "createOverride").mockRejectedValue(
      new AxonFlowHttpError(403, "Forbidden", { error: "critical-risk" }, "create override"),
    );
    const tool = buildCreateOverrideTool(ref);
    const result = await tool.execute("call-1", {
      policy_id: "P",
      policy_type: "static",
      override_reason: "demo",
    });
    expect(result.isError).toBe(true);
    expect((result.details as { status: number }).status).toBe(403);
  });
});

describe("axonflow_revoke_override", () => {
  it("rejects empty override_id", async () => {
    const ref = makeClientRef();
    const tool = buildRevokeOverrideTool(ref);
    const result = await tool.execute("call-1", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("override_id is required");
  });

  it("returns revoked confirmation on success", async () => {
    const ref = makeClientRef();
    jest.spyOn(ref.current, "revokeOverride").mockResolvedValue();
    const tool = buildRevokeOverrideTool(ref);
    const result = await tool.execute("call-1", { override_id: "ovr-7" });
    expect(result.isError).toBeUndefined();
    expect((result.details as { revoked: boolean }).revoked).toBe(true);
    expect((result.details as { override_id: string }).override_id).toBe("ovr-7");
  });

  it("surfaces 404 from server as isError", async () => {
    const ref = makeClientRef();
    jest.spyOn(ref.current, "revokeOverride").mockRejectedValue(
      new AxonFlowHttpError(404, "Not Found", { error: "no such override" }, "revoke override"),
    );
    const tool = buildRevokeOverrideTool(ref);
    const result = await tool.execute("call-1", { override_id: "ovr-missing" });
    expect(result.isError).toBe(true);
    expect((result.details as { status: number }).status).toBe(404);
  });

  it("handles unknown error type without crashing", async () => {
    const ref = makeClientRef();
    jest.spyOn(ref.current, "revokeOverride").mockRejectedValue("not-an-error-instance");
    const tool = buildRevokeOverrideTool(ref);
    const result = await tool.execute("call-1", { override_id: "ovr-7" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Unknown error");
  });
});

describe("axonflow_list_hosted_starter_features", () => {
  it("calls the server's axonflow_list_hosted_starter_features tool", async () => {
    const ref = makeClientRef();
    const spy = jest.spyOn(ref.current, "callMCPTool").mockResolvedValue({
      kind: "ok",
      result: { success: true, plan: "HostedStarter" },
    });
    const tool = buildListHostedStarterFeaturesTool(ref);
    expect(tool.name).toBe("axonflow_list_hosted_starter_features");
    const result = await tool.execute("call-1", {});
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(HOSTED_STARTER_FEATURES_MCP_TOOL, {});
    expect(HOSTED_STARTER_FEATURES_MCP_TOOL).toBe("axonflow_list_hosted_starter_features");
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toContain("HostedStarter");
  });

  it("falls back to the pre-11.6 name only when the server reports the new name unknown", async () => {
    const ref = makeClientRef();
    const spy = jest
      .spyOn(ref.current, "callMCPTool")
      .mockResolvedValueOnce({
        kind: "error",
        message: "Unknown tool: axonflow_list_hosted_starter_features",
        status: 200,
      })
      .mockResolvedValueOnce({ kind: "ok", result: { success: true } });
    const result = await buildListHostedStarterFeaturesTool(ref).execute("call-1", {});
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenNthCalledWith(1, HOSTED_STARTER_FEATURES_MCP_TOOL, {});
    expect(spy).toHaveBeenNthCalledWith(2, LEGACY_FEATURES_MCP_TOOL, {});
    expect(LEGACY_FEATURES_MCP_TOOL).toBe("axonflow_list_pro_features");
    expect(result.isError).toBeFalsy();
  });

  it("does not fall back on any other error", async () => {
    const ref = makeClientRef();
    const spy = jest.spyOn(ref.current, "callMCPTool").mockResolvedValue({
      kind: "error",
      message: "MCP initialize returned no session-id (HTTP 503)",
      status: 503,
    });
    const result = await buildListHostedStarterFeaturesTool(ref).execute("call-1", {});
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
  });

  it("does not fall back on an upgrade envelope", async () => {
    const ref = makeClientRef();
    const envelope = {
      error: "limit",
      limit_type: "per_minute",
      tier: "Free",
      limit: 1,
      remaining: 0,
      upgrade: { tier: "HostedStarter", wording: "W", compare_url: "c", buy_url: "b" },
    } as V1RateLimitEnvelope;
    const spy = jest.spyOn(ref.current, "callMCPTool").mockResolvedValue({ kind: "envelope", envelope });
    const result = await buildListHostedStarterFeaturesTool(ref).execute("call-1", {});
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
  });
});

describe("throttled agent-tool reply", () => {
  it("states the active limit and the public pricing page, and names no programme or purchase path", async () => {
    const ref = makeClientRef();
    jest.spyOn(ref.current, "callMCPTool").mockResolvedValue({ kind: "throttled" });
    const result = await buildListHostedStarterFeaturesTool(ref).execute("call-1", {});
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain(
      "An AxonFlow hosted limit is active. Try again after the reported deadline. Plans: https://getaxonflow.com/saas-pricing/",
    );
    expect(text).not.toMatch(/\bPoC\b|pilot|design partner|production program/i);
    expect((result as { details?: Record<string, unknown> }).details?.["throttled"]).toBe(true);
  });
});

describe("agent-tool limit text without a plan name (R3 hardening)", () => {
  it("prints neither an unchecked reset time nor a huge limit", async () => {
    const ref = makeClientRef();
    for (const [limit, resets_at] of [
      [1e300, "2027-01-01T" + ":".repeat(1024 * 1024) + "Z"],
      [Number.MAX_SAFE_INTEGER + 2, "9999-99-99T99:99:99Z"],
      [-1, "2027-01-01T:Z"],
    ] as const) {
      const envelope = {
        error: "limit",
        limit_type: "active_policies",
        tier: "Free",
        limit,
        remaining: 0,
        resets_at,
        upgrade: { tier: "HostedStarter", wording: "W", compare_url: "c", buy_url: "b" },
      } as V1RateLimitEnvelope;
      jest.spyOn(ref.current, "callMCPTool").mockResolvedValue({ kind: "envelope", envelope });
      const result = await buildListHostedStarterFeaturesTool(ref).execute("call-1", {});
      const text = JSON.stringify(result.content);
      expect(text.length).toBeLessThan(400);
      expect(text).not.toContain("It resets at");
      expect(text).not.toContain("e+");
      expect(text).toContain("(active_policies)");
    }
  });
});

describe("agent-tool limit text on Hosted without a plan name (#224 R3)", () => {
  const envelopeOf = (limit_type: V1RateLimitEnvelope["limit_type"]): V1RateLimitEnvelope => ({
    error: "Free tier limit. Upgrade to Pro.",
    limit_type,
    tier: "Free",
    limit: 1000,
    remaining: 0,
    resets_at: "2099-06-16T00:00:00Z",
    upgrade: { tier: "HostedStarter", wording: "W", compare_url: "c", buy_url: "b" },
  } as V1RateLimitEnvelope);

  const run = async (hosted: boolean | null, limit_type: V1RateLimitEnvelope["limit_type"]) => {
    const ref = makeClientRef();
    if (hosted !== null) jest.spyOn(ref.current, "isHosted").mockReturnValue(hosted);
    jest.spyOn(ref.current, "callMCPTool").mockResolvedValue({ kind: "envelope", envelope: envelopeOf(limit_type) });
    const result = await buildListHostedStarterFeaturesTool(ref).execute("call-1", {});
    return (result.content[0] as { text: string }).text.replace(/^Error: /, "");
  };

  it("a request limit: not governing until it resets, never Free-tier", async () => {
    for (const lt of ["daily_quota", "per_minute"] as const) {
      expect(await run(true, lt)).toBe(
        `AxonFlow: a Hosted limit was reached (${lt}, limit 1000). AxonFlow is not governing calls until the limit resets; tool calls need your approval and are logged locally. It resets at 2099-06-16T00:00:00Z. Plans: ${PRICING_URL}`,
      );
    }
  });

  it("a feature or count limit: a Hosted plan limit was reached, never says governance stopped", async () => {
    for (const lt of ["active_policies", "hitl_approvals_window", "feature_pro_only", "decision_list_size"] as const) {
      const text = await run(true, lt);
      expect(text).toBe(`AxonFlow: a Hosted plan limit was reached (${lt}, limit 1000). It resets at 2099-06-16T00:00:00Z. Plans: ${PRICING_URL}`);
      expect(text).not.toMatch(/Free-tier|not governing|pause/);
    }
  });

  it("the decisions tool reads the mode too", async () => {
    const ref = makeClientRef();
    jest.spyOn(ref.current, "isHosted").mockReturnValue(true);
    jest.spyOn(ref.current, "listRecentDecisionsStrict").mockResolvedValue({ kind: "envelope", envelope: envelopeOf("decision_list_size") });
    const result = await buildListRecentDecisionsTool(ref).execute("call-1", { limit: 10 });
    expect((result.content[0] as { text: string }).text).toMatch(/^AxonFlow: a Hosted plan limit was reached \(decision_list_size, limit 1000\)\./);
  });

  it("self-hosted keeps the earlier wording", async () => {
    expect(await run(false, "daily_quota")).toMatch(/^AxonFlow Free-tier limit reached \(daily_quota, limit 1000\)\./);
    expect(await run(null, "daily_quota")).toMatch(/^AxonFlow Free-tier limit reached/);
  });

  it("a client in community-saas mode reports Hosted", () => {
    const hostedClient = new AxonFlowClient({ endpoint: "https://try.getaxonflow.com", clientId: "c", clientSecret: "s", mode: "community-saas" } as never);
    expect(hostedClient.isHosted()).toBe(true);
    expect(makeClientRef().current.isHosted()).toBe(false);
  });
});
