/**
 * AxonFlow Governance Plugin for OpenClaw
 *
 * Adds centralized policy enforcement, PII detection, and audit trails
 * to OpenClaw tool execution. Works with all OpenClaw tools: built-in,
 * plugin-provided, and MCP-backed.
 *
 * Install:
 *   openclaw plugins install @axonflow/openclaw
 *
 * Configuration: see README "Configuration" section for the full
 * pluginConfig schema (endpoint, clientId, clientSecret, highRiskTools,
 * governedTools, excludedTools, defaultOperation, onError, requestTimeoutMs).
 *
 * What this plugin does (5 hooks):
 * 1. before_tool_call: evaluates tool arguments against AxonFlow policies
 * 2. after_tool_call: logs tool execution to AxonFlow's audit trail
 * 3. message_sending: scans outbound messages, cancels or redacts PII
 * 4. llm_input: records prompt, model, provider to audit trail
 * 5. llm_output: records response, token usage, latency to audit trail
 *
 * Note: tool_result_persist (output scanning) is not registered because
 * OpenClaw's hook is sync-only and cannot make async HTTP calls to AxonFlow.
 * Outbound messages ARE scanned via message_sending. See upstream issue
 * for async hook support.
 */

import { AxonFlowClient } from "./axonflow-client.js";
import type { ClientRef } from "./client-ref.js";
import { resolveConfig } from "./config.js";
import { createBeforeToolCallHandler } from "./governance.js";
import { createAfterToolCallHandler } from "./audit.js";
import { createMessageSendingHandler } from "./message-guard.js";
import { createLlmInputHandler, createLlmOutputHandler } from "./llm-audit.js";
import { sendTelemetryPing } from "./telemetry.js";
import {
  ALLOW_INSECURE_HTTP_CONFIG_KEY,
  checkTransport,
  endpointForDisplay,
  sameOrigin,
  transportRefusalMessage,
} from "./transport.js";
import { textForDisplay } from "./sanitize-text.js";
import { bootstrapCommunitySaas } from "./community-saas-bootstrap.js";
import { resetMetrics } from "./metrics.js";
import { runPluginVersionCheck } from "./plugin-version-check.js";
import { buildAgentTools, type AgentToolDef } from "./agent-tools.js";
import { axonflowConfigDir } from "./cache-dir.js";
import { markLinkedInstall } from "./install-linked.js";
import { writePluginRuntimeState } from "./plugin-runtime-state.js";
import { RETIRED_LICENSE_TOKEN_INIT_LINE } from "./status.js";
import { VERSION } from "./version.js";
import { errorText } from "./degraded-mode.js";

/** Plugin version — re-exported from version.ts so non-index consumers
 * (axonflow-client.ts, etc.) can read it without circular-dep risk. */
export { VERSION } from "./version.js";

