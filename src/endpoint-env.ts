/**
 * Single audited read site for the `AXONFLOW_ENDPOINT` setting, plus the
 * ONE shared endpoint-override resolution that both the governance runtime
 * (src/config.ts → AxonFlowClient) and the status surface (src/status.ts)
 * call.
 *
 * WHY a shared helper (#162): through v2.8.3 the endpoint was resolved
 * independently in two places — status.ts honoured the documented
 * `env > pluginConfig > default` precedence while the governance runtime
 * read `pluginConfig.endpoint` only. The two surfaces drifted: an operator
 * who set `AXONFLOW_ENDPOINT` for a self-hosted deployment saw `status`
 * confirm their endpoint while governed traffic (tool arguments, outbound
 * message bodies, audit content) kept flowing to the Community SaaS
 * default. Routing both surfaces through this single function makes that
 * divergence structurally impossible: what status displays IS what the
 * runtime uses.
 *
 * #167 widened that guarantee from the endpoint to the whole deployment
 * decision (endpoint + mode + tenant identity) via `resolveDeploymentTarget`,
 * after the drift reappeared through the other channel: the standalone status
 * CLI could not see `pluginConfig` at all, so a self-hoster who configured
 * `pluginConfig.endpoint` was told their traffic went to the Community SaaS.
 *
 * WHY the read is a zero-import leaf with one static named read: same
 * least-privilege-by-construction rule as src/user-token-env.ts — exactly
 * one key, one call site, no env-object capture, no dynamic indexing.
 * The endpoint is not a credential, but keeping every environment read
 * static and named keeps the configuration surface auditable at a glance.
 * The one import below is the pure hostname predicate from transport.ts; it
 * reads no environment and makes no request.
 */

import { isLoopbackHostname } from "./transport.js";

/** Raw read of the `AXONFLOW_ENDPOINT` environment variable. */
export function endpointFromEnv(): string | undefined {
  return process.env.AXONFLOW_ENDPOINT;
}

/**
 * Resolve the USER-PROVIDED endpoint with the documented precedence
 * (openclaw.plugin.json `envVars.AXONFLOW_ENDPOINT`):
 *
 *   1. `AXONFLOW_ENDPOINT` environment variable
 *   2. `pluginConfig.endpoint`
 *
 * Values are trimmed; empty / whitespace-only / non-string candidates are
 * treated as unset and resolution falls through to the next source.
 *
 * Returns `""` when the user provided neither, so each caller applies its
 * own default — and, in `resolveConfig`, the deployment-mode decision: a
 * non-empty return value counts as a user-provided endpoint, which selects
 * self-hosted mode (no Community-SaaS auto-registration).
 */
export function resolveEndpointOverride(pluginConfigEndpoint: unknown): string {
  return resolveEndpointOverrideWithSource(pluginConfigEndpoint).endpoint;
}

/** Which channel {@link resolveEndpointOverrideWithSource} took the value from. */
export type EndpointOverrideSource = "env" | "plugin-config" | "none";

/**
 * {@link resolveEndpointOverride} plus the channel it came from.
 *
 * The source is reported BY the resolver rather than re-derived by callers
 * comparing values: a caller that infers "the env must have won because the
 * result equals the env var" silently mislabels the moment the precedence
 * order changes, and the recorded label would then name the wrong channel to
 * the user.
 */
export function resolveEndpointOverrideWithSource(
  pluginConfigEndpoint: unknown,
): { endpoint: string; source: EndpointOverrideSource } {
  const envRaw = endpointFromEnv();
  const envEndpoint = typeof envRaw === "string" ? envRaw.trim() : "";
  if (envEndpoint !== "") {
    return { endpoint: envEndpoint, source: "env" };
  }
  const cfgEndpoint =
    typeof pluginConfigEndpoint === "string" ? pluginConfigEndpoint.trim() : "";
  return cfgEndpoint !== ""
    ? { endpoint: cfgEndpoint, source: "plugin-config" }
    : { endpoint: "", source: "none" };
}

/** Endpoint used when the user provided nothing at all (Community SaaS). */
export const COMMUNITY_SAAS_DEFAULT_ENDPOINT = "https://try.getaxonflow.com";

