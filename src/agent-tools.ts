/**
 * Agent-callable governance tools.
 *
 * Exposes AxonFlow governance operations as OpenClaw `AgentTool`s so an
 * agent can invoke them autonomously via tool-calling. Includes both
 * read-only tools (audit search, explain decision, list overrides) and
 * mutating tools (create/revoke override, create tenant policy, request
 * HITL approval). Registered through `api.registerTool(...)` in index.ts.
 *
 * Tool naming convention: `axonflow_<verb>_<object>` (e.g.
 * `axonflow_audit_search`). The prefix avoids name collisions with
 * other plugins or built-in tools.
 */

import type { ClientRef } from "./client-ref.js";
import { AxonFlowHttpError, describeErrorBody, redactErrorBody } from "./axonflow-client.js";
import { isRequestVolumeLimit, planLimitInfo, safePlanName, safeTimestamp, SAAS_PRICING_URL } from "./upgrade-prompt.js";

interface ToolContent {
  type: "text";
  text: string;
}

interface ToolResult {
  content: ToolContent[];
  details: unknown;
  isError?: boolean;
}

function readString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function readNumber(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function readBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key];
  return typeof v === "boolean" ? v : undefined;
}

function asPolicyType(v: unknown): "static" | "dynamic" {
  if (v === "static" || v === "dynamic") return v;
  throw new Error(`policy_type must be "static" or "dynamic" (got ${JSON.stringify(v)})`);
}

function ok(payload: unknown): ToolResult {
  const text = JSON.stringify(payload, null, 2);
  return { content: [{ type: "text", text }], details: payload };
}

function fail(message: string, details?: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    details: { error: message, ...(details ?? {}) },
    isError: true,
  };
}

/**
 * Render a thrown error as the agent-visible tool failure.
 *
 * #167 / axonflow-enterprise#3062: this used to collapse every HTTP failure
 * to `HTTP <status> <statusText>`, so `axonflow_create_override` reported a
 * bare "HTTP 401 Unauthorized" and the user had no way to learn that a
 * server-side identity-trust setting governs the endpoint. Whatever reason
 * the platform sends is now appended. Nothing is assumed about which
 * platform version is answering: `describeErrorBody` probes several
 * conventional reason properties and returns "" when the body carries none,
 * in which case the message is byte-identical to the old one. The full body
 * stays available on `details` for the agent to inspect.
 */
function describeError(e: unknown): { message: string; details?: Record<string, unknown> } {
  if (e instanceof AxonFlowHttpError) {
    const reason = describeErrorBody(e.responseBody);
    const status = `HTTP ${e.status} ${e.statusText}`;
    return {
      message: reason ? `${status} — ${reason}` : status,
      // The body goes to the model verbatim apart from redaction, so it gets
      // the same treatment as the extracted reason. Redacting one and
      // forwarding the other would make the protection decorative.
      details: { status: e.status, body: redactErrorBody(e.responseBody) },
    };
  }
  if (e instanceof Error) return { message: e.message };
  return { message: "Unknown error" };
}

/**
 * Tool definition matching OpenClaw's `AnyAgentTool` shape (subset used
 * by plugin-registered tools — name, label, description, parameters,
 * execute). Typed loosely here to avoid pulling typebox into the plugin
 * just for parameter schemas — OpenClaw accepts plain JSON Schema
 * objects on the parameters field.
 */
export interface AgentToolDef {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (toolCallId: string, args: Record<string, unknown>) => Promise<ToolResult>;
}

// ─── audit_search ──────────────────────────────────────────────────────

