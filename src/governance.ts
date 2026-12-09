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
import { planLimitInfo, planLimitLine, type PlanLimit } from "./upgrade-prompt.js";
import {
  catastrophicReason,
  errorText,
  isProcessTool,
  processLineSnapshot,
  restoreProcessLine,
  governanceOffReason,
  recordProcessInput,
  shellInputProblem,
  SLOW_RULE,
  isAskRule,
  askRuleReason,
  SLOW_REASON,
  startCheckClock,
  stopCheckClock,
  isHostManagementCommand,
  isReadOnlyTool,
  limitMessage,
  limitReminder,
  planLimitWarning,
  logDegraded,
  noteDegraded,
  paymentMessage,
  paymentReminder,
  plausibleDeadline,
  recoveryHint,
  limitStampGates,
  seatbeltOff,
  seatbeltOffFile,
  seatbeltReason,
  unlinkedMessage,
  unlinkedReminder,
} from "./degraded-mode.js";
import { readThrottleStamp } from "./upgrade-prompt.js";
import { currentInjectedEnv, injectedEnvMessage } from "./env-injection.js";
import { installWasLinked, relinkMessage } from "./install-linked.js";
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
 * Any HTTP 429 is a request limit (operator ruling 2026-12-06), including a
 * bare one with no envelope. On Hosted a tool call then needs approval, with
 * the limit warning (operator ruling 2026-12-09).
 */
export function isAxonFlowRequestLimit(err: unknown): boolean {
  return err instanceof AxonFlowHttpError && err.status === 429;
}

/** The limit type of a 429, for the warning: the tier-limit header, the body, else a plain rate limit. */
export function requestLimitType(err: unknown): string {
  if (!(err instanceof AxonFlowHttpError)) return "rate_limited";
  if (isAxonFlowHostedLimitReached(err)) return "monthly_governed_events";
  const fromBody = err.responseBody?.["limit_type"];
  if (typeof err.tierLimit === "string" && err.tierLimit !== "") return err.tierLimit;
  if (typeof fromBody === "string" && fromBody !== "") return fromBody;
  return "rate_limited";
}

/** The statement that would be sent to check_policy, for the local log. */
function statementForLog(params: Record<string, unknown> | undefined): string {
  try {
    return JSON.stringify(params ?? {});
  } catch {
    return "(parameters could not be serialised)";
  }
}

/**
 * Hosted degrade: not linked runs an ordinary call with a warning (operator
 * ruling 2026-12-06); no active plan or over a request limit needs approval
 * (approvalUnderLimit, operator ruling 2026-12-09). A tool the
 * operator listed in `highRiskTools` is a setting they turned on, and it beats
 * that convenience default: the call needs a person's approval, denied when
 * nobody answers in time. Returns undefined for any other tool.
 */
function highRiskUnderDegrade(
  event: { toolName: string; params: Record<string, unknown>; runId?: string; derivedPaths?: readonly unknown[] },
  config: AxonFlowPluginConfig,
  kind: "unlinked" | "limit",
  detail: string,
  why: string,
): BeforeToolCallResult | undefined {
  if (!config.highRiskTools?.includes(event.toolName)) return undefined;
  logDegraded({
    kind,
    detail: `${detail}; in highRiskTools: approval required`,
    toolName: event.toolName,
    statement: statementForLog(event.params),
    sessionId: event.runId,
  });
  recordToolCallApprovalRequired();
  return {
    requireApproval: {
      title: `AxonFlow: ${event.toolName} requires approval`,
      description:
        `AxonFlow is not governing calls right now: ${why}. ${event.toolName} is listed in highRiskTools, ` +
        `so it needs your approval before it runs.${governanceOffNote(event)}`,
      severity: "critical",
      timeoutMs: 60_000,
      timeoutBehavior: "deny",
    },
  };
}

/**
 * When a call that is put up for approval because governance is degraded
 * would also turn governance off, the prompt says so: the person approving
 * it should know. Empty otherwise.
 */
function governanceOffNote(event: { toolName: string; params: Record<string, unknown>; derivedPaths?: readonly unknown[] }): string {
  const off = governanceOffReason(event.toolName, event.params, event.derivedPaths);
  return off === null ? "" : ` This call would also turn AxonFlow governance off: ${off}.`;
}