/**
 * Endpoint used when the user provided credentials but no endpoint —
 * the canonical local-agent URL. Matches the bash plugins' resolution rule.
 */
export const SELF_HOSTED_DEFAULT_ENDPOINT = "http://localhost:8080";

/** Tenant identity used in self-hosted mode when the user named none. */
export const SELF_HOSTED_DEFAULT_CLIENT_ID = "community";

/**
 * Everything the plugin decides about WHICH AxonFlow it talks to and
 * WHO it talks as, derived from the user's configuration alone.
 */
export interface DeploymentTarget {
  /** Endpoint every governed request targets. Never empty. */
  endpoint: string;
  /**
   * "self-hosted" when the user provided any of endpoint / clientId /
   * clientSecret (through either channel); "community-saas" otherwise.
   */
  mode: "community-saas" | "self-hosted";
  /**
   * Tenant identity the runtime authenticates as. `SELF_HOSTED_DEFAULT_CLIENT_ID`
   * when the user named an endpoint but no clientId. Empty in community-saas
   * mode, where the Community-SaaS bootstrap supplies the identity at runtime
   * and persists it in `try-registration.json`.
   */
  clientId: string;
  /**
   * Where {@link clientId} came from. Carried here rather than re-derived by
   * consumers so display surfaces can tell an operator who explicitly set
   * `clientId: "community"` apart from one who set no clientId at all — the
   * resolved value is identical, the advice is not.
   */
  clientIdSource: "plugin-config" | "self-hosted-default" | "community-saas-bootstrap";
}

/**
 * The COMPLETE deployment decision — endpoint, mode, and tenant identity —
 * shared by `resolveConfig` (governance runtime), `resolveStatusInputs`
 * (status CLI + `axonflow_get_tenant_id`), and nothing else:
 *
 *   1. `AXONFLOW_ENDPOINT` env var                     → self-hosted
 *   2. pluginConfig.endpoint                           → self-hosted
 *   3. pluginConfig has clientId/clientSecret          → self-hosted at
 *      SELF_HOSTED_DEFAULT_ENDPOINT (credentials imply a self-hosted
 *      deployment; the runtime targets the canonical local-agent URL, so
 *      every display surface must say the same)
 *   4. nothing provided → community-saas at COMMUNITY_SAAS_DEFAULT_ENDPOINT
 *
 * This is the single function permitted to make that decision. #167 was the
 * second drift incident in the same family: the status CLI is a standalone
 * bin with no pluginConfig context, so it resolved from the environment
 * alone and told self-hosted operators their traffic went to the Community
 * SaaS while the runtime governed correctly against their own stack. The
 * fix is to feed this one function the pluginConfig the CLI could not
 * otherwise see (src/plugin-runtime-state.ts) — never to add a second
 * resolution path.
 *
 * Never throws — the status surface must degrade gracefully on partial or
 * inconsistent config (resolveConfig applies its own validation separately).
 */
export function resolveDeploymentTarget(
  pluginConfig: Record<string, unknown> | undefined,
): DeploymentTarget {
  const cfg = pluginConfig ?? {};
  return deploymentTargetFor(
    resolveEndpointOverride(cfg["endpoint"]),
    typeof cfg["clientId"] === "string" ? (cfg["clientId"] as string).trim() : "",
    typeof cfg["clientSecret"] === "string" ? (cfg["clientSecret"] as string).trim() : "",
  );
}

/**
 * The defaults / mode / identity half of {@link resolveDeploymentTarget},
 * taking an ALREADY-RESOLVED endpoint override instead of consulting the
 * environment.
 *
 * Exists so a caller that must reason about a decision made in a DIFFERENT
 * environment — the status surface reconstructing what the last plugin load
 * resolved — gets the identical defaults without this process's
 * `AXONFLOW_ENDPOINT` leaking into the answer. Re-deriving those defaults at
 * the call site is what this module exists to prevent.
 */
