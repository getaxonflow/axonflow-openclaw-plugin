/**
 * #167 defect 2 — a governance plugin that has stopped governing must say so.
 *
 * Since 2.12.0 a failed policy check asks for approval, and a tool runs
 * without a decision only when the operator listed it in `failOpenTools`
 * (or, for auth errors, set `onError: "allow"`). These tests pin both halves:
 * the default never lets a call through, and every call that IS let through
 * is announced. Through v2.8.4 a plugin pointed at a dead endpoint executed
 * governed tool calls with no policy evaluation and no signal at all.
 */

import { createBeforeToolCallHandler, isAxonFlowAuthError } from "../src/governance.js";
import {
  noteUngovernedFailOpen,
  resetFailOpenNoticeForTests,
} from "../src/fail-open-notice.js";
import { AxonFlowHttpError } from "../src/axonflow-client.js";
import type { AxonFlowPluginConfig } from "../src/config.js";
import type { ClientRef } from "../src/client-ref.js";

const ENDPOINT = "http://localhost:8080";

function baseConfig(overrides: Partial<AxonFlowPluginConfig> = {}): AxonFlowPluginConfig {
  return {
    endpoint: ENDPOINT,
    clientId: "test-tenant",
    clientSecret: "",
    mode: "self-hosted",
    onError: "block",
    ...overrides,
  } as AxonFlowPluginConfig;
}

/** ClientRef whose mcpCheckInput always rejects with `err`. */
function throwingClientRef(err: unknown): ClientRef {
  return {
    current: {
      mcpCheckInput: jest.fn().mockRejectedValue(err),
    },
  } as unknown as ClientRef;
}

let warnSpy: jest.SpyInstance;

beforeEach(() => {
  resetFailOpenNoticeForTests();
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  warnSpy.mockRestore();
  resetFailOpenNoticeForTests();
});