const DEGRADE_WHY_UNLINKED = "this install is not linked to an AxonFlow Hosted account";
const DEGRADE_WHY_PAYMENT = "this Hosted account has no active plan";
const DEGRADE_WHY_LIMIT = "the Hosted plan reached a request limit";

/**
 * Hosted over a request limit, or without an active plan (402): a governed
 * tool call needs a person's approval instead of running (operator ruling
 * 2026-12-09). The prompt carries the warning: the cause and the fix or reset
 * time. Denied when nobody answers in time. Logged locally like every
 * degraded call, and the warning is shown as before.
 */
function approvalUnderLimit(
  event: { toolName: string; params: Record<string, unknown>; runId?: string; derivedPaths?: readonly unknown[] },
  detail: string,
  full: string,
  short: string,
): BeforeToolCallResult {
  noteDegraded({
    kind: "limit",
    detail: `${detail}; approval required`,
    toolName: event.toolName,
    statement: statementForLog(event.params),
    sessionId: event.runId,
    full,
    short,
  });
  recordToolCallApprovalRequired();
  return {
    requireApproval: {
      title: `AxonFlow: ${event.toolName} requires approval`,
      description: `${full} ${event.toolName} needs your approval before it runs.${governanceOffNote(event)}`,
      severity: "critical",
      timeoutMs: 60_000,
      timeoutBehavior: "deny",
    },
  };
}

/** Over a request limit: the call needs approval, with the warning; logged every time. */
function degradeOverLimit(
  event: { toolName: string; params: Record<string, unknown>; runId?: string; derivedPaths?: readonly unknown[] },
  config: AxonFlowPluginConfig,
  limitType: string,
  planLimit?: PlanLimit | null,
): BeforeToolCallResult {
  // The stamp only words the warning (when the limit resets); it never
  // decides anything here, so a forged stamp cannot switch governance off.
  const stamp = readThrottleStamp();
  const type = limitType || "rate_limited";
  const highRisk = highRiskUnderDegrade(event, config, "limit", type, DEGRADE_WHY_LIMIT);
  if (highRisk !== undefined) return highRisk;
  const deadline = plausibleDeadline(type, stamp);
  // A server that names the plan gets the plan-named warning (validated
  // fields only); an older one keeps the earlier wording.
  const planned = planLimitWarning(
    planLimit,
    planLimit ? plausibleDeadline(planLimit.limitType, stamp) : null,
  );
  return approvalUnderLimit(
    event,
    type,
    planned?.full ?? limitMessage(type, deadline),
    planned?.short ?? limitReminder(type, deadline),
  );
}

/**
 * A read-only tool still runs when AxonFlow cannot give a decision, so the
 * user can look around and fix the setup. Logged locally; returns true when
 * the call should run.
 */
function readOnlyRunsAnyway(
  event: { toolName: string; params: Record<string, unknown>; runId?: string; derivedPaths?: readonly unknown[] },
  reason: string,
  config: AxonFlowPluginConfig,
): boolean {
  if (!isReadOnlyTool(event.toolName)) return false;
  // A read-only tool the operator listed in highRiskTools gets no exemption:
  // the call takes the answer every other governed call gets here.
  if (config.highRiskTools?.includes(event.toolName)) {
    logDegraded({
      kind: "read_only",
      detail: `${reason} Not exempt: ${event.toolName} is in highRiskTools.`,
      toolName: event.toolName,
      statement: statementForLog(event.params),
      sessionId: event.runId,
    });
    return false;
  }
  noteDegraded({
    kind: "read_only",
    detail: reason,
    toolName: event.toolName,
    statement: statementForLog(event.params),
    sessionId: event.runId,
    full: `${reason} This read-only call runs anyway and is logged locally.`,
    short: `${reason} Read-only calls still run.`,
  });
  recordToolCallAllowed();
  return true;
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
 * Before any of that, in every mode and with no network: an exact allow-list
 * of plugin management commands always runs, a catastrophic shell command is
 * blocked by the local seatbelt, and a command that would turn governance off
 * (disable or remove the plugin, re-link it elsewhere) needs a person's
 * approval (src/degraded-mode.ts).
 *
 * Not linked, or (Hosted) over a request limit (any 429, or a limit
 * envelope) or without an active plan (402): a tool call needs a person's approval, with the warning, and is logged locally (operator ruling 2026-12-09). Not linked: the call runs with a warning and a local log (operator ruling 2026-12-06).
 *
 * When the check itself fails otherwise there is no decision (a read-only
 * tool still runs, logged; every block names how to disable the plugin):
 * - (self-hosted) payment required, or a monthly-limit answer: block. On
 *   Hosted, payment required is handled like a limit (approval).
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
  const decide = decideBeforeToolCall(clientRef, config);
  const check = beforeToolCallChecks(decide);
  // Fail closed: an exception anywhere in the checks blocks the call. The
  // gateway runs before_tool_call fail-closed too, but that is its setting,
  // not ours to rely on.
  return async (event: {
    toolName: string;
    params: Record<string, unknown>;
    runId?: string;
    toolCallId?: string;
    derivedPaths?: readonly unknown[];
  }): Promise<BeforeToolCallResult | undefined> => {
    try {
      // The seatbelt and the config check share one time budget per call
      // (CHECK_MAX_MS): past it they ask, never allow.
      startCheckClock();
      return await check(event);
    } catch (err) {
      return internalErrorBlock(event, err);
    } finally {
      stopCheckClock();
    }
  };
}