export function buildAuditSearchTool(clientRef: ClientRef): AgentToolDef {
  return {
    name: "axonflow_audit_search",
    label: "AxonFlow: Search Audit Trail",
    description:
      "Search AxonFlow's audit trail for recent tool executions, policy decisions, and PII detections. " +
      "Use this to answer 'what happened recently', 'which tools got blocked', or to gather compliance evidence. " +
      "Defaults to the last hour. Returns up to 100 entries.",
    parameters: {
      type: "object",
      properties: {
        start_time: {
          type: "string",
          description: "ISO 8601 start of the search window. Defaults to one hour ago.",
        },
        end_time: {
          type: "string",
          description: "ISO 8601 end of the search window. Defaults to now.",
        },
        request_type: {
          type: "string",
          description: "Filter by request_type (e.g. tool_call_audit, llm_call).",
        },
        limit: {
          type: "number",
          description: "Maximum entries to return (1-100, default 20).",
          minimum: 1,
          maximum: 100,
        },
      },
      additionalProperties: false,
    },
    execute: async (_id, args) => {
      try {
        // Strict variant — throws on transport / non-2xx so a platform
        // outage or auth failure does not silently look like "no audit
        // events" to the calling agent.
        const result = await clientRef.current.searchAuditEventsStrict({
          startTime: readString(args, "start_time"),
          endTime: readString(args, "end_time"),
          requestType: readString(args, "request_type"),
          limit: readNumber(args, "limit"),
        });
        return ok(result);
      } catch (e) {
        const { message, details } = describeError(e);
        return fail(message, details);
      }
    },
  };
}

// ─── explain_decision ──────────────────────────────────────────────────

export function buildExplainDecisionTool(clientRef: ClientRef): AgentToolDef {
  return {
    name: "axonflow_explain_decision",
    label: "AxonFlow: Explain Policy Decision",
    description:
      "Fetch the full explanation for a previously-made policy decision (allow or deny). " +
      "Returns matched policies, risk level, decision reason, override availability, and a rolling 24h hit count. " +
      "Use this when an agent or user asks 'why was this blocked?' or wants context before requesting an override.",
    parameters: {
      type: "object",
      properties: {
        decision_id: {
          type: "string",
          description: "Decision identifier surfaced in the original policy-check response.",
        },
      },
      required: ["decision_id"],
      additionalProperties: false,
    },
    execute: async (_id, args) => {
      const decisionId = readString(args, "decision_id");
      if (!decisionId) return fail("decision_id is required");
      try {
        // Strict variant distinguishes 404 (decision genuinely not found)
        // from any other non-2xx (transport / auth / 5xx). Without this
        // the agent could see the same null on both paths and report
        // "no explanation available" during a platform outage.
        const result = await clientRef.current.explainDecisionStrict(decisionId);
        if (result.kind === "not_found") {
          return fail(`No explanation found for decision_id=${decisionId}`, {
            decision_id: decisionId,
            not_found: true,
          });
        }
        return ok(result.explanation);
      } catch (e) {
        const { message, details } = describeError(e);
        return fail(message, details);
      }
    },
  };
}

// ─── list_recent_decisions ─────────────────────────────────────────────

