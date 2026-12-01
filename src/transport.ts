/**
 * The transport rule. One function, used by every request the plugin sends.
 *
 * - `https://` is always allowed.
 * - `http://` is allowed only to this machine: `localhost`, `127.0.0.0/8`
 *   and `[::1]`.
 * - Any other `http://` URL is refused before a request is built, unless the
 *   caller passes the explicit opt-in (`allowInsecureHttpEndpoint: true` in
 *   the plugin config).
 * - A URL that carries a user name or password is always refused.
 * - Any other scheme, and any string that is not a URL, is refused.
 *
 * `fetchBuffered` calls this first, so a refused URL never reaches `fetch`:
 * no connection is opened, and no header or body is sent.
 */

/** The plugin config key that allows plain HTTP to a host that is not this machine. */
export const ALLOW_INSECURE_HTTP_CONFIG_KEY = "allowInsecureHttpEndpoint";

export type TransportRefusalReason =
  | "not-a-url"
  | "scheme"
  | "userinfo"
  | "insecure-http";

export class AxonFlowInsecureTransportError extends Error {
  readonly reason: TransportRefusalReason;
  /** Host of the refused URL; empty when the string was not a URL. Never the path, query or credentials. */
  readonly host: string;
  constructor(reason: TransportRefusalReason, host: string, optInAvailable = false) {
    super(transportRefusalMessage(reason, host, optInAvailable));
    this.name = "AxonFlowInsecureTransportError";
    this.reason = reason;
    this.host = host;
  }
}

/**
 * The refusal text. `optInAvailable` is true only for a request to the
 * endpoint set in the plugin config, the one place the opt-in exists; the
 * commands and the heartbeat are never told to set a key they cannot use.
 */
export function transportRefusalMessage(
  reason: TransportRefusalReason,
  host: string,
  optInAvailable: boolean,
): string {
  switch (reason) {
    case "not-a-url":
      return "AxonFlow request refused: the configured endpoint is not a valid URL. Set it to an https:// URL.";
    case "scheme":
      return `AxonFlow request refused: the endpoint for ${host || "this request"} must use https:// (or http:// to this machine).`;
    case "userinfo":
      return `AxonFlow request refused: the endpoint URL for ${host} contains a user name or password. Remove them from the URL and set clientId and clientSecret in the plugin config instead.`;
    case "insecure-http":
      return (
        `AxonFlow request refused: ${host} is reached over plain http://, which would send credentials and governance data unencrypted. ` +
        `Change the endpoint to https://. Plain http:// is accepted only for localhost, 127.0.0.0/8 and [::1]` +
        (optInAvailable
          ? `. If this host is on a private network you control and cannot serve TLS, set ${ALLOW_INSECURE_HTTP_CONFIG_KEY}: true in the plugin config.`
          : "; this request has no setting that allows plain http:// to another host.")
      );
  }
}

const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * True only for names that always mean this machine. `hostname` is the
 * `hostname` of a parsed `URL`: lower-cased, with numeric IPv4 forms already
 * rewritten to four dotted decimals and an IPv6 literal kept in brackets.
 * A name that merely starts with `localhost.` or `127.` is an ordinary DNS
 * name and is not loopback.
 */
export function isLoopbackHostname(hostname: string): boolean {
  if (hostname === "localhost") return true;
  if (hostname === "[::1]") return true;
  const m = IPV4_LOOPBACK.exec(hostname);
  if (!m) return false;
  return m.slice(1).every((octet) => Number(octet) <= 255);
}

export interface TransportDecision {
  allowed: boolean;
  reason?: TransportRefusalReason;
  /** Host of the URL (with port), or "" when the string was not a URL. */
  host: string;
  /** True when the URL is plain http:// to a host that is not this machine. */
  insecureRemoteHttp: boolean;
}

/** Decide whether a request to `url` may be sent. Never throws. */
export function checkTransport(
  url: string,
  opts?: { allowInsecureHttp?: boolean },
): TransportDecision {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { allowed: false, reason: "not-a-url", host: "", insecureRemoteHttp: false };
  }
  const host = parsed.host;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { allowed: false, reason: "scheme", host, insecureRemoteHttp: false };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { allowed: false, reason: "userinfo", host, insecureRemoteHttp: false };
  }
  if (parsed.protocol === "https:") {
    return { allowed: true, host, insecureRemoteHttp: false };
  }
  if (isLoopbackHostname(parsed.hostname)) {
    return { allowed: true, host, insecureRemoteHttp: false };
  }
  if (opts?.allowInsecureHttp === true) {
    return { allowed: true, host, insecureRemoteHttp: true };
  }
  return { allowed: false, reason: "insecure-http", host, insecureRemoteHttp: true };
}

/**
 * Throw `AxonFlowInsecureTransportError` unless a request to `url` may be
 * sent. Called by `fetchBuffered` before anything else.
 */
export function assertTransportAllowed(
  url: string,
  opts?: { allowInsecureHttp?: boolean },
): void {
  const decision = checkTransport(url, opts);
  if (!decision.allowed) {
    // A caller that passes the option at all (true or false) is the client
    // for the configured endpoint, where the opt-in exists.
    throw new AxonFlowInsecureTransportError(
      decision.reason ?? "scheme",
      decision.host,
      typeof opts?.allowInsecureHttp === "boolean",
    );
  }
}

/** True when both strings parse as URLs with the same scheme, host and port. */
export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** Longest URL the plugin will show to a person or hand to the model. */
const MAX_DISPLAY_URL_LENGTH = 2048;

/**
 * A URL received from a server, made safe to show: it must parse, use
 * `https:`, carry no user name or password, and fit the length limit.
 * Returns the normalised URL, or null when it must not be shown. The URL
 * parser percent-encodes control characters and spaces, so the result is one
 * token with no terminal control sequence in it.
 */
export function safeHttpsUrlForDisplay(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_DISPLAY_URL_LENGTH) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  return parsed.href.length <= MAX_DISPLAY_URL_LENGTH ? parsed.href : null;
}

/**
 * The configured endpoint, for a log line: scheme, host and port only. A user
 * name, password, path, query or fragment in the configured value is never
 * printed.
 */
export function endpointForDisplay(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "(endpoint is not a valid URL)";
  }
}
