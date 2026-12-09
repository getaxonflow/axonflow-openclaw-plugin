/**
 * Upgrade-prompt envelope handling.
 *
 * The agent emits a structured upgrade-prompt envelope on every
 * customer-facing limit hit (429 daily-quota, 403 graduated / paid-plan-only).
 * Locked shape per
 * `axonflow-enterprise/platform/agent/community_saas_ratelimit_response.go`:
 *
 *   {
 *     error: string,
 *     limit_type: "daily_quota" | "active_policies" | "hitl_approvals_window" | "feature_pro_only",
 *     tier: string,          // the caller's tier, e.g. "Free"
 *     limit: number,
 *     remaining: number,
 *     window?: "daily_utc" | "rolling_7d",
 *     resets_at?: string,    // RFC3339
 *     upgrade: {
 *       tier: string,        // "HostedStarter"; servers before 11.6.0 say "Pro".
 *                            // Display only: the plugin never branches on it.
 *       wording: string,     // ≤200 chars, server-authored wording
 *       compare_url: string, // https://getaxonflow.com/pricing/
 *       buy_url: string,     // where the server says to buy Hosted Starter
 *     }
 *   }
 *
 * The tier-gated MCP tools (axonflow_create_tenant_policy etc.) deliver
 * the same envelope wrapped inside a JSON-RPC `result.content[0].text`
 * blob with `isError: true`. The dual-shape parser in this module accepts
 * both bare and wrapped shapes.
 *
 * Surfacing rules:
 *   - The wording is logged via the host plugin logger at most once per
 *     UTC day (stamp file at `${cacheDir}/upgrade-prompt-last-shown`).
 *   - A throttle deadline file is stamped at `${cacheDir}/throttle-until`
 *     for non-governed service tools. Governed input/output calls must
 *     still obtain a fresh decision or block on a recognized limit.
 *
 * Before the envelope existed, a Free-tier limit hit returned a bare body
 * and the user had no way to learn what raised the limit. This module logs
 * the plugin's OWN neutral limit line and never the server's wording (older
 * servers sold a retired plan in it). Only an envelope whose upgrade.tier
 * is "HostedStarter" also gets an upgrade line, which always names the
 * public pricing page; the envelope's buy_url and compare_url are never read.
 */
import * as fs from "fs";
import * as path from "path";

import { axonflowCacheDir } from "./cache-dir.js";

/** Locked V1 limit-type identifiers (mirror of LimitType* constants in
 * platform/agent/community_saas_ratelimit_response.go AND the V1.1
 * limitTypeDecisionListSize in platform/orchestrator/decisions_list_handler.go).
 * Adding a value here is required for `handleEnvelope` to recognize that
 * limit_type — unrecognized types short-circuit the throttle gate and the
 * upgrade wording is silently dropped. */
export const V1_LIMIT_TYPES = [
  "daily_quota",
  "active_policies",
  "hitl_approvals_window",
  "feature_pro_only",
  "decision_list_size",
  // The Free per-minute limit on the MCP route, answered as a wrapped HTTP
  // 429 with Retry-After (axonflow-enterprise#4261). Without it the
  // envelope fell through and reached the agent as a successful tool result.
  "per_minute",
] as const;

export type V1LimitType = typeof V1_LIMIT_TYPES[number];

/** The only link the upgrade line ever names: the Hosted plans page. */
export const DEFAULT_UPGRADE_COMPARE_URL = "https://getaxonflow.com/saas-pricing/";

/** The plugin's own limit line where a limit blocks (a self-hosted endpoint);
 * the server's upgrade wording is never logged. */
export const LIMIT_REACHED_LINE =
  "[AxonFlow] Free-tier limit reached on AxonFlow; governed tool calls pause until it resets.";

/** On Hosted, a request limit with no usable plan name: tool calls need approval. */
export const HOSTED_LIMIT_DEGRADED_LINE =
  "[AxonFlow] A Hosted limit was reached on AxonFlow. AxonFlow is not governing calls until the limit resets; tool calls need your approval and are logged locally.";

/** On Hosted, a feature or count limit with no usable plan name: nothing degrades. */
export const HOSTED_LIMIT_REACHED_LINE = "[AxonFlow] A Hosted plan limit was reached on AxonFlow.";

export interface V1UpgradeBlock {
  tier: string;
  wording: string;
  compare_url: string;
  buy_url: string;
}

