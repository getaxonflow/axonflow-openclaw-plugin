import { createMessageSendingHandler } from "../src/message-guard.js";
import {
  AxonFlowHttpError,
  AxonFlowMalformedResponseError,
  AxonFlowRedirectRefusedError,
  AxonFlowResponseTooLargeError,
  type AxonFlowClient,
} from "../src/axonflow-client.js";
import { resetFailOpenNoticeForTests } from "../src/fail-open-notice.js";
import { resetDegradedNoticesForTests } from "../src/degraded-mode.js";
import type { AxonFlowPluginConfig } from "../src/config.js";

function mockClient(overrides: {
  outputAllowed?: boolean;
  outputBlockReason?: string;
  outputRedacted?: unknown;
} = {}) {
  return {
    mcpCheckOutput: jest.fn().mockResolvedValue({
      allowed: overrides.outputAllowed ?? true,
      block_reason: overrides.outputBlockReason,
      redacted_data: overrides.outputRedacted,
      policies_evaluated: 76,
    }),
  } as unknown as AxonFlowClient;
}

const baseConfig: AxonFlowPluginConfig = {
  endpoint: "http://localhost:8080",
  clientId: "test",
  clientSecret: "secret",
  mode: "self-hosted",
};

describe("createMessageSendingHandler", () => {
  it("sends unscanned (warned, logged) before network when Hosted linking is required, then scans after linking", async () => {
    const client = mockClient();
    const clientRef = { current: client, hostedLinkRequired: true };
    const handler = createMessageSendingHandler(clientRef, { ...baseConfig, onError: "block" });
    resetDegradedNoticesForTests();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await handler({ to: "user", content: "Hello" })).toBeUndefined();
      expect(String(warn.mock.calls[0]?.[0])).toContain("not linked");
    } finally {
      warn.mockRestore();
    }
    expect(client.mcpCheckOutput).not.toHaveBeenCalled();
    clientRef.hostedLinkRequired = false;
    expect(await handler({ to: "user", content: "Hello" })).toBeUndefined();
    expect(client.mcpCheckOutput).toHaveBeenCalledTimes(1);
  });

  it("allows clean message", async () => {
    const client = mockClient();
    const handler = createMessageSendingHandler({ current: client }, baseConfig);
    const result = await handler({ to: "user", content: "Hello!" });
    expect(result).toBeUndefined();
    expect(client.mcpCheckOutput).toHaveBeenCalledWith(
      "openclaw.message_sending",
      "Hello!",
    );
  });

  it("cancels message when policy blocks", async () => {
    const client = mockClient({ outputAllowed: false, outputBlockReason: "PII detected" });
    const handler = createMessageSendingHandler({ current: client }, baseConfig);
    const result = await handler({
      to: "user",
      content: "Your SSN is 123-45-6789",
    });
    expect(result).toEqual({ cancel: true });
  });

  it("redacts PII in message content", async () => {
    const client = mockClient({
      outputAllowed: true,
      outputRedacted: "Your SSN is ***-**-6789",
    });
    const handler = createMessageSendingHandler({ current: client }, baseConfig);
    const result = await handler({
      to: "user",
      content: "Your SSN is 123-45-6789",
    });
    expect(result).toEqual({ content: "Your SSN is ***-**-6789" });
  });

  it("skips empty content", async () => {
    const client = mockClient();
    const handler = createMessageSendingHandler({ current: client }, baseConfig);
    const result = await handler({ to: "user", content: "" });
    expect(result).toBeUndefined();
    expect(client.mcpCheckOutput).not.toHaveBeenCalled();
  });

  it("handles object redacted_data by JSON-stringifying", async () => {
    const client = mockClient({
      outputAllowed: true,
      outputRedacted: { text: "Redacted content" },
    });
    const handler = createMessageSendingHandler({ current: client }, baseConfig);
    const result = await handler({ to: "user", content: "original" });
    expect(result?.content).toBe('{"text":"Redacted content"}');
  });

  it("cancels message on network error when onError=block (default)", async () => {
    const client = mockClient();
    (client.mcpCheckOutput as jest.Mock).mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const handler = createMessageSendingHandler({ current: client }, baseConfig);
    const result = await handler({ to: "user", content: "Hello" });
    expect(result).toEqual({ cancel: true });
  });

  // 2.12.0: a failed check is not a decision. onError decides auth errors
  // only; every other failure cancels the message unless failOpenMessages.
  const NON_AUTH_FAILURES: Array<[string, () => unknown]> = [
    ["connection refused", () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })],
    ["timeout", () => Object.assign(new Error("This operation was aborted"), { name: "AbortError" })],
    ["HTTP 500", () => new AxonFlowHttpError(500, "Internal Server Error", { error: "unauthorized" }, "check-output")],
    ["a redirect", () => new AxonFlowRedirectRefusedError(307)],
    ["an oversize body", () => new AxonFlowResponseTooLargeError(1024)],
    ["a body that is not JSON", () => new AxonFlowMalformedResponseError(200)],
    ["an untyped error whose message says 401 Unauthorized", () => new Error("HTTP 401 Unauthorized")],
  ];

  describe.each(NON_AUTH_FAILURES)("check fails: %s", (_label, makeError) => {
    it.each(["block", "allow"] as const)("cancels the message with onError=%s", async (onError) => {
      const client = mockClient();
      (client.mcpCheckOutput as jest.Mock).mockRejectedValueOnce(makeError());
      const handler = createMessageSendingHandler({ current: client }, { ...baseConfig, onError });
      expect(await handler({ to: "user", content: "Hello" })).toEqual({ cancel: true });
    });

    it("lets the message through only with failOpenMessages: true, and says so once", async () => {
      resetFailOpenNoticeForTests();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const client = mockClient();
        (client.mcpCheckOutput as jest.Mock).mockRejectedValue(makeError());
        const handler = createMessageSendingHandler(
          { current: client },
          { ...baseConfig, onError: "block", failOpenMessages: true },
        );
        expect(await handler({ to: "user", content: "Hello" })).toBeUndefined();
        expect(await handler({ to: "user", content: "Hello again" })).toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain("UNGOVERNED");
      } finally {
        warn.mockRestore();
        resetFailOpenNoticeForTests();
      }
    });
  });

  describe.each([401, 403])("auth error: HTTP %i", (status) => {
    const authError = () => new AxonFlowHttpError(status, "x", {}, "check-output");

    it("cancels with the default onError=block, also when failOpenMessages is set", async () => {
      for (const failOpenMessages of [false, true]) {
        const client = mockClient();
        (client.mcpCheckOutput as jest.Mock).mockRejectedValueOnce(authError());
        const handler = createMessageSendingHandler(
          { current: client },
          { ...baseConfig, onError: "block", failOpenMessages },
        );
        expect(await handler({ to: "user", content: "Hello" })).toEqual({ cancel: true });
      }
    });

    it("lets the message through with onError=allow", async () => {
      resetFailOpenNoticeForTests();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const client = mockClient();
        (client.mcpCheckOutput as jest.Mock).mockRejectedValueOnce(authError());
        const handler = createMessageSendingHandler({ current: client }, { ...baseConfig, onError: "allow" });
        expect(await handler({ to: "user", content: "Hello" })).toBeUndefined();
      } finally {
        warn.mockRestore();
        resetFailOpenNoticeForTests();
      }
    });
  });

  it("cancels message on payment required even when onError=allow", async () => {
    const client = mockClient();
    (client.mcpCheckOutput as jest.Mock).mockRejectedValueOnce(
      new AxonFlowHttpError(402, "Payment Required", { error: "payment_required" }, "check-output"),
    );
    const config = { ...baseConfig, onError: "allow" as const, failOpenMessages: true };
    const handler = createMessageSendingHandler({ current: client }, config);
    const result = await handler({ to: "user", content: "Refund approved" });
    expect(result).toEqual({ cancel: true });
  });

  it("self-hosted: cancels message on a monthly-limit answer even when onError=allow", async () => {
    const client = mockClient();
    (client.mcpCheckOutput as jest.Mock).mockRejectedValueOnce(
      new AxonFlowHttpError(429, "Too Many Requests", { error: "hosted_monthly_limit_reached" }, "check-output"),
    );
    const config = { ...baseConfig, onError: "allow" as const, failOpenMessages: true };
    const handler = createMessageSendingHandler({ current: client }, config);
    const result = await handler({ to: "user", content: "Refund approved" });
    expect(result).toEqual({ cancel: true });
  });

  it("Hosted: sends the message unscanned on the monthly limit, warned, even when onError=block", async () => {
    const client = mockClient();
    (client.mcpCheckOutput as jest.Mock).mockRejectedValueOnce(
      new AxonFlowHttpError(429, "Too Many Requests", { error: "hosted_monthly_limit_reached" }, "check-output"),
    );
    const config = { ...baseConfig, mode: "community-saas" as const, onError: "block" as const };
    const handler = createMessageSendingHandler({ current: client }, config);
    resetDegradedNoticesForTests();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await handler({ to: "user", content: "Refund approved" })).toBeUndefined();
      expect(String(warn.mock.calls[0]?.[0])).toContain("monthly governed-event allowance is used up");
    } finally {
      warn.mockRestore();
    }
  });

  it("Hosted: sends unscanned on payment required, warning with the Portal", async () => {
    const client = mockClient();
    (client.mcpCheckOutput as jest.Mock).mockRejectedValueOnce(
      new AxonFlowHttpError(402, "Payment Required", { error: "payment_required" }, "check-output"),
    );
    const config = { ...baseConfig, mode: "community-saas" as const, onError: "block" as const };
    const handler = createMessageSendingHandler({ current: client }, config);
    resetDegradedNoticesForTests();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await handler({ to: "user", content: "Refund approved" })).toBeUndefined();
      expect(String(warn.mock.calls[0]?.[0])).toContain("https://portal.try.getaxonflow.com/hosted/start");
    } finally {
      warn.mockRestore();
    }
  });
});
