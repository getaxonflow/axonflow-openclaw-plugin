/**
 * Configuration for the AxonFlow governance plugin.
 *
 * All configuration is read from the OpenClaw plugin config system
 * (openclaw.plugin.json or runtime config).
 */

import { resolveDeploymentTarget } from "./endpoint-env.js";
import { resolveUserToken } from "./user-token.js";

export interface AxonFlowPluginConfig {
  /**
   * AxonFlow agent gateway endpoint (e.g., "http://localhost:8080").
   *
   * Resolution order (#162, shared with the status surface via
   * src/endpoint-env.ts so the two can never diverge):
   *   1. the `AXONFLOW_ENDPOINT` environment variable
   *   2. pluginConfig.endpoint
   *   3. mode-dependent default (see `resolveConfig`)
   * Empty / whitespace-only values are treated as unset. An env-provided
   * endpoint counts as user-provided for the deployment-mode decision:
   * setting `AXONFLOW_ENDPOINT` selects self-hosted mode, so governed
   * traffic goes to that endpoint and the Community-SaaS auto-registration
   * never runs.
   */
  endpoint: string;

  /** Tenant identity for data isolation. Defaults to "community" for community mode. */
  clientId: string;

  /** License key for evaluation/enterprise features. Empty for community mode. */
  clientSecret: string;

  /**
   * Per-user authorization token forwarded on every governed request via
   * X-User-Token (axonflow-enterprise#2945, epic #2919).
   *
   * The platform's fleet plane authenticates the TENANT with the shared
   * Basic credential; this token yields a VALIDATED, non-forgeable
   * {identity, role} for the developer behind the session, minted by an org
   * admin via the platform mint API (enterprise#2930). With it, role-scoped
   * reads (RBAC-3, enterprise#2922) return the developer's own rows instead
   * of the token-less least-privilege default (zero rows post-#2936), and
   * audit attribution keys on the token's validated email rather than the
   * forgeable `userEmail` label.
   *
   * Resolution order (see src/user-token.ts):
   *   1. pluginConfig.userToken
   *   2. AXONFLOW_USER_TOKEN env var
   *   3. ~/.config/axonflow/user-token.json (0600, cross-plugin
   *      provisioning file shared with axonflow-claude-plugin)
   *
   * A malformed candidate is dropped (never sent — the platform fails
   * closed on a presented-but-invalid token) and resolution falls through
   * to the next source. Unset ⇒ the header is omitted entirely and every
   * request is byte-identical to v2.6.7.
   *
   * The value is a credential: never logged, never echoed, and redacted
   * from every diagnostic this plugin emits.
   */
  userToken?: string;

  /**
   * ADR-065 capability handshake audience (axonflow-enterprise#3763).
   *
   * SET AS `AXONFLOW_PEP_AUDIENCE`. Both names matter: the environment
   * variable is what an operator sets and this field is what a reader of the
   * code finds.
   *
   * UNSET IS THE DEFAULT AND SENDS NO HEADER, leaving the plugin behaving byte
   * for byte as it did before. Opt-in because on an Enterprise platform the
   * transition it gates on the REQUEST path is ALLOW -> DENY: that path cannot
   * yet substitute a masked statement (issue #192), so it declares nothing and
   * the platform refuses rather than allowing the call on the strength of a
   * substitution that path cannot perform. On a Community platform nothing is
   * denied either way; the declaration is recorded and counted so the
   * capability gap is visible to an operator.
   *
   * Same variable name and semantics as every other AxonFlow client's knob.
   */
  pepAudience?: string;

  /**
   * Which source `userToken` resolved from ("pluginConfig" | "env" |
   * "file") — surfaced in the init canary so fleet operators can tell the
   * provisioning channels apart. Set by `resolveConfig`; undefined when no
   * token is configured. Never contains the token value.
   */
  userTokenSource?: "pluginConfig" | "env" | "file";

  /**
   * Diagnostics produced during userToken resolution (malformed candidates
   * dropped, unsafe file permissions). Set by `resolveConfig`; guaranteed
   * to never contain the token value — safe to log verbatim. index.ts
   * surfaces these through the host logger at plugin init.
   */
  userTokenWarnings?: string[];