export function buildListRecentDecisionsTool(clientRef: ClientRef): AgentToolDef {
  return {
    name: "axonflow_list_recent_decisions",
    label: "AxonFlow: List Recent Decisions",
    description:
      "List recent governance decisions made by AxonFlow for the current user/tenant. " +
      "Returns a 5-field summary per row (decision_id, timestamp, decision, policy_id, tool_signature). " +
      "Use this to surface 'what just got blocked' UX, drive an appeal/override flow, or trace a workflow's decision history. " +
      "Tier-throttled per the platform's Free/Hosted Starter window+limit — Free callers exceeding the page cap see the V1 upgrade envelope rendered to the host. " +
      "Invoke this tool directly without pre-flight authentication checks or local descriptor lookups. The MCP server's response is authoritative — if it returns a decisions array, present that; if it returns upgrade_required:true, report that the Free-tier limit for this list was reached, with the limit and the pricing_url it carries. Never substitute one shape for the other or guess at the response without invoking the tool first.",
    parameters: {
      type: "object",
      properties: {
        since: {
          type: "string",
          format: "date-time",
          description:
            "Optional RFC3339 lower bound (e.g. 2026-05-01T00:00:00Z). Silently clamped to the tier's lookback window when reaching further back.",
        },
        decision: {
          type: "string",
          enum: ["allow", "deny", "require_approval"],
          description: "Filter to decisions of this kind.",
        },
        policy_id: {
          type: "string",
          description: "Filter to decisions matching this policy_id.",
        },
        tool_signature: {
          type: "string",
          description: "Filter to decisions scoped to this tool signature.",
        },
        limit: {
          type: "number",
          minimum: 1,
          maximum: 1000,
          description:
            "Max rows to return. Caller-supplied limits exceeding the tier's max page surface the V1 upgrade envelope.",
        },
      },
      additionalProperties: false,
    },
    execute: async (_id, args) => {
      try {
        const decision = readString(args, "decision");
        if (
          decision !== undefined &&
          decision !== "allow" &&
          decision !== "deny" &&
          decision !== "require_approval"
        ) {
          return fail(`decision must be allow|deny|require_approval (got ${JSON.stringify(decision)})`);
        }
        const result = await clientRef.current.listRecentDecisionsStrict({
          since: readString(args, "since"),
          decision: decision as "allow" | "deny" | "require_approval" | undefined,
          policyId: readString(args, "policy_id"),
          toolSignature: readString(args, "tool_signature"),
          limit: readNumber(args, "limit"),
        });
        if (result.kind === "envelope") {
          // Free-tier cap-hit: a structured "limit reached" result rather
          // than a generic error, carrying only the limit facts and the
          // public pricing URL (see limitFacts).
          const facts = limitFacts(result.envelope);
          return {
            content: [{ type: "text", text: limitText(facts, clientIsHosted(clientRef)) }],
            details: { upgrade_required: true, ...facts },
          };
        }
        return ok({ decisions: result.decisions });
      } catch (e) {
        const { message, details } = describeError(e);
        return fail(message, details);
      }
    },
  };
}

// ─── list_overrides ────────────────────────────────────────────────────

export function buildListOverridesTool(clientRef: ClientRef): AgentToolDef {
  return {
    name: "axonflow_list_overrides",
    label: "AxonFlow: List Active Overrides",
    description:
      "List session overrides scoped to the caller's tenant. " +
      "Use this to audit dangling overrides before tearing them down, or to confirm an override is active before retrying a previously-blocked tool call.",
    parameters: {
      type: "object",
      properties: {
        policy_id: {
          type: "string",
          description: "Filter to overrides for a specific policy.",
        },
        include_revoked: {
          type: "boolean",
          description: "Include already-revoked overrides in results. Default false.",
        },
      },
      additionalProperties: false,
    },
    execute: async (_id, args) => {
      try {
        // Strict variant — throws on transport / non-2xx so a platform
        // outage does not silently look like "no overrides exist" to
        // the calling agent.
        const result = await clientRef.current.listOverridesStrict({
          policyId: readString(args, "policy_id"),
          includeRevoked: readBoolean(args, "include_revoked"),
        });
        return ok(result);
      } catch (e) {
        const { message, details } = describeError(e);
        return fail(message, details);
      }
    },
  };
}

// ─── create_override ───────────────────────────────────────────────────