export interface V1RateLimitEnvelope {
  error: string;
  limit_type: V1LimitType;
  tier: string;
  limit: number;
  remaining: number;
  window?: string;
  resets_at?: string;
  upgrade: V1UpgradeBlock;
  /** Hosted plan fields (newer servers; every one optional). */
  plan?: string;
  plan_display_name?: string;
  limit_reached_at?: string;
  period_resets_at?: string;
  upgrade_url?: string;
}

/** The Hosted pricing page, named when a server's upgrade_url is absent or
 * fails the allow-list below. */
export const SAAS_PRICING_URL = "https://getaxonflow.com/saas-pricing/";

const RFC3339_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})$/;
const UPGRADE_URL_RE = /^https:\/\/([a-z0-9][a-z0-9-]*\.)*getaxonflow\.com(\/[A-Za-z0-9._~/?=&%-]*)?$/;

/** A server-supplied plan name, safe to print: letters, digits and single
 * spaces only, at most 40 characters. Null when nothing is left. */
export function safePlanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[^A-Za-z0-9 ]/g, "").replace(/ +/g, " ").trim().slice(0, 40).trim();
  return cleaned.length > 0 ? cleaned : null;
}

/** A server-supplied RFC 3339 time, or null when it is not one. The length
 * is checked before the pattern, and every field must be in range. */
export function safeTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const m = RFC3339_RE.exec(value);
  if (m === null) return null;
  const [y, mo, d, h, mi, se] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || se > 59) return null;
  // Days in this month, February 29 only in a leap year.
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1] ?? 0;
  if (d > daysInMonth) return null;
  const tz = m[8] ?? "Z";
  if (tz !== "Z" && (Number(tz.slice(1, 3)) > 23 || Number(tz.slice(4, 6)) > 59)) return null;
  return value;
}

/** A server-supplied upgrade link when it is an https getaxonflow.com URL;
 * otherwise the public Hosted pricing page. */
export function safeUpgradeUrl(value: unknown): string {
  return typeof value === "string" && value.length <= 200 && UPGRADE_URL_RE.test(value)
    ? value
    : SAAS_PRICING_URL;
}

/** The plugin's own name for a limit type. */
export function limitFactText(limitType: unknown): string {
  switch (limitType) {
    case "daily_quota": return "daily governed-event limit";
    case "monthly_governed_events": return "monthly governed-event allowance";
    case "per_minute": return "per-minute request limit";
    case "active_policies": return "active custom policy limit";
    case "hitl_approvals_window": return "approval limit for the last 7 days";
    case "feature_pro_only": return "this feature is not in the plan";
    case "decision_list_size": return "recent-decision list limit";
    default: {
      const t = typeof limitType === "string" ? limitType.replace(/[^a-z_]/g, "").slice(0, 40) : "";
      return t ? `usage limit ${t}` : "usage limit";
    }
  }
}

/** A limit on request volume: on Hosted a tool call needs approval (warned
 * and logged locally) instead of being blocked. Feature and object-count limits
 * are not request limits. */
export function isRequestVolumeLimit(limitType: unknown): boolean {
  return limitType === "per_minute" || limitType === "rate_limited" ||
    limitType === "daily_quota" || limitType === "monthly_governed_events";
}

/** The validated plan facts of a limit answer. Every field is safe to print. */
export interface PlanLimit {
  plan: string;
  limitType: string;
  /** "daily governed-event limit, limit 1000" */
  fact: string;
  /** When the limit resets: the billing period's end for the daily and
   * monthly governed-event limits, the limit's own resets_at otherwise. */
  reset: string | null;
  upgradeUrl: string;
}

/** The plan facts of a limit answer, or null when it carries no usable
 * plan_display_name (an older server): callers keep their old wording. */
