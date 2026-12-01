/**
 * before_tool_call hook — input governance.
 *
 * Evaluates tool arguments against AxonFlow policies before execution.
 * Can block the call, require human approval, or allow through.
 */

import type { MCPCheckInputResponse } from "./axonflow-client.js";
import type { ClientRef } from "./client-ref.js";
import type { AxonFlowPluginConfig } from "./config.js";
import { POLICY_CHECK_FAILURE_DEFAULT, shouldGovernTool } from "./config.js";
import { noteUngovernedFailOpen } from "./fail-open-notice.js";
import {
  recordToolCallEvaluated,
  recordToolCallBlocked,
  recordToolCallApprovalRequired,
  recordToolCallAllowed,
  recordGovernanceError,
} from "./metrics.js";

/** Result type matching OpenClaw's PluginHookBeforeToolCallResult. */
export interface BeforeToolCallResult {
  params?: Record<string, unknown>;
  block?: boolean;
  blockReason?: string;
  requireApproval?: {
    title: string;
    description: string;
    severity?: "info" | "warning" | "critical";
    timeoutMs?: number;
    timeoutBehavior?: "allow" | "deny";
  };
}

/** Derive connector_type from tool name for AxonFlow policy evaluation. */
export function deriveConnectorType(toolName: string): string {
  return `openclaw.${toolName}`;
}

/**
 * Format the Plugin Batch 1 richer-context fields (decision_id, risk_level,
 * override availability, top matched policy) into a suffix users see in the
 * OpenClaw block message / approval dialog.
 *
 * Every field is optional (older AxonFlow platforms return undefined for all
 * of them). When no richer context is present, returns an empty string so
 * the caller can safely concatenate.
 *
 * Split out of the block/approval return sites so the same formatting is used
 * in both — so users see the same decision identifier + unblock path
 * regardless of whether they hit a deny or a highRiskTools approval gate.
 */
export function formatRicherContext(check: MCPCheckInputResponse): string {
  const parts: string[] = [];
  if (check.decision_id) parts.push(`decision: ${check.decision_id}`);
  if (check.risk_level) parts.push(`risk: ${check.risk_level}`);
  if (check.policy_matches && check.policy_matches.length > 0) {
    const first = check.policy_matches[0];
    if (first?.policy_name) parts.push(`policy: ${first.policy_name}`);
  }
  if (check.override_available === true) {
    if (check.override_existing_id) {
      parts.push(`active override: ${check.override_existing_id}`);
    } else {
      parts.push("override available via explain_decision MCP tool");
    }
  }
  return parts.length > 0 ? ` [${parts.join(", ")}]` : "";
}

/**
 * Regex used by the auth-error classifier for message-based matching.
 *
 * v1.2.1 change: word-boundary anchors (`\b`) instead of raw substring
 * matches. The previous version's `.includes("auth")` accidentally matched
 * "author", "authority", "authoritative", etc. It also had a special-case
 * exclusion for "auth server" to work around that. With word boundaries,
 * the false positives go away and the special-case exclusion is no longer
 * needed.
 *
 * The pattern matches any of:
 *   \b401\b             — HTTP 401 as a standalone token
 *   \b403\b             — HTTP 403 as a standalone token
 *   \bunauthorized\b
 *   \bforbidden\b
 *   \bcredentials?\b
 *   \bauth(?:entication|orization)?\b  — "auth", "authentication", "authorization" but NOT "author" / "authoritative"
 *   \b(?:invalid|expired)[ _-]?token\b — "invalid token" / "expired token" / "invalid_token" / "expired-token"
 *   \btoken[ _-]?invalid\b             — "token invalid" / "token_invalid"
 */
const AUTH_ERROR_PATTERN = new RegExp(
  [
    "\\b401\\b",
    "\\b403\\b",
    "\\bunauthorized\\b",
    "\\bforbidden\\b",
    "\\bcredentials?\\b",
    "\\bauth(?:entication|orization)?\\b",
    "\\b(?:invalid|expired)[ _-]?token\\b",
    "\\btoken[ _-]?invalid\\b",
  ].join("|"),
  "i",
);

