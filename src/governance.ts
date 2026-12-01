/**
 * before_tool_call hook — input governance.
 *
 * Evaluates tool arguments against AxonFlow policies before execution.
 * Can block the call, require human approval, or allow through.
 */

import { AxonFlowHttpError, type MCPCheckInputResponse } from "./axonflow-client.js";
import type { ClientRef } from "./client-ref.js";
import type { AxonFlowPluginConfig } from "./config.js";
import { POLICY_CHECK_FAILURE_DEFAULT, shouldGovernTool } from "./config.js";
import { noteTransportRefused, noteUngovernedFailOpen } from "./fail-open-notice.js";
import { AxonFlowInsecureTransportError, safeHttpsUrlForDisplay } from "./transport.js";
import { textForDisplay } from "./sanitize-text.js";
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
/** Longest platform block reason shown to the user and the model, in characters. */
const MAX_BLOCK_REASON_LENGTH = 1000;
/** Longest identifier or name from a platform answer shown in a decision line. */
const MAX_CONTEXT_FIELD_LENGTH = 200;

export function formatRicherContext(check: MCPCheckInputResponse): string {
  const parts: string[] = [];
  // Identifiers and names from the platform's answer: control characters
  // removed and each one limited in length before it is shown.
  const decisionId = textForDisplay(check.decision_id, MAX_CONTEXT_FIELD_LENGTH);
  const riskLevel = textForDisplay(check.risk_level, MAX_CONTEXT_FIELD_LENGTH);
  if (decisionId) parts.push(`decision: ${decisionId}`);
  if (riskLevel) parts.push(`risk: ${riskLevel}`);
  if (check.policy_matches && check.policy_matches.length > 0) {
    const first = check.policy_matches[0];
    const policyName = textForDisplay(first?.policy_name, MAX_CONTEXT_FIELD_LENGTH);
    if (policyName) parts.push(`policy: ${policyName}`);
  }
  if (check.override_available === true) {
    const overrideId = textForDisplay(check.override_existing_id, MAX_CONTEXT_FIELD_LENGTH);
    if (overrideId) {
      parts.push(`active override: ${overrideId}`);
    } else {
      parts.push("override available via explain_decision MCP tool");
    }
  }
  return parts.length > 0 ? ` [${parts.join(", ")}]` : "";
}

/**
 * Is this an authentication / authorization answer from the AxonFlow endpoint?
 *
 * True only for an `AxonFlowHttpError` whose HTTP status is 401 or 403: an
 * error this client built from a real response status. Nothing else counts.
 * In particular the error's MESSAGE is never consulted. Messages can carry
 * text the peer chose (a platform reason, a hostname), and a decision between
 * "ask the operator's `onError` setting" and "there is no decision" must not
 * be steerable by what a peer writes. A redirect, a timeout, an oversize or
 * malformed body, a connection failure and every non-401/403 status are all
 * "no decision", whatever their text says.
 *
 * Used by the before_tool_call and message_sending handlers to choose between
 * the auth path (`onError`) and the no-decision path.
 */
export function isAxonFlowAuthError(err: unknown): boolean {
  return err instanceof AxonFlowHttpError && (err.status === 401 || err.status === 403);
}

export function isAxonFlowPaymentRequired(err: unknown): boolean {
  return err instanceof AxonFlowHttpError && err.status === 402;
}

export function isAxonFlowHostedLimitReached(err: unknown): boolean {
  return err instanceof AxonFlowHttpError && err.status === 429 &&
    (err.responseBody?.["error"] === "hosted_monthly_limit_reached" ||
      err.tierLimit === "monthly_governed_events");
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
  return err instanceof AxonFlowHttpError && err.status === 401;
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
  cause?: unknown,
): NonNullable<BeforeToolCallResult["requireApproval"]> {
  // A refused transport is a local configuration fault. Its message is this
  // plugin's own text (the host and the fix), not text from a server, so it
  // is shown: the person approving sees why no check was made.
  const refused = cause instanceof AxonFlowInsecureTransportError;
  if (refused) noteTransportRefused(cause);
  return {
    title: `AxonFlow: ${toolName} requires approval`,
    description: refused
      ? `AxonFlow policy check not made: ${cause.message} Independent approval is required before execution.`
      : "AxonFlow policy check unavailable; independent approval is required before execution.",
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
 * - auth failure (a 401 from the endpoint; the check paths turn a JSON 403
 *   into a policy block and any other 403 into a failed check): `onError`
 *   decides, block by default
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
    // Parameters that cannot be serialised (a BigInt, a circular structure)
    // cannot be checked. That is a failed check, never an unhandled throw:
    // the call requires approval.
    let statement: string;
    try {
      statement = JSON.stringify(event.params);
    } catch {
      recordGovernanceError();
      recordToolCallApprovalRequired();
      return { requireApproval: approvalWithoutDecision(event.toolName) };
    }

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
        // Shown only if it is a well-formed https URL with no credentials in it.
        const checkoutUrl = safeHttpsUrlForDisplay((err as { checkoutUrl?: unknown }).checkoutUrl);
        return {
          block: true,
          blockReason: checkoutUrl !== null
            ? `AxonFlow Hosted governance needs an active plan. Complete checkout: ${checkoutUrl}`
            : "AxonFlow Hosted governance needs an active paid plan. Open the Hosted Portal to complete checkout.",
        };
      }

      if (isAxonFlowHostedLimitReached(err)) {
        recordToolCallBlocked();
        return {
          block: true,
          // A recognised, structured platform answer (status 429 with the
          // hosted-limit code): its sanitised reason is the decision text.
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
          return { requireApproval: approvalWithoutDecision(event.toolName, err) };
        }
        // resolveConfig already removes highRiskTools names from
        // failOpenTools ignoring case; the same comparison is repeated here
        // so a config object built any other way gets the same precedence.
        const toolFolded = event.toolName.trim().toLowerCase();
        const highRiskIgnoringCase =
          config.highRiskTools?.some((name) => name.trim().toLowerCase() === toolFolded) === true;
        // A request the transport rule refused (plain http:// to a remote
        // host, credentials in the URL) is a configuration fault, not an
        // outage: failOpenTools does not apply to it, so no tool runs
        // ungoverned because of it.
        const transportRefused = err instanceof AxonFlowInsecureTransportError;
        const operatorAllowsUngoverned =
          !transportRefused &&
          !highRiskIgnoringCase &&
          config.failOpenTools?.includes(event.toolName) === true;
        if (!operatorAllowsUngoverned && POLICY_CHECK_FAILURE_DEFAULT === "approval") {
          recordToolCallApprovalRequired();
          return { requireApproval: approvalWithoutDecision(event.toolName, err) };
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
          return { requireApproval: approvalWithoutDecision(event.toolName, err) };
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
        // The status is the whole message: no text from the response is repeated.
        blockReason: `AxonFlow auth error (HTTP ${(err as AxonFlowHttpError).status}): the endpoint rejected this client's credentials. Fix configuration to restore tool access.`,
      };
    }

    if (!check.allowed) {
      recordToolCallBlocked();
      // The platform's reason is shown to the user and fed back to the model:
      // control characters are removed and the length is limited.
      const baseReason =
        textForDisplay(check.block_reason, MAX_BLOCK_REASON_LENGTH) || "Blocked by AxonFlow policy";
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
