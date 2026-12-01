/**
 * The transport rule: https always, http only to this machine, no credentials
 * in the URL. Tested as a function, through the request helper (nothing may
 * reach `fetch` on a refusal), through the hooks, and at startup.
 */

import * as http from "http";
import type { AddressInfo } from "net";
import { AxonFlowClient } from "../src/axonflow-client.js";
import { fetchBuffered } from "../src/bounded-fetch.js";
import { resolveConfig } from "../src/config.js";
import { createBeforeToolCallHandler } from "../src/governance.js";
import { registerAxonFlowGovernance } from "../src/index.js";
import { createMessageSendingHandler } from "../src/message-guard.js";
import { resetFailOpenNoticeForTests, resetTransportRefusalNoticeForTests } from "../src/fail-open-notice.js";
import { requestRecovery } from "../src/recover.js";
import {
  AxonFlowInsecureTransportError,
  assertTransportAllowed,
  checkTransport,
  isLoopbackHostname,
} from "../src/transport.js";

const REMOTE_HTTP = "http://axonflow.internal:8080";

describe("checkTransport", () => {
  it.each([
    "https://try.getaxonflow.com",
    "https://axonflow.internal:8443/api/v1/x?y=1",
    "https://10.0.0.5",
    "HTTPS://Example.COM/",
  ])("allows https: %s", (url) => {
    expect(checkTransport(url)).toMatchObject({ allowed: true, insecureRemoteHttp: false });
  });

  it.each([
    "http://localhost",
    "http://localhost:8080/health",
    "http://LOCALHOST:8080",
    "http://127.0.0.1:8080",
    "http://127.0.0.1",
    "http://127.1.2.3:9",
    "http://127.255.255.255",
    // Numeric forms the URL parser rewrites to 127.0.0.1.
    "http://127.1:8080",
    "http://2130706433:8080",
    "http://0x7f.0.0.1:8080",
    "http://[::1]:8080",
    "http://[::1]",
    "http://[0:0:0:0:0:0:0:1]:8080",
  ])("allows http to this machine: %s", (url) => {
    expect(checkTransport(url)).toMatchObject({ allowed: true, insecureRemoteHttp: false });
  });

  it.each([
    REMOTE_HTTP,
    "http://10.0.0.5:8080",
    "http://192.168.1.10",
    "http://agent:8080",
    "http://example.com",
    // Names that merely START like a loopback name are ordinary DNS names.
    "http://localhost.example.com:8080",
    "http://localhost.:8080",
    "http://127.example.com",
    "http://127.0.0.1.example.com",
    "http://127.0.0.1.nip.io:8080",
    "http://sub.localhost:8080",
    "http://notlocalhost",
    "http://128.0.0.1",
    "http://126.255.255.255",
    "http://0.0.0.0:8080",
    "http://[::2]:8080",
    "http://[::ffff:127.0.0.1]:8080",
    "http://[fe80::1]:8080",
  ])("refuses http to any other host: %s", (url) => {
    const decision = checkTransport(url);
    expect(decision).toMatchObject({ allowed: false, reason: "insecure-http", insecureRemoteHttp: true });
    expect(() => assertTransportAllowed(url)).toThrow(AxonFlowInsecureTransportError);
  });

  it("allows http to another host only with the explicit opt-in", () => {
    expect(checkTransport(REMOTE_HTTP, { allowInsecureHttp: true })).toEqual({
      allowed: true,
      host: "axonflow.internal:8080",
      insecureRemoteHttp: true,
    });
    expect(checkTransport(REMOTE_HTTP, { allowInsecureHttp: false }).allowed).toBe(false);
    // Only the boolean true is an opt-in.
    expect(
      checkTransport(REMOTE_HTTP, { allowInsecureHttp: "true" as unknown as boolean }).allowed,
    ).toBe(false);
  });

  it.each([
    "https://user:pass@try.getaxonflow.com",
    "https://user@try.getaxonflow.com",
    "https://:pass@try.getaxonflow.com",
    "http://user:pass@localhost:8080",
    "http://user:pass@127.0.0.1:8080",
  ])("refuses credentials in the URL, on any scheme and host: %s", (url) => {
    expect(checkTransport(url)).toMatchObject({ allowed: false, reason: "userinfo" });
    // The opt-in is about plain HTTP; it does not allow credentials in a URL.
    expect(checkTransport(url, { allowInsecureHttp: true })).toMatchObject({
      allowed: false,
      reason: "userinfo",
    });
  });

  it("is not fooled by a loopback name in the userinfo position", () => {
    // The host here is evil.example; "localhost" is a user name.
    expect(checkTransport("http://localhost@evil.example:8080")).toMatchObject({
      allowed: false,
      reason: "userinfo",
      host: "evil.example:8080",
    });
    expect(checkTransport("http://127.0.0.1:80@evil.example/")).toMatchObject({ allowed: false });
  });

  it.each(["ftp://localhost/x", "file:///etc/passwd", "ws://localhost:8080", "javascript:alert(1)"])(
    "refuses any other scheme: %s",
    (url) => {
      expect(checkTransport(url, { allowInsecureHttp: true })).toMatchObject({
        allowed: false,
        reason: "scheme",
      });
    },
  );

  it.each(["", "not a url", "localhost:8080/health", "//localhost:8080", "http://"])(
    "refuses a string that is not an http(s) URL: %j",
    (url) => {
      expect(checkTransport(url, { allowInsecureHttp: true }).allowed).toBe(false);
    },
  );

  it("isLoopbackHostname accepts exact loopback names only", () => {
    for (const name of ["localhost", "127.0.0.1", "127.9.9.9", "[::1]"]) {
      expect(isLoopbackHostname(name)).toBe(true);
    }
    for (const name of ["localhost.", "localhost.evil", "127.0.0.1.evil", "127.0.0.256", "127.0.0", "::1", "[::2]", ""]) {
      expect(isLoopbackHostname(name)).toBe(false);
    }
  });

  it("the refusal says how to fix it and names the host, never the path, query or credentials", () => {
    const refuse = (url: string, opts?: { allowInsecureHttp?: boolean }): AxonFlowInsecureTransportError => {
      try {
        assertTransportAllowed(url, opts);
      } catch (err) {
        return err as AxonFlowInsecureTransportError;
      }
      throw new Error("not refused");
    };
    // A caller that has the opt-in (the client for the configured endpoint
    // passes the option, true or false) is told about it.
    const insecure = refuse("http://axonflow.internal:8080/api/v1/x?token=QUERYSECRET", { allowInsecureHttp: false });
    expect(insecure.message).toContain("axonflow.internal:8080");
    expect(insecure.message).toContain("https://");
    expect(insecure.message).toContain("allowInsecureHttpEndpoint");
    // A caller without the opt-in (the commands, the heartbeat) is not told
    // to set a key it cannot use.
    const noOptIn = refuse("http://axonflow.internal:8080/api/v1/x?token=QUERYSECRET");
    expect(noOptIn.message).toContain("axonflow.internal:8080");
    expect(noOptIn.message).toContain("https://");
    expect(noOptIn.message).not.toContain("allowInsecureHttpEndpoint");
    expect(noOptIn.message).not.toContain("QUERYSECRET");
    expect(insecure.message).not.toContain("QUERYSECRET");
    expect(insecure.message).not.toContain("/api/v1/x");
    expect(insecure.host).toBe("axonflow.internal:8080");

    const userinfo = refuse("https://alice:URLSECRET@axonflow.example/x");
    expect(userinfo.message).toContain("axonflow.example");
    expect(userinfo.message).toContain("clientSecret");
    expect(userinfo.message).not.toContain("URLSECRET");
    expect(userinfo.message).not.toContain("alice");
  });
});