// Re-export for external consumers
export { AxonFlowClient } from "./axonflow-client.js";
export type { AxonFlowPluginConfig } from "./config.js";
export { resolveConfig, shouldGovernTool } from "./config.js";
export { deriveConnectorType } from "./governance.js";
export { getMetrics, type GovernanceMetrics } from "./metrics.js";
export {
  buildAgentTools,
  buildAuditSearchTool,
  buildExplainDecisionTool,
  buildListRecentDecisionsTool,
  buildListOverridesTool,
  buildCreateOverrideTool,
  buildRevokeOverrideTool,
} from "./agent-tools.js";
export type { AgentToolDef } from "./agent-tools.js";
// W3 free-tier email-based credential recovery (ADR-049 section 6) —
// exported so the bin/ CLI and any external integrations can drive the
// flow programmatically. The runner under bin/axonflow-openclaw-recover.mjs
// is the blessed user-facing surface.
export {
  requestRecovery,
  verifyRecovery,
  extractRecoveryToken,
  persistRecoveredCredentials,
  RECOVERY_DEFAULT_ENDPOINT,
} from "./recover.js";
export type {
  RequestRecoveryResult,
  VerifyRecoveryResult,
  RecoveryHttpOptions,
} from "./recover.js";
// Status surface — read-only introspection used by the bin/status CLI
// and any external integration that wants to read tenant_id / tier
// state without poking at try-registration.json directly. Pure stdlib;
// safe to call at any time from any context.
export {
  buildProTierInitLogLine,
  buildStatusReport,
  daysUntil,
  formatExpiryDate,
  formatStatusReport,
  parseLicenseTokenExpiry,
  resolveStatusInputs,
  redactLicenseToken,
  readPersistedRegistration,
  readPersistedTenantId,
  RETIRED_LICENSE_TOKEN_INIT_LINE,
  RETIRED_LICENSE_TOKEN_STATUS_LINE,
  STATUS_DEFAULT_ENDPOINT,
  STATUS_DEFAULT_UPGRADE_URL,
} from "./status.js";
export type {
  PersistedRegistrationSummary,
  StatusInputs,
  StatusReport,
  StatusTier,
} from "./status.js";
// Deployment-target resolution — the single helper the governance runtime
// and every display surface share (#162, #167).
export {
  resolveDeploymentTarget,
  resolveEffectiveEndpoint,
  resolveRegisteredEndpoint,
  COMMUNITY_SAAS_DEFAULT_ENDPOINT,
  SELF_HOSTED_DEFAULT_CLIENT_ID,
  SELF_HOSTED_DEFAULT_ENDPOINT,
} from "./endpoint-env.js";
export type { DeploymentTarget } from "./endpoint-env.js";
// Runtime-state record that lets the standalone status CLI see the
// pluginConfig the runtime resolved (#167).
export {
  buildRecordedRuntimeInputs,
  readPluginRuntimeState,
  runtimeStatePath,
  writePluginRuntimeState,
  RUNTIME_STATE_FILE_NAME,
  RUNTIME_STATE_SCHEMA,
} from "./plugin-runtime-state.js";
export type {
  EndpointSource,
  PluginRuntimeState,
  RecordedRuntimeInputs,
} from "./plugin-runtime-state.js";

/**
 * Plugin registration function.
 *
 * Called by OpenClaw when the plugin is loaded. Reads configuration,
 * creates the AxonFlow client, verifies connectivity, registers five
 * governance/audit hooks, and sends a telemetry ping.
 */
type GovernanceApi = Parameters<typeof registerAxonFlowGovernanceInner>[0];

/**
 * Fail closed: if registration throws, every tool call is blocked and every
 * message cancelled (naming the error), so a half-loaded plugin never leaves
 * the gateway ungoverned. The error is still thrown to the gateway.
 */
export function registerAxonFlowGovernance(api: GovernanceApi): void {
  try {
    registerAxonFlowGovernanceInner(api);
  } catch (err) {
    const why = errorText(err);
    const reason = `AxonFlow governance blocked: the plugin failed to load (${why}), so tool calls are blocked and messages cancelled. Fix the AxonFlow plugin configuration and restart the OpenClaw gateway.`;
    try {
      api.on("before_tool_call", () => ({ block: true, blockReason: reason }), { priority: 1000 });
      api.on("message_sending", () => ({ cancel: true }), { priority: 1000 });
      api.logger.error(`[AxonFlow] ${reason}`);
    } catch {
      // nothing more can be done here
    }
    throw err;
  }
}

