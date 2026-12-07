import { registerAxonFlowGovernance } from "../src/index.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Mock fetch for AxonFlowClient + bootstrap.
const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

describe("registerAxonFlowGovernance", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    // Default: any fetch returns 503 so we never hit a real network.
    // Tests that care about a specific response set their own mock.
    mockFetch.mockResolvedValue(new Response("", { status: 503 }));
  });

  it("registers all five hooks", () => {
    const hooks: Array<{ event: string; handler: unknown; priority?: number }> = [];
    const api = {
      pluginConfig: {
        endpoint: "http://localhost:8080",
        clientId: "test",
        clientSecret: "secret",
      },
      logger: { info: jest.fn(), error: jest.fn() },
      on: jest.fn((event: string | string[], handler: unknown, opts?: { priority?: number }) => {
        const eventStr = Array.isArray(event) ? event.join(",") : event;
        hooks.push({ event: eventStr, handler, priority: opts?.priority });
      }),
    };

    registerAxonFlowGovernance(api);

    expect(api.on).toHaveBeenCalledTimes(5);
    expect(hooks[0]?.event).toBe("before_tool_call");
    expect(hooks[0]?.priority).toBe(10);
    expect(hooks[1]?.event).toBe("after_tool_call");
    expect(hooks[1]?.priority).toBe(90);
    expect(hooks[2]?.event).toBe("message_sending");
    expect(hooks[2]?.priority).toBe(10);
    expect(hooks[3]?.event).toBe("llm_input");
    expect(hooks[3]?.priority).toBe(90);
    expect(hooks[4]?.event).toBe("llm_output");
    expect(hooks[4]?.priority).toBe(90);
  });

  it("emits the mode-clarity canary on every init (self-hosted path)", () => {
    const logger = { info: jest.fn(), error: jest.fn() };
    const api = {
      pluginConfig: {
        endpoint: "http://localhost:8080",
        clientId: "test",
        clientSecret: "secret",
        highRiskTools: ["web_fetch", "message"],
      },
      logger,
      on: jest.fn(),
    };

    registerAxonFlowGovernance(api);

    // The mode-clarity canary that the Gate 4 mode-clarity test asserts against.
    expect(logger.info).toHaveBeenCalledWith(
      "[AxonFlow] Connected to AxonFlow at http://localhost:8080 (mode=self-hosted)",
    );
  });

  it("emits the mode-clarity canary in community-saas mode when no config is provided", () => {
    const logger = { info: jest.fn(), error: jest.fn() };
    const api = {
      pluginConfig: {}, // no explicit config → community-saas
      logger,
      on: jest.fn(),
    };

    registerAxonFlowGovernance(api);

    expect(logger.info).toHaveBeenCalledWith(
      "[AxonFlow] Connected to AxonFlow at https://try.getaxonflow.com (mode=community-saas)",
    );
  });

  it("runs unlinked Hosted tool and message calls degraded, with no register call", async () => {
    const previousLegacy = process.env.AXONFLOW_LEGACY_AUTO_REGISTER;
    delete process.env.AXONFLOW_LEGACY_AUTO_REGISTER;
    try {
      const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
      const hooks = new Map<string, (event: any) => Promise<any>>();
      registerAxonFlowGovernance({
        pluginConfig: { onError: "block" },
        logger,
        on: jest.fn((name: string, handler: (event: any) => Promise<any>) => {
          hooks.set(name, handler);
        }),
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(
        "Until the client is linked, governance is OFF",
      ));
      // Not linked: degrade with a warning, never block (operator ruling 2026-12-06).
      expect(await hooks.get("before_tool_call")!({ toolName: "exec", params: { command: "true" } }))
        .toBeUndefined();
      expect(await hooks.get("message_sending")!({ to: "user", content: "Hello" }))
        .toBeUndefined();
      expect(mockFetch.mock.calls.filter(([url]) => String(url).includes("/api/v1/register")))
        .toHaveLength(0);
    } finally {
      if (previousLegacy === undefined) delete process.env.AXONFLOW_LEGACY_AUTO_REGISTER;
      else process.env.AXONFLOW_LEGACY_AUTO_REGISTER = previousLegacy;
    }
  });

  it("runs fresh Hosted calls degraded under the legacy flag, without registering", async () => {
    const previousLegacy = process.env.AXONFLOW_LEGACY_AUTO_REGISTER;
    process.env.AXONFLOW_LEGACY_AUTO_REGISTER = "1";
    try {
      const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
      const hooks = new Map<string, (event: any) => Promise<any>>();
      registerAxonFlowGovernance({
        pluginConfig: { onError: "block" },
        logger,
        on: jest.fn((name: string, handler: (event: any) => Promise<any>) => {
          hooks.set(name, handler);
        }),
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(
        "New and existing Hosted users",
      ));
      // Not linked: degrade with a warning, never block (operator ruling 2026-12-06).
      expect(await hooks.get("before_tool_call")!({ toolName: "web_fetch", params: {} }))
        .toBeUndefined();
      expect(await hooks.get("message_sending")!({ to: "user", content: "Hello" }))
        .toBeUndefined();
      expect(mockFetch.mock.calls.filter(([url]) => String(url).includes("/api/v1/register")))
        .toHaveLength(0);
    } finally {
      if (previousLegacy === undefined) delete process.env.AXONFLOW_LEGACY_AUTO_REGISTER;
      else process.env.AXONFLOW_LEGACY_AUTO_REGISTER = previousLegacy;
    }
  });

  it("runs unlinked calls degraded, and sends nothing, when bootstrap is opted out", async () => {
    const previousOptOut = process.env.AXONFLOW_COMMUNITY_SAAS;
    const previousEndpoint = process.env.AXONFLOW_ENDPOINT;
    process.env.AXONFLOW_COMMUNITY_SAAS = "0";
    delete process.env.AXONFLOW_ENDPOINT;
    try {
      const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
      const hooks = new Map<string, (event: any) => Promise<any>>();
      registerAxonFlowGovernance({
        pluginConfig: { onError: "block" },
        logger,
        on: jest.fn((name: string, handler: (event: any) => Promise<any>) => {
          hooks.set(name, handler);
        }),
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(
        "Until the client is linked, governance is OFF",
      ));
      // Not linked: degrade with a warning, never block (operator ruling 2026-12-06).
      expect(await hooks.get("before_tool_call")!({ toolName: "exec", params: { command: "secret" } }))
        .toBeUndefined();
      expect(await hooks.get("message_sending")!({ to: "user", content: "secret" }))
        .toBeUndefined();
      expect(mockFetch.mock.calls.filter(([url]) => /\/api\/v1\/(register|policies\/evaluate|messages\/scan)/.test(String(url))))
        .toHaveLength(0);
    } finally {
      if (previousOptOut === undefined) delete process.env.AXONFLOW_COMMUNITY_SAAS;
      else process.env.AXONFLOW_COMMUNITY_SAAS = previousOptOut;
      if (previousEndpoint === undefined) delete process.env.AXONFLOW_ENDPOINT;
      else process.env.AXONFLOW_ENDPOINT = previousEndpoint;
    }
  });

  it("preserves explicit self-hosted governance when Hosted bootstrap is opted out", async () => {
    const previousOptOut = process.env.AXONFLOW_COMMUNITY_SAAS;
    process.env.AXONFLOW_COMMUNITY_SAAS = "0";
    try {
      const hooks = new Map<string, (event: any) => Promise<any>>();
      registerAxonFlowGovernance({
        pluginConfig: { endpoint: "http://127.0.0.1:8080", clientId: "local", clientSecret: "secret", onError: "allow" },
        logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
        on: jest.fn((name: string, handler: (event: any) => Promise<any>) => {
          hooks.set(name, handler);
        }),
      });
      // The self-hosted check was attempted, and the Hosted link fence did
      // not block the call. (The stubbed check fails, so the answer is an
      // approval request, not a block.)
      const result = await hooks.get("before_tool_call")!({ toolName: "exec", params: { command: "true" } });
      expect(result?.block).toBeUndefined();
      expect(mockFetch.mock.calls.some(([url]) => String(url).startsWith("http://127.0.0.1:8080")))
        .toBe(true);
    } finally {
      if (previousOptOut === undefined) delete process.env.AXONFLOW_COMMUNITY_SAAS;
      else process.env.AXONFLOW_COMMUNITY_SAAS = previousOptOut;
    }
  });

  it("warns existing anonymous Hosted users to migrate by website and device link", async () => {
    const previousConfigDir = process.env.AXONFLOW_CONFIG_DIR;
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-legacy-hosted-"));
    process.env.AXONFLOW_CONFIG_DIR = configDir;
    fs.writeFileSync(path.join(configDir, "try-registration.json"), JSON.stringify({
      tenant_id: "cs_existing",
      secret: "existing-secret",
      endpoint: "https://try.getaxonflow.com",
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    }), { mode: 0o600 });
    try {
      const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
      registerAxonFlowGovernance({ pluginConfig: {}, logger, on: jest.fn() });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(
        "run the installed plugin link script (README: Activate Hosted Starter) and approve its device code",
      ));
      expect(mockFetch.mock.calls.filter(([url]) => String(url).includes("/api/v1/register")))
        .toHaveLength(0);
    } finally {
      if (previousConfigDir === undefined) delete process.env.AXONFLOW_CONFIG_DIR;
      else process.env.AXONFLOW_CONFIG_DIR = previousConfigDir;
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("treats undefined pluginConfig as community-saas mode (no throw)", () => {
    // Per ADR-048, undefined pluginConfig is the same as no explicit user
    // configuration: plugin defaults to Community SaaS. This is a behavior
    // change from pre-ADR-048 (used to throw "requires configuration").
    const logger = { info: jest.fn(), error: jest.fn() };
    const api = {
      pluginConfig: undefined,
      logger,
      on: jest.fn(),
    };

    expect(() => registerAxonFlowGovernance(api)).not.toThrow();
    expect(logger.info).toHaveBeenCalledWith(
      "[AxonFlow] Connected to AxonFlow at https://try.getaxonflow.com (mode=community-saas)",
    );
  });

  it("loads a config that still names the retired licenseToken and logs once that it is ignored", () => {
    const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
    const api = {
      pluginConfig: {
        endpoint: "http://localhost:8080",
        clientId: "test",
        clientSecret: "secret",
        licenseToken: "AXON-retired-config-token-1234",
      },
      logger,
      on: jest.fn(),
    };
    expect(() => registerAxonFlowGovernance(api)).not.toThrow();
    const lines = [...logger.info.mock.calls, ...logger.warn.mock.calls].map((c) => String(c[0]));
    const retired = lines.filter((l) => l.includes("licenseToken is retired and ignored"));
    expect(retired).toHaveLength(1);
    for (const l of lines) {
      expect(l).not.toContain("AXON-retired-config-token-1234");
      expect(l).not.toMatch(/\bPro\b/);
      expect(l).not.toContain("X-License-Token");
    }
  });

  it("logs no retired-token line when no licence token is configured", () => {
    const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
    const saved = process.env.AXONFLOW_LICENSE_TOKEN;
    delete process.env.AXONFLOW_LICENSE_TOKEN;
    try {
      registerAxonFlowGovernance({
        pluginConfig: { endpoint: "http://localhost:8080", clientId: "test", clientSecret: "secret" },
        logger,
        on: jest.fn(),
      });
    } finally {
      if (saved !== undefined) process.env.AXONFLOW_LICENSE_TOKEN = saved;
    }
    const lines = [...logger.info.mock.calls, ...logger.warn.mock.calls].map((c) => String(c[0]));
    expect(lines.some((l) => l.includes("retired"))).toBe(false);
  });

  it("registers all 10 agent-callable tools when registerTool API is present", () => {
    const registered: Array<{ name: string; description: string }> = [];
    const logger = { info: jest.fn(), error: jest.fn() };
    const api = {
      pluginConfig: {
        endpoint: "http://localhost:8080",
        clientId: "test",
        clientSecret: "secret",
      },
      logger,
      on: jest.fn(),
      registerTool: jest.fn(
        (tool: { name: string; description: string }) => {
          registered.push({ name: tool.name, description: tool.description });
        },
      ),
    };

    registerAxonFlowGovernance(api);

    expect(api.registerTool).toHaveBeenCalledTimes(12);
    expect(registered.map((t) => t.name).sort()).toEqual([
      "axonflow_audit_search",
      "axonflow_create_override",
      "axonflow_create_tenant_policy",
      "axonflow_explain_decision",
      "axonflow_get_cost_estimate",
      "axonflow_get_tenant_id",
      "axonflow_list_hosted_starter_features",
      "axonflow_list_overrides",
      "axonflow_list_pro_features",
      "axonflow_list_recent_decisions",
      "axonflow_request_approval",
      "axonflow_revoke_override",
    ]);
    expect(logger.info).toHaveBeenCalledWith(
      "[AxonFlow] Registered 12 agent-callable tools",
    );
  });

  it("logs a warning and skips tool registration on older OpenClaw runtimes", () => {
    const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
    const api = {
      pluginConfig: {
        endpoint: "http://localhost:8080",
        clientId: "test",
        clientSecret: "secret",
      },
      logger,
      on: jest.fn(),
      // registerTool intentionally absent — simulates pre-2026.3.22 runtime
    };

    expect(() => registerAxonFlowGovernance(api)).not.toThrow();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("OpenClaw runtime does not expose registerTool"),
    );
  });

  it("rejects clientSecret without clientId regardless of mode", () => {
    // Defense against half-credentialled licensed setups: clientSecret on
    // its own is meaningless and almost always indicates a misconfiguration
    // where the deployment's tenant identity (AXONFLOW_CLIENT_ID) was
    // forgotten. Keep this hard error.
    const api = {
      pluginConfig: { clientSecret: "leftover-from-licensed-setup" },
      logger: { info: jest.fn(), error: jest.fn() },
      on: jest.fn(),
    };

    expect(() => registerAxonFlowGovernance(api)).toThrow(
      "'clientId' is required when 'clientSecret' is set",
    );
    // Fail closed: the failed load still registers hooks that block every
    // tool call and cancel every message.
    const hooks = new Map(api.on.mock.calls.map((c: unknown[]) => [c[0] as string, c[1] as (...a: unknown[]) => unknown]));
    expect(hooks.get("before_tool_call")?.({ toolName: "exec", params: {} })).toMatchObject({
      block: true,
      blockReason: expect.stringContaining("the plugin failed to load (AxonFlow plugin: 'clientId' is required"),
    });
    expect(hooks.get("message_sending")?.({ to: "u", content: "x" })).toEqual({ cancel: true });
  });
});
