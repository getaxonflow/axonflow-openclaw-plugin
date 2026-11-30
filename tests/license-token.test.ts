/**
 * The plugin-claim licence token is retired.
 *
 * AxonFlow no longer issues or honours `X-License-Token`; the paid Hosted
 * plan (Hosted Starter) is resolved from the linked account. These tests
 * pin the client side of that: whatever a user still has configured
 * (`AXONFLOW_LICENSE_TOKEN` in the environment, `licenseToken` in the
 * plugin config, or both), no request the plugin makes carries an
 * `X-License-Token` header, and a config that still names `licenseToken`
 * loads normally.
 */

import { AxonFlowClient } from "../src/axonflow-client.js";
import { resolveConfig } from "../src/config.js";

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

function jsonResponse(status: number, body: Record<string, unknown>) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : `HTTP ${status}`,
    headers: { get: () => null },
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
  };
}

const ENV_TOKEN = "AXON-retired-env-token-abcdef";
const CFG_TOKEN = "AXON-retired-config-token-uvwxyz";

/** Every header name the plugin put on the wire, across every fetch call. */
function sentHeaderNames(): string[] {
  const names: string[] = [];
  for (const call of mockFetch.mock.calls) {
    const headers = (call[1]?.headers ?? {}) as Record<string, string>;
    names.push(...Object.keys(headers));
  }
  return names;
}

/** Every header value the plugin put on the wire, across every fetch call. */
function sentHeaderValues(): string[] {
  const values: string[] = [];
  for (const call of mockFetch.mock.calls) {
    const headers = (call[1]?.headers ?? {}) as Record<string, string>;
    values.push(...Object.values(headers).map(String));
  }
  return values;
}

function clientFromConfig(pluginConfig: Record<string, unknown>): AxonFlowClient {
  // Built through resolveConfig, the path the plugin runtime takes, so the
  // test covers resolution AND the wire rather than a hand-built config.
  return new AxonFlowClient(resolveConfig(pluginConfig));
}

async function exerciseEveryGovernedPath(client: AxonFlowClient): Promise<void> {
  mockFetch.mockResolvedValue(jsonResponse(200, { allowed: true }));
  await client.mcpCheckInput("openclaw.web_fetch", "{}");
  await client.mcpCheckOutput("openclaw.send_message", "hi");
  await client.auditToolCall("test_tool", { x: 1 });
  await client.auditLLMCall(
    "provider",
    "model",
    "q",
    "r",
    { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    150,
  );
  await client.searchAuditEvents();
  await client.explainDecision("d-1");
  mockFetch.mockResolvedValue(jsonResponse(200, { overrides: [], count: 0 }));
  await client.listOverrides();
  mockFetch.mockResolvedValue(
    jsonResponse(200, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{}" }] } }),
  );
  await client.callMCPTool("axonflow_list_hosted_starter_features", {});
}

const SELF_HOSTED = {
  endpoint: "http://localhost:8080",
  clientId: "test-client",
  clientSecret: "test-secret",
};

beforeEach(() => {
  mockFetch.mockReset();
  delete process.env.AXONFLOW_LICENSE_TOKEN;
});

afterAll(() => {
  delete process.env.AXONFLOW_LICENSE_TOKEN;
});

describe("retired licence token: never sent", () => {
  it.each([
    ["AXONFLOW_LICENSE_TOKEN is set", { env: ENV_TOKEN, cfg: undefined }],
    ["pluginConfig.licenseToken is set", { env: undefined, cfg: CFG_TOKEN }],
    ["both are set", { env: ENV_TOKEN, cfg: CFG_TOKEN }],
  ])("sends no X-License-Token header when %s", async (_label, { env, cfg }) => {
    if (env !== undefined) process.env.AXONFLOW_LICENSE_TOKEN = env;
    const pluginConfig: Record<string, unknown> = { ...SELF_HOSTED };
    if (cfg !== undefined) pluginConfig["licenseToken"] = cfg;

    await exerciseEveryGovernedPath(clientFromConfig(pluginConfig));

    expect(mockFetch.mock.calls.length).toBeGreaterThanOrEqual(8);
    const lowered = sentHeaderNames().map((n) => n.toLowerCase());
    expect(lowered).not.toContain("x-license-token");
    // The token value must not reach the wire under any other header name.
    for (const value of sentHeaderValues()) {
      expect(value).not.toContain(ENV_TOKEN);
      expect(value).not.toContain(CFG_TOKEN);
    }
  });
});

describe("retired licence token: config still loads", () => {
  it("resolveConfig accepts a config that still names licenseToken", () => {
    process.env.AXONFLOW_LICENSE_TOKEN = ENV_TOKEN;
    const cfg = resolveConfig({ ...SELF_HOSTED, licenseToken: CFG_TOKEN });
    expect(cfg.endpoint).toBe("http://localhost:8080");
    expect(cfg.clientId).toBe("test-client");
    expect(cfg.mode).toBe("self-hosted");
    // Nothing on the resolved config carries the token forward.
    expect(JSON.stringify(cfg)).not.toContain(ENV_TOKEN);
    expect(JSON.stringify(cfg)).not.toContain(CFG_TOKEN);
  });
});