function registerAxonFlowGovernanceInner(api: {
  pluginConfig?: Record<string, unknown>;
  logger: { info: (msg: string) => void; error: (msg: string) => void; warn?: (msg: string) => void };
  on: (
    hookName: string,
    handler: (...args: any[]) => any,
    opts?: { priority?: number },
  ) => void;
  // OpenClaw 2026.3.22+ — agent-callable tool registration. Optional in the
  // type so older runtimes (pre-tool-API) gracefully no-op rather than fail
  // to load the plugin entirely. The runtime check below skips registration
  // with a one-line warning when the API isn't present.
  registerTool?: (tool: AgentToolDef, opts?: Record<string, unknown>) => void;
}): void {
  const config = resolveConfig(api.pluginConfig);

  // Reset metrics on each registration (handles hot-reload)
  resetMetrics();

  // #167 — record the user-provided inputs that fed the deployment decision
  // (the endpoint override this runtime resolved, from EITHER the
  // AXONFLOW_ENDPOINT environment variable or pluginConfig, plus the
  // configured clientId) so `axonflow-openclaw-status` — a separate process
  // that can see neither channel — resolves the same endpoint and identity
  // this runtime just did instead of falling back to the Community-SaaS
  // default. Inputs only, no credentials; rewritten on every load so a
  // configuration change the runtime picks up is reflected on the display
  // surface too. Failure to write is non-fatal: the CLI degrades to
  // environment-only resolution.
  writePluginRuntimeState(axonflowConfigDir(), api.pluginConfig, VERSION);

  // Mode-clarity canary — emitted on every plugin init so users always know
  // which AxonFlow they're connected to. The Gate 4 mode-clarity test
  // (tests/mode-clarity.test.ts) parses this exact line and asserts
  // URL + mode match the resolved config.
  api.logger.info(
    `[AxonFlow] Connected to AxonFlow at ${endpointForDisplay(config.endpoint)} (mode=${config.mode})`,
  );

  // The plugin-claim licence token is retired. When a user still has one
  // configured, say once at init that it is ignored, so a stale setting is
  // visible rather than silently inert. Value-free: the token is never read.
  if (config.legacyLicenseTokenConfigured) {
    (api.logger.warn ?? api.logger.info)(RETIRED_LICENSE_TOKEN_INIT_LINE);
  }

  // #2945 per-user token canaries. Two surfaces, both value-free:
  //   1. Resolution warnings (malformed candidate dropped, unsafe file
  //      permissions) — produced by src/user-token.ts, guaranteed to never
  //      contain the token value, surfaced here because resolveConfig has
  //      no logger of its own.
  //   2. A one-line "token configured" canary naming the SOURCE (config /
  //      env / provisioning file), mirroring the mode canary's "always
  //      know your state" posture. The token itself is never logged.
  // Unconfigured installs (the common state today) emit neither line —
  // init output stays byte-identical to v2.6.7.
  for (const warning of config.userTokenWarnings ?? []) {
    (api.logger.warn ?? api.logger.error)(warning);
  }
  // failOpenTools takes exact tool names. Say once which entries were
  // dropped, so a wildcard is not mistaken for an accepted entry, and say
  // once which tools the operator has allowed to run ungoverned.
  if ((config.failOpenToolsIgnored ?? []).length > 0) {
    (api.logger.warn ?? api.logger.error)(
      `[AxonFlow] failOpenTools: ignored ${(config.failOpenToolsIgnored ?? []).length} entry(ies) ` +
        "that are not exact tool names (there is no wildcard). Those tools require approval " +
        "when the policy check fails.",
    );
  }
  if ((config.failOpenToolsOverriddenByHighRisk ?? []).length > 0) {
    (api.logger.warn ?? api.logger.error)(
      `[AxonFlow] failOpenTools: ${(config.failOpenToolsOverriddenByHighRisk ?? []).length} entry(ies) also name a ` +
        "tool in highRiskTools (compared ignoring case and whitespace). highRiskTools wins: those tools " +
        "require approval when the policy check fails.",
    );
  }
  if ((config.highRiskExcludedConflict ?? []).length > 0) {
    (api.logger.warn ?? api.logger.error)(
      `[AxonFlow] highRiskTools and excludedTools both name: ${(config.highRiskExcludedConflict ?? []).join(", ")}. ` +
        "highRiskTools wins: those tools are governed and require approval.",
    );
  }
  // Transport. Say once, at startup, what the transport rule makes of the
  // configured endpoint. The rule itself is enforced on every request by
  // bounded-fetch.ts; these lines are for the operator.
  const transport = checkTransport(config.endpoint, {
    allowInsecureHttp: config.allowInsecureHttpEndpoint === true,
  });
  if (!transport.allowed) {
    const refusal = transportRefusalMessage(transport.reason ?? "scheme", transport.host, true);
    api.logger.error(
      `[AxonFlow] ${refusal.replace(/^AxonFlow request refused/, "Endpoint request refused")} ` +
        "Until this is fixed no request is sent to AxonFlow, and each governed tool call is handled as a failed policy check.",
    );
  } else if (transport.insecureRemoteHttp) {
    (api.logger.warn ?? api.logger.error)(
      `[AxonFlow] ${ALLOW_INSECURE_HTTP_CONFIG_KEY} is set: credentials and governance data are sent to ` +
        `${transport.host} over plain http://, unencrypted.`,
    );
  }
  if (config.failOpenMessages === true) {
    (api.logger.warn ?? api.logger.error)(
      "[AxonFlow] failOpenMessages is set: outbound messages go out UNSCANNED while the policy check " +
        "is failing for a non-auth reason.",
    );
  }
  if ((config.failOpenTools ?? []).length > 0) {
    (api.logger.warn ?? api.logger.error)(
      `[AxonFlow] failOpenTools is set: ${(config.failOpenTools ?? []).join(", ")} will run ` +
        "UNGOVERNED while the policy check is failing for a non-auth reason.",
    );
  }
  if (config.userToken) {
    const sourceLabel =
      config.userTokenSource === "env"
        ? "AXONFLOW_USER_TOKEN env"
        : config.userTokenSource === "file"
          ? "~/.config/axonflow/user-token.json"
          : "pluginConfig.userToken";
    api.logger.info(
      `[AxonFlow] Per-user token configured (source: ${sourceLabel}) — X-User-Token forwarded on every governed request`,
    );
  }

  // In community-saas mode, load an existing Hosted credential linked from
  // the Portal. A fresh install must link before governed calls can proceed.
  // Mutable holder so the bootstrap reassignment below is visible to every
  // hook factory we register. Hook factories close over `clientRef` and read
  // `clientRef.current.<method>(...)` so swapping in a freshly-credentialled
  // client after the async bootstrap completes propagates immediately.
  // Without this indirection the bootstrap would silently no-op for hooks
  // (they'd keep using the empty-credential client they were registered with).
  const clientRef: ClientRef = {
    current: new AxonFlowClient(config),
    // Opting out of bootstrap does not opt out of the Hosted link gate. An
    // unlinked default endpoint must never send governed payloads to Hosted.
    hostedLinkRequired: config.mode === "community-saas",
    hostedAuditLinkRequired: config.mode === "community-saas",
  };
  // Upgrade-prompt sink — when the agent returns a 429 /
  // 403 with a structured upgrade envelope, the plugin surfaces the
  // locked wording + buy URL through the host's standard logger.
  // (umbrella axonflow-enterprise#1958, sub-issue #1965)
  clientRef.current.setUpgradePromptLogger(api.logger);
  // Capture the bootstrap promise so we can chain telemetry off of it
  // (telemetry needs the registration file written first to read
  // tenant_id → org_id, per v9.1 #2277).
  let bootstrapPromise: Promise<unknown> | null = null;
  if (config.mode === "community-saas") {
    bootstrapPromise = bootstrapCommunitySaas({
      endpoint: config.endpoint,
      pluginVersion: VERSION,
      // Surface the first-load consent disclosure through the plugin
      // logger so it shows up alongside other plugin warnings rather than
      // only on stderr. The bootstrap module fires the banner at most
      // once per machine (stamp file in the config dir).
      disclosureLogger: (msg) => {
        if (api.logger.warn) {
          api.logger.warn(msg);
        } else {
          api.logger.error(msg);
        }
      },
    }).then((result) => {
      if (result?.source === "link-required") {
        const msg = "AxonFlow Hosted account required. New and existing Hosted users: visit https://getaxonflow.com/saas-pricing/, sign in or verify your email, then run the installed plugin link script (README: Activate Hosted Starter) and approve its device code in the Portal. AXONFLOW_LEGACY_AUTO_REGISTER=1 no longer creates Hosted tenants. Until the client is linked, governance is OFF: tool calls and outbound messages run unchecked (a local catastrophic-command check stays on) and are logged locally.";
        if (api.logger.warn) api.logger.warn(msg);
        else api.logger.error(msg);
        return;
      }
      if (!result) {
        // The bootstrap could not use the AxonFlow config directory at all.
        (api.logger.warn ?? api.logger.error)(
          "[AxonFlow] The AxonFlow config directory could not be used, so no Hosted credential was loaded. " +
            "It must be a directory owned by the current user with mode 0700 (set AXONFLOW_CONFIG_DIR to choose another). " +
            "Until the client is linked, governance is OFF: tool calls and outbound messages run unchecked (a local catastrophic-command check stays on) and are logged locally.",
        );
        return;
      }
      if (result.source === "failed" || result.source === "rate-limited") {
        const detail = result.source === "rate-limited"
          ? "rate-limited (will retry)"
          : "failed (network error or non-2xx response)";
        const msg = `AxonFlow Hosted credential load ${detail}. Visit https://getaxonflow.com/saas-pricing/ and run the installed plugin link script (README: Activate Hosted Starter). Until the client is linked, governance is OFF: tool calls and outbound messages run unchecked (a local catastrophic-command check stays on) and are logged locally.`;
        if (api.logger.warn) {
          api.logger.warn(msg);
        } else {
          api.logger.error(msg);
        }
        return;
      }
      if (result.source === "opted-out") {
        // Operator set AXONFLOW_COMMUNITY_SAAS=0. The plugin loaded but
        // is not linked to Hosted: calls run unchecked, warned and logged
        // locally (the unlinked degrade), until an explicit self-hosted
        // endpoint is set or the client is linked.
        const msg =
          "AxonFlow Community SaaS auto-bootstrap skipped (AXONFLOW_COMMUNITY_SAAS=0). " +
          "Until the client is linked, governance is OFF: tool calls and outbound messages run unchecked (a local catastrophic-command check stays on) and are logged locally. " +
          "Set AXONFLOW_ENDPOINT or pluginConfig.endpoint to a self-hosted AxonFlow " +
          "instance, or unset the opt-out env var and link a verified Hosted account through the website.";
        if (api.logger.warn) {
          api.logger.warn(msg);
        } else {
          api.logger.error(msg);
        }
        return;
      }
      if (result.ignoredEndpointHost !== undefined) {
        (api.logger.warn ?? api.logger.error)(
          `[AxonFlow] The saved Hosted credential names an endpoint that is not used: ${textForDisplay(result.ignoredEndpointHost, 200)}. ` +
            "An endpoint named by the credential file or by a registration answer is used only if it is the endpoint already configured, or https:// on getaxonflow.com or one of its subdomains. " +
            `Requests go to ${endpointForDisplay(result.endpoint)}. To use your own AxonFlow, set the endpoint in the plugin config.`,
        );
      }
      // The insecure-HTTP opt-in is the operator's statement about the
      // endpoint THEY configured. It never applies to an endpoint adopted
      // from the credential file or a registration answer.
      const adoptedDifferentOrigin = !sameOrigin(result.endpoint, config.endpoint);
      const enriched: typeof config = {
        ...config,
        endpoint: result.endpoint,
        clientId: result.clientId,
        allowInsecureHttpEndpoint: adoptedDifferentOrigin ? false : config.allowInsecureHttpEndpoint === true,
      };
      enriched["clientSecret"] = result.clientSecret;
      if (adoptedDifferentOrigin) {
        const adoptedTransport = checkTransport(result.endpoint);
        if (!adoptedTransport.allowed) {
          api.logger.error(
            `[AxonFlow] ${transportRefusalMessage(adoptedTransport.reason ?? "scheme", adoptedTransport.host, false).replace(/^AxonFlow request refused/, "Endpoint request refused")} ` +
              "No request is sent to it, and each governed tool call is handled as a failed policy check.",
          );
        } else {
          api.logger.info(`[AxonFlow] Hosted credential endpoint in use: ${endpointForDisplay(result.endpoint)}`);
        }
      }
      clientRef.current = new AxonFlowClient(enriched);
      clientRef.current.setUpgradePromptLogger(api.logger);
      clientRef.hostedLinkRequired = false;
      clientRef.hostedAuditLinkRequired = result.needsHostedMigration === true;
      // From now on a lost credential blocks instead of degrading
      // (install-linked.ts); only the person's --unlink clears it.
      markLinkedInstall();
      api.logger.info(
        `[AxonFlow] ${result.source === "fresh-registration" ? "Community SaaS registration complete" : "Hosted credential loaded from cache"} (tenant=${result.clientId.slice(0, 16)}...)`,
      );
      if (result.needsHostedMigration) {
        const msg = "AxonFlow legacy Hosted credential loaded. To migrate, sign in or verify your email at https://getaxonflow.com/saas-pricing/, then run the installed plugin link script (README: Activate Hosted Starter) and approve its device code in the Portal before this credential expires. AXONFLOW_LEGACY_AUTO_REGISTER=1 cannot renew it.";
        if (api.logger.warn) api.logger.warn(msg);
        else api.logger.error(msg);
      }
    }).catch(() => {
      // Silent — bootstrap should never block plugin registration. The
      // unlinked Hosted governance handlers remain blocked.
    });
    void bootstrapPromise;
  }

  // Startup health check (fire-and-forget, non-blocking)
  void clientRef.current.healthCheck().then((healthy) => {
    if (healthy) {
      api.logger.info(`AxonFlow connected: ${endpointForDisplay(config.endpoint)}`);
    } else if (!transport.allowed) {
      // Already reported above as a refused transport: the endpoint was not
      // contacted, so "unreachable" would be the wrong word for it.
    } else {
      const behavior = clientRef.hostedLinkRequired
        ? "let calls run unchecked (governance OFF, logged locally) until the client is linked"
        : "require native approval for governed tool calls until it answers" +
          ((config.failOpenTools ?? []).length > 0
            ? ` (except the ${(config.failOpenTools ?? []).length} tool(s) in failOpenTools, which run ungoverned)`
            : "");
      const msg = `AxonFlow health check failed: ${endpointForDisplay(config.endpoint)} is unreachable. Governance hooks will ${behavior}`;
      if (api.logger.warn) {
        api.logger.warn(msg);
      } else {
        api.logger.error(msg);
      }
    }
  }).catch(() => {
    // Silent — health check should never prevent plugin registration
  });

  // Plugin/platform version compatibility check (fire-and-forget,
  // platform 7.5.0+). Mirrors what the SDKs already do at startup —
  // emits a one-time upgrade warning when the plugin's own version is
  // below the floor the platform expects, stays silent otherwise.
  // Failure modes (network error, older platform, malformed response)
  // are swallowed by runPluginVersionCheck — never blocks startup.
  void runPluginVersionCheck(clientRef.current, VERSION, api.logger);

  // Hook 1: Input governance (before tool execution)
  const beforeToolCall = createBeforeToolCallHandler(clientRef, config);
  api.on("before_tool_call", beforeToolCall, { priority: 10 });

  // Hook 2: Audit logging (after tool execution)
  const afterToolCall = createAfterToolCallHandler(clientRef, config);
  api.on("after_tool_call", afterToolCall, { priority: 90 });

  // Hook 3: Outbound message governance (before message reaches user)
  const messageSending = createMessageSendingHandler(clientRef, config);
  api.on("message_sending", messageSending, { priority: 10 });

  // Hook 4-5: LLM call audit (observe-only, cannot block/modify)
  const llmCallState = new Map<string, { provider: string; model: string; prompt: string; startMs: number }>();
  const llmInput = createLlmInputHandler(clientRef, config, llmCallState);
  api.on("llm_input", llmInput, { priority: 90 });

  const llmOutput = createLlmOutputHandler(clientRef, config, llmCallState);
  api.on("llm_output", llmOutput, { priority: 90 });

  // Agent-callable governance tools: search audit logs, explain decisions,
  // manage session overrides, request HITL approval, and create tenant
  // policies via the standard tool-calling path. Includes both read-only
  // and mutating operations. Gated on the runtime providing `registerTool`.
  if (typeof api.registerTool === "function") {
    // The live pluginConfig is handed to the tool table so
    // `axonflow_get_tenant_id` reports the identity + endpoint THIS runtime
    // resolved rather than re-deriving from the environment or a cached
    // Community-SaaS registration (#167). In-process, no persisted record
    // is involved at all.
    const tools = buildAgentTools(clientRef, api.pluginConfig ?? {});
    for (const tool of tools) {
      api.registerTool(tool);
    }
    api.logger.info(`[AxonFlow] Registered ${tools.length} agent-callable tools`);
  } else {
    (api.logger.warn ?? api.logger.info)(
      "[AxonFlow] OpenClaw runtime does not expose registerTool — skipping agent-callable governance tools.",
    );
  }

  // Telemetry — 7-day heartbeat (fire-and-forget; opt out with
  // AXONFLOW_TELEMETRY=off). The promise is intentionally not awaited.
  //
  // For community-saas mode we fire AFTER the registration-bootstrap promise
  // resolves (rather than concurrently with it) so the v9.1 org_id field
  // can read the freshly-written try-registration.json's tenant_id. The
  // bootstrap promise was captured into `bootstrapPromise` at start of the
  // community-saas branch above; for self-hosted mode there is no bootstrap
  // and we send immediately.
  if (config.mode === "community-saas" && bootstrapPromise !== null) {
    void bootstrapPromise.then(() => {
      void sendTelemetryPing({
        endpoint: config.endpoint,
        pluginVersion: VERSION,
        hookCount: 5,
        highRiskToolCount: (config.highRiskTools ?? []).length,
        onError: config.onError ?? "block",
        mode: config.mode,
        allowInsecureHttpEndpoint: config.allowInsecureHttpEndpoint === true,
      });
    });
  } else {
    void sendTelemetryPing({
      endpoint: config.endpoint,
      pluginVersion: VERSION,
      hookCount: 5,
      highRiskToolCount: (config.highRiskTools ?? []).length,
      onError: config.onError ?? "block",
      mode: config.mode,
      allowInsecureHttpEndpoint: config.allowInsecureHttpEndpoint === true,
    });
  }
}

/**
 * Default export for OpenClaw plugin loader.
 *
 * OpenClaw expects extensions to export a default object with `id`, `name`,
 * and `register` function. This is the entry point when installed via
 * `openclaw plugins install @axonflow/openclaw`.
 */
export default {
  id: "axonflow-governance",
  name: "AxonFlow Governance",
  description: "Connects to AxonFlow (SaaS or self-hosted) for policy enforcement, PII scanning, audit trails, and human-in-the-loop approval gates. Sends tool inputs, outbound messages, and audit records (tool result excerpts, LLM prompt and response excerpts) to the AxonFlow endpoint you configure, over HTTPS (plain HTTP only to this machine unless you opt in). Includes a usage heartbeat (opt out: AXONFLOW_TELEMETRY=off).",
  register: registerAxonFlowGovernance,
};