  /**
   * True when the retired plugin-claim licence token is still configured
   * (`AXONFLOW_LICENSE_TOKEN` or `pluginConfig.licenseToken`). The value
   * itself is never read into the config or sent; index.ts logs once that
   * it is ignored.
   */
  legacyLicenseTokenConfigured?: boolean;

  /**
   * Per-user identity forwarded on every request via X-User-Email.
   *
   * Required (and only required) when you want user-scoped AxonFlow
   * features to work through this plugin:
   *   - `createOverride` / `revokeOverride` / `listOverrides`
   *     (endpoint requires an authenticated user identity per ADR-044)
   *   - `explainDecision` historical_hit_count scoping
   *   - per-user override enforcement on block paths
   *
   * If unset, block responses still include decision_id + risk_level
   * + policy_matches, but the override lifecycle methods will reject
   * with HTTP 401 and explain's hit-count will aggregate across users.
   *
   * A reasonable default for CLI/local-agent setups is `os.userInfo().username`
   * + the agent hostname; a reasonable default for multi-tenant SaaS
   * deployments is the end-user's authenticated email.
   */
  userEmail?: string;

  /**
   * Tools that require human approval even when AxonFlow allows them.
   * Uses OpenClaw's native approval flow (Telegram/Discord/approve command).
   */
  highRiskTools?: string[];

  /**
   * Tools that may run WITHOUT a policy decision while the policy check is
   * failing for a non-auth reason (endpoint unreachable, timeout, 5xx,
   * malformed answer). Default: empty.
   *
   * Without an entry here, a governed tool whose policy check fails requires
   * native OpenClaw approval instead of running (see
   * `POLICY_CHECK_FAILURE_DEFAULT`). Naming a tool here is the operator's
   * decision that it may run ungoverned during an outage; the first such
   * call prints the one-time ungoverned warning.
   *
   * Exact tool names only. There is no wildcard: `"*"` is ignored.
   * `highRiskTools` wins, compared ignoring case and surrounding whitespace:
   * a tool in both lists still requires approval.
   */
  failOpenTools?: string[];

  /**
   * `failOpenTools` entries that were dropped while resolving the config
   * (non-strings, blanks, `"*"`). Set by `resolveConfig`; index.ts logs
   * them once so a dropped wildcard is not mistaken for an accepted one.
   */
  failOpenToolsIgnored?: string[];

  /**
   * `failOpenTools` entries dropped because they name a tool that is also in
   * `highRiskTools`, compared ignoring case and surrounding whitespace.
   * `highRiskTools` wins. Set by `resolveConfig`; index.ts logs them once.
   */
  failOpenToolsOverriddenByHighRisk?: string[];

  /**
   * Let an outbound message go out UNSCANNED when its policy check fails for
   * a non-auth reason (unreachable, timeout, 5xx, redirect, malformed
   * answer). Default false: the message is cancelled. `onError` does not
   * decide this case; it decides auth and configuration errors only.
   */
  failOpenMessages?: boolean;
  /**
   * True only when the operator set `failOpenMessages: false` explicitly. Under
   * a Hosted degrade (not linked, no active plan, over a request limit) an
   * outbound message is then cancelled instead of sent unscanned: an explicit
   * restrictive setting beats the convenience default.
   */
  failOpenMessagesExplicitlyFalse?: boolean;

  /**
   * Allow plain http:// to an AxonFlow endpoint that is not this machine.
   * Default false: the plugin sends requests over https://, or over http://
   * to localhost, 127.0.0.0/8 and [::1] only, and refuses any other http://
   * endpoint before a request is built (see transport.ts). Set this to true
   * only for a host on a private network you control that cannot serve TLS:
   * credentials and governance data then travel unencrypted.
   */
  allowInsecureHttpEndpoint?: boolean;

  /**
   * Tools to govern. If empty, ALL tools are governed.
   * Use this to selectively enable governance on specific tools.
   */
  governedTools?: string[];

