/**
 * Community-SaaS first-run bootstrap (TypeScript).
 *
 * Loads a client credential linked from a verified Hosted Portal account.
 * Fresh Hosted installs ask the user to pair from the website. The former
 * anonymous Hosted registrar is never called, even with the legacy flag.
 * Explicit self-hosted Community registration remains available to callers
 * that supply both a self-hosted endpoint and registrar URL.
 *
 * Design rules:
 *   - Stamp-on-delivery: registration file is written ONLY after the
 *     POST returns 201 with a valid response body. A network failure
 *     leaves the previous (or absent) state untouched.
 *   - Atomic writes: temp + rename so a crash mid-write never produces
 *     a half-readable file.
 *   - In-flight gate: a per-process Promise-based lock so concurrent
 *     plugin loads don't both race to register.
 *   - File permissions: 0700 directory, 0600 file. The file holds the
 *     plain-text credential; world-readable would be a security bug.
 *   - 429 (registration rate-limit) → write a short backoff stamp and
 *     return null. Next call after backoff expires retries.
 *   - Cross-platform cache dir resolution (Linux/macOS/Windows).
 *   - Refuses to load a registration file with non-0600 permissions
 *     (defends against silent credential leak via accidental chmod).
 *   - Operator opt-out via AXONFLOW_COMMUNITY_SAAS=0 short-circuits the
 *     bootstrap entirely; callers see source="opted-out".
 *
 * Environment + filesystem operations live in community-saas-context.ts.
 * This module is the orchestration + network-only side of the bootstrap:
 * it imports plain values from the context module and only issues HTTP
 * requests + invokes the plugin logger.
 */

import * as path from "path";
import { fetchBuffered, type BufferedResponse } from "./bounded-fetch.js";
import { axonflowCacheDir, axonflowConfigDir } from "./cache-dir.js";
import {
  buildRegistrationLabel,
  disclosureStampPath,
  ensureSecureDir,
  hasShownDisclosure,
  isCommunitySaasOptedOut,
  isWithinBackoff,
  markDisclosureShown,
  readRegistrationIfFreshAndSafe,
  resolveHarnessInputs,
  unlinkIfExists,
  writeFileAtomicallyWithMode,
  type PersistedRegistration,
} from "./community-saas-context.js";
import { checkRegisteredEndpoint } from "./endpoint-env.js";

const REGISTER_URL_DEFAULT = "https://try.getaxonflow.com/api/v1/register";
const ENDPOINT_DEFAULT = "https://try.getaxonflow.com";
const REGISTRATION_FILE_NAME = "try-registration.json";
const BACKOFF_FILE_NAME = "openclaw-plugin-register-backoff";
const BACKOFF_SECONDS = 3600;
// Refresh registrations whose expires_at is within 30 days so we never let
// a tenant lapse silently while users are actively using the plugin.
const REFRESH_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export interface BootstrapResult {
  /** Resolved AxonFlow agent endpoint to use for subsequent requests. */
  endpoint: string;
  /** Tenant identity for the AxonFlow client (`cs_<uuid>` for Community SaaS). */
  clientId: string;
  /** Plain-text credential paired with clientId for Basic auth. */
  clientSecret: string;
  /** Legacy Hosted credential should be moved to website/device linking. */
  needsHostedMigration?: boolean;
  /**
   * Host of an endpoint that the credential file or the registration answer
   * named and that was NOT adopted (see `checkRegisteredEndpoint`). The
   * caller logs it once.
   */
  ignoredEndpointHost?: string;
  /**
   * Source for telemetry / logging:
   *   "fresh-registration"  — first-time POST to /api/v1/register succeeded.
   *   "cached-registration" — existing on-disk credential is fresh enough.
   *   "link-required"       — no saved credential; website pairing required.
   *   "rate-limited"        — 429 from the registrar; backoff active.
   *   "failed"              — network or response error; no credential.
   *   "opted-out"           — operator set AXONFLOW_COMMUNITY_SAAS=0.
   */
  source:
    | "fresh-registration"
    | "cached-registration"
    | "link-required"
    | "rate-limited"
    | "failed"
    | "opted-out";
}