/**
 * Classify an error thrown by the AxonFlow client as an auth/config error
 * vs a transient network / server-side error.
 *
 * Decision order:
 * 1. If the error exposes a numeric `.status` / `.statusCode`, that status is
 *    AUTHORITATIVE: 401/403 is an auth error, anything else is not, and the
 *    message is never consulted.
 * 2. Only when no status is exposed — thrown errors from third-party fetch
 *    wrappers and legacy code — fall back to regex-matching the message with
 *    word-boundary anchors.
 * 3. Everything else is a network/transient error: the check did not
 *    happen, and the caller asks for approval (or, for a tool the operator
 *    listed in `failOpenTools`, lets it run with the warning).
 *
 * WHY THE STATUS SHORT-CIRCUITS BOTH WAYS (#167 R3). `AxonFlowHttpError`
 * carries the platform's own reason in its message. A transient 5xx whose
 * body happens to mention authentication — an ALB answering
 * `502 {"error":"upstream authentication service unavailable"}` is the
 * canonical case — would otherwise fall through to the message regex, be
 * classified as an auth error and hard-block every governed tool call under
 * the default `onError: "block"`, telling the operator to fix credentials
 * that are fine. Server-controlled text must not steer that decision when the
 * status already answers it.
 *
 * Used by the before_tool_call hook handler to choose between the auth path
 * (`onError`) and the no-decision path (approval, or `failOpenTools`).
 */
export function isAxonFlowAuthError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;

  // Preferred path: typed error with an HTTP status. Decisive in BOTH
  // directions — a non-auth status ends the classification here.
  const maybeStatus =
    (err as { status?: number; statusCode?: number }).status ??
    (err as { status?: number; statusCode?: number }).statusCode;
  if (typeof maybeStatus === "number" && Number.isFinite(maybeStatus)) {
    return maybeStatus === 401 || maybeStatus === 403;
  }

  // Fallback: message-based pattern match with word boundaries.
  const message =
    err instanceof Error ? err.message : String(err);
  return AUTH_ERROR_PATTERN.test(message);
}

export function isAxonFlowPaymentRequired(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const status = (err as { status?: number; statusCode?: number }).status ??
    (err as { status?: number; statusCode?: number }).statusCode;
  return status === 402;
}

export function isAxonFlowHostedLimitReached(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const candidate = err as {
    status?: number;
    statusCode?: number;
    responseBody?: Record<string, unknown>;
    tierLimit?: string;
  };
  const status = candidate.status ?? candidate.statusCode;
  return status === 429 &&
    (candidate.responseBody?.["error"] === "hosted_monthly_limit_reached" ||
      candidate.tierLimit === "monthly_governed_events");
}

/**
 * Does this error already carry its own operator-visible notice?
 *
 * `AxonFlowClient.markAuthFailed()` — the ONE place the client emits its
 * one-shot auth warning — fires from the `fetchWithTimeout` chokepoint on
 * `response.status === 401` only, and the circuit-breaker short-circuit
 * rethrows a synthetic error that also carries `status: 401`. So exactly the
 * status-401 shape is guaranteed to have been announced.
 *
 * Everything else in the auth class — a thrown 403, or a message-classified
 * error that exposes no status at all — never trips `markAuthFailed`. Under
 * `onError: "allow"` those paths used to proceed ungoverned with NO signal
 * (#170); the before_tool_call handler now announces the ungoverned outcome
 * for them via `noteUngovernedFailOpen`, keeping the 401 path's semantics
 * (client notice only, no second warning) unchanged.
 */
export function carriesOwnAuthNotice(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const maybeStatus =
    (err as { status?: number; statusCode?: number }).status ??
    (err as { status?: number; statusCode?: number }).statusCode;
  return maybeStatus === 401;
}

function highRiskApproval(
  toolName: string,
  check: MCPCheckInputResponse,
): NonNullable<BeforeToolCallResult["requireApproval"]> {
  // Map platform risk_level (low|medium|high|critical) to OpenClaw's
  // approval severity (info|warning|critical). When the platform doesn't
  // surface risk_level, fall back to warning to preserve v1.2.x behavior.
  let severity: "info" | "warning" | "critical" = "warning";
  if (check.risk_level === "critical" || check.risk_level === "high") {
    severity = "critical";
  } else if (check.risk_level === "low") {
    severity = "info";
  }
  return {
    title: `AxonFlow: ${toolName} requires approval`,
    description:
      `Tool call governed by AxonFlow. ${check.policies_evaluated} policies evaluated.` +
      formatRicherContext(check),
    severity,
    timeoutMs: 60_000,
    timeoutBehavior: "deny",
  };
}

/**
 * The approval request used when there is no policy decision to act on: the
 * check failed, so a person decides. Denied when nobody answers in time.
 */
function approvalWithoutDecision(
  toolName: string,
): NonNullable<BeforeToolCallResult["requireApproval"]> {
  return {
    title: `AxonFlow: ${toolName} requires approval`,
    description: "AxonFlow policy check unavailable; independent approval is required before execution.",
    severity: "critical",
    timeoutMs: 60_000,
    timeoutBehavior: "deny",
  };
}