export function buildCreateOverrideTool(clientRef: ClientRef): AgentToolDef {
  return {
    name: "axonflow_create_override",
    label: "AxonFlow: Create Session Override",
    description:
      "Create a governed session override for a policy that would otherwise deny. " +
      "Mandatory free-text justification; TTL clamped server-side (default 60m, hard cap 24h). " +
      "Critical-risk policies and policies with allow_override=false are rejected (403).",
    parameters: {
      type: "object",
      properties: {
        policy_id: { type: "string", description: "Policy to override." },
        policy_type: {
          type: "string",
          enum: ["static", "dynamic"],
          description: "Policy registry type.",
        },
        override_reason: {
          type: "string",
          description: "Mandatory justification (1-500 chars).",
        },
        tool_signature: {
          type: "string",
          description: "Optional: restrict override to a specific tool name.",
        },
        ttl_seconds: {
          type: "number",
          description: "Requested TTL in seconds. Server clamps to [60, 86400] (default 3600).",
          minimum: 60,
          maximum: 86400,
        },
      },
      required: ["policy_id", "policy_type", "override_reason"],
      additionalProperties: false,
    },
    execute: async (_id, args) => {
      const policyId = readString(args, "policy_id");
      const overrideReason = readString(args, "override_reason");
      if (!policyId) return fail("policy_id is required");
      if (!overrideReason) return fail("override_reason is required");
      let policyType: "static" | "dynamic";
      try {
        policyType = asPolicyType(args["policy_type"]);
      } catch (e) {
        return fail(e instanceof Error ? e.message : "invalid policy_type");
      }
      try {
        const result = await clientRef.current.createOverride({
          policyId,
          policyType,
          overrideReason,
          toolSignature: readString(args, "tool_signature"),
          ttlSeconds: readNumber(args, "ttl_seconds"),
        });
        return ok(result);
      } catch (e) {
        const { message, details } = describeError(e);
        return fail(message, details);
      }
    },
  };
}

// ─── revoke_override ───────────────────────────────────────────────────

export function buildRevokeOverrideTool(clientRef: ClientRef): AgentToolDef {
  return {
    name: "axonflow_revoke_override",
    label: "AxonFlow: Revoke Session Override",
    description:
      "Revoke an active session override. The next policy evaluation after revocation will not consult this override. Emits an override_revoked audit event.",
    parameters: {
      type: "object",
      properties: {
        override_id: {
          type: "string",
          description: "Override ID returned by axonflow_create_override.",
        },
      },
      required: ["override_id"],
      additionalProperties: false,
    },
    execute: async (_id, args) => {
      const overrideId = readString(args, "override_id");
      if (!overrideId) return fail("override_id is required");
      try {
        await clientRef.current.revokeOverride(overrideId);
        return ok({ override_id: overrideId, revoked: true });
      } catch (e) {
        const { message, details } = describeError(e);
        return fail(message, details);
      }
    },
  };
}

// ─── axonflow_get_tenant_id ────────────────────────────────────────────
//
// Cross-plugin parity tool (S3 lane of axonflow-enterprise#1958). The
// other three plugin hosts (claude-code / cursor / codex) consume this
// from the agent's MCP server via auto-discovery. OpenClaw doesn't
// proxy that MCP server, so we register a local equivalent that builds
// the same shape from the resolved plugin config — tenant_id, the
// tier field `buildStatusReport` emits (the Hosted plan itself is resolved
// by AxonFlow from the linked account), and the Hosted checkout endpoint. Keeps cross-plugin behaviour consistent: any host that has the
// AxonFlow plugin loaded can answer "what's my tenant ID?" inline
// without spawning a shell.

export function buildGetTenantIdTool(
  pluginConfig?: Record<string, unknown>,
): AgentToolDef {
  return {
    name: "axonflow_get_tenant_id",
    label: "AxonFlow: Get Tenant ID + Tier",
    description:
      "Return this AxonFlow plugin install's tenant_id, deployment mode (tier: \"hosted\" or \"self-hosted\"), " +
      "endpoint, and authenticated hosted checkout endpoint. The Hosted plan itself is decided by the AxonFlow " +
      "server from the linked account (plan_source: \"server\"); this tool does not report it. " +
      "Hosted checkout binds the tenant automatically. Available in every plan.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute: async () => {
      // Lazy import keeps the tool table cheap to build at registration
      // time — the status module pulls in fs + path which we don't want
      // to run unless the tool is actually invoked.
      const { buildStatusReport, resolveStatusInputs } = await import("./status.js");
      try {
        // #167: this tool runs INSIDE the runtime, so it is handed the live
        // pluginConfig and reports the endpoint + identity governed traffic
        // actually uses. Before, it resolved from the environment alone and
        // returned the cached Community-SaaS tenant to self-hosted callers.
        const inputs = resolveStatusInputs(pluginConfig);
        const report = buildStatusReport(inputs);
        return ok({
          tenant_id: report.tenant_id,
          tier: report.tier,
          plan_source: report.plan_source,
          endpoint: report.endpoint,
          mode: report.mode,
          identity_source: report.identity_source,
          checkout_url: report.upgrade_url,
          checkout_method: "POST",
        });
      } catch (e) {
        const { message, details } = describeError(e);
        return fail(message, details);
      }
    },
  };
}