function buildBootstrapResult(
  endpoint: string,
  clientId: string,
  cred: string,
  source: BootstrapResult["source"],
): BootstrapResult {
  const partial: Record<string, unknown> = { endpoint, clientId, source };
  partial["clientSecret"] = cred;
  return partial as unknown as BootstrapResult;
}

/**
 * Optional injection hook for the disclosure banner. The plugin entry
 * point passes its OpenClaw `PluginLogger.warn` here so the banner shows
 * up in plugin/gateway logs in the same style as other plugin warnings.
 * When omitted, falls back to `process.stderr.write` so test harnesses
 * and ad-hoc invocations still surface the disclosure.
 */
export type DisclosureLogger = (message: string) => void;

/**
 * Per-process in-flight gate. When two plugin loads happen concurrently
 * (rare but possible in test harnesses or hot-reload scenarios), the second
 * waits on the first's promise rather than firing a duplicate registration.
 */
let inFlight: Promise<BootstrapResult | null> | null = null;

export interface BootstrapOptions {
  registerUrl?: string;
  endpoint?: string;
  pluginVersion?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /**
   * Caller-provided logger for the first-load Community-SaaS disclosure.
   * Plugin entry passes `api.logger.warn`; tests pass a capture function.
   */
  disclosureLogger?: DisclosureLogger;
}

/**
 * Bootstrap a Community-SaaS registration. Returns null if bootstrap was
 * skipped (registration file unreadable due to permissions, network error,
 * 429 rate-limited, etc); the caller is responsible for surfacing a clear
 * "governance degraded" notice in that case.
 *
 * Safe to call concurrently — the second concurrent call awaits the first
 * rather than racing.
 */
