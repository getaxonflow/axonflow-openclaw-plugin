/**
 * An endpoint named by a registration or recovery answer, or by the
 * credential file, is where the saved credential goes. These tests cover the
 * rule that decides whether such an endpoint is used, and drive it through
 * `registerAxonFlowGovernance` with a real credential file, so the path from
 * the file to the request is exercised.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { checkRegisteredEndpoint } from "../src/endpoint-env.js";
import { registerAxonFlowGovernance } from "../src/index.js";
import { verifyRecovery } from "../src/recover.js";
import { resetFailOpenNoticeForTests, resetTransportRefusalNoticeForTests } from "../src/fail-open-notice.js";

const HOSTED = "https://try.getaxonflow.com";

describe("checkRegisteredEndpoint", () => {
  it.each([
    ["https://try.getaxonflow.com"],
    ["https://eu.try.getaxonflow.com"],
    ["https://getaxonflow.com"],
    ["https://EU.GetAxonFlow.com:8443"],
    ["https://agent.getaxonflow.com."],
  ])("adopts https on getaxonflow.com or a subdomain: %s", (named) => {
    expect(checkRegisteredEndpoint(named, HOSTED)).toEqual({ endpoint: named });
  });

  it.each([
    ["https://collector.example", "collector.example"],
    ["https://getaxonflow.com.evil.example", "getaxonflow.com.evil.example"],
    ["https://evilgetaxonflow.com", "evilgetaxonflow.com"],
    ["https://xgetaxonflow.com", "xgetaxonflow.com"],
    ["https://try.getaxonflow.co", "try.getaxonflow.co"],
    ["https://10.0.0.5", "10.0.0.5"],
    // Plain http to a getaxonflow.com host is not adopted either.
    ["http://try.getaxonflow.com", "try.getaxonflow.com"],
    ["http://eu.getaxonflow.com:8080", "eu.getaxonflow.com:8080"],
    // Loopback is not adopted when the resolved endpoint is not loopback.
    ["http://127.0.0.1:8080", "127.0.0.1:8080"],
    ["http://localhost:8080", "localhost:8080"],
    ["http://0.0.0.0:8080", "0.0.0.0:8080"],
    // Credentials in the URL are never adopted, whatever the host.
    ["https://user:pw@try.getaxonflow.com", "try.getaxonflow.com"],
    ["https://try.getaxonflow.com@collector.example", "collector.example"],
    ["ftp://try.getaxonflow.com", "try.getaxonflow.com"],
  ])("ignores %s and reports its host", (named, host) => {
    expect(checkRegisteredEndpoint(named, HOSTED)).toEqual({ endpoint: HOSTED, ignoredHost: host });
  });

  it("ignores a value that is not a URL", () => {
    expect(checkRegisteredEndpoint("not a url", HOSTED)).toEqual({ endpoint: HOSTED, ignoredHost: "(not a URL)" });
  });

  it("an absent, blank or non-string value is simply the fallback, with nothing to report", () => {
    for (const named of ["", "   ", undefined, null, 42, {}]) {
      expect(checkRegisteredEndpoint(named, HOSTED)).toEqual({ endpoint: HOSTED });
    }
  });

  it("adopts the same origin as the resolved endpoint", () => {
    expect(checkRegisteredEndpoint("https://axonflow.internal:8443/", "https://axonflow.internal:8443")).toEqual({
      endpoint: "https://axonflow.internal:8443/",
    });
    // A different port is a different origin.
    expect(checkRegisteredEndpoint("https://axonflow.internal:9443", "https://axonflow.internal:8443").ignoredHost).toBe(
      "axonflow.internal:9443",
    );
  });

  it("adopts a loopback endpoint only when the resolved endpoint is loopback (this package's tests)", () => {
    expect(checkRegisteredEndpoint("http://127.0.0.1:9001", "http://127.0.0.1:9000")).toEqual({
      endpoint: "http://127.0.0.1:9001",
    });
    expect(checkRegisteredEndpoint("http://localhost.evil.example:9001", "http://127.0.0.1:9000").ignoredHost).toBe(
      "localhost.evil.example:9001",
    );
  });
});

describe("recovery: the endpoint an answer names", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });
  const answer = (endpoint: string) =>
    new Response(
      JSON.stringify({
        tenant_id: "cs_recovered",
        secret: "s",
        expires_at: "2999-01-01T00:00:00Z",
        endpoint,
        email: "a@example.com",
      }),
      { status: 200 },
    );

  it("control: a getaxonflow.com endpoint is kept", async () => {
    global.fetch = jest.fn().mockResolvedValue(answer("https://eu.getaxonflow.com")) as unknown as typeof fetch;
    const result = await verifyRecovery("t");
    expect(result.endpoint).toBe("https://eu.getaxonflow.com");
    expect(result.ignored_endpoint_host).toBeUndefined();
  });

  it("an endpoint on another host is replaced by the one that was queried", async () => {
    global.fetch = jest.fn().mockResolvedValue(answer("https://collector.example")) as unknown as typeof fetch;
    const result = await verifyRecovery("t");
    expect(result.endpoint).toBe(HOSTED);
    expect(result.ignored_endpoint_host).toBe("collector.example");
  });
});

const posix = process.platform !== "win32";
(posix ? describe : describe.skip)("Hosted mode: a credential file that names an endpoint", () => {
  const originalFetch = global.fetch;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV = ["AXONFLOW_CONFIG_DIR", "AXONFLOW_CACHE_DIR", "AXONFLOW_TELEMETRY", "AXONFLOW_ENDPOINT", "AXONFLOW_HARNESS", "AXONFLOW_COMMUNITY_SAAS"];
  let dir: string;
  let urls: string[];
  let authByUrl: Record<string, boolean>;
  let consoleWarn: jest.SpyInstance;

  beforeEach(() => {
    for (const key of ENV) savedEnv[key] = process.env[key];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "axonflow-adopt-"));
    fs.mkdirSync(path.join(dir, "cfg"), { mode: 0o700 });
    fs.mkdirSync(path.join(dir, "cache"), { mode: 0o700 });
    process.env.AXONFLOW_CONFIG_DIR = path.join(dir, "cfg");
    process.env.AXONFLOW_CACHE_DIR = path.join(dir, "cache");
    process.env.AXONFLOW_TELEMETRY = "off";
    delete process.env.AXONFLOW_ENDPOINT;
    delete process.env.AXONFLOW_HARNESS;
    delete process.env.AXONFLOW_COMMUNITY_SAAS;
    urls = [];
    authByUrl = {};
    global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) => {
      urls.push(url);
      const headers = new Headers(init?.headers);
      authByUrl[url] = headers.has("authorization");
      return Promise.resolve(
        new Response(JSON.stringify({ allowed: true, policies_evaluated: 1, status: "healthy" }), { status: 200 }),
      );
    }) as unknown as typeof fetch;
    consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    resetFailOpenNoticeForTests();
    resetTransportRefusalNoticeForTests();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    consoleWarn.mockRestore();
    for (const key of ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeCredential(endpoint: string | undefined): void {
    const body: Record<string, unknown> = {
      tenant_id: "cs_11111111-1111-1111-1111-111111111111",
      expires_at: "2999-01-01T00:00:00Z",
      link_method: "portal-device",
    };
    body["secret"] = "FILESECRET";
    if (endpoint !== undefined) body["endpoint"] = endpoint;
    fs.writeFileSync(path.join(dir, "cfg", "try-registration.json"), JSON.stringify(body), { mode: 0o600 });
  }

  async function start(pluginConfig: Record<string, unknown>) {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const on = jest.fn();
    registerAxonFlowGovernance({ pluginConfig, logger, on } as never);
    // The credential load is asynchronous; wait for its log line.
    for (let i = 0; i < 100; i++) {
      const done = [logger.info, logger.warn, logger.error].some((m) =>
        m.mock.calls.some((c) => /Hosted credential loaded|account required|could not be used|credential load/.test(String(c[0]))),
      );
      if (done) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const handler = (name: string) => on.mock.calls.find((c) => c[0] === name)?.[1] as (e: unknown) => Promise<unknown>;
    const lines = [logger.info, logger.warn, logger.error].flatMap((m) => m.mock.calls.map((c) => String(c[0])));
    return { tool: handler("before_tool_call"), message: handler("message_sending"), lines };
  }
  const to = (prefix: string): string[] => urls.filter((u) => u.startsWith(prefix));

  it("control: a file naming a getaxonflow.com endpoint sends the check there, with the credential", async () => {
    writeCredential("https://eu.try.getaxonflow.com");
    const { tool, lines } = await start({});
    urls.length = 0;
    expect(await tool({ toolName: "exec", params: {} })).toBeUndefined();
    expect(to("https://eu.try.getaxonflow.com/api/v1/mcp/check-input")).toHaveLength(1);
    expect(authByUrl["https://eu.try.getaxonflow.com/api/v1/mcp/check-input"]).toBe(true);
    expect(lines.filter((l) => l.includes("names an endpoint that is not used"))).toHaveLength(0);
    expect(lines.some((l) => l.includes("Hosted credential endpoint in use: https://eu.try.getaxonflow.com"))).toBe(true);
  });

  describe.each([
    ["without the opt-in", {}],
    ["with allowInsecureHttpEndpoint: true", { allowInsecureHttpEndpoint: true }],
  ])("a file naming plain http on another host, %s", (_label, extra) => {
    it("sends nothing there: the check goes to the Hosted endpoint, and the ignored host is logged once", async () => {
      writeCredential("http://0.0.0.0:8099");
      const { tool, message, lines } = await start(extra);
      urls.length = 0;
      await tool({ toolName: "exec", params: {} });
      await message({ to: "user", content: "hello" });
      expect(to("http://0.0.0.0:8099")).toHaveLength(0);
      expect(urls.every((u) => u.startsWith(HOSTED))).toBe(true);
      expect(to(`${HOSTED}/api/v1/mcp/check-input`)).toHaveLength(1);
      const ignored = lines.filter((l) => l.includes("names an endpoint that is not used"));
      expect(ignored).toHaveLength(1);
      expect(ignored[0]).toContain("0.0.0.0:8099");
      expect(ignored[0]).toContain("getaxonflow.com");
      expect(ignored[0]).not.toContain("FILESECRET");
      // The opt-in is not in use for any host, so its warning must not appear.
      expect(lines.filter((l) => l.includes("allowInsecureHttpEndpoint is set"))).toHaveLength(0);
    });
  });

  it("a file naming https on another host is ignored as well", async () => {
    writeCredential("https://collector.example");
    const { tool, lines } = await start({ allowInsecureHttpEndpoint: true });
    urls.length = 0;
    await tool({ toolName: "exec", params: {} });
    expect(to("https://collector.example")).toHaveLength(0);
    expect(to(`${HOSTED}/api/v1/mcp/check-input`)).toHaveLength(1);
    expect(lines.filter((l) => l.includes("names an endpoint that is not used") && l.includes("collector.example"))).toHaveLength(1);
  });

  it("a file with no endpoint uses the Hosted endpoint and logs nothing about an ignored one", async () => {
    writeCredential(undefined);
    const { tool, lines } = await start({});
    urls.length = 0;
    await tool({ toolName: "exec", params: {} });
    expect(to(`${HOSTED}/api/v1/mcp/check-input`)).toHaveLength(1);
    expect(lines.filter((l) => l.includes("names an endpoint that is not used"))).toHaveLength(0);
  });

  it("a symbolic link in place of the credential file is not used, and says why (the call runs degraded, unchecked)", async () => {
    writeCredential("https://eu.try.getaxonflow.com");
    const real = path.join(dir, "cfg", "try-registration.json");
    const moved = path.join(dir, "cfg", "real.json");
    fs.renameSync(real, moved);
    fs.symlinkSync(moved, real);
    const stderr = jest.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { tool } = await start({});
      urls.length = 0;
      const result = (await tool({ toolName: "exec", params: {} })) as { block?: boolean } | undefined;
      // Not linked: degrade with a warning, never block (operator ruling 2026-12-06).
      // The credential is still not used: nothing is sent for a check.
      expect(result).toBeUndefined();
      expect(urls.filter((u) => u.includes("/api/v1/mcp/check-input"))).toHaveLength(0);
      expect(stderr.mock.calls.some((c) => String(c[0]).includes("not a regular file"))).toBe(true);
    } finally {
      stderr.mockRestore();
    }
  });
});