export function deploymentTargetFor(
  endpointOverride: string,
  clientId: string,
  clientSecret: string = "",
): DeploymentTarget {
  const userEndpoint = endpointOverride;

  if (userEndpoint !== "" || clientId !== "" || clientSecret !== "") {
    return {
      endpoint: userEndpoint !== "" ? userEndpoint : SELF_HOSTED_DEFAULT_ENDPOINT,
      mode: "self-hosted",
      clientId: clientId !== "" ? clientId : SELF_HOSTED_DEFAULT_CLIENT_ID,
      clientIdSource: clientId !== "" ? "plugin-config" : "self-hosted-default",
    };
  }
  return {
    endpoint: COMMUNITY_SAAS_DEFAULT_ENDPOINT,
    mode: "community-saas",
    clientId: "",
    clientIdSource: "community-saas-bootstrap",
  };
}

/**
 * Endpoint half of {@link resolveDeploymentTarget}, kept as a named export
 * for callers that only need the URL. Delegates rather than re-deriving so
 * there is exactly one implementation of the precedence rules.
 */
export function resolveEffectiveEndpoint(
  pluginConfig: Record<string, unknown> | undefined,
): string {
  return resolveDeploymentTarget(pluginConfig).endpoint;
}

/**
 * Community-SaaS bootstrap endpoint substitution, shared by the bootstrap
 * itself (`src/community-saas-bootstrap.ts`) and the status surface
 * (`src/status.ts`).
 *
 * `POST /api/v1/register` may hand back the endpoint the tenant should use,
 * which the runtime then adopts in place of the resolved default. The status
 * surface has to apply the identical substitution or it reports the default
 * while governed traffic goes somewhere else — the #167 failure mode one
 * layer down. Empty / whitespace-only / non-string registered values are
 * treated as "the server named no endpoint" and the fallback stands.
 */
export function resolveRegisteredEndpoint(
  registeredEndpoint: unknown,
  fallback: string,
): string {
  return checkRegisteredEndpoint(registeredEndpoint, fallback).endpoint;
}

export interface RegisteredEndpointDecision {
  /** The endpoint to use: the named one when it is acceptable, else the fallback. */
  endpoint: string;
  /**
   * Set when a named endpoint was NOT used: its host (or a fixed phrase when
   * it was not a URL), for one log line. Never the path, query or credentials.
   */
  ignoredHost?: string;
}

function isAxonFlowHostedHostname(hostname: string): boolean {
  // A terminal DNS dot names the same host; URL.hostname keeps it.
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return host === "getaxonflow.com" || host.endsWith(".getaxonflow.com");
}

/**
 * An endpoint named by a registration or recovery answer, or by the
 * credential file, is where the saved credential will be sent. It is used
 * only when it is one of:
 *
 *   - the same origin as the endpoint that was already resolved;
 *   - `https://` on `getaxonflow.com` or one of its subdomains (the hostname
 *     is parsed and compared by exact suffix, never by substring);
 *   - a loopback URL, and only when the resolved endpoint is itself loopback
 *     (this package's own tests).
 *
 * A URL with a user name or password is never used. Anything else is
 * ignored: the resolved endpoint stands, and the caller logs the ignored
 * host once. The insecure-HTTP opt-in plays no part in this decision.
 */
export function checkRegisteredEndpoint(
  registeredEndpoint: unknown,
  fallback: string,
): RegisteredEndpointDecision {
  const registered =
    typeof registeredEndpoint === "string" ? registeredEndpoint.trim() : "";
  if (registered === "") return { endpoint: fallback };
  let named: URL;
  try {
    named = new URL(registered);
  } catch {
    return { endpoint: fallback, ignoredHost: "(not a URL)" };
  }
  const ignored: RegisteredEndpointDecision = { endpoint: fallback, ignoredHost: named.host || "(no host)" };
  if (named.username !== "" || named.password !== "") return ignored;
  if (named.protocol !== "https:" && named.protocol !== "http:") return ignored;
  let resolved: URL | null = null;
  try {
    resolved = new URL(fallback);
  } catch {
    resolved = null;
  }
  if (resolved !== null && named.origin === resolved.origin) return { endpoint: registered };
  if (named.protocol === "https:" && isAxonFlowHostedHostname(named.hostname)) {
    return { endpoint: registered };
  }
  if (
    resolved !== null &&
    isLoopbackHostname(named.hostname) &&
    isLoopbackHostname(resolved.hostname)
  ) {
    return { endpoint: registered };
  }
  return ignored;
}
