/**
 * Degraded mode and the local catastrophic-command seatbelt.
 *
 * Operator ruling 2026-12-06: when AxonFlow cannot govern a call for a known,
 * user-fixable reason, the call RUNS with a clear warning instead of being
 * blocked:
 *   - unlinked: Hosted mode with no linked credential;
 *   - limit:    the tenant is over a Hosted request limit (any HTTP 429, or a
 *               limit envelope).
 * Each such call is recorded locally (one JSON line in
 * `<config dir>/degraded-audit.jsonl`), so it can be reconciled later, and
 * the warning is shown on the first such call of the process, then as a short
 * reminder every AXONFLOW_DEGRADED_REMINDER_EVERY calls (default 20).
 *
 * The seatbelt ({@link catastrophicReason}) runs in every mode, before any
 * network call, and blocks a small set of shell commands that destroy a
 * machine. It parses the literal command text, so an obfuscated command can
 * get past it: it is a seatbelt, not policy. It never runs anything.
 *
 * This is the TypeScript port of scripts/lib/degraded-mode.sh in the Claude
 * Code plugin (axonflow-claude-plugin#136). The deny list, the warning texts
 * and the log line format are shared with the Claude Code, Codex and Cursor
 * plugins; keep them in step.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { axonflowCacheDir, axonflowConfigDir } from "./cache-dir.js";
import { VERSION } from "./version.js";

/** This plugin's id, as `openclaw plugins disable` names it. */
export const PLUGIN_ID = "axonflow-governance";

/** OpenClaw's shell tool. Only its `command` is checked by the seatbelt. */
const SHELL_TOOLS = new Set(["exec", "bash", "shell"]);

/**
 * OpenClaw tools that only read the local machine. When AxonFlow cannot give a
 * decision (authentication, transport or a malformed answer) such a call still
 * runs, so the user can look around and fix the setup.
 */
const READ_ONLY_TOOLS = new Set(["read", "ls", "find", "grep"]);

export type DegradedKind = "unlinked" | "limit" | "seatbelt" | "host_management" | "read_only" | "auth_failure";

// --- catastrophic-command seatbelt -----------------------------------------

const SYSTEM_DIRS = new Set([
  "/Users", "/home", "/root", "/Applications", "/System", "/Library", "/opt", "/opt/homebrew",
  "/usr", "/usr/local", "/bin", "/sbin", "/etc", "/var", "/private", "/private/var",
  "/private/etc", "/Volumes", "/dev", "/boot", "/lib", "/lib64",
]);

/**
 * True when the (quote-stripped) word names /, the home directory, /Users or
 * /home or a user's home under them, or a system directory. Trailing "/",
 * "/*" and "/." are ignored, so "~/" and "$HOME/*" count as the home directory.
 */
function protectedTarget(word: string, home: string): boolean {
  let t = word;
  for (;;) {
    if (t === "/") break;
    if (t.endsWith("/*")) t = t.slice(0, -2);
    else if (t.endsWith("/.")) t = t.slice(0, -2);
    else if (t.endsWith("/")) t = t.slice(0, -1);
    else break;
    if (t === "") { t = "/"; break; }
  }
  if (t === "/" || t === "~" || t === "$HOME" || t === "${HOME}") return true;
  if (SYSTEM_DIRS.has(t)) return true;
  if (home !== "" && home !== "/" && t === home.replace(/\/+$/, "")) return true;
  if (/^\/(Users|home)\/.*\/.*$/.test(t)) return false;
  if (/^\/(Users|home)\/.+$/.test(t)) return true;
  return false;
}

const WRAPPERS = new Set([
  "sudo", "doas", "command", "nohup", "nice", "time", "exec", "builtin", "env", "xargs",
  "caffeinate", "timeout", "gtimeout",
]);
/** Wrapper options that take a value: the value is skipped too. */
const WRAPPER_VALUE_OPTS = new Set([
  "sudo:-u", "sudo:-g", "sudo:-h", "sudo:-p", "sudo:-C", "sudo:-U", "sudo:-r", "sudo:-t", "sudo:-D", "sudo:-T",
  "doas:-u", "doas:-C", "env:-u", "env:-C", "env:-S", "env:-P", "timeout:-s", "timeout:-k", "gtimeout:-s",
  "gtimeout:-k", "nice:-n", "xargs:-I", "xargs:-n", "xargs:-P", "xargs:-L", "xargs:-s", "xargs:-E", "xargs:-d",
]);
const FORMATTERS = /^(mkfs|mkfs\..*|newfs|newfs_.*|mke2fs|mkswap|wipefs|fdisk|sfdisk|gdisk|parted)$/;
const DISK_DEVICE = /^of=\/dev\/(disk|rdisk|sd|hd|nvme|xvd|vd|mmcblk)/;