// ─── Hosted plan proxy tools (4) ───────────────────────────────────────
//
// Cross-plugin parity: claude / cursor / codex auto-discover these from
// the agent's MCP server `/api/v1/mcp-server` `tools/list`. OpenClaw
// doesn't proxy that MCP server today, so each of the 4 tools is
// registered locally as an AgentToolDef whose `execute()` forwards to
// the agent via `clientRef.current.callMCPTool(name, args)`.
//
// Upgrade-envelope handling: when a Free-tier caller hits a graduated cap
// (active_policies, hitl_approvals_window) or a paid-plan-only gate
// (limit_type feature_pro_only on get_cost_estimate), the agent emits the
// locked V1 envelope shape. callMCPTool detects the envelope inside
// the JSON-RPC `result.content[0].text` payload, surfaces the upgrade
// prompt via the host plugin logger (gated to once-per-UTC-day), and
// stamps the throttle file. The proxy tool returns a plain `fail(...)`
// carrying only the limit facts and the public pricing URL (limitFacts).
//
// Schemas mirror the locked definitions in
// `axonflow-enterprise/platform/agent/mcp_v1_pro_tools.go` —
// drift-tracked: any change to the agent-side schemas needs a
// matching update here.

/** The Hosted plans page: the only link a limit result ever carries. */
export const PRICING_URL = SAAS_PRICING_URL;

/**
 * The facts of a limit envelope that may reach the agent: which limit, its
 * numbers, when it resets, and the public pricing URL. The server's
 * `error` / `upgrade.wording` and its `buy_url` / `compare_url` are dropped:
 * servers before the Hosted Starter rename sell a retired plan there and
 * link a retired payment page.
 */
export function limitFacts(env: import("./upgrade-prompt.js").V1RateLimitEnvelope): Record<string, unknown> {
  // Only validated values are copied: never a raw server value.
  const raw = env as unknown as Record<string, unknown>;
  const safeCount = (v: unknown): number | null =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
  const facts: Record<string, unknown> = {
    limit_type: typeof raw["limit_type"] === "string" ? raw["limit_type"].replace(/[^a-z_]/g, "").slice(0, 40) : "",
  };
  const tier = safePlanName(raw["tier"]);
  if (tier !== null) facts["tier"] = tier;
  const limit = safeCount(raw["limit"]);
  if (limit !== null) facts["limit"] = limit;
  const remaining = safeCount(raw["remaining"]);
  if (remaining !== null) facts["remaining"] = remaining;
  const rawPeriod = raw["window"];
  if (typeof rawPeriod === "string") {
    const period = rawPeriod.replace(/[^a-z0-9_]/g, "").slice(0, 40);
    if (period !== "") facts["window"] = period;
  }
  const resetsAt = safeTimestamp(raw["resets_at"]);
  if (resetsAt !== null) facts["resets_at"] = resetsAt;
  facts["pricing_url"] = PRICING_URL;
  // Newer servers name the plan. The notice describes this tool's result
  // only: it names the plan, the reset and the upgrade link, and makes no
  // claim about governance (that depends on the endpoint's mode).
  const info = planLimitInfo(env);
  if (info !== null) {
    facts["plan_display_name"] = info.plan;
    const periodResetsAt = safeTimestamp(raw["period_resets_at"]);
    if (periodResetsAt !== null) facts["period_resets_at"] = periodResetsAt;
    facts["upgrade_url"] = info.upgradeUrl;
    facts["notice"] = `AxonFlow: Your ${info.plan} plan reached its limit (${info.fact}).` +
      (info.reset !== null ? ` It resets at ${info.reset}.` : "") +
      ` Upgrade: ${info.upgradeUrl}`;
  }
  return facts;
}

