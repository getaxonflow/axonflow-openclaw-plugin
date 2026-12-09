/**
 * message_sending hook — outbound message governance.
 *
 * Scans messages before they reach the user's channel (Telegram,
 * Discord, Slack, WhatsApp). Can cancel messages containing PII/secrets
 * or redact sensitive content.
 */

import { AxonFlowHttpError } from "./axonflow-client.js";
import type { ClientRef } from "./client-ref.js";
import type { AxonFlowPluginConfig } from "./config.js";
import {
  recordMessageScanned,
  recordMessageCancelled,
  recordMessageRedacted,
  recordGovernanceError,
} from "./metrics.js";
import {
  isAxonFlowHostedLimitReached,
  isAxonFlowPaymentRequired,
  isAxonFlowRequestLimit,
  requestLimitType,
  carriesOwnAuthNotice,
  isAxonFlowAuthError,
} from "./governance.js";
import { noteTransportRefused, noteUngovernedFailOpen } from "./fail-open-notice.js";
import { AxonFlowInsecureTransportError } from "./transport.js";
import { installWasLinked, relinkMessage } from "./install-linked.js";
import {
  limitMessage,
  limitReminder,
  planLimitWarning,
  errorText,
  limitStampGates,
  logDegraded,
  noteDegraded,
  paymentMessage,
  paymentReminder,
  plausibleDeadline,
  unlinkedMessage,
  unlinkedReminder,
} from "./degraded-mode.js";
import { planLimitInfo, readThrottleStamp, type PlanLimit } from "./upgrade-prompt.js";
import { currentInjectedEnv, injectedEnvMessage } from "./env-injection.js";

/**
 * Hosted degrade sends an outbound message unscanned, with a warning (operator
 * ruling 2026-12-06). An operator who set `failOpenMessages: false` explicitly
 * asked that no message go out unscanned: it is cancelled, and the reason is
 * logged and printed (a cancelled message carries no reason of its own).
 */
function cancelUnderDegrade(
  config: AxonFlowPluginConfig,
  kind: "unlinked" | "limit",
  detail: string,
  why: string,
  content: string,
): { cancel: true } | undefined {
  if (config.failOpenMessagesExplicitlyFalse !== true) return undefined;
  logDegraded({ kind, detail: `${detail}; failOpenMessages is false: cancelled`, toolName: "message_sending", statement: content });
  console.warn(`[AxonFlow] Outbound message cancelled: AxonFlow is not governing calls right now (${why}), and failOpenMessages is set to false.`);
  recordMessageCancelled();
  return { cancel: true };
}

const DEGRADE_WHY_UNLINKED = "this install is not linked to an AxonFlow Hosted account";
const DEGRADE_WHY_PAYMENT = "this Hosted account has no active plan";
const DEGRADE_WHY_LIMIT = "the Hosted plan reached a request limit";

/** An outbound message sent unscanned over a request limit: warned once, logged every time. */
function sendOverLimit(config: AxonFlowPluginConfig, content: string, limitType: string, planLimit?: PlanLimit | null): { cancel: true } | undefined {
  // The stamp only words the warning; it never decides anything.
  const type = limitType || "rate_limited";
  const cancelled = cancelUnderDegrade(config, "limit", type, DEGRADE_WHY_LIMIT, content);
  if (cancelled !== undefined) return cancelled;
  const stamp = readThrottleStamp();
  const deadline = plausibleDeadline(type, stamp);
  // A server that names the plan gets the plan-named warning (validated
  // fields only); an older one keeps the earlier wording.
  const planned = planLimitWarning(
    planLimit,
    planLimit ? plausibleDeadline(planLimit.limitType, stamp) : null,
  );
  noteDegraded({
    kind: "limit",
    detail: type,
    toolName: "message_sending",
    statement: content,
    full: planned?.full ?? limitMessage(type, deadline),
    short: planned?.short ?? limitReminder(type, deadline),
  });
  return undefined;
}

/**
 * Create the message_sending hook handler.
 *
 * Evaluates outbound message content against AxonFlow output policies.
 * Can cancel (prevent sending) or redact (modify content) before delivery.
 *
 * Not linked, or (Hosted) over a request limit (any 429, or a limit
 * envelope) or without an active plan (402): the message goes out unscanned, with a warning and a local log (operator ruling
 * 2026-12-06: degrade, never brick a session).
 *
 * When the check itself fails otherwise there is no decision, and the message
 * is cancelled:
 * - (self-hosted) payment required: cancel
 * - auth failure (a 401 from the endpoint): `onError` decides, cancel by default
 * - any other failure (unreachable, timeout, 5xx, redirect, malformed
 *   answer): cancel, unless the operator set `failOpenMessages: true`.
 *   `onError` has no say in this case, exactly as for tool calls.
 */