export async function bootstrapCommunitySaas(
  opts?: BootstrapOptions,
): Promise<BootstrapResult | null> {
  if (inFlight) {
    return inFlight;
  }
  inFlight = bootstrapCommunitySaasInner(opts).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function bootstrapCommunitySaasInner(
  opts?: BootstrapOptions,
): Promise<BootstrapResult | null> {
  // 0. Operator opt-out short-circuits everything. No env-var disclosure
  //    lookup, no fs touches, no network — return immediately.
  if (isCommunitySaasOptedOut()) {
    return buildBootstrapResult(opts?.endpoint ?? ENDPOINT_DEFAULT, "", "", "opted-out");
  }

  // 1. Test-harness URL overrides — only honoured when AXONFLOW_HARNESS=1
  //    and exclusively used by tests/heartbeat-real-stack/. Production
  //    callers leave AXONFLOW_HARNESS unset and the URLs stay pinned to
  //    try.getaxonflow.com.
  const harness = resolveHarnessInputs();
  const registerUrl = opts?.registerUrl ?? (harness.harnessRegisterUrl || REGISTER_URL_DEFAULT);
  const endpoint = harness.harnessOn && harness.harnessAgentEndpoint
    ? harness.harnessAgentEndpoint
    : (opts?.endpoint ?? ENDPOINT_DEFAULT);
  const fetchFn = opts?.fetchImpl ?? fetch;
  const now = opts?.now ?? (() => new Date());

  const configDir = axonflowConfigDir();
  if (!configDir) {
    return null;
  }
  const registrationFile = path.join(configDir, REGISTRATION_FILE_NAME);

  const cacheDir = axonflowCacheDir();
  const backoffFile = cacheDir
    ? path.join(cacheDir, BACKOFF_FILE_NAME)
    : "";

  if (!ensureSecureDir(configDir)) {
    return null;
  }

  // Fast path: existing registration is fresh enough.
  const cached = readRegistrationIfFreshAndSafe(registrationFile, now, 0);
  const explicitSelfHostedRegistration = isExplicitSelfHostedRegistration(
    endpoint,
    registerUrl,
    Boolean(opts?.endpoint && opts.registerUrl) ||
      Boolean(harness.harnessOn && harness.harnessAgentEndpoint && harness.harnessRegisterUrl),
  );
  const shouldRefresh = explicitSelfHostedRegistration && cached?.link_method !== "portal-device";
  if (cached && (!shouldRefresh || Date.parse(cached.expires_at) - now().getTime() >= REFRESH_WINDOW_MS)) {
    const adopted = checkRegisteredEndpoint(cached.endpoint, endpoint);
    const result = buildBootstrapResult(
      adopted.endpoint,
      cached.tenant_id,
      cached.secret,
      "cached-registration",
    );
    if (adopted.ignoredHost !== undefined) result.ignoredEndpointHost = adopted.ignoredHost;
    result.needsHostedMigration = !explicitSelfHostedRegistration && cached.link_method !== "portal-device";
    return result;
  }

  // New and expired Hosted accounts must use website/device linking. The
  // legacy environment flag cannot authorize an anonymous Hosted POST.
  if (!explicitSelfHostedRegistration) {
    return buildBootstrapResult(endpoint, "", "", "link-required");
  }

  // Backoff path: 429 told us to slow down. Honour it.
  if (backoffFile && isWithinBackoff(backoffFile, now)) {
    return buildBootstrapResult(endpoint, "", "", "rate-limited");
  }

  // First-load disclosure: announce the auto-registration once per machine
  // before issuing the network call. The stamp is written after the
  // banner emits so we don't re-warn on subsequent loads, but never before
  // the banner emits so a crash mid-disclosure stays loud.
  emitFirstLoadDisclosureIfNeeded({
    configDir,
    endpoint,
    registerUrl,
    logger: opts?.disclosureLogger,
  });

  // Issue the registration.
  const label = buildRegistrationLabel(opts?.pluginVersion);
  let response: BufferedResponse;
  try {
    // One 10-second deadline for the request and its body; see bounded-fetch.ts.
    response = await fetchBuffered(
      fetchFn,
      registerUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label }),
      },
      { timeoutMs: 10_000 },
    );
  } catch {
    return buildBootstrapResult(endpoint, "", "", "failed");
  }

  if (response.status === 429) {
    if (backoffFile && cacheDir && ensureSecureDir(cacheDir)) {
      try {
        const backoffUntil = Math.floor(now().getTime() / 1000) + BACKOFF_SECONDS;
        writeFileAtomicallyWithMode(backoffFile, String(backoffUntil), 0o600);
      } catch {
        // Best effort; if we can't write the backoff stamp, the next call retries.
      }
    }
    return buildBootstrapResult(endpoint, "", "", "rate-limited");
  }

  if (response.status !== 201) {
    return buildBootstrapResult(endpoint, "", "", "failed");
  }

  let parsed: PersistedRegistration;
  let namedByAnswer: unknown;
  try {
    const body = response.parsedJson() as Partial<PersistedRegistration>;
    if (
      typeof body.tenant_id !== "string" || body.tenant_id.length === 0 ||
      typeof body.secret !== "string" || body.secret.length === 0 ||
      typeof body.expires_at !== "string"
    ) {
      return buildBootstrapResult(endpoint, "", "", "failed");
    }
    const next: Record<string, unknown> = {
      tenant_id: body.tenant_id,
      expires_at: body.expires_at,
      // Persist only an endpoint that may be adopted; see checkRegisteredEndpoint.
      endpoint: checkRegisteredEndpoint(body.endpoint, endpoint).endpoint,
    };
    namedByAnswer = body.endpoint;
    next["secret"] = body.secret;
    parsed = next as unknown as PersistedRegistration;
  } catch {
    return buildBootstrapResult(endpoint, "", "", "failed");
  }

  // Stamp-on-delivery: only write after a fully-validated response.
  try {
    writeFileAtomicallyWithMode(registrationFile, JSON.stringify(parsed), 0o600);
    if (backoffFile) {
      unlinkIfExists(backoffFile);
    }
  } catch {
    // We received valid credentials but couldn't persist them. Return them
    // anyway so the current process can still authenticate; on next run we
    // re-register (cheap; rate-limited, but bounded).
  }

  const fresh = buildBootstrapResult(parsed.endpoint ?? endpoint, parsed.tenant_id, parsed.secret, "fresh-registration");
  const ignoredHost = checkRegisteredEndpoint(namedByAnswer, endpoint).ignoredHost;
  if (ignoredHost !== undefined) fresh.ignoredEndpointHost = ignoredHost;
  return fresh;
}