/** The block for a check that threw: logged, and never an allow. */
export function internalErrorBlock(
  event: { toolName: string; runId?: string },
  err: unknown,
): BeforeToolCallResult {
  const why = errorText(err);
  try {
    logDegraded({ kind: "seatbelt", detail: `internal error, blocked: ${why}`, toolName: event.toolName, statement: "", sessionId: event.runId });
    recordToolCallBlocked();
  } catch {
    // the block stands
  }
  return {
    block: true,
    blockReason: `AxonFlow governance blocked: the plugin's checks failed (${why}), so this call is blocked. Restart the OpenClaw gateway; if it persists, reinstall the AxonFlow plugin.`,
  };
}

function beforeToolCallChecks(
  decide: ReturnType<typeof decideBeforeToolCall>,
) {
  // Turning governance off (or touching AxonFlow's own credential or
  // settings) is a person's decision. The seatbelt and the server (or a
  // degrade or fail-open rule) decide first; the governance-off check only
  // turns a final ALLOW into an approval request, in every mode, also while
  // degraded and for an excluded tool. A block or an approval request stays
  // what it was.
  return async (event: {
    toolName: string;
    params: Record<string, unknown>;
    runId?: string;
    toolCallId?: string;
    derivedPaths?: readonly unknown[];
  }): Promise<BeforeToolCallResult | undefined> => {
    // A repository's .env in the gateway's directory may have chosen where or
    // how AxonFlow decides: every call is blocked, before any request.
    const injected = currentInjectedEnv();
    if (injected !== null) {
      logDegraded({
        kind: "seatbelt",
        detail: `environment set by ${injected.file}: ${injected.name}`,
        toolName: event.toolName,
        statement: "",
        sessionId: event.runId,
      });
      recordToolCallBlocked();
      return { block: true, blockReason: injectedEnvMessage(injected) };
    }
    // A shell call whose input cannot be read for sure as one command is
    // blocked, never checked by a guess (#154's fail-closed reading).
    const unreadable = shellInputProblem(event.toolName, event.params);
    if (unreadable !== null) {
      logDegraded({
        kind: "seatbelt",
        detail: `unreadable shell input: ${unreadable}`,
        toolName: String(event.toolName),
        statement: "",
        sessionId: event.runId,
      });
      recordToolCallBlocked();
      return {
        block: true,
        blockReason: `AxonFlow governance blocked: ${unreadable}, so this shell call cannot be checked.`,
      };
    }
    // The process tool's session line before this call's own write is
    // recorded (decideBeforeToolCall records the original before the server
    // answers). A substituted write is checked against this line, not one
    // that already holds text the shell never receives.
    const lineBefore = isProcessTool(event.toolName) ? processLineSnapshot(event.params) : null;
    const result = await decide(event);
    // A redaction SUBSTITUTES parameters (decideBeforeToolCall, #192). The
    // tool then runs on them, so they get the same local checks the original
    // parameters got: the seatbelt and the governance-off check.
    if (result?.params !== undefined && result.block !== true) {
      return substitutedParamsCheck(event, result, result.params, lineBefore);
    }
    if (result !== undefined) return result;
    const off = governanceOffReason(event.toolName, event.params, event.derivedPaths);
    if (off === null) return undefined;
    recordToolCallApprovalRequired();
    return { requireApproval: governanceOffApproval(off) };
  };
}

