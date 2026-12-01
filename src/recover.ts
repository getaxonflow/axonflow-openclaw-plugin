/**
 * Free-tier email-based credential recovery (W3 — ADR-049 section 6).
 *
 * Surface for the case where a user has lost their Community-SaaS
 * registration credentials (typical: laptop reinstall, accidental
 * deletion of `try-registration.json`, switching machines without
 * exporting the file). Without this flow they would have to register
 * a fresh tenant and lose continuity with their audit history and
 * any policies they had configured.
 *
 * The flow is two-step, anti-enumeration:
 *
 *   1. requestRecovery(email) → POST /api/v1/recover {"email":"<addr>"}
 *      Always returns 202 with a generic message — the agent does not
 *      reveal whether the email is bound to a tenant. A real magic
 *      link is only sent if the email matches; an attacker probing
 *      addresses sees the same response either way.
 *
 *   2. The user receives an email containing a magic-link URL with
 *      `?token=<hex>`. The user copies the token (or the URL) into
 *      this CLI, which calls verifyRecovery(token) →
 *      POST /api/v1/recover/verify {"token":"<hex>"}
 *      The verify response carries a freshly-issued tenant_id /
 *      secret pair plus the original email and an expiry. The CLI
 *      then persists those credentials at the same path
 *      (`$AXONFLOW_CONFIG_DIR/try-registration.json`, mode 0o600)
 *      that the auto-bootstrap writes — so the user's plugin picks
 *      them up on the next reload with no further config change.
 *
 * Token consumption is one-shot server-side: replaying the same token
 * gets a 401 from the platform.
 *
 * This module is pure orchestration over fetch + a small fs persist
 * helper. The actual interactive prompts (read email, read token from
 * stdin) live in the `scripts/recover.mjs` runner so this module
 * stays unit-testable with mocked fetch.
 */

import * as fs from "fs";
import * as path from "path";
import { fetchBuffered, type BufferedResponse } from "./bounded-fetch.js";
import { axonflowConfigDir } from "./cache-dir.js";
import { checkRegisteredEndpoint } from "./endpoint-env.js";
import { textForDisplay } from "./sanitize-text.js";
import {
  ensureSecureDir,
  writeFileAtomicallyWithMode,
  type PersistedRegistration,
} from "./community-saas-context.js";

const REGISTRATION_FILE_NAME = "try-registration.json";

/** Default endpoint for the recovery flow — matches the Community SaaS default. */
export const RECOVERY_DEFAULT_ENDPOINT = "https://try.getaxonflow.com";

/** Outcome of a `POST /api/v1/recover` call. */
export interface RequestRecoveryResult {
  /** HTTP status returned by the platform. Expected: 202. */
  status: number;
  /** Generic message from the platform (anti-enumeration). */
  message: string;
}

/** Outcome of a `POST /api/v1/recover/verify` call. */
export interface VerifyRecoveryResult {
  /** Newly-issued tenant_id bound to the original email. */
  tenant_id: string;
  /** Newly-issued secret paired with tenant_id for Basic auth. */
  secret: string;
  /** ISO-8601 timestamp when the new credential expires. */
  expires_at: string;
  /**
   * AxonFlow agent endpoint the new credential is saved for: the one the
   * answer named when it may be adopted, otherwise the one that was queried.
   */
  endpoint: string;
  /** Host of an endpoint the answer named that was not adopted. */
  ignored_endpoint_host?: string;
  /** The email the original (now-recovered) tenant was bound to. */
  email: string;
  /** Optional human-readable note from the platform (e.g. expiry warning). */
  note?: string;
}

export interface RecoveryHttpOptions {
  /** Override the AxonFlow endpoint. Defaults to https://try.getaxonflow.com. */
  endpoint?: string;
  /** Custom fetch impl (test injection). Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout in ms. Defaults to 10000. */
  timeoutMs?: number;
}

/**
 * Strip a trailing slash without using a regex. Mirrors the same defense
 * the AxonFlowClient uses (avoids ReDoS on polynomial slash patterns).
 */