function isExplicitSelfHostedRegistration(endpoint: string, registerUrl: string, explicit: boolean): boolean {
  if (!explicit) return false;
  try {
    const selfHosted = (value: string): boolean => {
      // A terminal DNS dot names the same Hosted origin; URL.hostname keeps it.
      const host = new URL(value).hostname.toLowerCase().replace(/\.+$/, "");
      return host !== "getaxonflow.com" && !host.endsWith(".getaxonflow.com");
    };
    return selfHosted(endpoint) && selfHosted(registerUrl);
  } catch {
    return false;
  }
}

interface DisclosureEmitInputs {
  configDir: string;
  endpoint: string;
  registerUrl: string;
  logger: DisclosureLogger | undefined;
}

function emitFirstLoadDisclosureIfNeeded(inputs: DisclosureEmitInputs): void {
  const stampFile = disclosureStampPath(inputs.configDir);
  if (hasShownDisclosure(stampFile)) {
    return;
  }
  const banner = buildDisclosureBanner(inputs.endpoint, inputs.registerUrl);
  const delivered = emitDisclosureBanner(banner, inputs.logger);
  if (delivered) {
    markDisclosureShown(stampFile);
  }
  // If neither logger nor stderr accepted the banner, leave the stamp
  // unwritten so the next load tries again. Better to re-warn once we have
  // a working output than to silently swallow the disclosure.
}

function buildDisclosureBanner(endpoint: string, registerUrl: string): string {
  const url = new URL(registerUrl);
  const host = url.host;
  return [
    "AxonFlow Governance — explicit self-hosted Community registration",
    "",
    `  This explicit self-hosted setup will register with ${host}.`,
    "  The Hosted service never uses this anonymous registrar.",
    "",
    "  What is sent to the configured instance:",
    "    - tool name + arguments before each governed tool call",
    "    - outbound message bodies before delivery",
    "    - for the audit trail: tool results (first 500 characters) and, for",
    "      each LLM call, the first 500 characters of the prompt and the",
    "      first 200 characters of the response",
    "  What is NOT sent: LLM provider keys, or any data outside the",
    "  OpenClaw runtime.",
    "  To opt out of this bootstrap: set AXONFLOW_COMMUNITY_SAAS=0 or",
    "  remove the explicit self-hosted registrar configuration.",
    "",
    "  This message shows once per machine; remove the disclosure stamp",
    `  to re-display: rm "$AXONFLOW_CONFIG_DIR"/openclaw-plugin-community-saas-disclosure-shown`,
    `  Default endpoint: ${endpoint}`,
    "  Docs: https://docs.getaxonflow.com/docs/integration/openclaw/",
  ].join("\n");
}

function emitDisclosureBanner(banner: string, logger: DisclosureLogger | undefined): boolean {
  if (logger) {
    try {
      logger(banner);
      return true;
    } catch {
      // Fall through to stderr.
    }
  }
  try {
    process.stderr.write(banner + "\n");
    return true;
  } catch {
    return false;
  }
}

/**
 * Test-only: clear the in-flight gate so test cases can exercise concurrent
 * bootstrap calls without sharing state across tests.
 */
export function _resetBootstrapInFlightForTests(): void {
  inFlight = null;
}