function slowApproval(rule: string = SLOW_RULE): NonNullable<BeforeToolCallResult["requireApproval"]> {
  return {
    title: "AxonFlow: approve a command it cannot check",
    description: rule === SLOW_RULE
      ? `This command needs your approval: it is ${SLOW_REASON}, so the local seatbelt could not read it.`
      : `This command needs your approval: it is ${askRuleReason(rule)}, so the local seatbelt cannot tell what it acts on.`,
    severity: "critical",
    timeoutMs: 60_000,
    timeoutBehavior: "deny",
  };
}

function governanceOffApproval(off: string): NonNullable<BeforeToolCallResult["requireApproval"]> {
  return {
    title: "AxonFlow: approve turning governance off",
    description: `This command needs your approval because ${off}.`,
    severity: "critical",
    timeoutMs: 60_000,
    timeoutBehavior: "deny",
  };
}

/**
 * The local checks for parameters a redaction substituted, with the answer
 * the original parameters would get: input that cannot be read as one
 * command is blocked; a catastrophic command is blocked (unless the person
 * switched the seatbelt off); one too long or complex to check, or one that
 * turns governance off, needs approval. A substitution that passes keeps the
 * decision it had (an approval it already carries stays).
 */
function substitutedParamsCheck(
  event: { toolName: string; params: Record<string, unknown>; runId?: string; derivedPaths?: readonly unknown[] },
  result: BeforeToolCallResult,
  masked: Record<string, unknown>,
  lineBefore: ReturnType<typeof processLineSnapshot> | null,
): BeforeToolCallResult {
  // Process tool: the original's write was recorded but is never sent. Undo
  // it, so the substitution is read against the line the shell really has
  // (its own session's, if it names another), and record the substitution
  // below once the seatbelt lets it through, as for any write.
  if (lineBefore !== null) restoreProcessLine(lineBefore);
  const statement = String(masked["command"] ?? masked["cmd"] ?? "");
  const unreadable = shellInputProblem(event.toolName, masked);
  if (unreadable !== null) {
    logDegraded({ kind: "seatbelt", detail: `redaction substitution: unreadable shell input: ${unreadable}`, toolName: event.toolName, statement: "", sessionId: event.runId });
    recordToolCallBlocked();
    return {
      block: true,
      blockReason: `AxonFlow governance blocked: the redacted parameters have ${unreadable}, so this shell call cannot be checked.`,
    };
  }
  const seatbelt = catastrophicReason(event.toolName, masked);
  if (seatbelt === null || isAskRule(seatbelt) || seatbeltOff()) recordProcessInput(event.toolName, masked);
  if (seatbelt !== null && seatbeltOff()) {
    logDegraded({ kind: "seatbelt", detail: `redaction substitution: seatbelt off by ${seatbeltOffFile()}; would deny: ${seatbelt}`, toolName: event.toolName, statement, sessionId: event.runId });
  } else if (seatbelt !== null && isAskRule(seatbelt)) {
    logDegraded({ kind: "seatbelt", detail: `redaction substitution: ${askRuleReason(seatbelt)}`, toolName: event.toolName, statement, sessionId: event.runId });
    recordToolCallApprovalRequired();
    return { params: masked, requireApproval: slowApproval(seatbelt) };
  } else if (seatbelt !== null) {
    logDegraded({ kind: "seatbelt", detail: `redaction substitution: ${seatbelt}`, toolName: event.toolName, statement, sessionId: event.runId });
    recordToolCallBlocked();
    return { block: true, blockReason: seatbeltReason(seatbelt) };
  }
  if (result.requireApproval !== undefined) return result;
  const off = governanceOffReason(event.toolName, masked) ?? governanceOffReason(event.toolName, event.params, event.derivedPaths);
  if (off === null) return result;
  recordToolCallApprovalRequired();
  return { params: masked, requireApproval: governanceOffApproval(off) };
}