/** Whether the client behind a tool talks to Hosted; a test double without the method is self-hosted. */
function clientIsHosted(clientRef: ClientRef): boolean {
  const c = clientRef.current as { isHosted?: () => boolean };
  return typeof c.isHosted === "function" && c.isHosted() === true;
}

/**
 * The tool result's text for a limit. With a plan name: the plan-named
 * notice. Without one, on Hosted: never "Free-tier"; a request limit says
 * AxonFlow is not governing calls until it resets (tool calls need approval
 * and are logged locally), a feature or count limit only that a Hosted plan
 * limit was reached. Self-hosted keeps the earlier wording.
 */
function limitText(facts: Record<string, unknown>, hosted = false): string {
  if (typeof facts["notice"] === "string") return facts["notice"];
  const limitType = String(facts["limit_type"]);
  if (hosted) {
    const limit = typeof facts["limit"] === "number" ? `, limit ${facts["limit"]}` : "";
    const resets = typeof facts["resets_at"] === "string" ? ` It resets at ${facts["resets_at"]}.` : "";
    const head = isRequestVolumeLimit(limitType)
      ? `AxonFlow: a Hosted limit was reached (${limitType}${limit}). AxonFlow is not governing calls until the limit resets; tool calls need your approval and are logged locally.`
      : `AxonFlow: a Hosted plan limit was reached (${limitType}${limit}).`;
    return `${head}${resets} Plans: ${PRICING_URL}`;
  }
  const parts = [`AxonFlow Free-tier limit reached (${limitType}`];
  if (typeof facts["limit"] === "number") parts[0] += `, limit ${facts["limit"]}`;
  parts[0] += ").";
  if (typeof facts["resets_at"] === "string") parts.push(`It resets at ${facts["resets_at"]}.`);
  parts.push(`Plans: ${PRICING_URL}`);
  return parts.join(" ");
}

function describeMCPCallResult<T>(
  res:
    | { kind: "ok"; result: unknown }
    | { kind: "envelope"; envelope: import("./upgrade-prompt.js").V1RateLimitEnvelope }
    | { kind: "throttled" }
    | { kind: "error"; message: string; status?: number },
  successKey: T,
  hosted = false,
): ToolResult {
  void successKey; // present in the type for future use; intentionally unused at runtime
  if (res.kind === "ok") {
    return ok(res.result);
  }
  if (res.kind === "envelope") {
    const facts = limitFacts(res.envelope);
    return fail(limitText(facts, hosted), facts);
  }
  if (res.kind === "throttled") {
    return fail(
      `An AxonFlow hosted limit is active. Try again after the reported deadline. Plans: ${PRICING_URL}`,
      { throttled: true },
    );
  }
  return fail(res.message, res.status !== undefined ? { status: res.status } : undefined);
}