function stripTrailingSlashes(s: string): string {
  let out = s;
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<BufferedResponse> {
  // The deadline covers the response body too; see bounded-fetch.ts.
  return fetchBuffered(fetchImpl, url, init, { timeoutMs });
}

/**
 * Step 1: request a recovery email for the given address.
 *
 * The platform always returns 202 + a generic message regardless of
 * whether the email is bound to a tenant. Callers should NOT treat
 * 202 as proof the email exists — only that the request was accepted.
 *
 * Throws on transport failure or unexpected non-202. The caller
 * surfaces the error to the user.
 */
export async function requestRecovery(
  email: string,
  opts?: RecoveryHttpOptions,
): Promise<RequestRecoveryResult> {
  if (!email || !email.trim()) {
    throw new Error("email is required");
  }
  const endpoint = stripTrailingSlashes(opts?.endpoint ?? RECOVERY_DEFAULT_ENDPOINT);
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? 10_000;

  const url = `${endpoint}/api/v1/recover`;
  const response = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: email.trim() }),
    },
    timeoutMs,
    fetchImpl,
  );

  // Read body even on non-2xx so the caller can surface a useful diagnostic.
  let body: Record<string, unknown> = {};
  try {
    body = response.parsedJson() as Record<string, unknown>;
  } catch {
    // Empty / non-JSON body is fine for this endpoint.
  }
  const message = textForDisplay(body["message"], 300)
    || "Recovery request accepted. If this email is registered, a magic link is on its way.";

  if (response.status !== 202) {
    // The status is the whole report: nothing from the answer is repeated.
    throw new Error(
      `Unexpected response from /api/v1/recover: HTTP ${response.status}. Expected 202.`,
    );
  }

  return { status: response.status, message };
}

const ALLOWED_RECOVERY_HOSTS = new Set([
  "try.getaxonflow.com",
  "getaxonflow.com",
  "localhost",
  "127.0.0.1",
  "[::1]",
]);

/**
 * Extract the magic-link token from either:
 *   - the bare token hex string ("abc123def…")
 *   - the full magic-link URL ("https://try.getaxonflow.com/api/v1/recover/verify?token=abc123…")
 *
 * URL-form inputs are restricted to known AxonFlow hosts. Returns the raw
 * token string or throws when nothing token-shaped can be extracted.
 */
export function extractRecoveryToken(input: string): string {
  if (!input || !input.trim()) {
    throw new Error("token (or magic-link URL) is required");
  }
  const trimmed = input.trim();

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error(`Could not parse magic link as a URL: ${trimmed.slice(0, 80)}…`);
    }
    if (!ALLOWED_RECOVERY_HOSTS.has(url.hostname.toLowerCase())) {
      throw new Error(
        `Magic link host "${url.hostname}" is not a recognized AxonFlow endpoint. ` +
        `Expected one of: ${[...ALLOWED_RECOVERY_HOSTS].join(", ")}`,
      );
    }
    const t = url.searchParams.get("token");
    if (!t) {
      throw new Error("Magic link has no `token` query parameter");
    }
    return t;
  }

  return trimmed;
}

/**
 * Step 2: verify the magic-link token and receive new credentials.
 *
 * Throws on transport failure, non-2xx, or a malformed response body.
 * Successful verify is one-shot: the same token cannot be replayed.
 */