  /**
   * Tools to exclude from governance. Takes precedence over governedTools.
   * A tool also in highRiskTools is governed anyway: highRiskTools wins.
   */
  excludedTools?: string[];

  /**
   * Tools named in both highRiskTools and excludedTools. The restrictive
   * side wins (they are governed and require approval); set by
   * `resolveConfig` so index.ts can say so once at startup.
   */
  highRiskExcludedConflict?: string[];

  /**
   * Operation type sent to mcp_check_input.
   * Defaults to "execute". Set to "query" for read-only tool setups.
   */
  defaultOperation?: string;

  /**
   * Behavior on AUTH / CONFIGURATION errors from AxonFlow (in practice HTTP
   * 401: on the check paths a 403 with a JSON body is a policy block and any
   * other 403 is a failed check),
   * and on any failed check in the `message_sending` hook.
   * - "block" (default): deny the tool call, cancel the message
   * - "allow": let it proceed ungoverned (tools in `highRiskTools` still
   *   require approval)
   *
   * It does NOT decide what happens to a tool call when the policy check
   * fails for a non-auth reason (unreachable, timeout, 5xx, malformed
   * answer). That is `POLICY_CHECK_FAILURE_DEFAULT` and `failOpenTools`.
   */
  onError?: "block" | "allow";

  /**
   * Timeout for AxonFlow HTTP calls in milliseconds.
   * Applies to policy checks, output scans, audit writes, and health checks.
   * Defaults to 8000ms; a larger value is capped at
   * `MAX_REQUEST_TIMEOUT_MS` (30000ms). OpenClaw sets no time limit on a
   * before_tool_call hook, so without the cap a hung endpoint could hold a
   * tool call forever. A timed-out check is a failed check: the call needs
   * approval, never runs unchecked.
   */
  requestTimeoutMs?: number;

  /**
   * Resolved deployment mode (set by `resolveConfig`):
   *   - "community-saas": user provided no explicit endpoint/clientId/clientSecret;
   *     plugin requires a website-linked Hosted credential on first run.
   *   - "self-hosted": user provided at least one of endpoint/clientId/clientSecret;
   *     plugin uses those values verbatim (no Community-SaaS bootstrap).
   *
   * Surfaced on the config so callers can emit the mode-clarity canary
   * "[AxonFlow] Connected to AxonFlow at <URL> (mode=<X>)" and so the
   * Gate 4 mode-clarity test can assert it.
   */
  mode: "community-saas" | "self-hosted";
}

/**
 * What a governed tool call does when its policy check fails for a non-auth
 * reason and the tool is in neither `highRiskTools` nor `failOpenTools`.
 *
 * - "approval": the call requires native OpenClaw approval. No tool runs on
 *   the strength of a check that did not happen.
 * - "allow": the call runs ungoverned, with the one-time warning. This was
 *   the behavior through 2.11.x.
 *
 * This constant is the single place the default lives.
 */
/** The default timeout for AxonFlow HTTP calls, in milliseconds. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 8000;
/** The longest timeout for AxonFlow HTTP calls, in milliseconds. */
export const MAX_REQUEST_TIMEOUT_MS = 30_000;

/** A configured timeout as used: the default unless a positive finite number, then at most the cap. */
export function clampRequestTimeoutMs(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return DEFAULT_REQUEST_TIMEOUT_MS;
  return Math.min(v, MAX_REQUEST_TIMEOUT_MS);
}

export const POLICY_CHECK_FAILURE_DEFAULT: "approval" | "allow" = "approval";

/** Tool names from a raw config list: strings only, trimmed, blanks dropped, de-duplicated. */
function normalizeToolList(raw: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(raw)) return out;
  for (const entry of raw) {
    const name = typeof entry === "string" ? entry.trim() : "";
    if (name !== "" && !out.includes(name)) out.push(name);
  }
  return out;
}