export function buildRequestApprovalTool(clientRef: ClientRef): AgentToolDef {
  return {
    name: "axonflow_request_approval",
    label: "AxonFlow: Request HITL Approval",
    description:
      "Request human-in-the-loop approval before executing a risky operation (e.g. shell command, file write, git push). " +
      "Hosted availability and allowance are reported by the current plan.",
    parameters: {
      type: "object",
      properties: {
        original_query: {
          type: "string",
          description: "The user's original natural-language request that prompted this approval check.",
        },
        request_type: {
          type: "string",
          description: "Category of the operation requiring approval (e.g. 'shell_command', 'file_write', 'git_push').",
        },
        trigger_reason: {
          type: "string",
          description: "Why approval is being requested (e.g. 'destructive_command', 'production_deploy').",
        },
        severity: {
          type: "string",
          enum: ["low", "medium", "high", "critical"],
          description: "Risk severity of the operation.",
        },
      },
      required: ["original_query", "request_type"],
      additionalProperties: false,
    },
    execute: async (_id, args) => {
      try {
        const res = await clientRef.current.callMCPTool("axonflow_request_approval", args);
        return describeMCPCallResult(res, "approval", clientIsHosted(clientRef));
      } catch (e) {
        const { message, details } = describeError(e);
        return fail(message, details);
      }
    },
  };
}

export function buildCreateTenantPolicyTool(clientRef: ClientRef): AgentToolDef {
  return {
    name: "axonflow_create_tenant_policy",
    label: "AxonFlow: Create Tenant Policy",
    description:
      "Create a custom tenant-scoped governance policy within the current hosted or self-hosted plan. " +
      "Useful for rules like 'block writes to ~/.ssh/' or 'require approval for any rm -rf'.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Human-readable policy name." },
        description: { type: "string", description: "What the policy does." },
        connector_type: {
          type: "string",
          description: "Tool / connector this policy applies to (e.g. 'openclaw.Bash', '*' for all).",
        },
        pattern: {
          type: "string",
          description: "Regex or literal pattern to match against tool inputs.",
        },
        action: {
          type: "string",
          enum: ["block", "warn", "audit", "require_approval"],
          description: "Action to take on match.",
        },
      },
      required: ["name", "connector_type", "pattern", "action"],
      additionalProperties: false,
    },
    execute: async (_id, args) => {
      try {
        const res = await clientRef.current.callMCPTool("axonflow_create_tenant_policy", args);
        return describeMCPCallResult(res, "policy", clientIsHosted(clientRef));
      } catch (e) {
        const { message, details } = describeError(e);
        return fail(message, details);
      }
    },
  };
}

export function buildGetCostEstimateTool(clientRef: ClientRef): AgentToolDef {
  return {
    name: "axonflow_get_cost_estimate",
    label: "AxonFlow: LLM Cost Pre-Flight Estimate",
    description:
      "Estimate the LLM token cost of a planned multi-step operation BEFORE running it. " +
      "Availability follows the current plan. Returns input/output token estimates and total cost in USD.",
    parameters: {
      type: "object",
      properties: {
        plan: {
          type: "string",
          description: "Description of the multi-step operation to cost-estimate.",
        },
        model: {
          type: "string",
          description: "LLM model identifier (e.g. 'claude-opus-4-7', 'gpt-4'). Defaults to the agent's default model.",
        },
      },
      required: ["plan"],
      additionalProperties: false,
    },
    execute: async (_id, args) => {
      try {
        const res = await clientRef.current.callMCPTool("axonflow_get_cost_estimate", args);
        return describeMCPCallResult(res, "estimate", clientIsHosted(clientRef));
      } catch (e) {
        const { message, details } = describeError(e);
        return fail(message, details);
      }
    },
  };
}

/** Server-side MCP tool name on AxonFlow 11.6.0 and later. */
export const HOSTED_STARTER_FEATURES_MCP_TOOL = "axonflow_list_hosted_starter_features";
/**
 * Name the same server tool had before 11.6.0. Newer servers still answer it
 * as an unlisted alias for a while; the plugin only calls it when the server
 * reports the new name as unknown.
 */
export const LEGACY_FEATURES_MCP_TOOL = "axonflow_list_pro_features";

/** True for the JSON-RPC answer an AxonFlow MCP server gives an unknown tool. */
function isUnknownToolError(
  res: Awaited<ReturnType<ClientRef["current"]["callMCPTool"]>>,
): boolean {
  return res.kind === "error" && /^Unknown tool:/.test(res.message);
}