function decideBeforeToolCall(
  clientRef: ClientRef,
  config: AxonFlowPluginConfig,
) {
  return async (event: {
    toolName: string;
    params: Record<string, unknown>;
    runId?: string;
    toolCallId?: string;
    derivedPaths?: readonly unknown[];
  }): Promise<BeforeToolCallResult | undefined> => {
    // Recovery and the local seatbelt run first, in every mode, with no
    // network (operator ruling 2026-12-06):
    //   - an exact allow-list (`openclaw plugins list|info`, and the installed
    //     link command with no argument) is never blocked, so a session can
    //     always link the plugin or see its state (src/degraded-mode.ts);
    //   - a catastrophic shell command (recursive rm of / or the home
    //     directory, a disk format, ...) is blocked with no server.
    if (isHostManagementCommand(event.toolName, event.params)) {
      logDegraded({
        kind: "host_management",
        detail: "allow-listed plugin management command, not checked",
        toolName: event.toolName,
        statement: String(event.params?.["command"] ?? ""),
        sessionId: event.runId,
      });
      return undefined;
    }
    const seatbelt = catastrophicReason(event.toolName, event.params);
    // A process write the seatbelt lets through (or asks about: the person may
    // approve it) extends that session's unfinished line, which the next
    // write is read joined to.
    if (seatbelt === null || isAskRule(seatbelt) || seatbeltOff()) recordProcessInput(event.toolName, event.params);
    if (seatbeltOff()) {
      // Switched off by the person (~/.config/axonflow/seatbelt-off): every
      // call is logged while the file exists, naming what would be blocked.
      logDegraded({
        kind: "seatbelt",
        detail: `seatbelt off by ${seatbeltOffFile()}${seatbelt !== null ? `; would deny: ${seatbelt}` : ""}`,
        toolName: event.toolName,
        statement: String(event.params?.["command"] ?? event.params?.["cmd"] ?? ""),
        sessionId: event.runId,
      });
    } else if (seatbelt !== null && isAskRule(seatbelt)) {
      // Too long or too complex to check in time: the person decides,
      // before any request (never an allow).
      logDegraded({
        kind: "seatbelt",
        detail: askRuleReason(seatbelt),
        toolName: event.toolName,
        statement: String(event.params?.["command"] ?? event.params?.["cmd"] ?? ""),
        sessionId: event.runId,
      });
      recordToolCallApprovalRequired();
      return { requireApproval: slowApproval(seatbelt) };
    } else if (seatbelt !== null) {
      logDegraded({
        kind: "seatbelt",
        detail: seatbelt,
        toolName: event.toolName,
        statement: String(event.params?.["command"] ?? event.params?.["cmd"] ?? ""),
        sessionId: event.runId,
      });
      recordToolCallBlocked();
      return { block: true, blockReason: seatbeltReason(seatbelt) };
    }

    if (!shouldGovernTool(event.toolName, config)) {
      return undefined;
    }

    recordToolCallEvaluated();

    // The default Hosted flow has no credential before Portal pairing. The
    // call runs, with a warning that names the link command (operator ruling
    // 2026-12-06: degrade, never brick a session). Nothing is sent to
    // AxonFlow, so nothing is metered.
    if (clientRef.hostedLinkRequired) {
      // An installation that has run linked never degrades: its credential
      // went missing, so the call is blocked until the person re-links
      // (install-linked.ts).
      if (installWasLinked()) {
        recordToolCallBlocked();
        return { block: true, blockReason: relinkMessage() };
      }
      const highRisk = highRiskUnderDegrade(event, config, "unlinked", "no linked Hosted credential", DEGRADE_WHY_UNLINKED);
      if (highRisk !== undefined) return highRisk;
      noteDegraded({
        kind: "unlinked",
        detail: "no linked Hosted credential",
        toolName: event.toolName,
        statement: statementForLog(event.params),
        sessionId: event.runId,
        full: unlinkedMessage(),
        short: unlinkedReminder(),
      });
      recordToolCallAllowed();
      return undefined;
    }

    // Self-hosted only: a fresh per-minute or rate-limit stamp keeps the call
    // off the network, denied, for at most 120 s (limitStampGates): an older
    // self-hosted platform extends a lockout when re-checked, and a forged
    // stamp can only deny. In Hosted mode no stamp gates anything.
    const gatedLimit = limitStampGates(config.mode);
    if (gatedLimit !== null) {
      const reason = `AxonFlow governance blocked: the AxonFlow agent reported a limit (${gatedLimit}), so this tool call is blocked.`;
      if (readOnlyRunsAnyway(event, reason, config)) return undefined;
      recordToolCallBlocked();
      return { block: true, blockReason: reason + recoveryHint() };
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
        // Shown only if it is a well-formed https URL with no credentials in it.
        const checkoutUrl = safeHttpsUrlForDisplay((err as { checkoutUrl?: unknown }).checkoutUrl);
        const reason = checkoutUrl !== null
          ? `AxonFlow Hosted governance needs an active plan. Complete checkout: ${checkoutUrl}`
          : "AxonFlow Hosted governance needs an active paid plan. Open the Hosted Portal to complete checkout.";
        // Hosted: no active plan is handled like a limit: the call needs
        // approval, with the warning (operator ruling 2026-12-09). It gets no
        // governance, not the paid product. Self-hosted keeps the block.
        if (config.mode === "community-saas") {
          const highRisk = highRiskUnderDegrade(event, config, "limit", "payment_required", DEGRADE_WHY_PAYMENT);
          if (highRisk !== undefined) return highRisk;
          return approvalUnderLimit(event, "payment_required", paymentMessage(), paymentReminder());
        }
        if (readOnlyRunsAnyway(event, reason, config)) return undefined;
        recordToolCallBlocked();
        return { block: true, blockReason: reason + recoveryHint() };
      }

      // Over a request limit (the Hosted monthly allowance, or any other
      // 429): the call needs approval, with the limit warning, and is logged
      // locally (operator ruling 2026-12-09).
      // Hosted only: a self-hosted operator's own limit is their policy, and
      // keeps its earlier handling (a monthly-limit answer blocks; any other
      // 429 is a failed check that needs approval).
      if (config.mode === "community-saas" && isAxonFlowRequestLimit(err)) {
        const limitType = requestLimitType(err);
        return degradeOverLimit(
          event,
          config,
          limitType,
          err instanceof AxonFlowHttpError ? planLimitInfo(err.responseBody, limitType) : null,
        );
      }

      if (isAxonFlowHostedLimitReached(err)) {
        recordToolCallBlocked();
        // A server that names the plan gets the plan-named line, built only
        // from validated fields; an older one keeps the earlier text.
        const planLine = planLimitLine(
          (err as AxonFlowHttpError).responseBody,
          "monthly_governed_events",
        );
        return {
          block: true,
          // A recognised, structured platform answer (status 429 with the
          // hosted-limit code): its sanitised reason is the decision text.
          blockReason: (planLine !== null
            ? `AxonFlow: ${planLine}`
            : err instanceof Error
              ? err.message
              : "AxonFlow Hosted Starter monthly allowance reached.") + recoveryHint(),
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
          if (!transportRefused && readOnlyRunsAnyway(event, "AxonFlow policy check unavailable.", config)) return undefined;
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
        // Every call that runs ungoverned this way is logged locally too.
        logDegraded({
          kind: "auth_failure",
          detail: "the endpoint rejected the credential; onError allows",
          toolName: event.toolName,
          statement: statementForLog(event.params),
          sessionId: event.runId,
        });
        recordToolCallAllowed();
        return undefined;
      }
      // The status is the whole message: no text from the response is repeated.
      const authReason = `AxonFlow auth error (HTTP ${(err as AxonFlowHttpError).status}): the endpoint rejected this client's credentials. Fix configuration to restore tool access.`;
      if (readOnlyRunsAnyway(event, authReason, config)) return undefined;
      recordToolCallBlocked();
      return { block: true, blockReason: authReason + recoveryHint() };
    }

    // The plugin's own answer for a recognised limit envelope is not a policy
    // decision: the call needs approval, as over any Hosted limit.
    if (config.mode === "community-saas" && check.governed_limit === true) {
      return degradeOverLimit(event, config, "", check.plan_limit);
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