/** Split raw `failOpenTools` into accepted exact names and dropped entries. */
function resolveFailOpenTools(raw: unknown): { accepted: string[]; ignored: string[] } {
  const accepted: string[] = [];
  const ignored: string[] = [];
  if (!Array.isArray(raw)) return { accepted, ignored };
  for (const entry of raw) {
    const name = typeof entry === "string" ? entry.trim() : "";
    if (name === "" || name.includes("*")) {
      ignored.push(typeof entry === "string" ? entry : String(entry));
    } else if (!accepted.includes(name)) {
      accepted.push(name);
    }
  }
  return { accepted, ignored };
}

/**
 * Validate plugin config and return defaults.
 *
 * Resolution order (ADR-048):
 *   1. If the user provided ANY of endpoint, clientId, clientSecret → mode is
 *      "self-hosted". Defaults are filled in: endpoint defaults to localhost,
 *      clientId defaults to "community", clientSecret stays empty (community
 *      mode). The user's explicit values are honoured untouched.
 *   2. If the user provided NONE → mode is "community-saas". Endpoint
 *      defaults to https://try.getaxonflow.com. clientId/clientSecret stay
 *      EMPTY here — the caller (registerAxonFlowGovernance) is expected to
 *      load a website-linked credential via community-saas-bootstrap.ts and
 *      override clientId/clientSecret on the resulting client.
 *
 * "User provided an endpoint" covers BOTH channels (#162): the
 * `AXONFLOW_ENDPOINT` environment variable (which wins) and
 * pluginConfig.endpoint — resolved by the shared `resolveEndpointOverride`
 * helper that the status surface also calls. An operator who configures
 * the endpoint only via the environment therefore gets self-hosted mode:
 * governed traffic targets their endpoint and no Community-SaaS
 * auto-registration runs.
 */