export async function verifyRecovery(
  token: string,
  opts?: RecoveryHttpOptions,
): Promise<VerifyRecoveryResult> {
  if (!token || !token.trim()) {
    throw new Error("token is required");
  }
  const endpoint = stripTrailingSlashes(opts?.endpoint ?? RECOVERY_DEFAULT_ENDPOINT);
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? 10_000;

  const url = `${endpoint}/api/v1/recover/verify`;
  const response = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: token.trim() }),
    },
    timeoutMs,
    fetchImpl,
  );

  let body: Record<string, unknown> = {};
  try {
    body = response.parsedJson() as Record<string, unknown>;
  } catch {
    // Fall through to the !ok branch.
  }

  if (!response.ok) {
    // The server's reason, cleaned and limited to 200 characters.
    const errMsg = textForDisplay(body["error"], 200) || `HTTP ${response.status}`;
    // 401 here is the consumed-once / expired / invalid-token path. We surface
    // a friendlier hint so the user knows whether to request a new link.
    if (response.status === 401) {
      throw new Error(
        `Recovery token rejected (HTTP 401): ${errMsg}. ` +
        `Token may already have been used or expired. Request a new link with /recover.`,
      );
    }
    throw new Error(`Recovery verify failed: ${errMsg}`);
  }

  // Validate the response shape so a partial body doesn't get persisted.
  // Treat secret_prefix and note as optional — the platform may omit them
  // for older deployments.
  const tenantId = body["tenant_id"];
  const secret = body["secret"];
  const expiresAt = body["expires_at"];
  const responseEndpoint = body["endpoint"];
  const email = body["email"];
  if (
    typeof tenantId !== "string" || tenantId.length === 0 ||
    typeof secret !== "string" || secret.length === 0 ||
    typeof expiresAt !== "string" || expiresAt.length === 0 ||
    typeof responseEndpoint !== "string" || responseEndpoint.length === 0 ||
    typeof email !== "string" || email.length === 0
  ) {
    // Name the missing fields; never repeat the body, which may hold the
    // credential this call was issuing.
    const missing = [
      ["tenant_id", tenantId],
      ["secret", secret],
      ["expires_at", expiresAt],
      ["endpoint", responseEndpoint],
      ["email", email],
    ]
      .filter(([, value]) => typeof value !== "string" || value.length === 0)
      .map(([name]) => name as string);
    throw new Error(
      `Recovery verify returned a malformed body: missing or empty required field(s): ${missing.join(", ")}.`,
    );
  }

  const adopted = checkRegisteredEndpoint(responseEndpoint, endpoint);
  const result: Record<string, unknown> = {
    tenant_id: tenantId,
    expires_at: expiresAt,
    // The endpoint the answer names is where the credential will be sent
    // from now on. It is used only if checkRegisteredEndpoint accepts it;
    // otherwise the endpoint that was queried stands.
    endpoint: adopted.endpoint,
    email,
  };
  if (adopted.ignoredHost !== undefined) result["ignored_endpoint_host"] = adopted.ignoredHost;
  result["secret"] = secret;
  // `secret_prefix` in the answer is the first characters of the secret. It
  // is not copied onto the result, so no caller can print or store it.
  if (typeof body["note"] === "string") {
    result["note"] = body["note"];
  }
  return result as unknown as VerifyRecoveryResult;
}

/**
 * Persist the recovered credentials to the same on-disk file the
 * Community-SaaS auto-bootstrap writes (`try-registration.json` under
 * `$AXONFLOW_CONFIG_DIR`), with the same 0o700 dir / 0o600 file modes.
 *
 * This is the step that makes recovery actually *recover* — on the next
 * plugin load, `bootstrapCommunitySaas` will read this file via
 * `readRegistrationIfFreshAndSafe`, find a fresh credential, and skip
 * re-registration entirely. The user goes from "lost credentials" to
 * "plugin works again" without any other config change.
 *
 * Returns the absolute path written so the CLI can show the user where
 * the file landed. Throws on any persist failure — the caller is
 * expected to surface the error and tell the user to fix it (e.g.
 * config dir not writable).
 */
export function persistRecoveredCredentials(
  result: VerifyRecoveryResult,
  configDirOverride?: string,
): string {
  const configDir = configDirOverride ?? axonflowConfigDir();
  if (!configDir) {
    throw new Error(
      "Could not resolve AXONFLOW_CONFIG_DIR. Set the env var explicitly to a writable path.",
    );
  }
  if (!ensureSecureDir(configDir)) {
    throw new Error(
      `Could not create or secure config dir at ${configDir} (need mode 0o700).`,
    );
  }

  // Match the exact shape `bootstrapCommunitySaas` reads back, so the
  // recovered file is indistinguishable from a fresh registration.
  const persisted: Record<string, unknown> = {
    tenant_id: result.tenant_id,
    expires_at: result.expires_at,
    endpoint: result.endpoint,
  };
  persisted["secret"] = result.secret;
  // Sanity-cast back to PersistedRegistration so anyone reading this file
  // type-checks against the same shape the bootstrap module uses.
  const payload: PersistedRegistration = persisted as unknown as PersistedRegistration;

  const file = path.join(configDir, REGISTRATION_FILE_NAME);
  writeFileAtomicallyWithMode(file, JSON.stringify(payload), 0o600);
  // Defensive re-chmod — writeFileAtomicallyWithMode already does this on
  // POSIX, but if it silently failed the file would be world-readable.
  if (process.platform !== "win32") {
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  }
  return file;
}