export function planLimitInfo(body: unknown, limitType?: unknown): PlanLimit | null {
  if (body == null || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const plan = safePlanName(b["plan_display_name"]);
  if (plan === null) return null;
  const rawType = limitType ?? b["limit_type"];
  const type = typeof rawType === "string" ? rawType.replace(/[^a-z_]/g, "").slice(0, 40) : "";
  const periodLimit = type === "daily_quota" || type === "monthly_governed_events";
  const limit = typeof b["limit"] === "number" && Number.isSafeInteger(b["limit"]) && b["limit"] >= 0
    ? `, limit ${b["limit"]}`
    : "";
  return {
    plan,
    limitType: type,
    fact: `${limitFactText(type)}${limit}`,
    reset: safeTimestamp(periodLimit ? b["period_resets_at"] : b["resets_at"]),
    upgradeUrl: safeUpgradeUrl(b["upgrade_url"]),
  };
}

/**
 * The plan-named sentence where a limit BLOCKS (a self-hosted endpoint):
 * "Your Hosted Team plan reached its limit (...). Governed tool calls pause
 * until <time> or an upgrade: <url>". Null without a usable plan name.
 */
export function planLimitLine(body: unknown, limitType?: unknown): string | null {
  const info = planLimitInfo(body, limitType);
  if (info === null) return null;
  return `Your ${info.plan} plan reached its limit (${info.fact}). Governed tool calls pause until ${info.reset ?? "the limit resets"} or an upgrade: ${info.upgradeUrl}`;
}

/**
 * The plan-named sentence on Hosted. Over a request limit a tool call needs
 * approval: "Your Hosted Team plan reached its limit (...). AxonFlow is not
 * governing calls until <time> or an upgrade: <url>. Tool calls need your
 * approval and are logged locally." A feature or object-count limit names the plan and the
 * upgrade link only, and never says governance stopped.
 */
export function hostedPlanLimitLine(info: PlanLimit, resetText?: string): string {
  const head = `Your ${info.plan} plan reached its limit (${info.fact}).`;
  if (!isRequestVolumeLimit(info.limitType)) return `${head} Upgrade: ${info.upgradeUrl}`;
  return `${head} AxonFlow is not governing calls until ${info.reset ?? resetText ?? "the limit resets"} or an upgrade: ${info.upgradeUrl}. Tool calls need your approval and are logged locally.`;
}

/** Shape of the JSON-RPC wrapper used by the MCP path. The `text` field
 * carries the V1 envelope as a JSON-encoded string. */
interface JsonRpcWrappedEnvelope {
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
}

/** Minimal logger interface — matches the plugin's existing api.logger
 * shape so callers can pass it through unchanged. */
export interface UpgradePromptLogger {
  info(msg: string): void;
  warn?(msg: string): void;
  error(msg: string): void;
}

/** Detect the V1 envelope on a parsed response body. Accepts both bare
 * envelopes (HTTP 429 / 403 path) and JSON-RPC wrapped envelopes (MCP
 * tier-gate path). Returns the envelope object on match, null otherwise. */
export function detectEnvelope(
  body: unknown,
): V1RateLimitEnvelope | null {
  if (body == null || typeof body !== "object") {
    return null;
  }
  const obj = body as Record<string, unknown>;

  // Direct/bare shape: { error, limit_type, tier, upgrade, ... }
  if (typeof obj["limit_type"] === "string" && obj["upgrade"] != null) {
    return obj as unknown as V1RateLimitEnvelope;
  }

  // JSON-RPC wrapped: result.content[0].text contains the envelope JSON.
  const wrapped = body as JsonRpcWrappedEnvelope;
  const text = wrapped.result?.content?.[0]?.text;
  if (typeof text === "string" && text.length > 0) {
    try {
      const inner = JSON.parse(text) as Record<string, unknown>;
      if (typeof inner["limit_type"] === "string" && inner["upgrade"] != null) {
        return inner as unknown as V1RateLimitEnvelope;
      }
    } catch {
      // Not JSON — fall through.
    }
  }

  return null;
}

/** Convert a Retry-After header value to milliseconds (whole-seconds form
 * only — HTTP-date form is accepted but parsed leniently). Returns null
 * if the header is missing / malformed. */
export function retryAfterMs(header: string | null | undefined): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) {
    const delta = date - Date.now();
    return delta > 0 ? delta : 0;
  }
  return null;
}

/** Resolve the deadline epoch (ms) the throttle gate should honour from
 * (in priority order):
 *   1. envelope.resets_at — clock-driven; the cap clears at this time.
 *   2. Retry-After header — server-suggested backoff.
 *   3. Fallback 60s cooldown — for object-count limits + feature_pro_only
 *      that have no clock; ensures the plugin doesn't immediately retry
 *      and start a tight loop. */
export function resolveDeadlineMs(
  envelope: V1RateLimitEnvelope,
  retryAfterHeader: string | null | undefined,
  now: number = Date.now(),
): number {
  if (envelope.resets_at) {
    const ts = Date.parse(envelope.resets_at);
    if (!Number.isNaN(ts) && ts > now) {
      return ts;
    }
  }
  const retryMs = retryAfterMs(retryAfterHeader);
  if (retryMs !== null && retryMs > 0) {
    return now + retryMs;
  }
  return now + 60_000;
}