/**
 * Create the before_tool_call hook handler.
 *
 * Decision logic:
 * 1. If tool is excluded from governance: allow through (no check)
 * 2. Call mcp_check_input with tool args serialized as JSON
 * 3. If blocked by policy: return { block: true, blockReason }
 * 4. If tool is in highRiskTools AND allowed: return { requireApproval }
 * 5. Otherwise: allow through
 *
 * When the check itself fails there is no decision:
 * - payment required / Hosted allowance reached: block
 * - any non-auth failure (unreachable, timeout, 5xx, malformed answer):
 *   requireApproval, unless the operator listed the tool in `failOpenTools`
 *   (then it runs ungoverned, with the one-time warning). `highRiskTools`
 *   wins over `failOpenTools`.
 * - auth failure (401 / 403): `onError` decides, block by default
 */
export function createBeforeToolCallHandler(
  clientRef: ClientRef,
  config: AxonFlowPluginConfig,
) {
  return async (event: {
    toolName: string;
    params: Record<string, unknown>;
    runId?: string;
    toolCallId?: string;
  }): Promise<BeforeToolCallResult | undefined> => {
    if (!shouldGovernTool(event.toolName, config)) {
      return undefined;
    }

    recordToolCallEvaluated();

    // The default Hosted flow has no credential before Portal pairing. Fence
    // locally, before throttle/network fail-open handling or onError=allow.
    if (clientRef.hostedLinkRequired) {
      recordToolCallBlocked();
      return { block: true, blockReason: "Link this client to a Hosted account before making governed calls." };
    }

    const connectorType = deriveConnectorType(event.toolName);
    const statement = JSON.stringify(event.params);

    let check;
    try {
      const eventId = event.toolCallId ?? event.runId;
      check = eventId
        ? await clientRef.current.mcpCheckInput(
            connectorType, statement, config.defaultOperation ?? "execute", eventId,
          )
        : await clientRef.current.mcpCheckInput(
            connectorType, statement, config.defaultOperation ?? "execute",
          );
    } catch (err) {
      recordGovernanceError();

      if (isAxonFlowPaymentRequired(err)) {
        recordToolCallBlocked();
        const checkoutUrl = (err as { checkoutUrl?: unknown }).checkoutUrl;
        return {
          block: true,
          blockReason: typeof checkoutUrl === "string" && checkoutUrl.startsWith("https://")
            ? `AxonFlow Hosted governance needs an active plan. Complete checkout: ${checkoutUrl}`
            : "AxonFlow Hosted governance needs an active paid plan. Open the Hosted Portal to complete checkout.",
        };
      }

      if (isAxonFlowHostedLimitReached(err)) {
        recordToolCallBlocked();
        return {
          block: true,
          blockReason: err instanceof Error
            ? err.message
            : "AxonFlow Hosted Starter monthly allowance reached.",
        };
      }

      // Classify the failure. Auth errors (401/403) respect config.onError,
      // defaulting to block, because they indicate a misconfiguration the
      // operator can and should fix. Everything else (timeout, DNS failure,
      // connection refused, 5xx, a malformed or oversize answer) means the
      // check did not happen, and config.onError has no say in it: the call
      // needs approval unless the operator named the tool in failOpenTools.
      // The endpoint is read off the CLIENT, not off `config`: in
      // community-saas mode registerAxonFlowGovernance swaps in a client
      // built on the endpoint the register response named, so `config`
      // can name a host the failing request never touched. Optional call
      // so test doubles without the accessor degrade to the config value.
      const failedEndpoint =
        (typeof clientRef.current.getEndpoint === "function"
          ? clientRef.current.getEndpoint()
          : "") || config.endpoint;

      const isAuthError = isAxonFlowAuthError(err);
      if (!isAuthError) {
        // No decision exists. highRiskTools is checked first, so it wins over
        // failOpenTools.
        if (config.highRiskTools?.includes(event.toolName)) {
          recordToolCallApprovalRequired();
          return { requireApproval: approvalWithoutDecision(event.toolName) };
        }
        const operatorAllowsUngoverned =
          config.failOpenTools?.includes(event.toolName) === true;
        if (!operatorAllowsUngoverned && POLICY_CHECK_FAILURE_DEFAULT === "approval") {
          recordToolCallApprovalRequired();
          return { requireApproval: approvalWithoutDecision(event.toolName) };
        }
        // The operator named this tool in failOpenTools: it runs without a
        // policy decision. Announce once per process that this is happening
        // (#167), so a session cannot go ungoverned without the user being
        // told.
        noteUngovernedFailOpen(failedEndpoint, err);
        recordToolCallAllowed();
        return undefined;
      }

      // Auth error — respect config.onError (which defaults to "block").
      if (config.onError === "allow") {
        // #170: proceeding IS the ungoverned outcome, whatever the error's
        // class. A status-401 stays quiet here because the client's own
        // one-shot notice (markAuthFailed at the fetch chokepoint) already
        // announced that governance is disabled for the session. Every other
        // auth-classified error — a thrown 403, or a message-classified
        // error exposing no status — previously proceeded with no signal at
        // all: zero policy evaluation, zero warning. The fail-open POLICY is
        // unchanged; only the silence is.
        if (config.highRiskTools?.includes(event.toolName)) {
          recordToolCallApprovalRequired();
          return { requireApproval: approvalWithoutDecision(event.toolName) };
        }
        if (!carriesOwnAuthNotice(err)) {
          noteUngovernedFailOpen(failedEndpoint, err);
        }
        recordToolCallAllowed();
        return undefined;
      }
      recordToolCallBlocked();
      return {
        block: true,
        blockReason: `AxonFlow auth error: ${err instanceof Error ? err.message : "unknown error"}. Fix configuration to restore tool access.`,
      };
    }

    if (!check.allowed) {
      recordToolCallBlocked();
      const baseReason = check.block_reason ?? "Blocked by AxonFlow policy";
      return {
        block: true,
        blockReason: baseReason + formatRicherContext(check),
      };
    }

    // #192: discharge a request-phase redaction by SUBSTITUTING the platform's
    // engine-masked statement for the caller's original parameters.
    //
    // ADR-056 forbids this plugin from redacting for itself, so substitution is
    // the only sanctioned discharge. Before this, the masked text was not read
    // at all and the tool ran on the original parameters.
    //
    // # WHY EVERY FAILURE HERE BLOCKS
    //
    // Three ways the substitution can fail to happen, and all three block
    // rather than proceed. Once the platform has told us a redaction applies,
    // running the tool on unmasked parameters is not a degraded outcome, it is
    // the outcome the redaction existed to prevent - so there is no arm of this
    // branch that continues with the original.
    //
    // `redaction_evaluated` is checked SEPARATELY from the presence of the
    // masked text, per the platform contract (#2563 B1): absent-or-false means
    // the redactor never ran, and "it found nothing" is then indistinguishable
    // from "it never looked". Collapsing the two is how content proceeds
    // unmasked under the belief that it was checked.
    if (typeof check.redacted_statement === "string") {
      if (check.redaction_evaluated !== true) {
        recordToolCallBlocked();
        return {
          block: true,
          blockReason:
            "AxonFlow returned a redacted statement but did not report the redaction " +
            "detector as having run, so the masked content cannot be trusted. " +
            "Blocking rather than proceeding." + formatRicherContext(check),
        };
      }
      let maskedParams: unknown;
      try {
        maskedParams = JSON.parse(check.redacted_statement);
      } catch {
        recordToolCallBlocked();
        return {
          block: true,
          blockReason:
            "AxonFlow returned a redacted statement this plugin could not parse back " +
            "into tool parameters, so the redaction cannot be applied. Blocking rather " +
            "than running the tool on unmasked input." + formatRicherContext(check),
        };
      }
      if (maskedParams === null || typeof maskedParams !== "object" || Array.isArray(maskedParams)) {
        recordToolCallBlocked();
        return {
          block: true,
          blockReason:
            "AxonFlow returned a redacted statement that is not a parameter object, " +
            "so the redaction cannot be applied. Blocking rather than running the tool " +
            "on unmasked input." + formatRicherContext(check),
        };
      }

      // Redaction changes the parameters the tool will receive; it does not
      // discharge an independently configured human-approval requirement.
      // Return both fields so OpenClaw holds the high-risk call for approval
      // and, after approval, executes only the platform-masked parameters.
      if (
        config.highRiskTools &&
        config.highRiskTools.includes(event.toolName)
      ) {
        recordToolCallApprovalRequired();
        return {
          params: maskedParams as Record<string, unknown>,
          requireApproval: highRiskApproval(event.toolName, check),
        };
      }
      recordToolCallAllowed();
      // The SUBSTITUTION. OpenClaw runs the tool with these parameters instead
      // of event.params.
      return { params: maskedParams as Record<string, unknown> };
    }

    // High-risk tools get approval even when policy allows
    if (
      config.highRiskTools &&
      config.highRiskTools.includes(event.toolName)
    ) {
      recordToolCallApprovalRequired();
      return {
        requireApproval: highRiskApproval(event.toolName, check),
      };
    }

    recordToolCallAllowed();
    return undefined;
  };
}