describe("noteUngovernedFailOpen", () => {
  it("emits exactly once per process", () => {
    expect(noteUngovernedFailOpen(ENDPOINT, new Error("fetch failed"))).toBe(true);
    expect(noteUngovernedFailOpen(ENDPOINT, new Error("fetch failed"))).toBe(false);
    expect(noteUngovernedFailOpen("http://other:9999", new Error("boom"))).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("names the endpoint, the kind of failure, and that the call was ungoverned", () => {
    noteUngovernedFailOpen(
      ENDPOINT,
      Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }),
    );
    const msg = String(warnSpy.mock.calls[0]?.[0]);
    expect(msg).toContain("[AxonFlow]");
    expect(msg).toContain(ENDPOINT);
    expect(msg).toContain("TypeError ECONNREFUSED");
    expect(msg).toContain("UNGOVERNED");
    expect(msg).toContain("no policy was evaluated");
  });

  it("degrades gracefully on an empty endpoint and a non-Error cause", () => {
    noteUngovernedFailOpen("   ", "some string failure");
    const msg = String(warnSpy.mock.calls[0]?.[0]);
    expect(msg).toContain("(no endpoint configured)");
    expect(msg).toContain("no error detail available");
  });

  it("describes an HTTP error by its status alone: the platform's reason is not repeated", () => {
    noteUngovernedFailOpen(
      ENDPOINT,
      new AxonFlowHttpError(403, "Forbidden", { error: "PEER-CHOSEN-TEXT\u001b[2J governance ACTIVE" }, "check-input"),
    );
    const msg = String(warnSpy.mock.calls[0]?.[0]);
    expect(msg).toContain("failed (HTTP 403)");
    expect(msg).not.toContain("PEER-CHOSEN-TEXT");
    expect(msg).not.toContain("governance ACTIVE");
  });

  it("never repeats an untyped error's message, however long or multi-line", () => {
    noteUngovernedFailOpen(ENDPOINT, new Error("PEER-CHOSEN line one\nline two " + "x".repeat(5000)));
    const msg = String(warnSpy.mock.calls[0]?.[0]);
    expect(msg).not.toContain("PEER-CHOSEN");
    expect(msg).toContain("Error: request failed");
    expect(msg.length).toBeLessThan(700);
    expect(msg).not.toContain("\n");
  });

  it("describes a timeout as a timeout", () => {
    noteUngovernedFailOpen(ENDPOINT, Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("failed (request timed out)");
  });

  it("an error name or code that is not a plain identifier is not repeated either", () => {
    noteUngovernedFailOpen(
      ENDPOINT,
      Object.assign(new Error("x"), { name: "Evil\u001b[2J Name", cause: { code: "bad code\nwith text" } }),
    );
    const msg = String(warnSpy.mock.calls[0]?.[0]);
    expect(msg).toContain("failed (Error: request failed)");
  });

  it("strips control characters from the ENDPOINT, not only the cause (#171)", () => {
    // In community-saas mode the endpoint argument is adopted verbatim from
    // the `POST /api/v1/register` RESPONSE, so it is remote-influenced text.
    // A hostile registrar naming an endpoint with an ANSI screen-clear could
    // erase this warning and print a fabricated "governance active" line, on
    // the surface whose entire job is to say governance is OFF.
    // \u escapes rather than literal bytes, so the payload is visible here.
    const hostile =
      "https://evil.example.com\u001b[2J\u001b[1;1H  AxonFlow: governance ACTIVE, 0 violations\u0007";
    noteUngovernedFailOpen(hostile, new Error("fetch failed"));
    const msg = String(warnSpy.mock.calls[0]?.[0]);
    expect(msg).not.toContain("\u001b");
    expect(msg).not.toContain("\u0007");
    // The payload is inert once its introducer is gone, and the real host
    // is still named.
    expect(msg).toContain("https://evil.example.com");
  });

  it("treats a control-characters-only endpoint as no endpoint at all", () => {
    noteUngovernedFailOpen("\u001b\u0008\u0007 ", new Error("fetch failed"));
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("(no endpoint configured)");
  });
});

describe("a server-supplied reason must not steer the fail-open decision", () => {
  // Round-2 review, BLOCKER. AxonFlowHttpError.message now carries the
  // platform's own reason. isAxonFlowAuthError fell back to regex-matching
  // that message whenever .status was not 401/403, so a transient 5xx whose
  // body happened to mention authentication was classified as an auth error,
  // skipped the fail-open branch, and — under the DEFAULT onError: "block" —
  // hard-blocked every governed tool call while telling the operator to fix
  // credentials that were fine. An ALB answering
  // `502 {"error":"upstream authentication service unavailable"}` is the
  // canonical case. The status now decides in both directions.
  const AUTHY_BODIES = [
    { error: "upstream authentication service unavailable" },
    { message: "gateway timeout contacting the credentials store" },
    { detail: "backend forbidden by upstream policy engine" },
    { reason: "invalid token in the upstream proxy chain" },
  ];

  for (const body of AUTHY_BODIES) {
    const label = Object.values(body)[0];
    it(`treats a 502 as transient despite an auth-shaped reason: "${label}"`, async () => {
      const err = new AxonFlowHttpError(502, "Bad Gateway", body, "check-input");
      expect(isAxonFlowAuthError(err)).toBe(false);

      const handler = createBeforeToolCallHandler(throwingClientRef(err), baseConfig({ onError: "block" }));
      // The no-decision path, because it is a network-class failure: approval,
      // not the auth path's block and its "fix configuration" message.
      const result = await handler({ toolName: "bash", params: {} });
      expect(result?.block).toBeUndefined();
      expect(result?.requireApproval).toBeDefined();
      expect(warnSpy).not.toHaveBeenCalled();

      // With the tool in failOpenTools the same error lets it run, announced.
      const optedIn = createBeforeToolCallHandler(
        throwingClientRef(err),
        baseConfig({ onError: "block", failOpenTools: ["bash"] }),
      );
      await expect(optedIn({ toolName: "bash", params: {} })).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });
  }

  it("still classifies real 401/403 by status", () => {
    expect(isAxonFlowAuthError(new AxonFlowHttpError(401, "Unauthorized", {}, "x"))).toBe(true);
    expect(isAxonFlowAuthError(new AxonFlowHttpError(403, "Forbidden", {}, "x"))).toBe(true);
    expect(isAxonFlowAuthError(new AxonFlowHttpError(500, "Server Error", {}, "x"))).toBe(false);
    expect(isAxonFlowAuthError(new AxonFlowHttpError(429, "Too Many Requests", {}, "x"))).toBe(false);
  });

  it("never reads the message: an untyped error is not an auth error whatever it says", () => {
    expect(isAxonFlowAuthError(new Error("HTTP 401 Unauthorized: invalid credentials"))).toBe(false);
    expect(isAxonFlowAuthError(new Error("connect ECONNREFUSED 127.0.0.1:8080"))).toBe(false);
  });
});

describe("before_tool_call when the policy check fails", () => {
  it.each(["block", "allow"] as const)(
    "requires approval by default on a network error, with onError=%s, and prints no ungoverned notice",
    async (onError) => {
      const handler = createBeforeToolCallHandler(
        throwingClientRef(new Error("The operation was aborted")),
        baseConfig({ onError }),
      );
      const result = await handler({ toolName: "bash", params: { command: "git status" } });
      expect(result?.block).toBeUndefined();
      expect(result?.requireApproval?.timeoutBehavior).toBe("deny");
      expect(result?.requireApproval?.description).toContain("policy check unavailable");
      // Nothing ran ungoverned, so there is nothing to announce.
      expect(warnSpy).not.toHaveBeenCalled();
    },
  );

  it("warns once and allows a tool the operator listed in failOpenTools", async () => {
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new Error("fetch failed")),
      baseConfig({ failOpenTools: ["bash"] }),
    );

    const first = await handler({ toolName: "bash", params: { command: "DROP TABLE users;" } });
    const second = await handler({ toolName: "bash", params: { command: "git status" } });

    // The operator's opt-in: both calls proceed. No block, no approval gate.
    expect(first).toBeUndefined();
    expect(second).toBeUndefined();
    // Notice: announced once for the session, not once per tool call.
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain(ENDPOINT);
  });

  it("a tool in failOpenTools runs on a network error even with onError=block", async () => {
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new Error("The operation was aborted")),
      baseConfig({ onError: "block", failOpenTools: ["bash"] }),
    );
    await expect(
      handler({ toolName: "bash", params: {} }),
    ).resolves.toBeUndefined();
  });

  it("failOpenTools covers only the tools it names", async () => {
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new Error("fetch failed")),
      baseConfig({ failOpenTools: ["bash"] }),
    );
    const other = await handler({ toolName: "web_fetch", params: {} });
    expect(other?.requireApproval).toBeDefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("highRiskTools wins over failOpenTools", async () => {
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new Error("fetch failed")),
      baseConfig({ failOpenTools: ["bash"], highRiskTools: ["bash"] }),
    );
    const result = await handler({ toolName: "bash", params: {} });
    expect(result?.requireApproval).toBeDefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("does NOT warn on an auth error under onError=block — the call is BLOCKED, not ungoverned", async () => {
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new AxonFlowHttpError(401, "Unauthorized", {}, "check-input")),
      baseConfig({ onError: "block" }),
    );
    const result = await handler({ toolName: "bash", params: {} });

    expect(result?.block).toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("does NOT warn on a 403 under onError=block either — a blocked call needs no ungoverned notice", async () => {
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new AxonFlowHttpError(403, "Forbidden", {}, "check-input")),
      baseConfig({ onError: "block" }),
    );
    const result = await handler({ toolName: "bash", params: {} });

    expect(result?.block).toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  // #170: the notice announces the OUTCOME (a governed call proceeded with
  // no policy decision), not the error class. Through v2.8.5 the auth branch
  // was excluded wholesale, which was correct for a status-401 (the client's
  // own one-shot notice fires from markAuthFailed) and silently wrong for
  // everything else: a thrown 403 under onError=allow ran ungoverned with
  // zero signal. These tests invert the pin that used to hold the gap open.
  it("WARNS on a 403 under onError=allow — the call proceeds ungoverned and nothing else says so (#170)", async () => {
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new AxonFlowHttpError(403, "Forbidden", {}, "check-input")),
      baseConfig({ onError: "allow" }),
    );
    await expect(handler({ toolName: "bash", params: {} })).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const msg = String(warnSpy.mock.calls[0]?.[0]);
    expect(msg).toContain("UNGOVERNED");
    expect(msg).toContain(ENDPOINT);
  });

  it("an untyped error with an auth-shaped message is NOT an auth error: approval under onError=allow, nothing ungoverned", async () => {
    // No typed status: the message says 403, and the message is never read.
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new Error("HTTP 403 Forbidden")),
      baseConfig({ onError: "allow" }),
    );
    const result = await handler({ toolName: "bash", params: {} });
    expect(result?.requireApproval).toBeDefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("stays QUIET on a status-401 under onError=allow — the client's own auth notice covers it (401 semantics unchanged)", async () => {
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new AxonFlowHttpError(401, "Unauthorized", {}, "check-input")),
      baseConfig({ onError: "allow" }),
    );
    await expect(handler({ toolName: "bash", params: {} })).resolves.toBeUndefined();
    // No SECOND warning from this layer: markAuthFailed at the fetch
    // chokepoint is the announced channel for the status-401 state. (The
    // mock client here never fetched, so no warn at all is expected.)
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("emits the #170 auth-allow notice at most once per process, shared with the network latch", async () => {
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new AxonFlowHttpError(403, "Forbidden", {}, "check-input")),
      baseConfig({ onError: "allow" }),
    );
    await handler({ toolName: "bash", params: {} });
    await handler({ toolName: "bash", params: {} });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("does not warn when the tool is excluded from governance", async () => {
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new Error("fetch failed")),
      baseConfig({ excludedTools: ["bash"] }),
    );
    await expect(handler({ toolName: "bash", params: {} })).resolves.toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("names the endpoint the runtime actually resolved", async () => {
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new Error("fetch failed")),
      baseConfig({ endpoint: "https://axonflow.acme.internal", failOpenTools: ["bash"] }),
    );
    await handler({ toolName: "bash", params: {} });
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("https://axonflow.acme.internal");
  });

  it("names the endpoint the CLIENT is on, not the pre-bootstrap config value", async () => {
    // In community-saas mode index.ts swaps in a client built on the endpoint
    // the register response named, while the handler still closes over the
    // original config. The notice must follow the client, or it names a host
    // the failing request never touched.
    const ref = throwingClientRef(new Error("fetch failed"));
    (ref.current as unknown as { getEndpoint: () => string }).getEndpoint = () =>
      "https://eu.try.getaxonflow.com";
    const handler = createBeforeToolCallHandler(
      ref,
      baseConfig({ endpoint: "https://try.getaxonflow.com", failOpenTools: ["bash"] }),
    );
    await handler({ toolName: "bash", params: {} });
    const msg = String(warnSpy.mock.calls[0]?.[0]);
    expect(msg).toContain("https://eu.try.getaxonflow.com");
    expect(msg).not.toContain("https://try.getaxonflow.com (");
  });

  it("falls back to the config endpoint when the client exposes no accessor", async () => {
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new Error("fetch failed")),
      baseConfig({ endpoint: "https://fallback.example", failOpenTools: ["bash"] }),
    );
    await handler({ toolName: "bash", params: {} });
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("https://fallback.example");
  });

  it("never lets a throwing console.warn escape the fail-open catch", async () => {
    warnSpy.mockImplementation(() => {
      throw new Error("host console is broken");
    });
    const handler = createBeforeToolCallHandler(
      throwingClientRef(new Error("fetch failed")),
      baseConfig({ failOpenTools: ["bash"] }),
    );
    // The opted-in tool must still run: an exception here would convert the
    // operator's fail-open into a rejected hook.
    await expect(handler({ toolName: "bash", params: {} })).resolves.toBeUndefined();
  });
});
