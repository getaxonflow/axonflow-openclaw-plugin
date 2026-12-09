import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AxonFlowClient } from "../src/axonflow-client.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { createMessageSendingHandler } from "../src/message-guard.js";
import type { AxonFlowPluginConfig } from "../src/config.js";
import { resetDegradedNoticesForTests } from "../src/degraded-mode.js";

const config: AxonFlowPluginConfig = {
  endpoint: "https://try.getaxonflow.com",
  clientId: "linked-test",
  clientSecret: "test-secret",
  mode: "community-saas",
  onError: "allow",
};

describe("Hosted refusal wire responses", () => {
  const originalFetch = globalThis.fetch;
  const priorCacheDir = process.env["AXONFLOW_CACHE_DIR"];
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "axonflow-hosted-wire-"));
    process.env["AXONFLOW_CACHE_DIR"] = cacheDir;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    fs.rmSync(cacheDir, { recursive: true, force: true });
    if (priorCacheDir === undefined) delete process.env["AXONFLOW_CACHE_DIR"];
    else process.env["AXONFLOW_CACHE_DIR"] = priorCacheDir;
  });

  const response = (status: number, body: string, tierLimit?: string) =>
    new Response(body, {
      status,
      headers: tierLimit ? { "X-Axonflow-Tier-Limit": tierLimit } : {},
    });

  for (const hook of ["tool", "message"] as const) {
    for (const [name, body, tierLimit] of [
      ["exact monthly body", '{"error":"hosted_monthly_limit_reached"}', undefined],
      ["truncated monthly body with Agent header", '{"error":', "monthly_governed_events"],
    ] as const) {
      it(`${hook} on ${name}: warned once, never blocked (a tool call needs approval, a message goes out)`, async () => {
        const fetchMock = jest.fn().mockResolvedValue(response(429, body, tierLimit));
        globalThis.fetch = fetchMock as typeof fetch;
        const client = new AxonFlowClient(config);
        resetDegradedNoticesForTests();
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
          if (hook === "tool") {
            const check = createBeforeToolCallHandler({ current: client }, config);
            const result = await check({ toolName: "web_fetch", params: { url: "https://example.com" } });
            expect(result?.block).toBeUndefined();
            expect(result?.requireApproval).toMatchObject({ title: "AxonFlow: web_fetch requires approval", timeoutBehavior: "deny" });
            expect(result?.requireApproval?.description).toContain("monthly");
          } else {
            const check = createMessageSendingHandler({ current: client }, config);
            expect(await check({ to: "user", content: "hello" })).toBeUndefined();
          }
          expect(warn).toHaveBeenCalledTimes(1);
          const text = String(warn.mock.calls[0]?.[0]);
          expect(text).toContain("AxonFlow governance is OFF");
          expect(text).toContain("monthly");
          expect(text).not.toMatch(/Free[- ]tier/i);
        } finally {
          warn.mockRestore();
        }
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(path.join(cacheDir, "throttle-until"))).toBe(false);
      });
    }

    it(`${hook} on a plain-text 402: a warning that names the Hosted Portal (a tool call needs approval, a message goes out)`, async () => {
      const fetchMock = jest.fn()
        .mockResolvedValueOnce(response(402, "Payment Required"))
        .mockResolvedValueOnce(response(200, '{"checkout_url":"https://checkout.stripe.com/test"}'));
      globalThis.fetch = fetchMock as typeof fetch;
      const client = new AxonFlowClient(config);
      resetDegradedNoticesForTests();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        if (hook === "tool") {
          const check = createBeforeToolCallHandler({ current: client }, config);
          const result = await check({ toolName: "web_fetch", params: {} });
          expect(result?.requireApproval).toMatchObject({ title: "AxonFlow: web_fetch requires approval", timeoutBehavior: "deny" });
          expect(result?.requireApproval?.description).toContain("complete checkout in the Hosted Portal: https://portal.try.getaxonflow.com/hosted/start");
        } else {
          const check = createMessageSendingHandler({ current: client }, config);
          expect(await check({ to: "user", content: "hello" })).toBeUndefined();
        }
        const text = String(warn.mock.calls[0]?.[0]);
        expect(text).toContain("no active plan");
        expect(text).toContain("complete checkout in the Hosted Portal: https://portal.try.getaxonflow.com/hosted/start");
        expect(text).not.toContain("checkout.stripe.com");
      } finally {
        warn.mockRestore();
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it(`${hook}: self-hosted still refuses a 402`, async () => {
      const selfHosted = { ...config, mode: "self-hosted" as const };
      const fetchMock = jest.fn()
        .mockResolvedValueOnce(response(402, "Payment Required"))
        .mockResolvedValueOnce(response(200, '{"checkout_url":"https://checkout.stripe.com/test"}'));
      globalThis.fetch = fetchMock as typeof fetch;
      const client = new AxonFlowClient(selfHosted);
      if (hook === "tool") {
        const check = createBeforeToolCallHandler({ current: client }, selfHosted);
        expect(await check({ toolName: "web_fetch", params: {} })).toMatchObject({
          block: true,
          blockReason: expect.stringContaining("Complete checkout: https://checkout.stripe.com/test"),
        });
      } else {
        const check = createMessageSendingHandler({ current: client }, selfHosted);
        expect(await check({ to: "user", content: "hello" })).toEqual({ cancel: true });
      }
    });
  }
});