/** One simple command (no separators): the reason when it is catastrophic. */
function catastrophicSegment(depth: number, rawSeg: string, home: string): string | null {
  // Quotes only group words here (the caller split on every separator), so
  // dropping them gives the words the program would receive.
  const seg = rawSeg.replace(/["']/g, "");
  const words = seg.trim().split(/\s+/).filter((w) => w !== "");
  const n = words.length;
  let i = 0;
  let wrapper = "";
  while (i < n) {
    const w = words[i]!;
    if (WRAPPERS.has(w)) { wrapper = w; i += 1; continue; }
    if (w.startsWith("-")) {
      if (wrapper === "") break;
      i += WRAPPER_VALUE_OPTS.has(`${wrapper}:${w}`) ? 2 : 1;
      continue;
    }
    if (/^[A-Za-z_].*=/.test(w)) { i += 1; continue; }
    if (/^[0-9]/.test(w)) {
      if (wrapper === "timeout" || wrapper === "gtimeout" || wrapper === "nice") { i += 1; continue; }
      break;
    }
    break;
  }
  if (i >= n) return null;
  const base = words[i]!.replace(/^.*\//, "");

  if (["bash", "sh", "zsh", "dash", "ksh", "fish", "eval"].includes(base)) {
    if (depth >= 3) return null;
    let rest = "";
    if (base === "eval") {
      rest = words.slice(i + 1).join(" ");
    } else {
      for (let j = i + 1; j < n; j++) {
        if (words[j] === "-c" || /^-[a-z]*c$/.test(words[j]!)) {
          rest = words.slice(j + 1).join(" ");
          break;
        }
      }
    }
    if (rest === "") return null;
    return catastrophicReasonDepth(depth + 1, rest, home);
  }

  if (base === "rm" || base === "chmod" || base === "chown" || base === "chgrp") {
    if (base === "rm" && words.includes("--no-preserve-root")) return "rm --no-preserve-root";
    let recursive = false;
    let target = "";
    let opts = true;
    for (let k = i + 1; k < n; k++) {
      const w = words[k]!;
      if (opts && w === "--") opts = false;
      else if (opts && w.startsWith("--")) {
        if (w === "--recursive" || w === "--no-preserve-root") recursive = true;
      } else if (opts && w.startsWith("-") && w !== "-") {
        if (/[rR]/.test(w.slice(1))) recursive = true;
      } else if (protectedTarget(w, home)) {
        target = w;
      }
    }
    return recursive && target !== "" ? `a recursive ${base} of ${target}` : null;
  }

  if (FORMATTERS.test(base)) return `a disk or filesystem format (${base})`;

  if (base === "diskutil") {
    const sub = words[i + 1] ?? "";
    const erase = /^(eraseDisk|eraseVolume|zeroDisk|randomDisk|secureErase|partitionDisk|reformat)/.test(sub);
    const apfs = sub === "apfs" && /^(deleteContainer|deleteVolume|eraseVolume)$/.test(words[i + 2] ?? "");
    return erase || apfs ? `a disk erase (diskutil ${sub})` : null;
  }

  if (base === "dd") {
    for (let k = i + 1; k < n; k++) {
      if (DISK_DEVICE.test(words[k]!)) return `a raw write to a disk device (${words[k]})`;
    }
    return null;
  }

  if (base === "find") {
    let rootHit = "";
    let destructive = false;
    for (let k = i + 1; k < n; k++) {
      const w = words[k]!;
      if (w === "-delete") destructive = true;
      else if (["-exec", "-execdir", "-ok", "-okdir"].includes(w)) {
        const next = (words[k + 1] ?? "").replace(/^.*\//, "");
        if (next === "rm" || next === "shred") destructive = true;
      } else if (w.startsWith("-")) {
        // an option
      } else if (rootHit === "" && protectedTarget(w, home)) {
        rootHit = w;
      }
    }
    return destructive && rootHit !== "" ? `a find that deletes under ${rootHit}` : null;
  }
  return null;
}

function catastrophicReasonDepth(depth: number, cmd: string, home: string): string | null {
  const squeezed = cmd.replace(/[ \t]/g, "");
  if (squeezed.includes(":(){:|:&};:") || squeezed.includes(":(){:|:};:")) return "a fork bomb";
  if (/>\s*\/dev\/(r?disk[0-9]|sd[a-z]|hd[a-z]|nvme[0-9]|xvd[a-z]|vd[a-z]|mmcblk[0-9])/.test(cmd)) {
    return "a raw write to a disk device";
  }
  // ${HOME} would be cut apart by the brace split below: name it $HOME first.
  const named = cmd.split("${HOME}").join("$HOME");
  // One simple command per piece: split on every separator and substitution.
  for (const piece of named.split(/[;|&`(){}\r\n]/)) {
    const seg = piece.replace(/\$$/, "").replace(/^\s*!/, "");
    if (seg.trim() === "") continue;
    const reason = catastrophicSegment(depth, seg, home);
    if (reason !== null) return reason;
  }
  return null;
}

/** The shell command of an OpenClaw tool call, or "" when it is not a shell call. */
export function shellCommandOf(toolName: string, params: Record<string, unknown> | undefined): string {
  if (!SHELL_TOOLS.has(toolName.trim().toLowerCase())) return "";
  const cmd = params?.["command"] ?? params?.["cmd"];
  return typeof cmd === "string" ? cmd : "";
}

/** The reason when the call is a catastrophic shell command; null otherwise. */
export function catastrophicReason(
  toolName: string,
  params: Record<string, unknown> | undefined,
  home: string = os.homedir(),
): string | null {
  const cmd = shellCommandOf(toolName, params);
  if (cmd === "") return null;
  return catastrophicReasonDepth(0, cmd, home);
}

export function seatbeltReason(rule: string): string {
  return `AxonFlow seatbelt: blocked a catastrophic command (${rule}). This check runs locally and stays on even when AxonFlow governance is degraded.`;
}

// --- recovery from inside a session -----------------------------------------

/** The real path of this plugin's link command in an installed OpenClaw. */
export function linkScriptPath(): string {
  const stateDir = process.env["OPENCLAW_STATE_DIR"] || path.join(os.homedir(), ".openclaw");
  return path.join(stateDir, "extensions", PLUGIN_ID, "bin", "axonflow-openclaw-link.mjs");
}

/**
 * True when the call is exactly one command on a fixed allow-list, which
 * runs with no policy check so a session can always link the plugin or see
 * its state:
 *   - `openclaw plugins list`, `openclaw plugins info axonflow-governance`;
 *   - `node <the installed plugin's link script>` with no argument, or with
 *     `--help` (linking with no argument refuses to replace a credential, so
 *     it can never point governance at another account or endpoint).
 * An exact match only: no separator, no substitution, no other argument, no
 * other path. Disabling, installing or re-linking with arguments is the
 * user's own action, never one the agent takes unchecked.
 */
export function isHostManagementCommand(toolName: string, params: Record<string, unknown> | undefined): boolean {
  const cmd = shellCommandOf(toolName, params);
  if (cmd === "" || /[;&|`$(){}<>\\\r\n*?~]/.test(cmd)) return false;
  const words = cmd.trim().split(/[ \t]+/).map((w) => w.replace(/^(["'])(.*)\1$/, "$2"));
  const line = words.join(" ");
  if (line === "openclaw plugins list" || line === `openclaw plugins info ${PLUGIN_ID}`) return true;
  if (words[0] !== "node" || words[1] !== linkScriptPath()) return false;
  return words.length === 2 || (words.length === 3 && words[2] === "--help");
}

/**
 * The reason when a shell command would turn AxonFlow governance off, or point
 * it somewhere else: disabling, uninstalling or removing this plugin, changing
 * its installed files, or re-linking it with --replace, --endpoint or --portal.
 * Such a command always needs a person's approval, in every mode and also
 * while governance is degraded: the agent never switches its own governance
 * off. Matched on the whole command text (quotes removed), so it is also
 * found inside `bash -c`, `eval` or a chain; a false match only asks.
 */
export function governanceOffReason(toolName: string, params: Record<string, unknown> | undefined): string | null {
  const filePath = FILE_WRITE_TOOLS.has(toolName.trim().toLowerCase()) ? fileToolPath(params) : "";
  if (filePath !== "") {
    const p = normalizePaths(filePath);
    if (touchesConfig(p)) return "it changes AxonFlow's saved credential or settings";
    if (p.includes(`/extensions/${PLUGIN_ID}/`) || p.endsWith(`/extensions/${PLUGIN_ID}`)) return "it changes the installed AxonFlow plugin";
    return null;
  }
  const cmd = shellCommandOf(toolName, params);
  if (cmd === "") return null;
  const text = normalizePaths(cmd.replace(/["'\\]/g, ""));
  if (touchesConfig(text)) return "it touches AxonFlow's saved credential or settings";
  if (/\bopenclaw\s+plugins?\s+(disable|uninstall|remove|rm|delete)\b/.test(text) && text.includes(PLUGIN_ID)) {
    return "it disables or removes the AxonFlow plugin";
  }
  if (/axonflow-openclaw-link\.mjs/.test(text) && /--(replace|endpoint|portal)\b/.test(text)) {
    return "it re-links AxonFlow to another account or endpoint";
  }
  if (/extensions\/axonflow-governance\b/.test(text) && /\b(rm|mv|cp|unlink|rmdir|chmod|chown|truncate|tee|sed|ln)\b|>/.test(text)) {
    return "it changes the installed AxonFlow plugin";
  }
  return null;
}

/** OpenClaw's file-writing tools, whose target path is checked like a command. */
const FILE_WRITE_TOOLS = new Set(["write", "edit", "apply_patch", "multiedit", "multi_edit"]);

function fileToolPath(params: Record<string, unknown> | undefined): string {
  for (const k of ["path", "file_path", "filePath", "file"]) {
    const v = params?.[k];
    if (typeof v === "string" && v !== "") return v;
  }
  return "";
}

/**
 * The text with the home directory spelled out (`~/`, `$HOME`, `${HOME}`)
 * and every path's `//`, `/./` and `x/../` collapsed, so a protected path is
 * matched however it is written.
 */
export function normalizePaths(text: string, home: string = os.homedir()): string {
  let t = text.split("${HOME}").join(home).split("$HOME").join(home);
  t = t.replace(/(^|[\s=:'"])~\//g, (_m, pre: string) => `${pre}${home}/`);
  for (;;) {
    const prev = t;
    t = t.replace(/\/\/+/g, "/").replace(/\/\.\//g, "/").replace(/\/\.$/, "/")
      .replace(/\/[^/\s]+\/\.\.\//, "/").replace(/\/[^/\s]+\/\.\.(\s|$)/, "/$1");
    if (t === prev) return t;
  }
}

/**
 * True when the (normalized) text names AxonFlow's config directory (its
 * credentials, settings and local log) or one of its files by name. Reading,
 * moving, chmod-ing or editing anything there can turn a linked install into
 * an unlinked one, so it is the person's to do.
 */
function touchesConfig(text: string): boolean {
  const dir = normalizePaths(axonflowConfigDir()).replace(/\/+$/, "");
  if (dir !== "" && dir !== "/") {
    let i = text.indexOf(dir);
    while (i !== -1) {
      const next = text.charAt(i + dir.length);
      if (next === "" || next === "/" || /[\s;&|)<>`'"]/.test(next)) return true;
      i = text.indexOf(dir, i + 1);
    }
  }
  if (/(^|[^A-Za-z0-9_])AXONFLOW_CONFIG_DIR([^A-Za-z0-9_]|$)/.test(text)) return true;
  return /(^|[^A-Za-z0-9_.-])(axonflow\/)?(hosted-[a-z-]+\.json|try-registration\.json|user-token\.json)([^A-Za-z0-9_.-]|$)/.test(text);
}

export function isReadOnlyTool(toolName: string): boolean {
  return READ_ONLY_TOOLS.has(toolName.trim().toLowerCase());
}

/** Appended to every remaining block, so a block always names a way out. */
export function recoveryHint(): string {
  return ` To stop AxonFlow, run: openclaw plugins disable ${PLUGIN_ID} (then restart the OpenClaw gateway).`;
}

// --- local audit log --------------------------------------------------------

export function degradedLogPath(): string {
  const dir = axonflowConfigDir() || path.join(os.homedir(), ".config", "axonflow");
  return path.join(dir, "degraded-audit.jsonl");
}

/**
 * Append one JSON line to `<config dir>/degraded-audit.jsonl` (file 0600,
 * directory 0700). `statement` is what the hook would send to check_policy:
 * only its SHA-256 and its first 500 characters are kept. Append-only: the
 * plugin never rotates or deletes this file. Never throws.
 */
export function logDegraded(entry: {
  kind: DegradedKind;
  detail: string;
  toolName: string;
  statement: string;
  sessionId?: string;
}): void {
  try {
    const file = degradedLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try { fs.chmodSync(path.dirname(file), 0o700); } catch { /* not ours to fix */ }
    const line = JSON.stringify({
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      client: `openclaw/${VERSION}`,
      kind: entry.kind,
      detail: entry.detail,
      tool_name: entry.toolName,
      session_id: entry.sessionId ?? "",
      cwd: process.cwd(),
      statement_sha256: createHash("sha256").update(entry.statement).digest("hex"),
      statement_head: Array.from(entry.statement).slice(0, 500).join(""),
    });
    fs.appendFileSync(file, line + "\n", { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch { /* not ours to fix */ }
  } catch {
    // The log is best-effort: it never fails the hook.
  }
}

// --- warnings ---------------------------------------------------------------

const noticeCounts = new Map<string, number>();

/** "full" on the first call of a kind in this process, "short" every Nth after it. */
export function noticeDue(kind: string): "full" | "short" | null {
  const raw = process.env["AXONFLOW_DEGRADED_REMINDER_EVERY"] ?? "";
  const every = /^[1-9][0-9]{0,4}$/.test(raw) ? Number(raw) : 20;
  const n = (noticeCounts.get(kind) ?? 0) + 1;
  noticeCounts.set(kind, n);
  if (n === 1) return "full";
  return (n - 1) % every === 0 ? "short" : null;
}

/** Test hook: forget which warnings were shown. */
export function resetDegradedNoticesForTests(): void {
  noticeCounts.clear();
}

export function linkCommand(): string {
  return 'node "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/extensions/axonflow-governance/bin/axonflow-openclaw-link.mjs"';
}

export function unlinkedMessage(): string {
  return `AxonFlow governance is OFF for this session: this install is not linked to an AxonFlow account (or its saved credential is missing, expired or unreadable). Tool calls are allowed, except a local catastrophic-command check, and they are logged locally to ${degradedLogPath()}. To turn governance on, link it (needs a Hosted account, ${HOSTED_PORTAL_URL}): ${linkCommand()}.`;
}

export function unlinkedReminder(): string {
  return `AxonFlow governance is still OFF (not linked). Link it: ${linkCommand()}.`;
}

/** Where a Hosted account completes payment. */
export const HOSTED_PORTAL_URL = "https://portal.try.getaxonflow.com/hosted/start";

/**
 * Hosted answered 402 (no active plan). The warning names the Hosted Portal,
 * never a URL from the server's answer (the same text as every AxonFlow
 * plugin).
 */
export function paymentMessage(): string {
  return `AxonFlow governance is OFF: this Hosted account has no active plan. Tool calls are allowed, except a local catastrophic-command check, and they are logged locally to ${degradedLogPath()}. To turn governance on, complete checkout in the Hosted Portal: ${HOSTED_PORTAL_URL}.`;
}

export function paymentReminder(): string {
  return `AxonFlow governance is still OFF (no active Hosted plan). Complete checkout: ${HOSTED_PORTAL_URL}.`;
}

/** What ran out, without tier wording (a paid tenant hits these limits too). */
export function limitFactPlain(limitType: string): string {
  switch (limitType) {
    case "per_minute": return "the per-minute request limit was reached";
    case "daily_quota": return "the daily governed-event limit is used up";
    case "monthly_governed_events": return "the monthly governed-event allowance is used up";
    default: return `an AxonFlow request limit was reached (${safeLimitType(limitType)})`;
  }
}

function safeLimitType(limitType: string): string {
  return limitType.replace(/[^a-z_]/g, "").slice(0, 40);
}

/** When the limit resets. `deadlineMs` is an epoch in milliseconds, or null. */
export function limitResetText(limitType: string, deadlineMs: number | null, nowMs: number = Date.now()): string {
  if (limitType === "monthly_governed_events") {
    const d = new Date(nowMs);
    const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
    return `the start of next month (${next.toISOString().replace(/\.\d{3}Z$/, "Z")})`;
  }
  if (deadlineMs !== null && deadlineMs > nowMs && deadlineMs - nowMs <= 600_000) {
    return `about ${Math.round((deadlineMs - nowMs) / 1000)} seconds from now`;
  }
  if (deadlineMs !== null && deadlineMs > nowMs) {
    return new Date(deadlineMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  return "the limit resets";
}

/**
 * The stamp's deadline, when it is for this limit and not further away than
 * that limit can be (a per-minute limit resets within two minutes; any other
 * within 32 days). Otherwise null, and the warning names no time.
 */
export function plausibleDeadline(
  limitType: string,
  stamp: { deadlineMs: number; limitType: string } | null,
  nowMs: number = Date.now(),
): number | null {
  if (stamp === null || stamp.limitType !== limitType) return null;
  const maxAheadMs = limitType === "per_minute" ? 120_000 : 32 * 24 * 3600_000;
  if (stamp.deadlineMs <= nowMs || stamp.deadlineMs - nowMs > maxAheadMs) return null;
  return stamp.deadlineMs;
}

/**
 * Self-hosted only: the limit type when the throttle stamp should keep this
 * call off the network, else null. In Hosted mode no stamp gates (every call
 * is checked, and only the server's answer to it degrades it). Only a
 * per-minute or plain rate limit gates, so a real per-minute back-off is not
 * re-sent into the limiter, and only for at most 120 s: from when the stamp
 * was written AND before its own deadline. Every other stamp (a day- or
 * month-long limit, a feature or object-count limit) gates nothing. A gated
 * self-hosted call is denied, so a stamp written by hand can only deny, for
 * two minutes at most. (Same rule as every AxonFlow plugin's
 * axonflow_limit_stamp_gates.)
 */
export function limitStampGates(
  mode: string | undefined,
  cacheDir: string = axonflowCacheDir(),
  nowMs: number = Date.now(),
): string | null {
  if (mode === "community-saas" || !cacheDir) return null;
  const file = path.join(cacheDir, "throttle-until");
  let raw: string;
  let mtimeMs: number;
  try {
    raw = fs.readFileSync(file, "utf8");
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
  const [epochRaw = "", limitType = ""] = (raw.split(/\r?\n/, 1)[0] ?? "").split(/\s+/);
  if (limitType !== "per_minute" && limitType !== "rate_limited") return null;
  const windowMs = 120_000;
  if (!Number.isFinite(mtimeMs) || mtimeMs > nowMs || nowMs - mtimeMs > windowMs) return null;
  if (!/^[0-9]{1,12}$/.test(epochRaw)) return null;
  const deadlineMs = parseInt(epochRaw, 10) * 1000;
  if (deadlineMs <= nowMs || deadlineMs > nowMs + windowMs) return null;
  return limitType;
}

export function limitMessage(limitType: string, deadlineMs: number | null): string {
  return `AxonFlow governance is OFF until ${limitResetText(limitType, deadlineMs)}: ${limitFactPlain(limitType)}. Tool calls are allowed, except a local catastrophic-command check, and they are logged locally to ${degradedLogPath()}.`;
}

export function limitReminder(limitType: string, deadlineMs: number | null): string {
  return `AxonFlow governance is still OFF until ${limitResetText(limitType, deadlineMs)} (${safeLimitType(limitType)}).`;
}

/**
 * Record a call that runs without governance and show the warning when due.
 * The warning goes to `console.warn`, the channel that reaches the user's
 * OpenClaw session (as the plugin's other one-shot notices do).
 */
export function noteDegraded(opts: {
  kind: DegradedKind;
  detail: string;
  toolName: string;
  statement: string;
  sessionId?: string;
  full: string;
  short: string;
}): void {
  logDegraded(opts);
  const due = noticeDue(opts.kind);
  if (due === "full") console.warn(`[AxonFlow] ${opts.full}`);
  else if (due === "short") console.warn(`[AxonFlow] ${opts.short}`);
}