export function createMessageSendingHandler(
  clientRef: ClientRef,
  config: AxonFlowPluginConfig,
) {
  const check = messageSendingChecks(clientRef, config);
  // Fail closed: an exception anywhere in the checks cancels the message
  // (the gateway runs message_sending fail-open).
  return async (event: {
    to: string;
    content: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ content?: string; cancel?: boolean } | undefined> => {
    try {
      return await check(event);
    } catch (err) {
      // errorText never throws: no path out of this handler is a rejection,
      // which the gateway would treat as "send".
      const why = errorText(err);
      try {
        logDegraded({ kind: "seatbelt", detail: `internal error, cancelled: ${why}`, toolName: "message_sending", statement: "" });
        console.warn(`[AxonFlow] the plugin's message checks failed (${why}), so the message was cancelled. Restart the OpenClaw gateway; if it persists, reinstall the AxonFlow plugin.`);
        recordMessageCancelled();
      } catch {
        // the cancel stands
      }
      return { cancel: true };
    }
  };
}

function messageSendingChecks(
  clientRef: ClientRef,
  config: AxonFlowPluginConfig,
) {
  return async (event: {
    to: string;
    content: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ content?: string; cancel?: boolean } | undefined> => {
    if (!event.content) {
      return undefined;
    }

    recordMessageScanned();

    // A repository's .env in the gateway's directory may have chosen where or
    // how AxonFlow decides: the message is cancelled, before any request.
    const injected = currentInjectedEnv();
    if (injected !== null) {
      logDegraded({
        kind: "seatbelt",
        detail: `environment set by ${injected.file}: ${injected.name}`,
        toolName: "message_sending",
        statement: "",
      });
      console.warn(`[AxonFlow] ${injectedEnvMessage(injected)}`);
      recordMessageCancelled();
      return { cancel: true };
    }

    // Not linked: the message goes out unscanned, with a warning that names
    // the link command (operator ruling 2026-12-06: degrade, never brick a
    // session). Nothing is sent to AxonFlow.
    if (clientRef.hostedLinkRequired) {
      if (installWasLinked()) {
        console.warn(`[AxonFlow] ${relinkMessage()}`);
        recordMessageCancelled();
        return { cancel: true };
      }
      const cancelled = cancelUnderDegrade(config, "unlinked", "no linked Hosted credential", DEGRADE_WHY_UNLINKED, event.content);
      if (cancelled !== undefined) return cancelled;
      noteDegraded({
        kind: "unlinked",
        detail: "no linked Hosted credential",
        toolName: "message_sending",
        statement: event.content,
        full: unlinkedMessage(),
        short: unlinkedReminder(),
      });
      return undefined;
    }

    // Self-hosted only: a fresh per-minute or rate-limit stamp keeps the scan
    // off the network for at most 120 s, and the message is cancelled
    // (limitStampGates). In Hosted mode no stamp gates anything.
    if (limitStampGates(config.mode) !== null) {
      recordMessageCancelled();
      return { cancel: true };
    }

    let check;
    try {
      check = await clientRef.current.mcpCheckOutput(
        "openclaw.message_sending",
        event.content,
      );
    } catch (err) {
      recordGovernanceError();
      // Hosted, over a request limit (any 429): the message goes out
      // unscanned, warned and logged locally (operator ruling 2026-12-06). A
      // self-hosted operator's own limit keeps its earlier handling.
      if (config.mode === "community-saas" && isAxonFlowRequestLimit(err)) {
        const limitType = requestLimitType(err);
        return sendOverLimit(
          config,
          event.content,
          limitType,
          err instanceof AxonFlowHttpError ? planLimitInfo(err.responseBody, limitType) : null,
        );
      }
      // Hosted, no active plan (402): sent unscanned, warned and logged, like
      // a limit. Self-hosted keeps the cancel.
      if (config.mode === "community-saas" && isAxonFlowPaymentRequired(err)) {
        const cancelled = cancelUnderDegrade(config, "limit", "payment_required", DEGRADE_WHY_PAYMENT, event.content);
        if (cancelled !== undefined) return cancelled;
        noteDegraded({
          kind: "limit",
          detail: "payment_required",
          toolName: "message_sending",
          statement: event.content,
          full: paymentMessage(),
          short: paymentReminder(),
        });
        return undefined;
      }
      if (isAxonFlowPaymentRequired(err) || isAxonFlowHostedLimitReached(err)) {
        recordMessageCancelled();
        return { cancel: true };
      }
      // A request the transport rule refused is never a reason to send a
      // message unscanned: neither onError nor failOpenMessages applies.
      // The reason is logged once per process, since a cancelled message
      // carries no reason of its own.
      if (err instanceof AxonFlowInsecureTransportError) noteTransportRefused(err);
      const letThrough =
        err instanceof AxonFlowInsecureTransportError
          ? false
          : isAxonFlowAuthError(err)
            ? config.onError === "allow"
            : config.failOpenMessages === true;
      if (letThrough) {
        // The operator's explicit choice: the message goes out unscanned.
        // Announce it once per process, like an ungoverned tool call.
        const endpoint =
          (typeof clientRef.current.getEndpoint === "function" ? clientRef.current.getEndpoint() : "") ||
          config.endpoint;
        if (!carriesOwnAuthNotice(err)) noteUngovernedFailOpen(endpoint, err);
        return undefined;
      }
      recordMessageCancelled();
      return { cancel: true };
    }

    // The plugin's own answer for a recognised limit envelope is not a
    // decision: the message goes out unscanned, warned and logged.
    if (config.mode === "community-saas" && check.governed_limit === true) {
      return sendOverLimit(config, event.content, "", check.plan_limit);
    }

    if (!check.allowed) {
      recordMessageCancelled();
      return {
        cancel: true,
      };
    }

    if (check.redacted_data != null) {
      recordMessageRedacted();
      return {
        content:
          typeof check.redacted_data === "string"
            ? check.redacted_data
            : JSON.stringify(check.redacted_data),
      };
    }

    return undefined;
  };
}