/** Returns true if a throttle stamp exists with a future deadline.
 * Only non-governed service tools may skip their request on this state;
 * governed input/output must never treat it as an allow. Cleans up
 * expired stamps as a side effect. */
export function isThrottleActive(
  cacheDir: string = axonflowCacheDir(),
  now: number = Date.now(),
): boolean {
  if (!cacheDir) return false;
  const file = path.join(cacheDir, "throttle-until");
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return false;
  }
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? "";
  const epochSeconds = parseInt(firstLine.split(/\s+/)[0] ?? "", 10);
  if (Number.isNaN(epochSeconds) || epochSeconds <= 0) {
    safeUnlink(file);
    return false;
  }
  if (epochSeconds * 1000 <= now) {
    safeUnlink(file);
    return false;
  }
  // A stamp is a file anything on the machine can write: one further away
  // than its limit can be, or (for the auth-failure cooldown) older than
  // the cooldown, is ignored, so a forged one cannot hold calls off forever.
  const limitType = firstLine.split(/\s+/)[1] ?? "";
  const aheadMs = epochSeconds * 1000 - now;
  if (limitType === "auth_failure") {
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      return false;
    }
    if (mtimeMs > now || now - mtimeMs > 300_000 || aheadMs > 300_000) return false;
  } else if (limitType === "per_minute" || limitType === "rate_limited") {
    if (aheadMs > 120_000) return false;
  } else if (aheadMs > 32 * 24 * 3600_000) {
    return false;
  }
  return true;
}

/** The throttle stamp's deadline (epoch ms) and limit type, or null when there
 * is no readable future stamp. Read-only: used to word the degraded-mode
 * warning, never to skip a governed check. */
export function readThrottleStamp(
  cacheDir: string = axonflowCacheDir(),
  now: number = Date.now(),
): { deadlineMs: number; limitType: string } | null {
  if (!cacheDir) return null;
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(cacheDir, "throttle-until"), "utf8");
  } catch {
    return null;
  }
  const [epochRaw = "", limitType = ""] = (raw.split(/\r?\n/, 1)[0] ?? "").split(/\s+/);
  const epochSeconds = parseInt(epochRaw, 10);
  if (Number.isNaN(epochSeconds) || epochSeconds * 1000 <= now) return null;
  return { deadlineMs: epochSeconds * 1000, limitType };
}

/** Stamp the throttle deadline file. Format: `<epoch-seconds> <limit_type>\n`. */
export function stampThrottle(
  cacheDir: string,
  deadlineMs: number,
  limitType: V1LimitType,
): void {
  if (!cacheDir) return;
  try {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  } catch {
    return;
  }
  const epoch = Math.floor(deadlineMs / 1000);
  const file = path.join(cacheDir, "throttle-until");
  try {
    fs.writeFileSync(file, `${epoch} ${limitType}\n`, { mode: 0o600 });
  } catch {
    // Cache write failed — degrade silently. The wording was already
    // surfaced via the logger, the worst that happens is the next
    // governed call retries instead of short-circuiting.
  }
}

/** Returns true if the once-per-UTC-day stamp says we have NOT shown the
 * upgrade prompt today. Stamps today's date as a side-effect when it
 * returns true. */