export function resolveConfig(
  raw: Record<string, unknown> | undefined,
): AxonFlowPluginConfig {
  const safe = raw ?? {};

  const rawClientId = typeof safe["clientId"] === "string" ? (safe["clientId"] as string).trim() : "";
  const rawClientSecret = typeof safe["clientSecret"] === "string" ? (safe["clientSecret"] as string).trim() : "";

  // Reject clientSecret without clientId regardless of mode — licensed
  // setups must specify the tenant identity.
  if (!rawClientId && rawClientSecret) {
    throw new Error(
      "AxonFlow plugin: 'clientId' is required when 'clientSecret' is set. " +
      "Set clientId to your tenant identity (e.g., your deployment's AXONFLOW_CLIENT_ID)."
    );
  }

  // Endpoint, mode AND tenant identity all come from the SAME shared
  // decision the status surfaces use (env > pluginConfig > credentials-
  // implied local default > Community-SaaS default), so display and runtime
  // cannot disagree (#162, widened to identity + mode in #167).
  const target = resolveDeploymentTarget(safe);
  const { endpoint, mode } = target;
  // In community-saas mode the bootstrap fills the credentials in. We
  // deliberately leave them empty here so a misconfigured caller that skips
  // the bootstrap step gets a clear 401 from the agent rather than a
  // half-credentialled request.
  const clientId = target.clientId;
  const clientSecret = mode === "self-hosted" ? rawClientSecret : "";

  // The plugin-claim licence token is retired. `AXONFLOW_LICENSE_TOKEN` and
  // `pluginConfig.licenseToken` are deliberately NOT read: the paid Hosted
  // plan is resolved from the linked account, and no request carries a
  // licence token. `licenseToken` stays in the manifest's configSchema only
  // so an existing config that still names it passes OpenClaw's strict
  // schema validation; legacyLicenseTokenConfigured lets index.ts say once
  // that the value is ignored.
  const legacyLicenseTokenConfigured =
    (typeof process.env["AXONFLOW_LICENSE_TOKEN"] === "string"
      && (process.env["AXONFLOW_LICENSE_TOKEN"] as string).trim() !== "")
    || (typeof safe["licenseToken"] === "string"
      && (safe["licenseToken"] as string).trim() !== "");

  // Per-user token resolution (#2945) — pluginConfig > env > 0600 file,
  // with malformed-candidate fall-through. See src/user-token.ts for the
  // full contract. Warnings are attached to the config so index.ts can
  // surface them through the host logger (this module has no logger).
  const userTokenResolution = resolveUserToken(safe["userToken"]);

  // ADR-065 capability handshake audience. env > pluginConfig > unset, the same
  // precedence every other credential-shaped value on this surface uses.
  // Unset presents no header and changes nothing.
  const envAudience = typeof process.env["AXONFLOW_PEP_AUDIENCE"] === "string"
    ? (process.env["AXONFLOW_PEP_AUDIENCE"] as string).trim()
    : "";
  const cfgAudience = typeof safe["pepAudience"] === "string"
    ? (safe["pepAudience"] as string).trim()
    : "";
  const pepAudience = envAudience || cfgAudience || undefined;

  // Both lists are normalised the same way (strings only, trimmed). The
  // protective list then wins ignoring case: a name that is in highRiskTools
  // under any capitalisation is removed from failOpenTools and reported.
  const highRiskTools = normalizeToolList(safe["highRiskTools"]);
  const highRiskFolded = new Set(highRiskTools.map((name) => name.toLowerCase()));
  const failOpenRaw = resolveFailOpenTools(safe["failOpenTools"]);
  const failOpen = {
    accepted: failOpenRaw.accepted.filter((name) => !highRiskFolded.has(name.toLowerCase())),
    ignored: failOpenRaw.ignored,
    overridden: failOpenRaw.accepted.filter((name) => highRiskFolded.has(name.toLowerCase())),
  };

  return {
    endpoint,
    clientId,
    clientSecret,
    mode,
    pepAudience,
    ...(legacyLicenseTokenConfigured ? { legacyLicenseTokenConfigured: true } : {}),
    userToken: userTokenResolution.token,
    userTokenSource: userTokenResolution.source,
    userTokenWarnings: userTokenResolution.warnings.length > 0
      ? userTokenResolution.warnings
      : undefined,
    userEmail:
      typeof safe["userEmail"] === "string" && (safe["userEmail"] as string).trim()
        ? (safe["userEmail"] as string).trim()
        : undefined,
    highRiskTools,
    failOpenTools: failOpen.accepted,
    ...(failOpen.ignored.length > 0 ? { failOpenToolsIgnored: failOpen.ignored } : {}),
    ...(failOpen.overridden.length > 0 ? { failOpenToolsOverriddenByHighRisk: failOpen.overridden } : {}),
    failOpenMessages: safe["failOpenMessages"] === true,
    failOpenMessagesExplicitlyFalse: safe["failOpenMessages"] === false,
    allowInsecureHttpEndpoint: safe["allowInsecureHttpEndpoint"] === true,
    governedTools: Array.isArray(safe["governedTools"])
      ? (safe["governedTools"] as string[])
      : [],
    ...(() => {
      const excluded = Array.isArray(safe["excludedTools"]) ? (safe["excludedTools"] as unknown[]) : [];
      const both = highRiskTools.filter((name) => excluded.includes(name));
      return both.length > 0 ? { highRiskExcludedConflict: both } : {};
    })(),
    excludedTools: Array.isArray(safe["excludedTools"])
      ? (safe["excludedTools"] as string[])
      : [],
    defaultOperation:
      typeof safe["defaultOperation"] === "string"
        ? (safe["defaultOperation"] as string)
        : "execute",
    onError:
      safe["onError"] === "allow" ? "allow" : "block",
    requestTimeoutMs: clampRequestTimeoutMs(safe["requestTimeoutMs"]),
  };
}

/** Check if a tool should be governed based on config. */
export function shouldGovernTool(
  toolName: string,
  config: AxonFlowPluginConfig,
): boolean {
  // A tool the operator listed in highRiskTools is always governed: an
  // explicit restrictive setting beats excludedTools and a governedTools list
  // that leaves it out.
  if (config.highRiskTools?.includes(toolName)) {
    return true;
  }
  // Excluded tools take precedence
  if (config.excludedTools && config.excludedTools.includes(toolName)) {
    return false;
  }
  // If governedTools is specified, only those are governed
  if (config.governedTools && config.governedTools.length > 0) {
    return config.governedTools.includes(toolName);
  }
  // Default: govern all tools
  return true;
}