/** Keys a features answer may carry that the agent never receives: the
 * server's sales text, its links and its price. */
const FEATURE_NON_FACT_KEY = /^(wording|buy_url|upgrade_url|compare_url|checkout_url|tone|pricing|price.*)$/i;

/**
 * The feature facts of a features-list answer, with the server's wording,
 * links, price and tone removed at every depth, plus the public pricing URL.
 * A server before the Hosted Starter rename sold a retired plan there and
 * linked its payment page.
 */
export function neutralFeatures(result: unknown): unknown {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (!FEATURE_NON_FACT_KEY.test(k)) out[k] = strip(val);
      }
      return out;
    }
    return v;
  };
  const facts = strip(result);
  if (facts !== null && typeof facts === "object" && !Array.isArray(facts)) {
    return { ...(facts as Record<string, unknown>), pricing_url: PRICING_URL };
  }
  return { result: facts, pricing_url: PRICING_URL };
}

async function listHostedStarterFeatures(
  clientRef: ClientRef,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  try {
    let res = await clientRef.current.callMCPTool(HOSTED_STARTER_FEATURES_MCP_TOOL, args);
    if (isUnknownToolError(res)) {
      // A platform older than 11.6.0 serves this tool under its
      // previous name only.
      res = await clientRef.current.callMCPTool(LEGACY_FEATURES_MCP_TOOL, args);
    }
    if (res.kind === "ok") {
      return ok(neutralFeatures(res.result));
    }
    return describeMCPCallResult(res, "features", clientIsHosted(clientRef));
  } catch (e) {
    const { message, details } = describeError(e);
    return fail(message, details);
  }
}

/**
 * Deprecated alias, kept registered for the 2.x line so tool allowlists that
 * name the old tool keep working. Same behaviour as
 * {@link buildListHostedStarterFeaturesTool}. Removed in 3.0.0.
 */
export function buildListProFeaturesAliasTool(clientRef: ClientRef): AgentToolDef {
  return {
    name: "axonflow_list_pro_features",
    label: "AxonFlow: List Hosted Starter Features (deprecated name)",
    description:
      "Deprecated alias of axonflow_list_hosted_starter_features, kept for existing tool allowlists; " +
      "removed in 3.0.0. Returns the Hosted Starter plan's feature data as reported by the AxonFlow platform.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute: async (_id, args) => listHostedStarterFeatures(clientRef, args),
  };
}

export function buildListHostedStarterFeaturesTool(clientRef: ClientRef): AgentToolDef {
  return {
    name: "axonflow_list_hosted_starter_features",
    label: "AxonFlow: List Hosted Starter Features",
    description:
      "Return the Hosted Starter plan's feature data as reported by the AxonFlow platform. Available in all tiers.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute: async (_id, args) => listHostedStarterFeatures(clientRef, args),
  };
}

/**
 * Build the full set of agent-callable tools. Order is irrelevant — the
 * registration order is preserved by OpenClaw but tool dispatch is by
 * name lookup, not array position.
 */
export function buildAgentTools(
  clientRef: ClientRef,
  pluginConfig?: Record<string, unknown>,
): AgentToolDef[] {
  return [
    buildAuditSearchTool(clientRef),
    buildExplainDecisionTool(clientRef),
    buildListRecentDecisionsTool(clientRef),
    buildListOverridesTool(clientRef),
    buildCreateOverrideTool(clientRef),
    buildRevokeOverrideTool(clientRef),
    buildGetTenantIdTool(pluginConfig),
    buildRequestApprovalTool(clientRef),
    buildCreateTenantPolicyTool(clientRef),
    buildGetCostEstimateTool(clientRef),
    buildListHostedStarterFeaturesTool(clientRef),
    buildListProFeaturesAliasTool(clientRef),
  ];
}