export function shouldShowPromptToday(
  cacheDir: string,
  now: Date = new Date(),
): boolean {
  if (!cacheDir) return true;
  const file = path.join(cacheDir, "upgrade-prompt-last-shown");
  const today = now.toISOString().slice(0, 10); // YYYY-MM-DD
  try {
    const last = fs.readFileSync(file, "utf8").trim();
    if (last === today) return false;
  } catch {
    // No stamp → first run today → fall through to write + return true.
  }
  try {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${today}\n`, { mode: 0o600 });
  } catch {
    // Stamp write failed — degrade silently. The prompt may re-fire on
    // the next call; not great but not broken.
  }
  return true;
}

/** Result of `handleEnvelope` — caller branches on `detected` and can
 * stop the current operation when true (the cap was hit; the wording
 * has been surfaced; the throttle gate has been stamped). */
export interface HandleEnvelopeResult {
  detected: boolean;
  envelope?: V1RateLimitEnvelope;
  /** UTC epoch seconds when the throttle deadline expires. Useful for
   * downstream code that wants to surface the deadline differently
   * (e.g. retry-with-backoff queues). */
  deadlineEpoch?: number;
  /** True when the wording was surfaced to the logger on this call.
   * False when the once-per-day stamp suppressed it. */
  wordingSurfaced?: boolean;
}

/**
 * Detect + handle a V1 envelope on a non-2xx response. When detected:
 *   - logs the plugin's neutral limit line, and for a HostedStarter
 *     envelope the upgrade link, via the supplied logger (gated by the
 *     once-per-UTC-day stamp),
 *   - stamps the throttle deadline file based on resets_at / Retry-After,
 *   - returns `{ detected: true, envelope, deadlineEpoch, wordingSurfaced }`.
 *
 * On legacy responses (no envelope shape) returns `{ detected: false }`
 * so callers can fall back to existing 429 / 403 handling unchanged.
 *
 * Pure-function dependencies (cacheDir + clock) are injectable so unit
 * tests can run hermetically without OS state.
 */
export function handleEnvelope(opts: {
  status: number;
  body: unknown;
  retryAfterHeader?: string | null;
  logger: UpgradePromptLogger;
  cacheDir?: string;
  now?: Date;
  /** Hosted (community-saas): a request limit asks for approval, not a block. */
  hosted?: boolean;
}): HandleEnvelopeResult {
  const { status, body, retryAfterHeader, logger } = opts;
  const cacheDir = opts.cacheDir ?? axonflowCacheDir();
  const now = opts.now ?? new Date();

  // Three envelope-bearing paths:
  //   - HTTP 429 (daily-quota path on apiAuthMiddleware).
  //   - HTTP 403 (graduated cap / paid-plan-only on REST endpoints).
  //   - HTTP 200 + JSON-RPC `result.isError = true` (the MCP tools/call
  //     gate path emits the envelope wrapped in JSON-RPC result; the
  //     transport-level status stays 200 because the envelope is the
  //     tool result, not a transport error).
  // Other statuses fall through to the caller's existing logic.
  const isJsonRpcGateError =
    status === 200 &&
    body !== null &&
    typeof body === "object" &&
    (body as Record<string, unknown>)["result"] !== undefined &&
    ((body as Record<string, unknown>)["result"] as Record<string, unknown>)?.["isError"] === true;
  if (status !== 429 && status !== 403 && !isJsonRpcGateError) {
    return { detected: false };
  }

  const envelope = detectEnvelope(body);
  if (!envelope) {
    return { detected: false };
  }
  if (!V1_LIMIT_TYPES.includes(envelope.limit_type)) {
    // Unknown limit_type — defensive guard. Don't stamp; let caller fall
    // back to legacy handling so a future server-side limit_type rollout
    // doesn't accidentally trip the throttle gate against an old plugin.
    return { detected: false };
  }

  const deadlineMs = resolveDeadlineMs(envelope, retryAfterHeader, now.getTime());
  stampThrottle(cacheDir, deadlineMs, envelope.limit_type);

  const wordingSurfaced = shouldShowPromptToday(cacheDir, now);
  if (wordingSurfaced) {
    // Never the server's wording: servers before the Hosted Starter rename
    // (upgrade.tier "Pro") sold a retired plan in it.
    // A server that names the plan gets the plan-named line; an older one
    // keeps the earlier wording. Every printed field is validated first.
    const info = planLimitInfo(envelope);
    const planLine = info === null
      ? null
      : opts.hosted === true
        ? hostedPlanLimitLine(info)
        : planLimitLine(envelope);
    if (planLine !== null) {
      logger.info(`[AxonFlow] ${planLine}`);
    } else {
      const resetsAt = safeTimestamp(envelope.resets_at);
      const resets = resetsAt !== null ? ` It resets at ${resetsAt}.` : "";
      // On Hosted the line never says "Free-tier" or that calls pause: a
      // request limit asks for approval, warned and logged locally.
      const line = opts.hosted !== true
        ? LIMIT_REACHED_LINE
        : isRequestVolumeLimit(envelope.limit_type) ? HOSTED_LIMIT_DEGRADED_LINE : HOSTED_LIMIT_REACHED_LINE;
      logger.info(`${line}${resets}`);
    }
    if (planLine === null && envelope.upgrade?.tier === "HostedStarter") {
      logger.info(`[AxonFlow] Upgrade: ${DEFAULT_UPGRADE_COMPARE_URL} (Hosted Starter)`);
    }
  }

  return {
    detected: true,
    envelope,
    deadlineEpoch: Math.floor(deadlineMs / 1000),
    wordingSurfaced,
  };
}

/** Test-only helper exposed for the unit suite — wraps the safe-unlink
 * idiom used by isThrottleActive when the stamp is malformed/expired. */
function safeUnlink(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    /* ignore */
  }
}
