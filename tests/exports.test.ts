/**
 * Verify all public exports are accessible from the package entry point.
 */
import {
  AxonFlowClient,
  registerAxonFlowGovernance,
  resolveConfig,
  shouldGovernTool,
  deriveConnectorType,
  getMetrics,
  VERSION,
  // W3 recovery surface — must remain accessible from the package entry
  // so the bin/ runner and external integrations can drive the flow.
  requestRecovery,
  verifyRecovery,
  extractRecoveryToken,
  persistRecoveredCredentials,
  RECOVERY_DEFAULT_ENDPOINT,
  // W4 status surface — bin/axonflow-openclaw-status.mjs imports these
  // from dist/. The package-entry re-export keeps them callable for
  // any downstream integration that wants tier / tenant_id state.
  buildStatusReport,
  formatStatusReport,
  resolveStatusInputs,
  redactLicenseToken,
  RETIRED_LICENSE_TOKEN_INIT_LINE,
  RETIRED_LICENSE_TOKEN_STATUS_LINE,
  readPersistedTenantId,
  STATUS_DEFAULT_ENDPOINT,
  STATUS_DEFAULT_UPGRADE_URL,
  // Deprecated licence-token helpers (the token is retired in 2.11.0);
  // still exported for compatibility, removed in 3.0.0.
  buildProTierInitLogLine,
  parseLicenseTokenExpiry,
  formatExpiryDate,
  daysUntil,
} from "../src/index.js";

describe("package exports", () => {
  it("exports AxonFlowClient", () => {
    expect(AxonFlowClient).toBeDefined();
    expect(typeof AxonFlowClient).toBe("function");
  });

  it("exports registerAxonFlowGovernance", () => {
    expect(registerAxonFlowGovernance).toBeDefined();
    expect(typeof registerAxonFlowGovernance).toBe("function");
  });

  it("exports resolveConfig", () => {
    expect(resolveConfig).toBeDefined();
    const config = resolveConfig({
      endpoint: "http://x",
      clientId: "id",
      clientSecret: "s",
    });
    expect(config.endpoint).toBe("http://x");
  });

  it("exports shouldGovernTool", () => {
    expect(shouldGovernTool).toBeDefined();
    expect(
      shouldGovernTool("tool", {
        endpoint: "",
        clientId: "",
        clientSecret: "",
        mode: "community-saas",
      }),
    ).toBe(true);
  });

  it("exports deriveConnectorType", () => {
    expect(deriveConnectorType).toBeDefined();
    expect(deriveConnectorType("test")).toBe("openclaw.test");
  });

  it("exports getMetrics", () => {
    expect(getMetrics).toBeDefined();
    const m = getMetrics();
    expect(m.toolCallsEvaluated).toBeDefined();
  });

  it("exports VERSION", () => {
    expect(VERSION).toBeDefined();
    expect(typeof VERSION).toBe("string");
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("exports W3 recovery surface", () => {
    expect(typeof requestRecovery).toBe("function");
    expect(typeof verifyRecovery).toBe("function");
    expect(typeof extractRecoveryToken).toBe("function");
    expect(typeof persistRecoveredCredentials).toBe("function");
    expect(typeof RECOVERY_DEFAULT_ENDPOINT).toBe("string");
    expect(RECOVERY_DEFAULT_ENDPOINT).toMatch(/^https?:\/\//);
  });

  it("exports W4 status surface", () => {
    expect(typeof buildStatusReport).toBe("function");
    expect(typeof formatStatusReport).toBe("function");
    expect(typeof resolveStatusInputs).toBe("function");
    expect(typeof redactLicenseToken).toBe("function");
    expect(typeof readPersistedTenantId).toBe("function");
    expect(typeof RETIRED_LICENSE_TOKEN_INIT_LINE).toBe("string");
    expect(typeof RETIRED_LICENSE_TOKEN_STATUS_LINE).toBe("string");
    expect(typeof STATUS_DEFAULT_ENDPOINT).toBe("string");
    expect(STATUS_DEFAULT_ENDPOINT).toMatch(/^https?:\/\//);
    expect(typeof STATUS_DEFAULT_UPGRADE_URL).toBe("string");
    expect(STATUS_DEFAULT_UPGRADE_URL).toMatch(/^https?:\/\//);
  });

  it("keeps the deprecated licence-token helpers exported until 3.0.0", () => {
    // Retired with the licence token in 2.11.0, still importable so a
    // minor release does not break programmatic consumers.
    expect(typeof buildProTierInitLogLine).toBe("function");
    expect(buildProTierInitLogLine("AXON-anything")).toBeNull();
    expect(typeof parseLicenseTokenExpiry).toBe("function");
    expect(typeof formatExpiryDate).toBe("function");
    expect(typeof daysUntil).toBe("function");
  });
});