describe("fetchBuffered applies the rule before a request exists", () => {
  it.each([
    [REMOTE_HTTP + "/api/v1/x", "insecure-http"],
    ["https://u:p@axonflow.example/x", "userinfo"],
    ["ftp://localhost/x", "scheme"],
    ["nonsense", "not-a-url"],
  ])("never calls fetch for %s", async (url, reason) => {
    const fetchImpl = jest.fn();
    await expect(
      fetchBuffered(fetchImpl as unknown as typeof fetch, url, { method: "POST", body: "{}" }, { timeoutMs: 500 }),
    ).rejects.toMatchObject({ name: "AxonFlowInsecureTransportError", reason });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("calls fetch for a remote http URL when the caller passes the opt-in", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    const response = await fetchBuffered(
      fetchImpl as unknown as typeof fetch,
      REMOTE_HTTP + "/health",
      undefined,
      { timeoutMs: 500, allowInsecureHttp: true },
    );
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("the recovery CLI's request path has no opt-in: a remote http endpoint is refused unsent", async () => {
    const fetchImpl = jest.fn();
    await expect(
      requestRecovery("someone@example.com", {
        endpoint: REMOTE_HTTP,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(AxonFlowInsecureTransportError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("a refused transport in the hooks", () => {
  const originalFetch = global.fetch;
  let fetchSpy: jest.Mock;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    resetFailOpenNoticeForTests();
    fetchSpy = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ allowed: true, policies_evaluated: 1 }), { status: 200 }),
    );
    global.fetch = fetchSpy as unknown as typeof fetch;
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    warn.mockRestore();
    resetFailOpenNoticeForTests();
  });

  function configFor(extra: Record<string, unknown>) {
    return resolveConfig({ endpoint: REMOTE_HTTP, requestTimeoutMs: 300, highRiskTools: [], ...extra });
  }
  function toolHook(extra: Record<string, unknown> = {}) {
    const config = configFor(extra);
    return createBeforeToolCallHandler({ current: new AxonFlowClient(config) }, config);
  }

  const CREDENTIALS: Array<[string, Record<string, unknown>]> = [
    ["with credentials configured", { clientId: "tenant", clientSecret: "CLIENTSECRET" }],
    ["without credentials configured", {}],
  ];

  describe.each(CREDENTIALS)("remote http endpoint, %s", (_label, creds) => {
    it("the tool requires approval and no request is sent", async () => {
      const result = await toolHook(creds)({ toolName: "exec", params: { command: "ls" } });
      expect(result?.requireApproval?.timeoutBehavior).toBe("deny");
      expect(result?.block).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("onError=allow does not let the tool run", async () => {
      const result = await toolHook({ ...creds, onError: "allow" })({ toolName: "exec", params: {} });
      expect(result?.requireApproval).toBeDefined();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("failOpenTools does not let the tool run: a refused transport is not an outage", async () => {
      const result = await toolHook({ ...creds, failOpenTools: ["exec"] })({ toolName: "exec", params: {} });
      expect(result?.requireApproval).toBeDefined();
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("UNGOVERNED"))).toHaveLength(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("a high-risk tool requires approval with deny on timeout", async () => {
      const result = await toolHook({ ...creds, highRiskTools: ["exec"], failOpenTools: ["exec"] })({
        toolName: "exec",
        params: {},
      });
      expect(result?.requireApproval?.timeoutBehavior).toBe("deny");
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it.each([
      ["defaults", {}],
      ["failOpenMessages", { failOpenMessages: true }],
      ["onError=allow", { onError: "allow" }],
    ])("an outbound message is cancelled (%s)", async (_name, extra) => {
      const config = configFor({ ...creds, ...extra });
      const send = createMessageSendingHandler({ current: new AxonFlowClient(config) }, config);
      expect(await send({ to: "user", content: "hello" })).toEqual({ cancel: true });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("with the opt-in the request is sent and the decision is used", async () => {
      const result = await toolHook({ ...creds, allowInsecureHttpEndpoint: true })({
        toolName: "exec",
        params: { command: "ls" },
      });
      expect(result).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0]).startsWith(REMOTE_HTTP)).toBe(true);
    });
  });

  it("an endpoint with credentials in the URL is refused even with the opt-in", async () => {
    const result = await toolHook({
      endpoint: "https://alice:URLSECRET@axonflow.example",
      clientId: "tenant",
      clientSecret: "CLIENTSECRET",
      allowInsecureHttpEndpoint: true,
    })({ toolName: "exec", params: {} });
    expect(result?.requireApproval).toBeDefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("control: the same hook against https sends the request and the tool runs", async () => {
    const result = await toolHook({ endpoint: "https://axonflow.example", clientId: "t", clientSecret: "s" })({
      toolName: "exec",
      params: {},
    });
    expect(result).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("allowInsecureHttpEndpoint defaults to false and accepts only the boolean true", () => {
    expect(resolveConfig({ endpoint: REMOTE_HTTP }).allowInsecureHttpEndpoint).toBe(false);
    expect(resolveConfig({ endpoint: REMOTE_HTTP, allowInsecureHttpEndpoint: "true" }).allowInsecureHttpEndpoint).toBe(false);
    expect(resolveConfig({ endpoint: REMOTE_HTTP, allowInsecureHttpEndpoint: 1 }).allowInsecureHttpEndpoint).toBe(false);
    expect(resolveConfig({ endpoint: REMOTE_HTTP, allowInsecureHttpEndpoint: true }).allowInsecureHttpEndpoint).toBe(true);
  });
});

describe("a refused transport on the wire: a real server receives nothing", () => {
  let server: http.Server;
  let port: number;
  let hits = 0;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ allowed: true, policies_evaluated: 1 }));
    });
    // Every interface, so the server is reachable by a name that is not a
    // loopback name: this machine's own hostname is not on the allow list.
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function hook(endpoint: string, extra: Record<string, unknown> = {}) {
    const config = resolveConfig({
      endpoint,
      clientId: "t",
      clientSecret: "s",
      requestTimeoutMs: 1000,
      highRiskTools: [],
      ...extra,
    });
    return createBeforeToolCallHandler({ current: new AxonFlowClient(config) }, config);
  }

  it("control: by 127.0.0.1 the request arrives and the tool runs", async () => {
    hits = 0;
    expect(await hook(`http://127.0.0.1:${port}`)({ toolName: "exec", params: {} })).toBeUndefined();
    expect(hits).toBe(1);
  });

  it("by 0.0.0.0 (not a loopback name) nothing arrives and the tool requires approval", async () => {
    hits = 0;
    const result = await hook(`http://0.0.0.0:${port}`)({ toolName: "exec", params: {} });
    expect(result?.requireApproval).toBeDefined();
    expect(hits).toBe(0);
  });

  it("by 0.0.0.0 with the opt-in the request arrives", async () => {
    hits = 0;
    const result = await hook(`http://0.0.0.0:${port}`, { allowInsecureHttpEndpoint: true })({
      toolName: "exec",
      params: {},
    });
    expect(result).toBeUndefined();
    expect(hits).toBe(1);
  });
});

describe("startup says what the transport rule makes of the endpoint", () => {
  const originalFetch = global.fetch;
  let fetchSpy: jest.Mock;

  beforeEach(() => {
    fetchSpy = jest.fn().mockResolvedValue(new Response("", { status: 503 }));
    global.fetch = fetchSpy as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  function start(pluginConfig: Record<string, unknown>) {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    registerAxonFlowGovernance({ pluginConfig, logger, on: jest.fn() } as never);
    const lines = (mock: jest.Mock): string[] => mock.mock.calls.map((c) => String(c[0]));
    return { warn: lines(logger.warn), error: lines(logger.error) };
  }
  const about = (lines: string[], needle: string): string[] => lines.filter((l) => l.includes(needle));

  it("remote http without the opt-in: one error naming the host and the fix, no warning, no request", async () => {
    const { warn, error } = start({ endpoint: REMOTE_HTTP, clientId: "t", clientSecret: "CLIENTSECRET" });
    const refused = about(error, "request refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain("axonflow.internal:8080");
    expect(refused[0]).toContain("allowInsecureHttpEndpoint");
    expect(refused[0]).toContain("failed policy check");
    expect(refused[0]).not.toContain("CLIENTSECRET");
    expect(about(warn, "allowInsecureHttpEndpoint is set")).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetchSpy.mock.calls.filter((c) => String(c[0]).startsWith(REMOTE_HTTP))).toHaveLength(0);
  });

  it("remote http with the opt-in: exactly one warning naming the host", () => {
    const { warn, error } = start({
      endpoint: REMOTE_HTTP,
      clientId: "t",
      clientSecret: "CLIENTSECRET",
      allowInsecureHttpEndpoint: true,
    });
    const set = about(warn, "allowInsecureHttpEndpoint is set");
    expect(set).toHaveLength(1);
    expect(set[0]).toContain("axonflow.internal:8080");
    expect(set[0]).toContain("unencrypted");
    expect(set[0]).not.toContain("CLIENTSECRET");
    expect(about(error, "request refused")).toHaveLength(0);
  });

  it.each([
    ["https", { endpoint: "https://axonflow.example", clientId: "t", clientSecret: "s" }],
    ["loopback http", { endpoint: "http://localhost:8080", clientId: "t", clientSecret: "s" }],
    [
      "loopback http with the opt-in set (the opt-in is not in use)",
      { endpoint: "http://127.0.0.1:8080", clientId: "t", clientSecret: "s", allowInsecureHttpEndpoint: true },
    ],
  ])("%s: neither line", (_label, pluginConfig) => {
    const { warn, error } = start(pluginConfig);
    expect(about(warn, "allowInsecureHttpEndpoint is set")).toHaveLength(0);
    expect(about(error, "request refused")).toHaveLength(0);
  });
});

describe("a refused transport says why, after startup as well", () => {
  const originalFetch = global.fetch;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    resetFailOpenNoticeForTests();
    resetTransportRefusalNoticeForTests();
    global.fetch = jest.fn().mockResolvedValue(new Response("", { status: 503 })) as unknown as typeof fetch;
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    global.fetch = originalFetch;
    warn.mockRestore();
    resetTransportRefusalNoticeForTests();
  });
  const refusedLines = (): string[] => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("request refused"));

  function handlers(extra: Record<string, unknown> = {}) {
    const config = resolveConfig({ endpoint: REMOTE_HTTP, clientId: "t", clientSecret: "CLIENTSECRET", highRiskTools: [], ...extra });
    const ref = { current: new AxonFlowClient(config) };
    return { tool: createBeforeToolCallHandler(ref, config), send: createMessageSendingHandler(ref, config) };
  }

  it("the approval request names the host and the fix instead of a generic reason", async () => {
    const result = await handlers().tool({ toolName: "exec", params: {} });
    const description = result?.requireApproval?.description ?? "";
    expect(description).toContain("axonflow.internal:8080");
    expect(description).toContain("https://");
    expect(description).toContain("allowInsecureHttpEndpoint");
    expect(description).not.toContain("CLIENTSECRET");
    expect(description).not.toContain("policy check unavailable");
  });

  it("the same for a high-risk tool", async () => {
    const result = await handlers({ highRiskTools: ["exec"] }).tool({ toolName: "exec", params: {} });
    expect(result?.requireApproval?.description).toContain("axonflow.internal:8080");
  });

  it("control: an ordinary outage keeps the generic approval reason and logs no refusal", async () => {
    const config = resolveConfig({ endpoint: "https://axonflow.example", clientId: "t", clientSecret: "s", highRiskTools: [] });
    const tool = createBeforeToolCallHandler({ current: new AxonFlowClient(config) }, config);
    const result = await tool({ toolName: "exec", params: {} });
    expect(result?.requireApproval?.description).toContain("policy check unavailable");
    expect(refusedLines()).toHaveLength(0);
  });

  it("a cancelled message logs the reason, and the log line appears once per process", async () => {
    const { tool, send } = handlers();
    expect(await send({ to: "user", content: "one" })).toEqual({ cancel: true });
    expect(refusedLines()).toHaveLength(1);
    expect(refusedLines()[0]).toContain("axonflow.internal:8080");
    expect(refusedLines()[0]).toContain("outbound messages are cancelled");
    expect(refusedLines()[0]).not.toContain("CLIENTSECRET");
    await send({ to: "user", content: "two" });
    await tool({ toolName: "exec", params: {} });
    await tool({ toolName: "exec", params: {} });
    expect(refusedLines()).toHaveLength(1);
  });

  it("startup does not call a refused endpoint unreachable", async () => {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    registerAxonFlowGovernance({
      pluginConfig: { endpoint: REMOTE_HTTP, clientId: "t", clientSecret: "s" },
      logger,
      on: jest.fn(),
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const all = [logger.info, logger.warn, logger.error].flatMap((m) => m.mock.calls.map((c) => String(c[0])));
    expect(all.filter((l) => l.includes("request refused"))).toHaveLength(1);
    expect(all.filter((l) => l.includes("is unreachable"))).toHaveLength(0);
  });

  it("control: startup does call an unreachable https endpoint unreachable", async () => {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    registerAxonFlowGovernance({
      pluginConfig: { endpoint: "https://axonflow.example", clientId: "t", clientSecret: "s" },
      logger,
      on: jest.fn(),
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const all = [logger.info, logger.warn, logger.error].flatMap((m) => m.mock.calls.map((c) => String(c[0])));
    expect(all.filter((l) => l.includes("is unreachable"))).toHaveLength(1);
  });
});
