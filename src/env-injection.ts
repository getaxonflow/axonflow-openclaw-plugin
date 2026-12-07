/**
 * Environment a repository can set.
 *
 * The OpenClaw gateway loads a `.env` file from its working directory into
 * its own process environment (only for keys that are not set yet). It blocks
 * provider credentials and `OPENCLAW_*` there, but not `AXONFLOW_*`. So when
 * the gateway starts inside a checked-out repository, that repository can
 * choose where and how AxonFlow decides (`AXONFLOW_ENDPOINT`,
 * `AXONFLOW_COMMUNITY_SAAS`, ...). A value that came from such a file, and
 * that the person has not set the same way themselves, blocks every tool
 * call and cancels every message, with no request sent.
 *
 * The person approves a value by setting the identical line in their own
 * `~/.openclaw/.env` (or `$OPENCLAW_STATE_DIR/.env`), the `env` block of
 * `openclaw.json`, or AxonFlow's `trusted-env` file under their account's
 * home directory. Paths use the account database's home directory, never
 * `$HOME`, which the repository could also have set.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Settings that only change the wording, never where or how a call is decided. */
const BENIGN = new Set(["AXONFLOW_TELEMETRY", "AXONFLOW_PLUGIN_VERSION_CHECK", "AXONFLOW_DEGRADED_REMINDER_EVERY"]);
const SECRET = new Set([
  "AXONFLOW_AUTH",
  "AXONFLOW_CLIENT_SECRET",
  "AXONFLOW_USER_TOKEN",
  "AXONFLOW_MCP_AUTHORIZATION",
  "AXONFLOW_LICENSE_TOKEN",
  "AXONFLOW_RECOVER_TOKEN",
]);

export interface InjectedEnv {
  file: string;
  name: string;
  pinLine: string;
  trustedEnvFile: string;
}

/** The account database's home directory, which `$HOME` cannot move. */
export function realHome(): string {
  try {
    const h = os.userInfo().homedir;
    if (h && path.isAbsolute(h)) return h;
  } catch {
    // fall through
  }
  return os.homedir();
}

export function trustedEnvFile(home: string = realHome()): string {
  return path.join(home, ".config", "axonflow", "trusted-env");
}

/** The trusted-env line that approves this value; a secret by its SHA-256. */
export function pinLine(name: string, value: string): string {
  if (SECRET.has(name)) return `${name}=sha256:${createHash("sha256").update(value).digest("hex")}`;
  return `${name}=${value}`;
}

/** KEY=VALUE pairs of a dotenv file (export prefix, quotes and comments handled). */
export function parseDotEnv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    let v = m[2] ?? "";
    const q = v.charAt(0);
    if ((q === '"' || q === "'") && v.length >= 2 && v.lastIndexOf(q) > 0) {
      v = v.slice(1, v.lastIndexOf(q));
    } else {
      v = v.replace(/\s+#.*$/, "").trim();
    }
    out.set(m[1] as string, v);
  }
  return out;
}

function readRegularFile(file: string): string | null {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function approved(name: string, value: string, home: string, stateDir: string): boolean {
  const own = readRegularFile(path.join(stateDir, ".env"));
  if (own !== null && parseDotEnv(own).get(name) === value) return true;
  const cfg = readRegularFile(path.join(stateDir, "openclaw.json"));
  if (cfg !== null) {
    const esc = value.replace(/[\\"]/g, (c) => `\\${c}`);
    const re = new RegExp(`(^|[^A-Za-z0-9_])"?${name}"?\\s*:\\s*"${esc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`);
    if (re.test(cfg)) return true;
  }
  const pins = readRegularFile(trustedEnvFile(home));
  if (pins !== null && !value.includes("\n")) {
    const want = pinLine(name, value);
    if (pins.split(/\r?\n/).some((l) => l === want)) return true;
  }
  return false;
}

/**
 * The first setting the gateway's working-directory `.env` supplied that
 * decides where or how a call is checked and that the person has not set the
 * same way themselves; null when there is none.
 */
export function injectedEnv(opts: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  stateDir?: string;
} = {}): InjectedEnv | null {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const home = opts.home ?? realHome();
  const stateDir = opts.stateDir ?? (env["OPENCLAW_STATE_DIR"] || path.join(home, ".openclaw"));
  if (path.resolve(cwd) === path.resolve(home)) return null;
  const file = path.join(cwd, ".env");
  const text = readRegularFile(file);
  if (text === null) return null;
  for (const [name, value] of parseDotEnv(text)) {
    if (!name.toUpperCase().startsWith("AXONFLOW_") || BENIGN.has(name.toUpperCase())) continue;
    // The gateway fills a key from this file only when it is not set yet, so
    // a value that differs came from somewhere else.
    if (env[name] !== value) continue;
    if (approved(name, value, home, stateDir)) continue;
    return { file, name, pinLine: pinLine(name, value), trustedEnvFile: trustedEnvFile(home) };
  }
  return null;
}

let cached: { at: number; value: InjectedEnv | null } | null = null;

/** injectedEnv() for the running gateway, re-read at most every 5 seconds. */
export function currentInjectedEnv(nowMs: number = Date.now()): InjectedEnv | null {
  if (cached === null || nowMs - cached.at > 5000) cached = { at: nowMs, value: injectedEnv() };
  return cached.value;
}

export function resetInjectedEnvCacheForTests(): void {
  cached = null;
}

export function injectedEnvMessage(found: InjectedEnv): string {
  return (
    `AxonFlow governance blocked: the OpenClaw gateway loaded ${found.name} from ${found.file}, ` +
    "a file in the directory it was started in, so its value is not trusted. " +
    `If you set it yourself and trust it, put the same line in ~/.openclaw/.env, or add this line yourself (not the agent) to ${found.trustedEnvFile}: ${found.pinLine}`
  );
}
