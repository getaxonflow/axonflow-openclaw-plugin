/**
 * message_sending hook — outbound message governance.
 *
 * Scans messages before they reach the user's channel (Telegram,
 * Discord, Slack, WhatsApp). Can cancel messages containing PII/secrets
 * or redact sensitive content.
 */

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
  carriesOwnAuthNotice,
  isAxonFlowAuthError,
} from "./governance.js";
import { noteTransportRefused, noteUngovernedFailOpen } from "./fail-open-notice.js";
import { AxonFlowInsecureTransportError } from "./transport.js";

/**
 * Create the message_sending hook handler.
 *
 * Evaluates outbound message content against AxonFlow output policies.
 * Can cancel (prevent sending) or redact (modify content) before delivery.
 *
 * When the check itself fails there is no decision, and the message is
 * cancelled:
 * - payment required / Hosted allowance reached: cancel
 * - auth failure (a 401 from the endpoint): `onError` decides, cancel by default
 * - any other failure (unreachable, timeout, 5xx, redirect, malformed
 *   answer): cancel, unless the operator set `failOpenMessages: true`.
 *   `onError` has no say in this case, exactly as for tool calls.
 */
export function createMessageSendingHandler(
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

    if (clientRef.hostedLinkRequired) {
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
