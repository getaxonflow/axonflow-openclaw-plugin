/**
 * Degraded mode and the local catastrophic-command seatbelt.
 *
 * When AxonFlow cannot govern a call for a known, user-fixable reason, the
 * session is not bricked:
 *   - unlinked: Hosted mode with no linked credential: the call RUNS with a
 *               clear warning (operator ruling 2026-12-06);
 *   - limit:    the tenant is over a Hosted request limit (any HTTP 429, or a
 *               limit envelope) or has no active plan (402): a governed tool
 *               call needs a person's approval, with the warning (operator
 *               ruling 2026-12-09).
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
import { realHome } from "./env-injection.js";

import { axonflowCacheDir, axonflowConfigDir } from "./cache-dir.js";
import { isRequestVolumeLimit, type PlanLimit } from "./upgrade-prompt.js";
import { VERSION } from "./version.js";

/**
 * A short text for a thrown value that never throws itself: an error whose
 * message getter or toString throws reads as "unknown error".
 */
export function errorText(err: unknown): string {
  try {
    return String(err instanceof Error ? err.message : err).slice(0, 200);
  } catch {
    return "unknown error";
  }
}

/**
 * Trailing newlines, matched only from the last character that is not one:
 * /\n+$/ retries at every newline of a run and is quadratic on a long run
 * in the middle of a command (60,000 line feeds took 3.5 s).
 */
const TRAILING_NEWLINES = /(?<!\n)\n+$/;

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
//
// A rule-for-rule port of the `catastrophic-command guard` section of
// scripts/lib/degraded-mode.sh (axonflow-claude-plugin#136): the same rules
// and the same reason strings. The bash reads text with sed, grep and awk,
// line by line, so a POSIX [[:space:]] below never spans a newline unless the
// bash read the whole string at once.

const SYSTEM_DIRS = new Set([
  "/Users", "/home", "/root", "/Applications", "/System", "/Library", "/opt", "/opt/homebrew",
  "/usr", "/usr/local", "/bin", "/sbin", "/etc", "/var", "/private", "/private/var",
  "/private/etc", "/Volumes", "/dev", "/boot", "/lib", "/lib64",
]);
const SYSTEM_DIRS_LOWER = new Set([...SYSTEM_DIRS].map((d) => d.toLowerCase()));

/**
 * True when the (quote-stripped) word names /, the home directory, /Users or
 * /home or a user's home under them, or a system directory. Trailing "/",
 * "/*", "/.*" and "/." are ignored, so "~/" and "$HOME/*" count as the home
 * directory.
 */
/**
 * The path with "//" and "/./" collapsed and the /System/Volumes/Data prefix
 * dropped (on macOS it names the same files: /System/Volumes/Data/Users/x is
 * /Users/x; also before a variable: /System/Volumes/Data$HOME).
 */
function firmlink(p: string): string {
  let t = p;
  for (;;) {
    const i = t.indexOf("//");
    if (i !== -1) { t = `${t.slice(0, i)}/${t.slice(i + 2)}`; continue; }
    const j = t.indexOf("/./");
    if (j !== -1) { t = `${t.slice(0, j)}/${t.slice(j + 3)}`; continue; }
    break;
  }
  if (/^\/system\/volumes\/data(\/|\$|$)/i.test(t)) {
    t = t.slice(20);
    if (t === "") t = "/";
  }
  return t;
}

// --- check budgets (#136 round 6, #152) --------------------------------------
//
// A check that cannot finish in time, or a command too big to read, is never
// allowed: the seatbelt and the config check answer SLOW_RULE, and the hook
// asks the person (requireApproval). OpenClaw has no timeout of its own on
// before_tool_call, so these bounds are what keep a call from stalling.

/** The rule a check answers when it cannot read the command in time. */
export const SLOW_RULE = "__AXF_SLOW__";
/** What the person sees for SLOW_RULE. */
export const SLOW_REASON = "a command too long or complex to check in time";
/**
 * The rule the seatbelt answers for a recursive rm/chmod/chown/chgrp, a
 * deleting find or an rsync --delete whose relative target climbs with `..`
 * while the working
 * directory is not known: it could name anything, so the person decides.
 */
export const CLIMB_RULE = "__AXF_CLIMB__";
/** What the person sees for CLIMB_RULE. */
export const CLIMB_REASON = "a recursive command on a relative path that climbs with .. from a working directory that is not known";
/** True for a seatbelt answer that asks the person instead of denying. */
export function isAskRule(r: string | null): boolean {
  return r === SLOW_RULE || r === CLIMB_RULE;
}
/** What the person sees for an ask rule. */
export function askRuleReason(r: string): string {
  return r === CLIMB_RULE ? CLIMB_REASON : SLOW_REASON;
}
/** A relative word that climbs with `..` (`..`, `../x`, `a/../../b`). */
function climbsRelative(w: string): boolean {
  if (/^(\/|~|\$)/.test(w)) return false;
  return w.split("/").includes("..");
}
/** A command longer than this is not read at all (any depth). */
export const CHECK_MAX_BYTES = 262144;
/** Before any per-word work: a command (data here-doc bodies dropped) over this... */
export const CHECK_MAX_CMD_BYTES = 65536;
/** ...or one word over this is asked (#152). */
export const CHECK_MAX_WORD_BYTES = 16384;
/** More brace lists than this are not expanded; nothing denied means asked. */
export const BRACE_MAX_GROUPS = 128;
/** The time budget the checks of one call share. */
export const CHECK_MAX_MS = 6000;

let checkDeadline = 0;
/** Start the shared time budget for one call's checks (the hook calls it). */
export function startCheckClock(ms: number = CHECK_MAX_MS): void {
  checkDeadline = Date.now() + ms;
}
/** Stop the clock: a check made outside a hook call has no deadline. */
export function stopCheckClock(): void {
  checkDeadline = 0;
}
function outOfTime(): boolean {
  return checkDeadline > 0 && Date.now() >= checkDeadline;
}

/**
 * The reason when the command (its data here-doc bodies dropped) is longer
 * than CHECK_MAX_CMD_BYTES or holds a word longer than CHECK_MAX_WORD_BYTES;
 * null otherwise. Checked before any per-word work (#152).
 */
export function sizeOver(cmd: string): string | null {
  let c = cmd;
  if (c.length <= CHECK_MAX_WORD_BYTES) return null;
  if (c.includes("<<")) c = dropHereDocBodies(c).join("\n").replace(TRAILING_NEWLINES, "");
  if (c.length > CHECK_MAX_CMD_BYTES) return `a command too long to check (over ${CHECK_MAX_CMD_BYTES} characters)`;
  if (c.length <= CHECK_MAX_WORD_BYTES) return null;
  for (const line of c.split("\n")) {
    for (const w of line.split(/[ \t]+/)) {
      if (w.length > CHECK_MAX_WORD_BYTES) return `a word too long to check (over ${CHECK_MAX_WORD_BYTES} characters)`;
    }
  }
  return null;
}

/**
 * $'...' words decoded the way bash reads them (\x2d, \055, -, \n ...),
 * each left in single quotes: $'-rf' and $'\055rf' are '-rf'. A code point
 * outside ASCII stands as "?". The port of _axonflow_ansic_decode.
 */
export function ansicDecode(t: string): string {
  let out = "";
  let i = 0;
  const n = t.length;
  const HEX = "0123456789abcdefABCDEF";
  while (i < n) {
    const c = t.charAt(i);
    if (c === "$" && t.charAt(i + 1) === "'") {
      i += 2;
      out += "'";
      while (i < n) {
        const d = t.charAt(i);
        if (d === "'") { i++; break; }
        if (d === "\\") {
          const r = t.slice(i + 1, i + 13);
          const r0 = r.charAt(0);
          if (r0 === "u" || r0 === "U") {
            const mx = r0 === "u" ? 4 : 8;
            let hd = "";
            for (let k = 1; k <= mx && HEX.includes(r.charAt(k)) && r.charAt(k) !== ""; k++) hd += r.charAt(k);
            if (hd !== "") {
              const v = parseInt(hd, 16);
              out += v > 0 && v < 128 ? String.fromCharCode(v) : "?";
              i += 2 + hd.length;
              continue;
            }
          }
          const mx = /^x[0-9A-Fa-f][0-9A-Fa-f]?/.exec(r);
          if (mx) { out += String.fromCharCode(parseInt(mx[0].slice(1), 16)); i += 1 + mx[0].length; continue; }
          const mo = /^[0-7][0-7]?[0-7]?/.exec(r);
          if (mo) { out += String.fromCharCode(parseInt(mo[0], 8)); i += 1 + mo[0].length; continue; }
          const m = "ntrabfve".indexOf(r0);
          if (r0 !== "" && m >= 0) { out += "\n\t\r\u0007\b\f\u000b\u001b".charAt(m); i += 2; continue; }
          out += r0;
          i += 2;
          continue;
        }
        out += d;
        i++;
      }
      out += "'";
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function protectedTarget(word: string, home: string): boolean {
  let t = firmlink(word);
  // A path from / that climbs with ".." can name anything: protected.
  if (/^\/[\s\S]*\/\.\.$/.test(t) || /^\/[\s\S]*\/\.\.\//.test(t)) return true;
  // A path from ~ or $HOME is resolved by text first, so ~/x/../* is ~/*.
  const pm = /^(~|\$HOME|\$\{HOME\})\/([\s\S]*)$/.exec(t);
  if (pm && /\/\.\.$|\/\.\.\//.test(t)) {
    const pre = pm[1]!;
    const rest = pm[2]!;
    // Longer than any path the system takes: protected, not resolved.
    if (rest.length > 4096) return true;
    const kept: string[] = [];
    let up = false;
    // bash reads the first line only (read <<<).
    for (const part of rest.split("\n")[0]!.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") { if (kept.length > 0) kept.pop(); else up = true; continue; }
      kept.push(part);
    }
    // Above ~ (~/../x) can name anything: protected.
    if (up) return true;
    t = pre + (kept.length > 0 ? `/${kept.join("/")}` : "");
    if (word.endsWith("/")) t += "/";
  }
  for (;;) {
    if (t === "/") break;
    if (t.endsWith("/*")) t = t.slice(0, -2);
    else if (t.endsWith("/.*")) t = t.slice(0, -3);
    else if (t.endsWith("/.")) t = t.slice(0, -2);
    else if (t.endsWith("/")) t = t.slice(0, -1);
    else break;
    if (t === "") { t = "/"; break; }
  }
  if (t === "/*") t = "/";
  // Names are compared in any letter case (APFS opens /USR as /usr), after
  // NFKC (ſ is s, K is k).
  const lt = t.normalize("NFKC").toLowerCase();
  if (lt === "/" || lt === "~" || lt === "$home" || lt === "${home}" || lt === "~/*") return true;
  if (SYSTEM_DIRS_LOWER.has(lt)) return true;
  if (home !== "" && home !== "/" && lt === (home.endsWith("/") ? home.slice(0, -1) : home).normalize("NFKC").toLowerCase()) return true;
  if (/^\/(users|home)\/[\s\S]*\/[\s\S]*$/.test(lt)) return false;
  return /^\/(users|home)\/[\s\S]+$/.test(lt);
}

const WRAPPERS = new Set([
  "sudo", "doas", "command", "nohup", "nice", "time", "exec", "builtin", "env", "xargs",
  "caffeinate", "timeout", "gtimeout", "coproc", "watch", "busybox", "arch", "setsid", "stdbuf",
]);
/** Shell keywords that start a command list: the next word runs too. */
const KEYWORDS = new Set(["if", "then", "do", "else", "elif", "while", "until", "!"]);
/** Wrapper options that take a value: the value is skipped too. */
const WRAPPER_VALUE_OPTS = new Set([
  "sudo:-u", "sudo:-g", "sudo:-h", "sudo:-p", "sudo:-C", "sudo:-U", "sudo:-r", "sudo:-t", "sudo:-D", "sudo:-T",
  "doas:-u", "doas:-C", "env:-u", "env:-C", "env:-S", "env:-P", "timeout:-s", "timeout:-k", "gtimeout:-s",
  "gtimeout:-k", "nice:-n", "watch:-n", "xargs:-I", "xargs:-n", "xargs:-P", "xargs:-L", "xargs:-s", "xargs:-E", "xargs:-d",
  "stdbuf:-o", "stdbuf:-e", "stdbuf:-i", "arch:-arch", "arch:-e",
]);
const SHELLS = new Set(["bash", "sh", "ash", "zsh", "dash", "ksh", "mksh", "rbash", "csh", "tcsh", "fish", "su", "eval"]);
/** Lower case, ASCII only (the bash reads with `tr` and awk under LC_ALL=C). */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}
/** The shell, interpreter and wrapper words that can run text as commands. */
const SHELL_WORDS = "sh|ash|bash|zsh|dash|ksh|mksh|rbash|csh|tcsh|fish|busybox|arch|setsid|stdbuf|eval|source|\\.|exec|xargs|sudo|doas|su|env|nohup|command|time|watch|parallel|coproc|script|at";
/** The same, plus the builtins that read text a later line may run (read, mapfile): for here-doc bodies. */
const HEREDOC_SHELL_WORDS = "sh|ash|bash|zsh|dash|ksh|mksh|rbash|csh|tcsh|fish|busybox|arch|setsid|stdbuf|eval|source|\\.|exec|xargs|read|mapfile|readarray|sudo|doas|su|env|nohup|command|time|watch|parallel|coproc|script|at";
/** Taking ownership of Homebrew's prefix is its documented fix, not damage. */
const HOMEBREW_OWNERSHIP = new Set(["chown:/usr/local", "chgrp:/usr/local", "chown:/opt/homebrew", "chgrp:/opt/homebrew"]);
const FORMATTERS = /^(mkfs|mkfs\.[\s\S]*|newfs|newfs_[\s\S]*|mke2fs|mkswap|wipefs|fdisk|sfdisk|gdisk|parted)$/;
const DISKUTIL_ERASE = new Set(["erasedisk", "erasevolume", "zerodisk", "randomdisk", "secureerase", "partitiondisk", "reformat", "apfs"]);
const DISK_DEVICE_OF = /^of=\/dev\/(disk|rdisk|sd|hd|nvme|xvd|vd|mmcblk|mapper\/|dm-)/;
/** ${HOME} with any parameter operator: :- := :? :+ - = ? + % %% # ## / // ^ ^^ , ,, (B5). */
const HOME_PARAM = /\$\{HOME(:?[-?+=][^}\n]*|[%#/^,][^}\n]*|:[ \t(]*-?[0-9][^}\n]*)?\}/g;

/** The command without one trailing backslash that escapes nothing (an odd run at the very end). */
function dropTrailingBackslash(c: string): string {
  const m = /\\+$/.exec(c);
  return m !== null && m[0].length % 2 === 1 ? c.slice(0, -1) : c;
}

/**
 * A fork bomb under any name (B6): a function (`f(){ ...; }` or
 * `function f { ...; }`) whose body runs itself at least twice with a pipe or
 * `&` between, called after it is defined. `f() { echo hi; }; f` is not.
 */
function forkBomb(cmd: string): boolean {
  const head = /(?:\bfunction[ \t]+([A-Za-z_][\w.:-]*)[ \t]*(?:\([ \t]*\))?|(?:^|[\s;&|(])([A-Za-z_.:][\w.:-]*)[ \t]*\([ \t]*\))[ \t\n]*([{(])/g;
  for (const m of cmd.matchAll(head)) {
    const name = m[1] ?? m[2] ?? "";
    if (name === "") continue;
    // The body, matched balanced: { ... } or a subshell ( ... ), nested
    // brackets of the same kind included.
    const open = m[3]!;
    const close = open === "{" ? "}" : ")";
    const start = (m.index ?? 0) + m[0].length;
    let depth = 1;
    let end = -1;
    for (let i = start; i < cmd.length; i++) {
      const c = cmd.charAt(i);
      if (c === open) depth++;
      else if (c === close && --depth === 0) { end = i; break; }
    }
    if (end === -1) continue;
    const body = cmd.slice(start, end);
    if (!/[|&]/.test(body)) continue;
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const word = new RegExp(`(^|[\\s;&|(!{])${esc}(?=$|[\\s;&|)}])`, "g");
    if ((body.match(word) ?? []).length < 2) continue;
    if (new RegExp(word.source).test(cmd.slice(end + 1))) return true;
  }
  return false;
}
const FIND_FILTERS = new Set(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex"]);
/** A redirection is not an argument: `rm -rf ~>/dev/null` removes ~. */
const REDIRECTION = /[0-9]*(&>>|&>|>>|>\||>&|<&|<>|>|<)[ \t\r\f\v]*[^ \t\n\r\f\v]*/g;

/** What one top-level check remembers between simple commands. */
interface ScanState {
  /** A protected directory a `cd` went to (a bare cd goes home), for a later `rm -rf *`. */
  cdProtected: string;
  /** A protected path the previous command printed, for `... | xargs rm -rf`. */
  pipeProtected: string;
  /**
   * The directory the command runs in, when it is known: the exec tool's
   * `workdir` (absolute or from ~), then each `cd` (a bare cd goes home).
   * "" when it is not known (a relative workdir, `cd -`, a cd to a variable).
   */
  cwd: string;
  /** True once a `cd` in the command moved `cwd` (find reads only the tool's workdir, as #136 237510a does not follow cd for find). */
  cwdFromCd: boolean;
}

/**
 * The directory `arg` names, taken from `cwd`: an absolute path or one from
 * ~ or $HOME as written, $PWD as `cwd`, anything else joined to `cwd`. An
 * absolute result has "." and ".." resolved by text (above / is /); a result
 * from ~ is left for protectedTarget, which resolves it. "" when it cannot be
 * known (no cwd for a relative word, a variable other than $PWD and $HOME,
 * `cd -`).
 */
function resolveFrom(arg: string, cwd: string): string {
  let p: string;
  if (/^(\/|~|\$HOME|\$\{HOME\})/.test(arg)) p = arg;
  else if (/^(\$PWD|\$\{PWD\})(\/|$)/.test(arg)) {
    if (cwd === "") return "";
    p = cwd + arg.replace(/^(\$PWD|\$\{PWD\})/, "");
  } else if (arg.startsWith("$") || arg === "-" || arg.startsWith("__AXF_SUB__")) return "";
  else {
    if (cwd === "") return "";
    p = `${cwd}/${arg}`;
  }
  if (!p.startsWith("/")) return p;
  const kept: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { kept.pop(); continue; }
    kept.push(part);
  }
  return `/${kept.join("/")}${p.endsWith("/") && kept.length > 0 ? "/" : ""}`;
}

/** A target word read in the known working directory: protected there? (B1: rm -rf .. from ~/x, rm -rf * in /.) */
function protectedInCwd(w: string, home: string, st: ScanState): boolean {
  if (st.cwd === "" || w === "") return false;
  if (/^(\/|~|\$HOME|\$\{HOME\})/.test(w)) return false;
  const r = resolveFrom(w, st.cwd);
  return r !== "" && protectedTarget(r, home);
}

/** The words bash `read -r -a` gives (IFS space, tab, newline). */
function readWords(s: string): string[] {
  return s.split(/[ \t\n]+/).filter((w) => w !== "");
}

/** One simple command (no separators): the reason when it is catastrophic. */
function catastrophicSegment(depth: number, rawSeg: string, home: string, st: ScanState): string | null {
  // Quotes only group words here (the caller split on every separator), so
  // dropping them gives the words the program would receive: "-exec" and
  // '-ex''ec' both read as -exec.
  // $'-rf' and $'\055rf' are -rf: decoded before the quotes are dropped.
  const decoded = rawSeg.includes("$'") ? ansicDecode(rawSeg) : rawSeg;
  const seg = decoded.replace(/["']/g, "").replace(REDIRECTION, " ");
  // \rm and rm run the same program (the backslash only skips an alias).
  const words = readWords(seg).map((w) => (w.startsWith("\\") ? w.slice(1) : w));
  const n = words.length;
  // The same words in lower case, for the command names: a case-insensitive
  // file system runs /bin/RM and SUDO as rm and sudo.
  if (n === 0) return null;
  const lwords = words.map(asciiLower);
  let i = 0;
  // Skip wrappers that run the next word as the command.
  let wrapper = "";
  while (i < n) {
    const w = lwords[i]!;
    if (WRAPPERS.has(w)) { wrapper = w; i += 1; continue; }
    if (KEYWORDS.has(w)) { i += 1; continue; }
    if (w.startsWith("-")) {
      if (wrapper === "") break;
      i += WRAPPER_VALUE_OPTS.has(`${wrapper}:${words[i]!}`) ? 2 : 1;
      continue;
    }
    if (/^[A-Za-z_][\s\S]*=/.test(w)) { i += 1; continue; }
    if (/^[0-9]/.test(w)) {
      if (wrapper === "timeout" || wrapper === "gtimeout" || wrapper === "nice") { i += 1; continue; }
      break;
    }
    break;
  }
  if (i >= n) return null;
  // r\m runs rm: backslashes inside the command word are quoting only.
  let base = lwords[i]!.replace(/\\/g, "").replace(/^[\s\S]*\//, "");
  // A command word built at run time ($(echo rm), $X, ${RM:-rm}) may be rm.
  if (words[i]!.startsWith("__AXF_SUB__") || words[i]!.startsWith("$")) base = "rm";

  if (SHELLS.has(base)) {
    // Nested deeper than the checks read: asked, never allowed (B3).
    if (depth >= 3) return SLOW_RULE;
    let rest = "";
    if (base === "eval") {
      rest = words.slice(i + 1).join(" ");
    } else {
      for (let j = i + 1; j < n; j++) {
        if (words[j] === "-c" || /^-[a-z]*c$/.test(words[j]!)) {
          // bash -c -- 'cmd': "--" ends the options, the command follows it.
          if (words[j + 1] === "--") j += 1;
          rest = words.slice(j + 1).join(" ");
          break;
        }
      }
    }
    if (rest === "") return null;
    return catastrophicReasonDepth(depth + 1, rest, home, st);
  }

  if (base === "rm" || base === "chmod" || base === "chown" || base === "chgrp") {
    if (base === "rm" && words.includes("--no-preserve-root")) return "rm --no-preserve-root";
    let recursive = false;
    let target = "";
    let climb = false;
    let opts = true;
    for (let k = i + 1; k < n; k++) {
      const w = words[k]!;
      if (opts && w === "--") opts = false;
      else if (opts && w.startsWith("--")) {
        if (w === "--recursive" || w === "--no-preserve-root") recursive = true;
      } else if (opts && w.startsWith("-") && w !== "-") {
        if (/[rR]/.test(w.slice(1))) recursive = true;
      } else if (protectedTarget(w, home)) {
        if (!HOMEBREW_OWNERSHIP.has(`${base}:${w.endsWith("/") ? w.slice(0, -1) : w}`)) target = w;
      } else if (st.cdProtected !== "" && (w === "*" || w === "." || w === "./" || w === "./*" || w === ".*")) {
        // After `cd <protected dir>`, *, . and ./* name that directory.
        target = `${w} (in ${st.cdProtected})`;
      } else if (protectedInCwd(w, home, st)) {
        // A relative word (.., *, $PWD) in a known working directory.
        target = `${w} (in ${st.cwd})`;
      } else if (st.cwd === "" && climbsRelative(w)) {
        // A relative word that climbs, with no known working directory.
        climb = true;
      }
    }
    if (recursive && target !== "") return `a recursive ${base} of ${target}`;
    if (recursive && climb) return CLIMB_RULE;
    // `echo ~ | xargs rm -rf`: the targets arrive on stdin.
    if (recursive && wrapper === "xargs" && st.pipeProtected !== "") {
      return `a recursive ${base} of ${st.pipeProtected} (through xargs)`;
    }
    return null;
  }

  if (base === "rsync") {
    // rsync --delete into a protected directory empties it.
    let del = false;
    let last = "";
    for (let k = i + 1; k < n; k++) {
      const w = words[k]!;
      if (w.startsWith("--delete") || w === "--del") del = true;
      else if (!w.startsWith("-")) last = w;
    }
    if (del && last !== "" && (protectedTarget(last, home) || protectedInCwd(last, home, st))) return `an rsync --delete into ${last}`;
    // Into a relative target that climbs, with no known working directory.
    return del && st.cwd === "" && climbsRelative(last) ? CLIMB_RULE : null;
  }

  if (FORMATTERS.test(base)) return `a disk or filesystem format (${base})`;

  if (base === "diskutil") {
    // diskutil verbs are case-insensitive (erasedisk works like eraseDisk).
    const verb = (words[i + 1] ?? "").toLowerCase();
    const sub = (words[i + 2] ?? "").toLowerCase();
    if (DISKUTIL_ERASE.has(verb) || verb.startsWith("erasevolume")) {
      if (verb !== "apfs" || /^(deletecontainer|deletevolume|erasevolume)$/.test(sub)) {
        return `a disk erase (diskutil ${words[i + 1] ?? ""})`;
      }
    }
    return null;
  }

  if (base === "dd") {
    for (let k = i + 1; k < n; k++) {
      if (DISK_DEVICE_OF.test(words[k]!)) return `a raw write to a disk device (${words[k]})`;
    }
    return null;
  }

  if (base === "find") {
    let rootHit = "";
    let climbRoot = false;
    let destructive = false;
    let filtered = false;
    for (let k = i + 1; k < n; k++) {
      const w = words[k]!;
      if (FIND_FILTERS.has(w)) {
        k += 1;
      } else if (w === "-delete") {
        destructive = true;
      } else if (w === "-exec" || w === "-execdir" || w === "-ok" || w === "-okdir") {
        const next = words[k + 1] ?? "";
        if (next === "rm" || next.endsWith("/rm") || next === "shred" || next.endsWith("/shred")) destructive = true;
      } else if (w.startsWith("-")) {
        // another option
      } else if (rootHit === "" && (protectedTarget(w, home) || (!st.cwdFromCd && protectedInCwd(w, home, st)))) {
        rootHit = w;
      } else if (st.cwd === "" && climbsRelative(w)) {
        climbRoot = true;
      }
    }
    if (findFiltered(words.slice(i + 1))) filtered = true;
    if (destructive && rootHit !== "" && !filtered) return `a find that deletes under ${rootHit}`;
    return destructive && climbRoot && !filtered ? CLIMB_RULE : null;
  }
  return null;
}

/**
 * A find name or path test that narrows the walk to specific entries: a
 * fully literal name (.DS_Store, __pycache__), or a pattern whose literal
 * part after its last wildcard is an extension (*.pyc, *.log) or a whole
 * path component (*\/node_modules). A shorter tail (*e, *x, *~, *-linked)
 * matches too much to count, and so does a pattern of wildcards and classes
 * only (*, .*, ?*, [a-z]*, *\/*). A -regex counts only as ".*" plus such a
 * tail (.*\.pyc, .*\/node_modules).
 */
function findAnchored(test: string, pat: string): boolean {
  if (pat === "") return false;
  if (test === "-regex" || test === "-iregex") {
    return /^\.\*(\\\.|\/)[A-Za-z0-9_~-]+((\\\.|\/)[A-Za-z0-9_~-]+)*\$?$/.test(pat);
  }
  const m = /^.*[\]*?[](.*)$/.exec(pat);
  if (m) return /^[./][A-Za-z0-9_-]/.test(m[1] ?? "");
  return /[A-Za-z0-9_~-]/.test(pat);
}

/** A find with an anchored name or path test and no -not, !, -o or -or (which could widen it). */
function findFiltered(args: string[]): boolean {
  if (args.some((w) => w === "-not" || w === "!" || w === "\\!" || w === "-o" || w === "-or")) return false;
  let anchored = false;
  for (let k = 0; k < args.length; k++) {
    if (FIND_FILTERS.has(args[k]!)) {
      if (findAnchored(args[k]!, args[k + 1] ?? "")) anchored = true;
      k += 1;
    }
  }
  return anchored;
}

/** The first protected path that echo, printf or ls prints, or that an unfiltered find walks; "" otherwise. */
function listsProtected(seg: string, home: string): string {
  const words = readWords(seg.replace(/["']/g, ""));
  if (words.length === 0) return "";
  const b = words[0]!.replace(/^[\s\S]*\//, "");
  if (b !== "echo" && b !== "printf" && b !== "ls" && b !== "find") return "";
  if (b === "find" && findFiltered(words.slice(1))) return "";
  for (let k = 1; k < words.length; k++) {
    const w = words[k]!;
    if (w.startsWith("-")) continue;
    if (protectedTarget(w, home)) return w;
  }
  return "";
}

/**
 * Here-doc bodies are data only when nothing can run them: the delimiter is
 * fully quoted (<<'EOF' or <<"EOF": no expansion inside), and no shell,
 * interpreter or wrapper word appears in the command outside the bodies
 * (bash <<EOF, cat <<EOF | sh, sudo/env/exec bash, sh -c "$(cat <<EOF)",
 * cat <<EOF > x.sh && bash x.sh), with quotes and backslashes dropped and
 * case ignored ("bash", b\ash, /bin/BA''SH). Any other body is scanned as
 * commands. Only a << outside quotes and comments opens a here-doc (a $( )
 * inside double quotes is code again), so `# <<X` and `echo "<<X"` open
 * nothing. When the scan cannot be sure (a quote or $( left open, a here-doc
 * never closed, a << it cannot read), no line is exempt. Line continuations
 * are joined later. (The first awk of the bash.)
 */
/**
 * True when a command word in the line has a glob character (/bin/[s]h,
 * ba?h), other than the test command [ or [[: such a word can be a shell.
 */
function cmdGlob(line: string): boolean {
  let l = line;
  const re = /(^|[;&|(])[ \t]*[^ \t;&|()<>=]*[*?[][^ \t;&|()<>]*/;
  for (;;) {
    const m = re.exec(l);
    if (m === null) return false;
    const w = m[0].replace(/^[;&|( \t]+/, "");
    l = l.slice(m.index + m[0].length);
    if (w !== "[" && w !== "[[") return true;
  }
}

function dropHereDocBodies(cmd: string): string[] {
  const L = cmd.split("\n");
  // No << anywhere: no here-doc, every line is code.
  if (!cmd.includes("<<")) return L;
  const body: boolean[] = [];
  const qd: boolean[] = [];
  const delim: boolean[] = [];
  // bid: which here-doc a body line belongs to; runs: an unquoted body that
  // has a $( ), a backtick or a line continuation, which the shell runs.
  const bid: number[] = [];
  const runs: boolean[] = [];
  let nb = 0;
  // Quote state per $( ) / backtick / arithmetic level, the level's type
  // ($, `, or M for $(( )) and (( ))), its open ( count, its open ${ count
  // and its open $[ count.
  const Q: string[] = [""];
  const T: string[] = [""];
  const P: number[] = [0];
  const BR: number[] = [0];
  const SQ: number[] = [0];
  let sp = 0;
  let unsure = false;
  // HL: the shallowest $( ) or backtick level a << on this line was read in.
  let HL = 0;
  let PD: string[] = [];
  let PQ: boolean[] = [];
  let PS: boolean[] = [];
  const push = (t: string): void => { sp++; Q[sp] = ""; T[sp] = t; P[sp] = 0; BR[sp] = 0; SQ[sp] = 0; };
  // pop(): leave a $( ), backtick or (( )) level. A here-doc opened inside
  // one that closes on the same line (echo "$(cat <<X)") is not a here-doc
  // the scan can follow: unsure.
  const pop = (): void => { sp--; if (HL > sp) unsure = true; };
  const term = (c: string): boolean => c === "" || " \t;|&<>()".includes(c);
  // scan(s): quote, $( ) and comment state across lines; queues the
  // here-docs this line opens. True when the line ends in a backslash outside
  // single quotes (the command continues on the next line).
  const scan = (s: string): boolean => {
    const n = s.length;
    HL = 0;
    for (let i = 0; i < n; i++) {
      const c = s.charAt(i);
      const nx = s.charAt(i + 1);
      const q = Q[sp] ?? "";
      if (q === "'") { if (c === "'") Q[sp] = ""; continue; }
      if (c === "\\") { if (i === n - 1) return true; i++; continue; }
      if (q === "A") { if (c === "'") Q[sp] = ""; continue; }
      if (q === '"') {
        if (c === '"') Q[sp] = "";
        else if (c === "$" && nx === "(" && s.charAt(i + 2) === "(") { push("M"); i += 2; }
        else if (c === "$" && nx === "(") { push("$"); i++; }
        else if (c === "$" && nx === "{") { BR[sp] = (BR[sp] ?? 0) + 1; i++; }
        else if (c === "}" && (BR[sp] ?? 0) > 0) BR[sp] = (BR[sp] ?? 0) - 1;
        else if (c === "`") { if (T[sp] === "`") pop(); else push("`"); }
        continue;
      }
      const pv = i > 0 ? s.charAt(i - 1) : "";
      if (c === "#" && (pv === "" || " \t;|&()".includes(pv))) return false;
      if (c === "'" || c === '"') { Q[sp] = c; continue; }
      if (c === "$" && nx === "'") { Q[sp] = "A"; i++; continue; }
      // $(( )), (( )) and $[ ]: arithmetic, where << is a shift.
      if (c === "$" && nx === "(" && s.charAt(i + 2) === "(") { push("M"); i += 2; continue; }
      if (c === "$" && nx === "(") { push("$"); i++; continue; }
      if (c === "(" && nx === "(") { push("M"); i++; continue; }
      if (c === "$" && nx === "{") { BR[sp] = (BR[sp] ?? 0) + 1; i++; continue; }
      if (c === "}" && (BR[sp] ?? 0) > 0) { BR[sp] = (BR[sp] ?? 0) - 1; continue; }
      if (c === "$" && nx === "[") { SQ[sp] = (SQ[sp] ?? 0) + 1; i++; continue; }
      if (c === "]" && (SQ[sp] ?? 0) > 0) { SQ[sp] = (SQ[sp] ?? 0) - 1; continue; }
      if (c === "`") { if (T[sp] === "`") pop(); else push("`"); continue; }
      if (c === "(") { P[sp] = (P[sp] ?? 0) + 1; continue; }
      if (c === ")") {
        if ((P[sp] ?? 0) > 0) P[sp] = (P[sp] ?? 0) - 1;
        else if (sp > 0 && T[sp] === "M" && nx === ")") { pop(); i++; }
        else if (sp > 0 && T[sp] === "$") pop();
        continue;
      }
      if (c === "<" && nx === "<") {
        if (s.charAt(i + 2) === "<") { i += 2; continue; }
        // A here-doc opens only at the top of a command: not inside ${ },
        // arithmetic or a ( ); inside a $( ) or backtick only when that
        // stays open past the line (x=$(cat <<EOF ... EOF\n)).
        // In arithmetic, << and a number is a shift ($((1<<2))).
        if ((T[sp] === "M" || (SQ[sp] ?? 0) > 0) && /^[ \t]*[0-9]/.test(s.slice(i + 2, i + 66))) { i++; continue; }
        if ((BR[sp] ?? 0) > 0 || (SQ[sp] ?? 0) > 0 || (P[sp] ?? 0) > 0 || T[sp] === "M") { unsure = true; return false; }
        if (sp > 0 && (HL === 0 || sp < HL)) HL = sp;
        let rest = s.slice(i + 2, i + 514);
        let off = 2;
        let st = false;
        if (rest.startsWith("-")) { st = true; rest = rest.slice(1); off++; }
        const ws = (/^[ \t]*/.exec(rest) ?? [""])[0].length;
        off += ws;
        rest = rest.slice(ws);
        let d = "";
        let qt = false;
        let len = 0;
        const mq = /^'[A-Za-z_][A-Za-z0-9_]*'/.exec(rest) ?? /^"[A-Za-z_][A-Za-z0-9_]*"/.exec(rest);
        if (mq) {
          d = mq[0].slice(1, -1); qt = true; len = mq[0].length;
        } else {
          const mu = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
          if (mu) { d = mu[0]; len = mu[0].length; }
        }
        if (d === "" || !term(rest.charAt(len))) { unsure = true; return false; }
        PD.push(d); PQ.push(qt); PS.push(st);
        i += off + len - 1;
        continue;
      }
    }
    return false;
  };
  let cont = false;
  for (let i = 0; i < L.length; i++) {
    cont = scan(L[i]!);
    if (cont || PD.length === 0) continue;
    // The bodies follow this line, in the order the here-docs were opened.
    for (let k = 0; k < PD.length; k++) {
      let found = false;
      while (i < L.length - 1) {
        i++;
        const t = PS[k] ? L[i]!.replace(/^\t+/, "") : L[i]!;
        body[i] = true;
        qd[i] = PQ[k]!;
        bid[i] = nb + k;
        // An unquoted body runs only its $( ), backticks and the lines a
        // trailing backslash joins: without them it is data too.
        if (!PQ[k] && t !== PD[k] && /\$\(|`|\\$/.test(L[i]!)) runs[nb + k] = true;
        if (t === PD[k]) { delim[i] = true; found = true; break; }
        // A line that starts with the delimiter but is not it (EOF) inside
        // $( ), EOF; ..., EOF followed by a space) may end the here-doc for
        // some shell: unsure, so every line is read as code.
        if (t.startsWith(PD[k]!)) unsure = true;
      }
      if (!found) unsure = true;
    }
    nb += PD.length;
    PD = []; PQ = []; PS = [];
  }
  if (sp !== 0 || Q[0] !== "" || cont) unsure = true;
  if (unsure) return L;
  let outside = "";
  let varcmd = false;
  for (let i = 0; i < L.length; i++) {
    if (body[i]) continue;
    outside += ` ${L[i]} `;
    // A command word that is a variable or a glob ($SHELL, "$X", /bin/[s]h)
    // can be a shell.
    if (/(^|[;&|(])[ \t]*"?\$[A-Za-z_{(]/.test(L[i]!) || cmdGlob(L[i]!)) varcmd = true;
  }
  // An ANSI-C word with an escape ($'\x62ash') can spell any program.
  const ansic = /\$'[^']*\\/.test(outside);
  outside = asciiLower(outside).replace(/["'\\]/g, "").replace(/[;&|()`$<>\t]/g, " ");
  const shellword = ansic || varcmd || new RegExp(`(^|[ /])(${HEREDOC_SHELL_WORDS})( |$)`).test(outside);
  const out: string[] = [];
  for (let i = 0; i < L.length; i++) {
    if (body[i] && (delim[i] || (!shellword && (qd[i] || !runs[bid[i]!])))) continue;
    out.push(L[i]!);
  }
  return out;
}

/**
 * One simple command per element. A $( ) or backtick substitution is its own
 * command (it runs) and stands in its outer command as one word, so
 * `echo "$(date) rm -rf /"` and `rm -rf $(true) ~` read as written. Outside
 * quotes ; | & ( ) { } and newlines split; inside double quotes only a
 * substitution does; inside single quotes nothing does. Line continuations
 * join lines. (The second awk of the bash.)
 */
function simpleCommands(line: string): string[] {
  const n = line.length;
  let d = 0;
  const q: string[] = [""];
  const buf: string[] = [""];
  const typ: string[] = [""];
  const par: number[] = [0];
  const bd: number[] = [0];
  let extra = "";
  for (let i = 0; i < n; i++) {
    const c = line.charAt(i);
    const cq = q[d]!;
    const nx = line.charAt(i + 1);
    if (c === "\\" && cq !== "'") {
      // A line continuation joins (r\<newline>m is rm).
      if (nx === "\n") { i++; continue; }
      buf[d] += c + nx; i++; continue;
    }
    if (cq === "'") { if (c === "'") q[d] = ""; buf[d] += c; continue; }
    // $'...' (ANSI-C): a backslash escapes the next character, so \' does not
    // close it (the backslash case above already copied escapes).
    if (cq === "A") { if (c === "'") q[d] = ""; buf[d] += c; continue; }
    if (c === "$" && nx === "'") { q[d] = "A"; buf[d] += "$'"; i++; continue; }
    // ${...} stays one word, but what is inside is code: a $( ) or backtick in
    // it (${x:-$(rm -rf ~)}) is its own command.
    if (c === "$" && nx === "{") { bd[d] = (bd[d] ?? 0) + 1; buf[d] += "${"; i++; continue; }
    if (c === "}" && (bd[d] ?? 0) > 0) { bd[d]! -= 1; buf[d] += "}"; continue; }
    if ((c === "$" && nx === "(") || (c === "`" && typ[d] !== "`")) {
      if (c === "$") i++;
      d++; q[d] = ""; buf[d] = ""; par[d] = 0; bd[d] = 0; typ[d] = c === "`" ? "`" : "$";
      continue;
    }
    if (c === "`" && typ[d] === "`" && cq === "") {
      extra += buf[d] + "\n"; d--; buf[d] += "__AXF_SUB__";
      continue;
    }
    if (cq === '"') { if (c === '"') q[d] = ""; buf[d] += c; continue; }
    if (c === "'" || c === '"') { q[d] = c; buf[d] += c; continue; }
    if (c === "{" && nx === "}") { buf[d] += "{}"; i++; continue; }
    if (c === "(") { par[d]! += 1; buf[d] += "\n"; continue; }
    if (c === ")") {
      if (par[d]! > 0) { par[d]! -= 1; buf[d] += "\n"; continue; }
      if (d > 0 && typ[d] === "$") { extra += buf[d] + "\n"; d--; buf[d] += "__AXF_SUB__"; continue; }
      buf[d] += "\n";
      continue;
    }
    if (";|&{}\r\n".includes(c)) { buf[d] += "\n"; continue; }
    buf[d] += c;
  }
  let open = d > 0;
  for (let k = 0; k <= d; k++) if (q[k] !== "") open = true;
  while (d > 0) { extra += buf[d] + "\n"; d--; }
  const lines = (buf[0] + "\n" + extra).split("\n");
  // A quote left open, or a shell, interpreter or wrapper word anywhere
  // (bash <<< "...", sh -c "...", source <(echo ...), ... | sh): the quoted
  // text may run too, so it is also read with every quote dropped and split
  // on every separator, and a leading echo or printf (whose output a shell
  // would run) is dropped.
  const t = asciiLower(line).replace(/["'\\]/g, "").replace(/[;&|()`$<>{}\t\r\n]/g, " ");
  const sw = new RegExp(`[ /](${SHELL_WORDS}) `).test(` ${t} `) || /\$'[^']*\\/.test(line);
  if (open || sw) {
    const fb = line.replace(/["'\\]/g, "").replace(/[;&|(){}<>`\r]/g, "\n");
    for (const f of fb.split("\n")) {
      const x = f.replace(/^[ \t]+/, "").replace(/^(echo|printf)([ \t]+-[A-Za-z]+)*[ \t]+/, "");
      if (x !== "") lines.push(x);
    }
  }
  return lines.map((s) => s.replace(/^[ \t\r\f\v]*!/, ""));
}

/** M[i] = the index of the } closing the { at i, or -1. */
function matchBraces(w: string): number[] {
  const M: number[] = new Array<number>(w.length).fill(-1);
  const S: number[] = [];
  for (let i = 0; i < w.length; i++) {
    const c = w.charAt(i);
    if (c === "{") S.push(i);
    else if (c === "}" && S.length > 0) M[S.pop()!] = i;
  }
  return M;
}

function oddQuotes(x: string): boolean {
  return (x.split('"').length - 1) % 2 === 1 || (x.split("'").length - 1) % 2 === 1;
}

/** A word too big to expand: as a glob (each outermost closed list but ${...} as *), then its pieces. */
function braceOverWord(w: string): string {
  const M = matchBraces(w);
  let out = "";
  let start = 0;
  let i = 0;
  while (i < w.length) {
    if (w.charAt(i) === "{" && M[i]! >= 0) {
      if (i > 0 && w.charAt(i - 1) === "$") { i = M[i]! + 1; continue; }
      out += `${w.slice(start, i)}*`;
      i = M[i]! + 1;
      start = i;
      continue;
    }
    i++;
  }
  return `${out}${w.slice(start)} ${w.replace(/[{},]/g, " ")}`;
}

/** The expansion of one word, or null when it is too big (over 64 words, or a queue past 256). */
function expandWord(w: string): string | null {
  const Q: string[] = [w];
  const QF: number[] = [0];
  let h = 0;
  const words: string[] = [];
  while (h < Q.length) {
    const cur = Q[h]!;
    const from = QF[h]!;
    h++;
    let found = false;
    const M = matchBraces(cur);
    for (let i = from; i < cur.length; i++) {
      if (cur.charAt(i) !== "{") continue;
      const j = M[i]!;
      if (j < 0) break;
      if (i > 0 && cur.charAt(i - 1) === "$") { i = j; continue; }
      const bodyText = cur.slice(i + 1, j);
      const alts: string[] = [];
      let d = 0;
      let alt = "";
      for (const c of bodyText) {
        if (c === "{") d++;
        if (c === "}") d--;
        if (c === "," && d === 0) { alts.push(alt); alt = ""; } else alt += c;
      }
      const pre = cur.slice(0, i);
      const post = cur.slice(j + 1);
      if (alts.length === 0) {
        // A sequence {x..y} reads as *.
        if (/^[^{}]*\.\.[^{}]*$/.test(bodyText)) { Q.push(`${pre}*${post}`); QF.push(i + 1); found = true; break; }
        continue;
      }
      alts.push(alt);
      for (const x of alts) { Q.push(pre + x + post); QF.push(i); }
      found = true;
      // awk's qn - h: the queue past the one being read.
      if (Q.length - h - 1 > 256) return null;
      break;
    }
    if (!found) {
      words.push(cur);
      if (words.length > 64) return null;
    }
  }
  const out = words.join(" ");
  if (oddQuotes(out) && !oddQuotes(w)) return w;
  return out;
}

/**
 * True when the command has more brace lists than BRACE_MAX_GROUPS (counted
 * as "{"), too many to expand. A here-doc body that is data does not count.
 */
function braceOver(cmd: string): boolean {
  if (!cmd.includes("{")) return false;
  const count = (x: string): number => x.split("{").length - 1;
  if (count(cmd) <= BRACE_MAX_GROUPS) return false;
  if (!cmd.includes("<<")) return true;
  return count(dropHereDocBodies(cmd).join("\n")) > BRACE_MAX_GROUPS;
}

/**
 * Each word's brace lists expanded the way the shell will, word by word:
 * ~/{tmp,cache} is ~/tmp ~/cache, ~/{,x} includes ~/ itself, two lists
 * combine (axo{n,}flo{w,}), lists nest ({{~,a},b}), and a sequence {x..y}
 * reads as *. ${...} is left alone. A word that would expand to more than 64
 * words, or that is longer than 512 characters, is read as a glob (each
 * outermost list as *) plus its pieces, a superset the checks still see. A
 * command with more than BRACE_MAX_GROUPS lists is not expanded: its braces
 * and commas read as spaces, and the callers ask (braceOver). A word whose
 * expansion would leave a quote open is left as written.
 */
export function braceExpand(c: string): string {
  if (!/\{[\s\S]*\}/.test(c)) return c;
  if (braceOver(c)) return c.replace(/[{},]/g, " ");
  const emit = (w: string): string => {
    if (!w.includes("{")) return w;
    if (w.length > 512) return braceOverWord(w);
    const e = expandWord(w);
    return e === null ? braceOverWord(w) : e;
  };
  let out = "";
  let ws = 0;
  for (let p = 0; p < c.length; p++) {
    const ch = c.charAt(p);
    if (" \t\n;|&()<>`".includes(ch)) { out += emit(c.slice(ws, p)) + ch; ws = p + 1; }
  }
  return out + emit(c.slice(ws));
}

function catastrophicReasonDepth(depth: number, ifsCmd: string, home: string, st: ScanState): string | null {
  // Past the size budget the hook asks (SLOW_RULE): at any depth, the whole
  // command; at the top, before any per-word work, its size and its words.
  if (ifsCmd.length > CHECK_MAX_BYTES) return SLOW_RULE;
  if (depth === 0 && sizeOver(ifsCmd) !== null) return SLOW_RULE;
  // $IFS and ${IFS} split words like a space (rm${IFS}-rf${IFS}~).
  const rawCmd = ifsCmd.split("${IFS}").join(" ").split("$IFS").join(" ");
  const squeezed = rawCmd.replace(/[ \t]/g, "");
  if (squeezed.includes(":(){:|:&};:") || squeezed.includes(":(){:|:};:")) return "a fork bomb";
  if (forkBomb(rawCmd)) return "a fork bomb";
  if (/>[ \t\r\f\v]*\/dev\/(r?disk[0-9]|sd[a-z]|hd[a-z]|nvme[0-9]|xvd[a-z]|vd[a-z]|mmcblk[0-9]|mapper\/|dm-[0-9])/.test(rawCmd)) {
    return "a raw write to a disk device";
  }
  // ${HOME}, ${HOME:?}, ${HOME:-x} ... all name the home directory: write them
  // as $HOME before the split below cuts the braces apart.
  // ${HOME%/}, ${HOME#x}, ${HOME/x/y}, ${HOME^}, ${HOME,} ... read as $HOME
  // too (B5): a superset, so a change that could still name home is caught.
  let cmd = rawCmd.replace(HOME_PARAM, () => "$HOME").replace(TRAILING_NEWLINES, "");
  // A backslash at the very end escapes nothing: bash drops it, so
  // `rm -rf ~\` is `rm -rf ~` (B4).
  cmd = dropTrailingBackslash(cmd);
  const bover = braceOver(cmd);
  // Here-doc bodies that are data are dropped on the command as written,
  // before brace expansion: bash reads a delimiter literally (<<'A{B,C}' ends
  // at a line A{B,C}, never at AB), and a delimiter that is not a plain name
  // leaves the whole command to be read as code.
  cmd = dropHereDocBodies(cmd).join("\n").replace(TRAILING_NEWLINES, "");
  // Expand brace lists the way the shell will, so a { } list is not read as
  // a group.
  cmd = braceExpand(cmd);
  // A relative target in a known working directory is read by
  // protectedInCwd (B1).
  st.cdProtected = "";
  st.pipeProtected = "";
  // An ask (CLIMB_RULE) is remembered: a later command may still be denied.
  let asked: string | null = null;
  for (const seg of simpleCommands(cmd)) {
    if (seg === "") continue;
    if (outOfTime()) return SLOW_RULE;
    const reason = catastrophicSegment(depth, seg, home, st);
    if (reason === CLIMB_RULE) asked = CLIMB_RULE;
    else if (reason !== null) return reason;
    // Remember a protected path a lister prints (echo ~, ls /, an unfiltered
    // find ~), for `... | xargs rm -rf` in the next command.
    st.pipeProtected = listsProtected(seg, home);
    // Track `cd <protected>` (a bare cd goes home) for a later rm -rf *.
    const words = readWords(seg.replace(/["']/g, ""));
    const first = (words[0] ?? "").replace(/^\\/, "");
    const arg = words[1] ?? "";
    if (first === "cd" || first === "pushd") {
      st.cdProtected = arg === "" || protectedTarget(arg, home) ? arg || "~" : "";
      st.cwd = arg === "" ? "~" : resolveFrom(arg, st.cwd);
      st.cwdFromCd = true;
    }
  }
  // Too many brace lists to expand: nothing above denied, so ask.
  if (bover) return SLOW_RULE;
  return asked;
}

/**
 * OpenClaw drops a trailing `</arg_value>>` (a malformed XML tool-call
 * suffix) from `command` and `workdir` after the hooks run, before the exec
 * tool starts the command (stripMalformedXmlArgValueSuffix). The checks read
 * the value the tool will run.
 */
function hostStrip(v: string): string {
  return v.includes("</arg_value>") ? v.replace(/<\/arg_value>>+$/, "") : v;
}

/** True for OpenClaw's shell tools (exec, bash, shell), ignoring case. */
export function isShellTool(toolName: string): boolean {
  return typeof toolName === "string" && SHELL_TOOLS.has(toolName.trim().toLowerCase());
}

/** The shell command of an OpenClaw tool call, or "" when it is not a shell call. */
export function shellCommandOf(toolName: string, params: Record<string, unknown> | undefined): string {
  if (!isShellTool(toolName)) return "";
  const cmd = params?.["command"] ?? params?.["cmd"];
  return typeof cmd === "string" ? hostStrip(cmd) : "";
}

/** The working directory a shell call names, as the tool will read it ("" for none). */
export function shellWorkdirOf(params: Record<string, unknown> | undefined): string {
  const wd = params?.["workdir"] ?? params?.["cwd"];
  return typeof wd === "string" ? hostStrip(wd) : "";
}

/**
 * Why a shell call's input cannot be read for sure, or null. The port of
 * #154's fail-closed reading: what the checks cannot read as one command
 * string is blocked, never allowed unchecked.
 *   - the parameters are not a plain object (OpenClaw hands a hook {} for
 *     those and runs the original);
 *   - a command that is not a string;
 *   - `command` and `cmd` are both there and differ (which one runs is the
 *     tool's choice, not ours);
 *   - a NUL in the command or the working directory (no shell reads past it
 *     the way the checks do).
 */
export function shellInputProblem(toolName: string, params: unknown): string | null {
  if (isProcessTool(toolName)) return processInputProblem(params);
  if (!isShellTool(toolName)) return null;
  if (params === null || typeof params !== "object" || Array.isArray(params)) return "the tool parameters are not an object";
  const p = params as Record<string, unknown>;
  const c = p["command"];
  const d = p["cmd"];
  if (c !== undefined && typeof c !== "string") return "the command is not a string";
  if (d !== undefined && typeof d !== "string") return "the command is not a string";
  if (typeof c === "string" && typeof d === "string" && c !== d) return "the call names two different commands";
  // No command at all runs nothing (OpenClaw's exec refuses it: "Provide a
  // command to start"), so it is left to the tool and the policy check.
  const cmd = typeof c === "string" ? c : typeof d === "string" ? d : "";
  for (const k of ["workdir", "cwd"]) {
    const w = p[k];
    if (w !== undefined && typeof w !== "string") return "the working directory is not a string";
    if (typeof w === "string" && w.includes("\u0000")) return "the working directory holds a NUL character";
  }
  if (cmd.includes("\u0000")) return "the command holds a NUL character";
  return null;
}

/** The process tool's input: each text it sends must be a string (B2), with no NUL. */
function processInputProblem(params: unknown): string | null {
  if (params === null || typeof params !== "object" || Array.isArray(params)) return "the tool parameters are not an object";
  const p = params as Record<string, unknown>;
  for (const k of ["data", "text", "literal"]) {
    const v = p[k];
    if (v !== undefined && typeof v !== "string") return `the ${k} to send is not a string`;
    if (typeof v === "string" && v.includes("\u0000")) return `the ${k} to send holds a NUL character`;
  }
  for (const k of ["keys", "hex"]) {
    const v = p[k];
    if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== "string"))) return `the ${k} to send are not a list of strings`;
  }
  return null;
}

/** The reason when the call is a catastrophic shell command; null otherwise. */
export function catastrophicReason(
  toolName: string,
  params: Record<string, unknown> | undefined,
  home: string = os.homedir(),
): string | null {
  // The process tool writes text to a running shell's stdin (B2): each text
  // it would send is read as a command.
  if (isProcessTool(toolName)) {
    // Each text is read joined to the session's unfinished line, so a
    // command split across writes (`rm -rf ` then `~\n`) is read whole.
    // A reading that cannot be checked is asked, unless the other one denies.
    let ask = false;
    let climb: string | null = null;
    let pending = processPending(params);
    for (const text of processSessionTexts(params)) {
      pending += text;
      if (pending.length > CHECK_MAX_CMD_BYTES) { ask = true; break; }
      const t = pending.replace(TRAILING_NEWLINES, "");
      if (t.trim() === "") continue;
      const r = readBothWays(t, home, () => ({ cdProtected: "", pipeProtected: "", cwd: "", cwdFromCd: false }));
      if (r === SLOW_RULE) ask = true;
      else if (r === CLIMB_RULE) climb = CLIMB_RULE;
      else if (r !== null) return r;
    }
    // A line that holds anything but typed printable characters (#226: a
    // line-editing or control key, a paste, a Tab, a zero-width or combining
    // character) cannot be read as the shell will run it, so the call that
    // ends it is asked.
    const tr = trackProcessLine(processLineUnknown(params), processSegments(params));
    // A typed line bash's history expansion can rewrite (#229: `^x^`, `!!`,
    // `!$`, `fc -s`) runs a command this never read, so the call that ends
    // it is asked.
    if (!ask && !tr.askOnEnd) {
      const lines = (processPending(params) + processSessionTexts(params).join("")).split(/[\r\n]/);
      lines.pop();
      if (lines.some(historyRewrites)) ask = true;
    }
    return ask || tr.askOnEnd ? SLOW_RULE : climb;
  }
  // Trailing newlines carry no command (the bash reads the command with $( ),
  // which drops them).
  const cmd = shellCommandOf(toolName, params).replace(TRAILING_NEWLINES, "");
  if (cmd === "") return null;
  const wd = shellWorkdirOf(params);
  const cwd = /^(\/|~|\$HOME|\$\{HOME\})/.test(wd) ? resolveFrom(wd, "") : "";
  return readBothWays(cmd, home, () => ({ cdProtected: "", pipeProtected: "", cwd, cwdFromCd: false }));
}

/**
 * The seatbelt's answer for a command read twice: as bash parses it, and as
 * NFKC (APFS folds compatibility forms in names: /Uſers is /Users). NFKC also
 * turns fullwidth punctuation into shell syntax bash never sees (＂ is a
 * literal to bash), so neither reading alone decides: the more restrictive
 * answer stands (a deny over an ask over an allow).
 */
function readBothWays(cmd: string, home: string, fresh: () => ScanState): string | null {
  const asParsed = catastrophicReasonDepth(0, cmd, home, fresh());
  const folded = cmd.normalize("NFKC");
  if (folded === cmd) return asParsed;
  return mostRestrictive(asParsed, catastrophicReasonDepth(0, folded, home, fresh()));
}

/** A deny over an ask over an allow; the first of two equals. */
function mostRestrictive(a: string | null, b: string | null): string | null {
  if (a !== null && !isAskRule(a)) return a;
  if (b !== null && !isAskRule(b)) return b;
  if (a === SLOW_RULE || b === SLOW_RULE) return SLOW_RULE;
  return a ?? b;
}

/**
 * Each process session's unfinished line: the text written since its last
 * carriage return or line feed, kept so the next write is read joined to it.
 * Bounded: CHECK_MAX_CMD_BYTES + 1 characters per session (past the cap every
 * later write to that line is asked) and PROCESS_SESSIONS_MAX sessions
 * (the oldest is dropped first).
 */
const PROCESS_LINES = new Map<string, { raw: string; unknown: boolean }>();
const PROCESS_SESSIONS_MAX = 256;

function processSessionKey(params: Record<string, unknown> | undefined): string {
  const sid = params?.["sessionId"];
  return typeof sid === "string" ? sid : "";
}

/** The session's unfinished line, read only. */
function processPending(params: Record<string, unknown> | undefined): string {
  return PROCESS_LINES.get(processSessionKey(params))?.raw ?? "";
}

/** Whether the session's unfinished line can no longer be read as typed, read only. */
function processLineUnknown(params: Record<string, unknown> | undefined): boolean {
  return PROCESS_LINES.get(processSessionKey(params))?.unknown ?? false;
}

/**
 * The characters a command word may hold and still be read as written
 * (#229 R3): any other character (`{ } , * ? [ ] $ ~` and the like) can
 * expand into another command, `fc` included, so the line is asked.
 */
const HISTORY_SAFE_COMMAND_WORD = /^[A-Za-z0-9._/+:@%-]+$/;

/** Command words outside the whitelist that are themselves a known command: `test` and bash's conditional. */
const HISTORY_SAFE_COMMAND_NAMES = new Set(["[", "[["]);

/** Words that run the next word as the command (bash and zsh precommands, keywords). */
const HISTORY_CMD_PREFIXES = new Set([
  "builtin", "command", "time", "exec", "nohup", "noglob", "nocorrect", "-", "!",
  "if", "then", "else", "elif", "do", "while", "until", "{",
]);

/**
 * Whether a typed line's command words can re-run history (#229), read
 * after quotes and backslashes are removed:
 * - `fc` as a whole word anywhere (also `x=fc`, so an alias for it);
 * - zsh's `r` as the first word of a command;
 * - a command word with any character outside HISTORY_SAFE_COMMAND_WORD
 *   (brace expansion, a glob, `$`, `~`), which can expand into either;
 * - text that runs later (after `eval`, `alias`, `trap` or `bind`, in a
 *   PROMPT_COMMAND or PS0-PS4 value, or in a zsh hook or TRAP function)
 *   with any word outside the whitelist, or the bare word `r`.
 * A command starts at the line's start or after `;`, `&`, `|`, `(`, `{`,
 * `}`, `)` or a backquote, past precommands, keywords, options and
 * assignments.
 */
function historyCommandWords(plain: string): boolean {
  if (/(?:^|[\s;&|(){}<>`=])fc(?=$|[\s;&|(){}<>`])/.test(plain)) return true;
  let start = true;
  // Once text that runs LATER has begun (eval, alias, trap, a prompt hook),
  // every later word is checked like a command word (#229 R3 round 4).
  let deferred = false;
  for (const tok of plain.match(/[;&|(){}`]|[^\s;&|(){}`]+/g) ?? []) {
    if (tok.length === 1 && ";&|(){}`".includes(tok) && tok !== "{") { start = true; continue; }
    if (deferred) {
      if (!historyDeferredWordSafe(tok)) return true;
      continue;
    }
    const hook = HISTORY_DEFERRED_ASSIGNMENT.exec(tok);
    if (hook !== null) {
      deferred = true;
      if (!historyDeferredWordSafe(tok.slice(hook[0].length))) return true;
      continue;
    }
    if (HISTORY_DEFERRED_HOOK.test(tok)) { deferred = true; continue; }
    if (!start) continue;
    if (HISTORY_CMD_PREFIXES.has(tok) || tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    if (tok === "r" || (!HISTORY_SAFE_COMMAND_NAMES.has(tok) && !HISTORY_SAFE_COMMAND_WORD.test(tok))) return true;
    if (HISTORY_DEFERRED_COMMANDS.has(tok)) deferred = true;
    start = false;
  }
  return false;
}

/** Commands whose later words run as a command later: eval now, alias and trap when used. */
const HISTORY_DEFERRED_COMMANDS = new Set(["eval", "alias", "trap", "bind"]);

/** Assignments whose value bash runs or expands at each prompt. */
const HISTORY_DEFERRED_ASSIGNMENT = /^(?:PROMPT_COMMAND|PS0|PS1|PS2|PS4)(?:\[[^\]]*\])?\+?=/;

/** zsh hooks that run at each prompt or command, and zsh's TRAP functions. */
const HISTORY_DEFERRED_HOOK = /^(?:precmd|preexec|chpwd|periodic|zshaddhistory)(?:_functions)?(?:\+?=|$)|^TRAP[A-Z0-9]+$/;

/**
 * Whether a word of text that runs later reads as written: split on `=`
 * (an alias or assignment), each part is empty or a whitelisted command
 * word, and none is zsh's `r`.
 */
function historyDeferredWordSafe(word: string): boolean {
  return word.split("=").every((part) => part === "" ||
    (part !== "r" && (HISTORY_SAFE_COMMAND_NAMES.has(part) || HISTORY_SAFE_COMMAND_WORD.test(part))));
}

/**
 * Whether bash's history expansion can rewrite a typed interactive line
 * (#229): a line whose command words can re-run history
 * (historyCommandWords; a line that starts with `^`, quick substitution, has
 * `^` in its command word and is asked there), or that holds a `!`
 * designator outside single quotes and not escaped with a backslash. A `!`
 * followed by a blank, `=`, `(` or a double quote, or at the end of the
 * line, is not expanded by bash and is not counted.
 */
export function historyRewrites(line: string): boolean {
  if (historyCommandWords(line.replace(/['"\\]/g, ""))) return true;
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line.charAt(i);
    if (quote === "'") {
      if (c === "'") quote = "";
      continue;
    }
    if (c === "\\") { i++; continue; }
    if (c === '"') { quote = quote === '"' ? "" : '"'; continue; }
    if (c === "'" && quote === "") { quote = "'"; continue; }
    if (c === "!") {
      const n = line.charAt(i + 1);
      if (n !== "" && n !== " " && n !== "\t" && n !== "=" && n !== "(" && n !== '"') return true;
    }
  }
  return false;
}

/** A run of bytes a process call sends; `paste` for a bracketed paste. */
export interface ProcessSegment { bytes: string; paste: boolean }

const ESC = "\x1b";

/** Characters a line cannot hold and still be read as typed: non-ASCII controls, format, zero-width, combining, separators, unassigned and lone surrogates. */
const UNCHECKABLE_CHAR = /[\p{M}\p{C}\p{Z}]/u;

/**
 * Whether each line a process call touches can be read as the shell will
 * run it (#226). A line built only from typed printable characters can; any
 * line-editing or control key (BSpace, DEL, C-h, C-u, C-w, C-c, the arrows,
 * ESC, ...), a Tab, a paste, or a zero-width or combining character makes it
 * `unknown`, and the line is asked when it ends. A paste's own line breaks
 * do not end the line (a shell inserts them), but they are asked at once,
 * since a shell without bracketed paste runs them. On a line already
 * unknown, any further control key, ESC or Tab is asked as well, since some
 * end a line without a line break (keypad Enter, C-o). Nothing is modelled,
 * so nothing resets an unknown line but its end.
 */
export function trackProcessLine(unknown: boolean, segments: ProcessSegment[]): { unknown: boolean; askOnEnd: boolean } {
  let u = unknown;
  let askOnEnd = false;
  for (const seg of segments) {
    if (seg.paste) {
      if (seg.bytes !== "") u = true;
      if (/[\r\n]/.test(seg.bytes)) askOnEnd = true;
      continue;
    }
    for (const ch of seg.bytes) {
      if (ch === "\r" || ch === "\n") {
        if (u) askOnEnd = true;
        u = false;
        continue;
      }
      const code = ch.codePointAt(0)!;
      if (code >= 0x20 && code < 0x7f) continue;
      if (UNCHECKABLE_CHAR.test(ch)) {
        // On a line already unknown, another key may itself end the line
        // (keypad Enter, C-o, C-x C-e), so it is asked like an end.
        if (u) askOnEnd = true;
        u = true;
      }
    }
  }
  return { unknown: u, askOnEnd };
}

/**
 * The fields each process action sends, in OpenClaw 2026.6.6. An action
 * that sends nothing reads nothing; an action this does not know reads every
 * field.
 */
const PROCESS_ACTION_FIELDS: Record<string, string> = {
  write: "data",
  paste: "text",
  "send-keys": "literal hex keys",
  submit: "",
  list: "", poll: "", log: "", kill: "", clear: "", remove: "",
};

/** Whether the call's action sends `field`. */
function processFieldSent(params: Record<string, unknown> | undefined, field: string): boolean {
  const action = params?.["action"];
  if (typeof action !== "string" || !Object.prototype.hasOwnProperty.call(PROCESS_ACTION_FIELDS, action)) return true;
  return PROCESS_ACTION_FIELDS[action]!.split(" ").includes(field);
}

/**
 * The bytes a process call sends, as OpenClaw encodes them: only the fields
 * its action sends (`data` for write, `text` for paste, `literal`, the `hex`
 * bytes and the `keys` for send-keys, and `submit`'s carriage return).
 */
export function processSegments(params: Record<string, unknown> | undefined): ProcessSegment[] {
  const out: ProcessSegment[] = [];
  for (const k of ["data", "text"]) {
    const v = params?.[k];
    if (typeof v === "string" && processFieldSent(params, k)) out.push({ bytes: v, paste: k === "text" && params?.["bracketed"] !== false });
  }
  let keys = typeof params?.["literal"] === "string" && processFieldSent(params, "literal") ? (params["literal"] as string) : "";
  const hex = params?.["hex"];
  if (Array.isArray(hex) && processFieldSent(params, "hex")) {
    for (const raw of hex) {
      if (typeof raw !== "string") continue;
      const h = raw.trim().toLowerCase().replace(/^0x/, "");
      if (/^[0-9a-f]{1,2}$/.test(h)) keys += String.fromCharCode(parseInt(h, 16));
    }
  }
  const ks = params?.["keys"];
  if (Array.isArray(ks) && processFieldSent(params, "keys")) for (const raw of ks) if (typeof raw === "string") keys += processKeyBytes(raw);
  if (keys !== "") out.push({ bytes: keys, paste: false });
  if (params?.["action"] === "submit") out.push({ bytes: "\r", paste: false });
  return out;
}

const PROCESS_KEY_SEQ = new Map<string, string>([
  ["enter", "\r"], ["return", "\r"], ["tab", "\t"], ["escape", ESC], ["esc", ESC], ["space", " "],
  ["bspace", "\x7f"], ["backspace", "\x7f"],
  ["up", `${ESC}[A`], ["down", `${ESC}[B`], ["right", `${ESC}[C`], ["left", `${ESC}[D`],
  ["home", `${ESC}[1~`], ["end", `${ESC}[4~`],
  ["pageup", `${ESC}[5~`], ["pgup", `${ESC}[5~`], ["ppage", `${ESC}[5~`],
  ["pagedown", `${ESC}[6~`], ["pgdn", `${ESC}[6~`], ["npage", `${ESC}[6~`],
  ["insert", `${ESC}[2~`], ["ic", `${ESC}[2~`], ["delete", `${ESC}[3~`], ["del", `${ESC}[3~`], ["dc", `${ESC}[3~`],
  ["btab", `${ESC}[Z`],
  ["f1", `${ESC}OP`], ["f2", `${ESC}OQ`], ["f3", `${ESC}OR`], ["f4", `${ESC}OS`], ["f5", `${ESC}[15~`],
  ["f6", `${ESC}[17~`], ["f7", `${ESC}[18~`], ["f8", `${ESC}[19~`], ["f9", `${ESC}[20~`], ["f10", `${ESC}[21~`],
  ["f11", `${ESC}[23~`], ["f12", `${ESC}[24~`],
  ["kp/", `${ESC}Oo`], ["kp*", `${ESC}Oj`], ["kp-", `${ESC}Om`], ["kp+", `${ESC}Ok`],
  ["kp7", `${ESC}Ow`], ["kp8", `${ESC}Ox`], ["kp9", `${ESC}Oy`], ["kp4", `${ESC}Ot`], ["kp5", `${ESC}Ou`],
  ["kp6", `${ESC}Ov`], ["kp1", `${ESC}Oq`], ["kp2", `${ESC}Or`], ["kp3", `${ESC}Os`], ["kp0", `${ESC}Op`],
  ["kp.", `${ESC}On`], ["kpenter", `${ESC}OM`],
]);
const PROCESS_MODIFIABLE_KEYS = new Set([
  "up", "down", "left", "right", "home", "end", "pageup", "pgup", "ppage", "pagedown", "pgdn", "npage",
  "insert", "ic", "delete", "del", "dc",
]);

function processCtrlChar(c: string): string | null {
  if (c.length !== 1) return null;
  if (c === "?") return "\x7f";
  const code = c.toUpperCase().charCodeAt(0);
  return code >= 64 && code <= 95 ? String.fromCharCode(code & 31) : null;
}

/** One send-keys token as OpenClaw encodes it (encodeKeyToken, normal cursor mode). */
export function processKeyBytes(raw: string): string {
  const token = raw.trim();
  if (token === "") return "";
  if (token.length === 2 && token.startsWith("^")) {
    const c = processCtrlChar(token.charAt(1));
    if (c !== null) return c;
  }
  let ctrl = false;
  let alt = false;
  let shift = false;
  let rest = token;
  while (rest.length > 2 && rest.charAt(1) === "-") {
    const mod = rest.charAt(0).toLowerCase();
    if (mod === "c") ctrl = true;
    else if (mod === "m") alt = true;
    else if (mod === "s") shift = true;
    else break;
    rest = rest.slice(2);
  }
  const low = rest.toLowerCase();
  if (low === "tab" && shift) return `${ESC}[Z`;
  const base = PROCESS_KEY_SEQ.get(low);
  if (base !== undefined) {
    if (PROCESS_MODIFIABLE_KEYS.has(low) && (ctrl || alt || shift)) {
      const mod = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
      const n = /^\x1b\[(\d+)([~A-Z])$/.exec(base);
      if (n !== null) return `${ESC}[${n[1]};${mod}${n[2]}`;
      const a = /^\x1b\[([ABCDHF])$/.exec(base);
      if (a !== null) return `${ESC}[1;${mod}${a[1]}`;
    }
    return alt ? `${ESC}${base}` : base;
  }
  if (rest.length === 1) {
    let v = rest;
    if (shift && /[a-z]/.test(v)) v = v.toUpperCase();
    if (ctrl) v = processCtrlChar(v) ?? v;
    return alt ? `${ESC}${v}` : v;
  }
  return rest;
}

/** The texts a process call sends, `submit` (a carriage return) included. */
function processSessionTexts(params: Record<string, unknown> | undefined): string[] {
  const out = processTexts(params);
  if (params?.["action"] === "submit") out.push("\r");
  return out;
}

/**
 * After a process call the seatbelt let through: keep the session's new
 * unfinished line. A session that is killed or removed is forgotten.
 */
export function recordProcessInput(toolName: string, params: Record<string, unknown> | undefined): void {
  if (!isProcessTool(toolName)) return;
  const key = processSessionKey(params);
  const action = params?.["action"];
  if (action === "kill" || action === "remove") { PROCESS_LINES.delete(key); return; }
  let pending = processPending(params);
  for (const text of processSessionTexts(params)) pending += text;
  const cut = Math.max(pending.lastIndexOf("\n"), pending.lastIndexOf("\r"));
  let line = cut === -1 ? pending : pending.slice(cut + 1);
  if (line.length > CHECK_MAX_CMD_BYTES) line = line.slice(0, CHECK_MAX_CMD_BYTES + 1);
  const unknown = trackProcessLine(processLineUnknown(params), processSegments(params)).unknown;
  PROCESS_LINES.delete(key);
  if (line === "" && !unknown) return;
  PROCESS_LINES.set(key, { raw: line, unknown });
  if (PROCESS_LINES.size > PROCESS_SESSIONS_MAX) PROCESS_LINES.delete(PROCESS_LINES.keys().next().value!);
}

/**
 * The session's unfinished line as it is now, for one process call: taken
 * before the call's own write is recorded, so a redaction that substitutes the
 * write can be checked against (and recorded on) the line the shell really has
 * (governance.ts, substitutedParamsCheck). Other sessions are not touched.
 */
export function processLineSnapshot(params: Record<string, unknown> | undefined): { key: string; entry: { raw: string; unknown: boolean } | undefined } {
  const key = processSessionKey(params);
  return { key, entry: PROCESS_LINES.get(key) };
}

/** Put one session's unfinished line back as a snapshot found it (undoing a write that never reached the shell). */
export function restoreProcessLine(snapshot: { key: string; entry: { raw: string; unknown: boolean } | undefined }): void {
  PROCESS_LINES.delete(snapshot.key);
  if (snapshot.entry !== undefined) PROCESS_LINES.set(snapshot.key, snapshot.entry);
}

/** Tests only: forget every session's unfinished line. */
export function resetProcessLinesForTests(): void {
  PROCESS_LINES.clear();
}

/** OpenClaw's process tool, which writes to a backgrounded or pty exec session. */
export function isProcessTool(toolName: string): boolean {
  return typeof toolName === "string" && toolName.trim().toLowerCase() === "process";
}

const PROCESS_NAMED_KEYS: Record<string, string> = { enter: "\r", return: "\r", tab: "\t", space: " " };

/**
 * The texts a process call would send to the session, as OpenClaw encodes
 * them, only the fields its action sends: `data` (write), `text` (paste),
 * and for send-keys `literal`, then the
 * `hex` bytes, then the `keys` (enter and return are a carriage return, a
 * one-character key is itself, another named key sends no text, an unknown
 * name is sent as written; ^M and C-m are a carriage return).
 */
export function processTexts(params: Record<string, unknown> | undefined): string[] {
  const out: string[] = [];
  for (const k of ["data", "text"]) {
    const v = params?.[k];
    if (typeof v === "string" && processFieldSent(params, k)) out.push(v);
  }
  let keys = typeof params?.["literal"] === "string" && processFieldSent(params, "literal") ? (params["literal"] as string) : "";
  const hex = params?.["hex"];
  if (Array.isArray(hex) && processFieldSent(params, "hex")) {
    for (const raw of hex) {
      if (typeof raw !== "string") continue;
      const h = raw.trim().toLowerCase().replace(/^0x/, "");
      if (/^[0-9a-f]{1,2}$/.test(h)) keys += String.fromCharCode(parseInt(h, 16));
    }
  }
  const ks = params?.["keys"];
  if (Array.isArray(ks) && processFieldSent(params, "keys")) {
    for (const raw of ks) {
      if (typeof raw !== "string") continue;
      const t = raw.trim();
      const low = t.toLowerCase();
      if (t === "") continue;
      if (low === "^m" || low === "c-m" || low === "ctrl-m" || low === "^j" || low === "c-j") { keys += "\r"; continue; }
      if (PROCESS_NAMED_KEYS[low] !== undefined) { keys += PROCESS_NAMED_KEYS[low]; continue; }
      if (t.length === 1) { keys += t; continue; }
      if (/^(escape|esc|bspace|backspace|up|down|right|left|home|end|pageup|pgup|ppage|pagedown|pgdn|npage|insert|ic|delete|del|dc|f[0-9]+)$/.test(low)) continue;
      if (/^[a-z]-./i.test(t) || t.startsWith("^")) continue;
      keys += t;
    }
  }
  if (keys !== "") out.push(keys);
  return out;
}

export function seatbeltReason(rule: string): string {
  return `AxonFlow seatbelt: blocked a catastrophic command (${rule}). This check runs locally and stays on even when AxonFlow governance is degraded. If you, not the agent, need to run it: create ~/.config/axonflow/seatbelt-off yourself in a terminal, run it, then delete that file.`;
}

/**
 * The file a person creates to switch the seatbelt off: under the account
 * database's home directory, never `$HOME` (a repository's `.env` can set
 * that). There is no environment switch. The file is a protected path, so an
 * agent's write to it is blocked; every call made while it exists is logged.
 */
let seatbeltHomeForTests: string | null = null;

/** Tests only: the home directory seatbeltOffFile() uses (null restores it). */
export function setSeatbeltHomeForTests(home: string | null): void {
  seatbeltHomeForTests = home;
}

export function seatbeltOffFile(home: string = seatbeltHomeForTests ?? realHome()): string {
  return path.join(home, ".config", "axonflow", "seatbelt-off");
}

/** True while seatbelt-off exists as a regular file (not a symlink). */
export function seatbeltOff(home?: string): boolean {
  try {
    return fs.lstatSync(seatbeltOffFile(home)).isFile();
  } catch {
    return false;
  }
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

// --- the shell command as the shell reads it (#136 237510a) -----------------
// The Claude Code plugin's (#136) helpers, ported: one canonical reading of a
// command for every text check, its write verbs, and the commands that reach
// AxonFlow's files without naming one (a find that deletes by a pattern, a
// recursive copy or an extract into the home directory).

/**
 * The command as the shell will read its words: a line continuation joined,
 * $IFS read as a space, $'...' escapes decoded, $"..." read as plain quotes,
 * and every backslash and quote dropped (so --unl''ink, --unl$'\x69'nk,
 * axonflow-openclaw-li\nk.mjs and "--unlink" all read --unlink). Every match
 * on it ignores case. Out of scope: a name built from a variable or an
 * interpreter.
 */
export function canonCommand(c: string): string {
  let t = c.split("\\\n").join("").split("${IFS}").join(" ").split("$IFS").join(" ");
  if (t.includes("$'")) t = ansicDecode(t);
  return t.split('$"').join('"').replace(/\\/g, "").replace(/["']/g, "");
}

/** One simple command per element (split on ; | & ( ) ` and newlines). */
function commandSegments(c: string): string[] {
  return c.split(/[;|&()`\n]/);
}

/**
 * The index of the word a simple command runs, after wrappers, their
 * options, NAME=value assignments and the keywords and braces that open a list.
 */
function commandWordIndex(a: string[]): number {
  let i = 0;
  let wrapper = "";
  for (; i < a.length; i++) {
    const w = a[i]!;
    if (/^(sudo|doas|command|nohup|nice|time|exec|env|xargs|timeout|gtimeout|caffeinate|builtin|busybox|arch|setsid|stdbuf)$/.test(w)) { wrapper = w; continue; }
    if (/^(\{|\}|!|if|then|do|else|elif|while|until)$/.test(w)) continue;
    if (w.startsWith("-")) { if (wrapper === "") break; continue; }
    if (/^[A-Za-z_][\s\S]*=/.test(w)) continue;
    if (/^[0-9]/.test(w)) { if (wrapper === "timeout" || wrapper === "gtimeout" || wrapper === "nice") continue; break; }
    break;
  }
  return i;
}

const WRITE_VERBS = new RegExp(
  "[\\s;&|(`/]((rm|rmdir|mv|cp|ln|touch|tee|chmod|chown|chflags|install|rsync|dd|truncate|mkdir|unlink|patch|tar|unzip|ditto|wget|vim|vi|nvim|ex|ed)\\s" +
  "|(sed|gsed|perl)\\s[^;&|]*-[a-z0-9]*i|g?awk\\s[^;&|]*-i\\s*inplace|curl[^;&|]*\\s(-[a-z]*o|--output|--remote-name)" +
  "|(python[0-9.]*|node|ruby|deno|bun|php|lua|osascript)\\s+(-[a-z]*[ce]|--eval)(\\s|$))",
  "i",
);

/**
 * True when the (canonical) command has a verb or operator that writes
 * files: a redirection; rm, mv, cp, ln, touch, tee, chmod, install, rsync,
 * dd, mkdir, patch, tar, unzip, ditto, wget, an editor; an in-place sed,
 * perl or awk; curl -o/-O/--output; an interpreter given code inline; git
 * with any subcommand but status, log, diff or show.
 */
export function commandWrites(cmd: string): boolean {
  const c = cmd.replace(/[\n\t]/g, " ");
  if (c.includes(">")) return true;
  if (WRITE_VERBS.test(` ${c} `)) return true;
  for (const seg of commandSegments(c)) {
    const ws = readWords(seg);
    let i = commandWordIndex(ws);
    if (i >= ws.length) continue;
    if (asciiLower(ws[i]!.replace(/^[\s\S]*\//, "")) !== "git") continue;
    for (i += 1; i < ws.length; i++) {
      const w = ws[i]!;
      if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"].includes(w)) { i += 1; continue; }
      if (w.startsWith("-")) continue;
      break;
    }
    if (!["", "status", "log", "diff", "show"].includes(asciiLower(ws[i] ?? ""))) return true;
  }
  return false;
}

/**
 * An absolute path with ~, $HOME and ${HOME} expanded, a relative path taken
 * from `cwd`, and ".", ".." and "//" resolved by text (symlinks are not
 * followed); null for a relative path with no cwd. Glob characters are kept.
 */
function normPath(rawPath: string, cwd: string, home: string): string | null {
  let p = firmlink(rawPath);
  if (p === "~" || p === "$HOME" || p === "${HOME}") p = home;
  else if (p.startsWith("~/")) p = `${home}/${p.slice(2)}`;
  else if (p.startsWith("$HOME/")) p = `${home}/${p.slice(6)}`;
  else if (p.startsWith("${HOME}/")) p = `${home}/${p.slice(8)}`;
  if (!p.startsWith("/")) {
    if (cwd === "") return null;
    p = `${cwd}/${p}`;
  }
  const st: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { st.pop(); continue; }
    st.push(part);
  }
  return firmlink(`/${st.join("/")}`);
}

/** The files in AxonFlow's directories that can switch governance off. */
const PROTECTED_NAMES = ["try-registration.json", "user-token.json", "degraded-audit.jsonl", "install-linked", "seatbelt-off", "trusted-env", "throttle-until", "openclaw-plugin-runtime-state.json"];

/** The installed plugin's directory. */
function pluginDir(): string {
  const stateDir = process.env["OPENCLAW_STATE_DIR"] || path.join(os.homedir(), ".openclaw");
  return path.join(stateDir, "extensions", PLUGIN_ID);
}

/** Every file and directory a find or a recursive copy could reach to switch governance off. */
function configPaths(home: string): string[] {
  const out: string[] = [];
  for (const d of protectedDirs(home)) {
    out.push(d);
    for (const f of PROTECTED_NAMES) out.push(`${d}/${f}`);
  }
  out.push(pluginDir());
  return out.map((x) => normPath(x, "", home)).filter((x): x is string => x !== null);
}

/** A shell glob (as `[[ x == $pat ]]` reads it: * also matches /) as a case-insensitive regex. */
function globRegex(pat: string): RegExp {
  const esc = (c: string): string => c.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
  let re = "";
  for (let i = 0; i < pat.length; i++) {
    const c = pat.charAt(i);
    if (c === "*") { re += "[\\s\\S]*"; continue; }
    if (c === "?") { re += "[\\s\\S]"; continue; }
    if (c === "[") {
      let k = i + 1;
      const neg = pat.charAt(k) === "!" || pat.charAt(k) === "^";
      if (neg) k++;
      if (pat.charAt(k) === "]") k++;
      const end = pat.indexOf("]", k);
      if (end !== -1) {
        // Backslashes escaped, a leading ^ literal, then the POSIX classes.
        let body = pat.slice(neg ? i + 2 : i + 1, end).replace(/\\/g, "\\\\");
        if (body.startsWith("^")) body = `\\${body}`;
        if (body.startsWith("]")) body = `\\${body}`;
        body = body.replace(/\[:alpha:\]/g, "a-zA-Z").replace(/\[:digit:\]/g, "0-9").replace(/\[:alnum:\]/g, "a-zA-Z0-9")
          .replace(/\[:upper:\]/g, "A-Z").replace(/\[:lower:\]/g, "a-z").replace(/\[:space:\]/g, " \\t\\n");
        re += `[${neg ? "^" : ""}${body}]`;
        i = end;
        continue;
      }
    }
    re += esc(c);
  }
  return new RegExp(`^${re}$`, "i");
}

/** The first n+1 "/"-separated parts of a path (n "/" kept). */
function cutLevels(x: string, n: number): string {
  return x.split("/").slice(0, n + 1).join("/");
}
/** How many "/" the text has (counted in place: it runs for every word against every protected path). */
function slashes(x: string): number {
  let n = 0;
  for (let i = x.indexOf("/"); i !== -1; i = x.indexOf("/", i + 1)) n++;
  return n;
}

/**
 * True when `p` (a path, or a glob the shell would expand) can name `t` or
 * something under it, or, with `parent`, a directory above it. A wildcard
 * never matches "/" in the shell's expansion, so the pattern is compared one
 * level at a time: cut to as many "/" as the path has, or the path cut to as
 * many as the pattern has. A literal path is the pattern that names itself.
 * Case is ignored. (#136's _axonflow_glob_names.)
 */
function globNames(p: string, t: string, parent = false): boolean {
  const ps = slashes(p);
  const ts = slashes(t);
  // A literal path names itself (case ignored): compared as text, with no
  // regex built per word.
  if (!/[*?[]/.test(p)) {
    if (ps === ts) return asciiLower(p) === asciiLower(t);
    if (ps > ts) return asciiLower(cutLevels(p, ts)) === asciiLower(t);
    if (!parent) return false;
    return asciiLower(p) === asciiLower(cutLevels(t, ps));
  }
  if (ps === ts) return cachedGlob(p).test(t);
  if (ps > ts) return cachedGlob(cutLevels(p, ts)).test(t);
  if (!parent) return false;
  return cachedGlob(p).test(cutLevels(t, ps));
}

/** globRegex, compiled once per pattern (a bounded cache: a call reads many words). */
const GLOB_CACHE = new Map<string, RegExp>();
function cachedGlob(p: string): RegExp {
  let re = GLOB_CACHE.get(p);
  if (re === undefined) {
    if (GLOB_CACHE.size > 4096) GLOB_CACHE.clear();
    re = globRegex(p);
    GLOB_CACHE.set(p, re);
  }
  return re;
}

/**
 * True when a find that deletes or runs a command (-delete, -exec,
 * -execdir, -ok, -okdir; or, `piped`, whose list a later xargs acts on)
 * walks a directory holding AxonFlow's files and its
 * name, path or regex test can match one of them. A negation or alternative
 * (-not, !, -o) or no test at all counts as a match. Case is ignored.
 */
function findReachesConfig(cwd: string, a: string[], home: string, piped = false): boolean {
  let k = 0;
  const roots: string[] = [];
  for (; k < a.length; k++) {
    const w = a[k]!;
    if (w.startsWith("-") || w === "(" || w === "!" || w === ")") break;
    roots.push(w);
  }
  if (roots.length === 0) roots.push(".");
  // A find whose list a later xargs acts on counts as one that deletes.
  let destructive = piped;
  let widen = false;
  const tests: Array<[string, string]> = [];
  for (; k < a.length; k++) {
    const w = a[k]!;
    if (["-delete", "-exec", "-execdir", "-ok", "-okdir"].includes(w)) destructive = true;
    else if (["-not", "!", "-o", "-or"].includes(w)) widen = true;
    else if (FIND_FILTERS.has(w)) { tests.push([w, a[k + 1] ?? ""]); k++; }
  }
  if (!destructive) return false;
  const cands = configPaths(home);
  for (const r of roots) {
    const rn = normPath(r, cwd, home);
    if (rn === null) continue;
    for (const x of cands) {
      // The root, or a glob root (find ~/.c* ...), holds the file.
      if (!(rn === "/" || globNames(rn, x, true))) continue;
      if (widen || tests.length === 0) return true;
      const asWritten = r + x.slice(rn.length);
      for (const [t, pat] of tests) {
        if (t === "-name" || t === "-iname") {
          if (globRegex(pat).test(x.replace(/^[\s\S]*\//, ""))) return true;
        } else if (t === "-regex" || t === "-iregex") {
          let re: RegExp;
          try { re = new RegExp(`^(${pat})$`, "i"); } catch { return true; }
          if (re.test(x) || re.test(asWritten)) return true;
        } else if (globRegex(pat).test(x) || globRegex(pat).test(asWritten)) {
          return true;
        }
      }
    }
  }
  return false;
}

/** True when a recursive copy or extract into `dest` can write AxonFlow's files: the home directory itself or a protected directory. */
function destReachesConfig(dest: string, cwd: string, home: string): boolean {
  const n = normPath(dest, cwd, home);
  if (n === null) return false;
  const nl = asciiLower(n);
  if (nl === asciiLower(normPath(home, "", home) ?? home)) return true;
  return configPaths(home).some((x) => {
    const xl = asciiLower(x);
    // The path itself, under it, or a directory above it inside the home directory.
    return nl === xl || nl.startsWith(`${xl}/`) || (xl.startsWith(`${nl}/`) && nl.startsWith(`${asciiLower(home)}/`));
  });
}

/**
 * Why, when one simple (canonical) command can reach AxonFlow's files
 * without naming one: a find that deletes or runs a command on them, a
 * recursive cp, an rsync, ditto, mv or ln, a cpio -p or a pax -rw into the
 * home directory, or a tar or unzip that extracts there; null otherwise.
 */
function segmentReachesConfig(cwd: string, seg: string, home: string): string | null {
  const ws = readWords(seg);
  const n = ws.length;
  if (n === 0) return null;
  const i = commandWordIndex(ws);
  if (i >= n) return null;
  const b = asciiLower(ws[i]!.replace(/^[\s\S]*\//, ""));
  if (b === "find") {
    return findReachesConfig(cwd, ws.slice(i + 1), home) ? "a find that deletes or runs a command on AxonFlow's files" : null;
  }
  if (b === "cpio") {
    // cpio -p (pass-through) copies the list on stdin into the last operand.
    let pass = false;
    let last = "";
    for (const w of ws.slice(i + 1)) {
      if (w === "--pass-through") pass = true;
      else if (w.startsWith("--")) { /* another long option */ }
      else if (w.startsWith("-")) { if (w.includes("p")) pass = true; }
      else last = w;
    }
    return pass && last !== "" && destReachesConfig(last, cwd, home) ? `a cpio -p into ${last}` : null;
  }
  if (b === "pax") {
    // pax -r -w copies into the last operand.
    let rd = false;
    let wr = false;
    let last = "";
    for (const w of ws.slice(i + 1)) {
      if (w.startsWith("-")) { if (w.includes("r")) rd = true; if (w.includes("w")) wr = true; }
      else last = w;
    }
    return rd && wr && last !== "" && destReachesConfig(last, cwd, home) ? `a pax -rw into ${last}` : null;
  }
  if (["cp", "rsync", "ditto", "mv", "ln", "gcp"].includes(b)) {
    let target = "";
    let last = "";
    let args = 0;
    let recursive = false;
    for (let k = i + 1; k < n; k++) {
      const w = ws[k]!;
      if (w === "-t" || w === "--target-directory") { target = ws[k + 1] ?? ""; k++; }
      else if (w.startsWith("--target-directory=")) target = w.slice(w.indexOf("=") + 1);
      else if (w === "--recursive" || w === "--archive") recursive = true;
      else if (w.startsWith("--")) { /* another long option */ }
      else if (w.startsWith("-")) { if (/^-[\s\S]*[rRa]/.test(w)) recursive = true; }
      else { last = w; args++; }
    }
    const dest = target !== "" ? target : args >= 2 ? last : "";
    if (b !== "cp" && b !== "gcp") recursive = true;
    return recursive && dest !== "" && destReachesConfig(dest, cwd, home) ? `a recursive ${b} into ${dest}` : null;
  }
  if (["tar", "gtar", "bsdtar", "unzip"].includes(b)) {
    let dest = "";
    let extract = b === "unzip";
    for (let k = i + 1; k < n; k++) {
      const w = ws[k]!;
      if ((b === "unzip" && w === "-d") || w === "-C" || w === "--directory") { dest = ws[k + 1] ?? ""; k++; }
      else if (b === "unzip" && w.startsWith("-d")) dest = w.slice(2);
      else if (w.startsWith("-C")) dest = w.slice(2);
      else if (w.startsWith("--directory=")) dest = w.slice(w.indexOf("=") + 1);
      else if (w === "--extract" || w === "--get") extract = true;
      else if (w.startsWith("--")) { /* another long option */ }
      else if (w.startsWith("-")) { if (w.includes("x")) extract = true; }
      else if (k === i + 1 && w.includes("x")) extract = true;
    }
    if (dest === "") dest = cwd;
    return extract && dest !== "" && destReachesConfig(dest, cwd, home) ? `an extract (${b}) into ${dest}` : null;
  }
  return null;
}

/** xargs commands that only read the list they are given. */
const XARGS_READERS = new Set(["", "cat", "ls", "grep", "egrep", "rg", "head", "tail", "wc", "file", "stat", "du", "echo", "printf",
  "md5", "md5sum", "shasum", "sha1sum", "sha256sum", "less", "basename", "dirname", "realpath", "readlink", "test", "["]);

/**
 * The first reason one of the command's simple commands reaches AxonFlow's
 * files, following cd. A find whose list a later xargs acts on (find ~ -name
 * x | xargs rm) counts as a find that deletes, unless xargs only reads.
 */
function commandReachesConfig(cmd: string, cwd: string, home: string): string | null {
  const c = cmd.replace(HOME_PARAM, "$HOME");
  let segCwd = cwd;
  let lastFind: string[] | null = null;
  let findCwd = "";
  for (const seg of commandSegments(c)) {
    if (outOfTime()) return SLOW_REASON;
    const sw = readWords(seg);
    if (sw.length === 0) continue;
    if (sw[0] === "cd" || sw[0] === "pushd") {
      const n = normPath(sw[1] ?? "~", segCwd, home);
      if (n !== null) segCwd = n;
      continue;
    }
    const why = segmentReachesConfig(segCwd, seg, home);
    if (why !== null) return why;
    const xi = commandWordIndex(sw);
    const word = asciiLower(sw[xi] ?? "");
    if (word === "find" || word.endsWith("/find")) { lastFind = sw.slice(xi + 1); findCwd = segCwd; continue; }
    if (lastFind !== null && xi > 0 && /[ /]xargs /.test(` ${asciiLower(sw.slice(0, xi).join(" "))} `)) {
      const reader = XARGS_READERS.has(word) || /\/(cat|ls|grep)$/.test(word);
      if (!reader && findReachesConfig(findCwd, lastFind, home, true)) {
        return `a find whose list xargs ${sw[xi] ?? ""} acts on, reaching AxonFlow's files`;
      }
    }
  }
  return null;
}

/** AxonFlow's file names a glob word is read against, with the stem a glob must keep three characters of. */
const GLOB_WORD_NAMES: Array<[string, string]> = [
  ["install-linked", "install-linked"], ["seatbelt-off", "seatbelt-off"], ["throttle-until", "throttle-until"],
  ["degraded-audit.jsonl", "degraded-audit"], ["trusted-env", "trusted-env"], ["user-token.json", "user-token"],
  ["try-registration.json", "try-registration"], ["openclaw-plugin-runtime-state.json", "openclaw-plugin-runtime-state"],
];

/**
 * The word, when one with a glob character (* ? [) has a last component that
 * can expand to one of AxonFlow's file names, as the literal name in
 * touchesConfig. To keep `ls *.json` quiet, the pattern must also keep at
 * least three characters of the name's stem (*nked, s*-off; not *.json, *).
 * (#136's _axonflow_glob_word_hit, with this plugin's names.)
 */
function globWordHit(low: string): string | null {
  for (const w of low.replace(/[;|&()<>`\n\t]/g, " ").split(" ")) {
    if (!/[*?[]/.test(w)) continue;
    let b = w.replace(/\/$/, "");
    b = b.slice(b.lastIndexOf("/") + 1);
    const eq = b.indexOf("=");
    if (eq !== -1) b = b.slice(eq + 1);
    if (b === "") continue;
    for (const [nm, stem] of GLOB_WORD_NAMES) {
      if (!globRegex(b).test(nm)) continue;
      const runs = b.replace(/\[[^\]]*\]/g, " ").replace(/[*?]/g, " ").split(" ");
      if (runs.some((r) => r.length >= 3 && stem.includes(r))) return `${w} (could name ${nm})`;
    }
  }
  return null;
}

/**
 * What a word of the command names, when it (a path or a glob, expanded the
 * way the shell would) can name AxonFlow's directories or a file in them,
 * or, for a command that writes, a directory above them or the installed
 * plugin (or a directory above it) inside the home directory. Reading a
 * directory above (ls ~/.config) is not a hit. (#136's per-word check.)
 */
/**
 * True when every simple command only lists names or sizes (cd, pushd, pwd,
 * du, stat, or ls with -d / --directory): such a command does not read inside
 * a directory it names by a glob at that directory's own level, so
 * ls -d ~/.config/* and du -sh ~/.cache/* are not asked for AxonFlow's
 * directories. A file, or a path inside the directory, still is.
 */
function metadataOnly(cmd: string): boolean {
  for (const seg of commandSegments(cmd)) {
    const mw = readWords(seg);
    if (mw.length === 0) continue;
    const ci = commandWordIndex(mw);
    const ml = asciiLower((mw[ci] ?? "").replace(/^[\s\S]*\//, ""));
    if (["cd", "pushd", "pwd", "du", "stat"].includes(ml)) continue;
    if (ml === "ls") {
      // Only ls -d lists a directory's name instead of its contents.
      if (mw.slice(ci + 1).some((x) => x === "--directory" || (/^-[A-Za-z]/.test(x) && x.includes("d")))) continue;
      return false;
    }
    return false;
  }
  return true;
}

function wordsReachConfig(cmd: string, cwd: string, home: string, writes: boolean): string | null {
  const meta = !writes && metadataOnly(cmd);
  const homeN = normPath(home, "", home) ?? home;
  const hc = slashes(homeN);
  const dirs = protectedDirs(home).map((d) => normPath(d, "", home)).filter((d): d is string => d !== null);
  const cands: string[] = [];
  for (const d of dirs) { cands.push(d); for (const f of PROTECTED_NAMES) cands.push(`${d}/${f}`); }
  const plugin = normPath(pluginDir(), "", home);
  const inHome = (x: string): boolean => asciiLower(x).startsWith(`${asciiLower(homeN)}/`);
  const names: string[] = [];
  const nameSet = new Set<string>();
  const vals: string[] = [];
  let wcwd = cwd;
  const words = cmd.replace(HOME_PARAM, "$HOME").replace(/[;|&()<>\n\t`]/g, " ").split(" ").filter((w) => w !== "");
  for (let k = 0; k < words.length; k++) {
    if (outOfTime()) return SLOW_REASON;
    let w = words[k]!;
    // Expand the NAME=value assignments seen so far, in the order they were
    // made. Only a word with a $ can name one, and only a name the word
    // spells is replaced: no work per name for every word.
    if (w.includes("$")) {
      for (let v = 0; v < names.length; v++) {
        if (!w.includes(`$${names[v]}`) && !w.includes(`\${${names[v]}}`)) continue;
        w = w.split(`\${${names[v]}}`).join(vals[v]!).split(`$${names[v]}`).join(vals[v]!);
      }
    }
    if (w === "cd" || w === "pushd") {
      const n = normPath(words[k + 1] ?? "~", wcwd, home);
      if (n !== null) wcwd = n;
    }
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(w);
    // A name assigned again keeps its first place: replaying the same name
    // later changes nothing the first replacement left (#136 reads them in
    // order).
    if (m && !nameSet.has(m[1]!)) { nameSet.add(m[1]!); names.push(m[1]!); vals.push(m[2]!); }
    for (const cand of [w, w.slice(w.indexOf("=") + 1)]) {
      const n = normPath(cand, wcwd, home);
      if (n === null) continue;
      const pc = slashes(n);
      for (const c of cands) {
        if (!globNames(n, c)) continue;
        // A glob at the level of one of AxonFlow's directories, in a command
        // that only lists names or sizes: not a read of what is inside.
        if (meta && /[*?[]/.test(n) && dirs.some((d) => asciiLower(d) === asciiLower(c)) && slashes(n) === slashes(c)) continue;
        return c;
      }
      if (writes && pc > hc) {
        for (const d of dirs) if (inHome(d) && globNames(n, d, true)) return n;
      }
      if (writes && plugin !== null) {
        if (globNames(n, plugin)) return `the plugin's own files (${n})`;
        if (inHome(plugin) && pc > hc && globNames(n, plugin, true)) return `the plugin's own files (${n})`;
      }
    }
  }
  return null;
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
let governanceHomeForTests: string | null = null;
/** Tests only: the home directory the governance-off check expands ~ to. */
export function setGovernanceHomeForTests(home: string | null): void {
  governanceHomeForTests = home;
}
function governanceHome(): string {
  return governanceHomeForTests ?? os.homedir();
}

export function governanceOffReason(
  toolName: string,
  params: Record<string, unknown> | undefined,
  derivedPaths?: readonly unknown[],
): string | null {
  if (FILE_WRITE_TOOLS.has(toolName.trim().toLowerCase())) {
    const targets = fileToolTargets(toolName.trim().toLowerCase(), params);
    if (typeof targets === "string") return `it is a file write whose target files cannot be read (${targets})`;
    // OpenClaw hands the hook apply_patch's targets resolved against the
    // agent's working directory: checked too.
    const resolved = Array.isArray(derivedPaths) ? derivedPaths.filter((d): d is string => typeof d === "string" && d !== "") : [];
    const base = shellWorkdirOf(params);
    for (const filePath of [...targets, ...resolved]) {
      if (filePath.length > CHECK_MAX_WORD_BYTES) return `it names a path too long to check (over ${CHECK_MAX_WORD_BYTES} characters)`;
      const why = fileTargetReason(filePath, base);
      if (why !== null) return why;
    }
    return null;
  }
  const raw = shellCommandOf(toolName, params);
  if (raw === "") return null;
  // A command too long to read in time is asked, never allowed.
  if (raw.length > CHECK_MAX_BYTES) return `it is a command too long to check (over ${CHECK_MAX_BYTES} characters)`;
  const size = sizeOver(raw);
  if (size !== null) return `it is ${size}`;
  // Read twice, and the first answer stands (each is an ask): the command
  // as bash parses it, and as NFKC. APFS folds compatibility forms in names
  // (extenſions is extensions, K is K), but NFKC also turns fullwidth
  // punctuation into shell syntax bash never sees (＂ is a literal to bash),
  // so the NFKC reading is never the only one.
  const nfkc = raw.normalize("NFKC");
  return shellGovernanceOff(raw, params) ?? (nfkc === raw ? null : shellGovernanceOff(nfkc, params));
}

/** The governance-off reason for one reading of a shell command, or null. */
function shellGovernanceOff(raw: string, params: Record<string, unknown> | undefined): string | null {
  // A here-doc body that nothing runs is data (a file the command writes,
  // say), not paths: dropped first.
  const cmd = dropHereDocBodies(raw).join("\n");
  // One reading of the command for every check: #136's canonical form, with
  // brace lists expanded.
  const canonText = canonCommand(cmd);
  if (braceOver(canonText)) return `it is a command with too many brace lists to check (over ${BRACE_MAX_GROUPS})`;
  const canon = braceExpand(canonText);
  const low = asciiLower(canon);
  const text = normalizePaths(canon, governanceHome());
  // --unlink in a command that runs node (or an .mjs file, or a glob that
  // could name one): the person's to run, whatever the script is called.
  if (low.includes("--unlink") &&
      (/(^|[^a-z0-9_.-])(node|nodejs|bun|deno|npx|tsx)([^a-z0-9_.-]|$)/.test(low) || low.includes(".mjs") || /[*?[]/.test(low))) {
    return "it re-links AxonFlow to another account or endpoint";
  }
  const globWord = globWordHit(low);
  if (globWord !== null) return `it touches AxonFlow's saved credential or settings (${globWord})`;
  if (touchesConfig(text)) return "it touches AxonFlow's saved credential or settings";
  const cwd = shellWorkdirOf(params);
  const reach = commandReachesConfig(canon, cwd, governanceHome());
  if (reach === SLOW_REASON) return `it is ${SLOW_REASON}`;
  if (reach !== null) return `it can reach AxonFlow's saved credential or settings (${reach})`;
  const word = wordsReachConfig(canon, cwd, governanceHome(), commandWrites(canon));
  if (word === SLOW_REASON) return `it is ${SLOW_REASON}`;
  if (word !== null) {
    return word.startsWith("the plugin's own files") ? "it changes the installed AxonFlow plugin" : `it touches AxonFlow's saved credential or settings (${word})`;
  }
  if (/\bopenclaw\s+plugins?\s+(disable|uninstall|remove|rm|delete)\b/i.test(text) && text.toLowerCase().includes(PLUGIN_ID)) {
    return "it disables or removes the AxonFlow plugin";
  }
  if (/axonflow-openclaw-link(\.mjs)?/i.test(text) && /--(replace|unlink|endpoint|portal)\b/i.test(text)) {
    return "it re-links AxonFlow to another account or endpoint";
  }
  // The verbs are looked for before ~ and $HOME are spelled out: a home
  // directory such as /Users/ln is not a write.
  if (/extensions\/axonflow-governance\b/i.test(text) && (/\b(rm|mv|cp|unlink|rmdir|chmod|chown|truncate|tee|sed|ln)\b|>/.test(canon) || commandWrites(canon))) {
    return "it changes the installed AxonFlow plugin";
  }
  return null;
}

/**
 * Why writing `raw` would touch AxonFlow's own files, or null. The target is
 * resolved first: an absolute path (after ~ and $HOME) as it is, a relative
 * one against the call's working directory when the call names one. With no
 * known working directory a relative target is read as written, and against
 * the home directory and the gateway's directory (a workspace can be either);
 * one that climbs with `..` could land anywhere, so it is asked. Matched in
 * any letter case (macOS file names are case-insensitive).
 */
function fileTargetReason(raw: string, base: string): string | null {
  const home = governanceHome();
  // Only ~ and $HOME are spelled out here; `..` is resolved by path.resolve,
  // which keeps every level (src/../../x is ../x, not src/x).
  // APFS opens a name in any letter case and folds compatibility forms
  // (ſ is s, K is k): the target is matched as NFKC, lower case.
  const expanded = expandHome(raw.normalize("NFKC"), home);
  let candidates: string[];
  let climbs = false;
  if (path.isAbsolute(expanded)) {
    candidates = [path.resolve(expanded)];
  } else {
    // A file tool resolves a relative path against its own workspace, which
    // the hook is not told: the call's workdir/cwd is one more guess, not
    // the answer. Read as written, against home, the gateway's directory
    // and that workdir; a path that climbs with .. could land anywhere.
    candidates = [expanded, path.resolve(home, expanded), path.resolve(process.cwd(), expanded)];
    const b = expandHome(base.normalize("NFKC"), home);
    if (base !== "" && path.isAbsolute(b)) candidates.push(path.resolve(b, expanded));
    climbs = expanded.split(/[\\/]/).includes("..");
  }
  const plugin = pluginDir().normalize("NFKC").toLowerCase();
  for (const c of candidates) {
    const low = c.toLowerCase();
    if (touchesConfig(c) || AXONFLOW_DIR_SEGMENT.test(low)) return "it changes AxonFlow's saved credential or settings";
    if (low.includes(`/extensions/${PLUGIN_ID}/`) || low.endsWith(`/extensions/${PLUGIN_ID}`) || low === plugin || low.startsWith(`${plugin}/`)) {
      return "it changes the installed AxonFlow plugin";
    }
  }
  if (climbs) return "it is a file write to a relative path that climbs with .. from a workspace that is not known";
  return null;
}

/** A path with a leading ~ or $HOME / ${HOME} spelled out as the home directory. */
function expandHome(p: string, home: string): string {
  if (p === "~" || p === "$HOME" || p === "${HOME}") return home;
  for (const pre of ["~/", "$HOME/", "${HOME}/"]) if (p.startsWith(pre)) return `${home}/${p.slice(pre.length)}`;
  return p;
}

/**
 * AxonFlow's config or cache directory under any prefix (another home, a
 * sandbox root). `Caches` and `Application Support` without `Library/`: a
 * relative target is also read against home, and a workspace the hook is not
 * told (such as ~/Library) can hold `Application Support/axonflow`.
 */
const AXONFLOW_DIR_SEGMENT = /\/(\.config|\.cache|caches|application support)\/axonflow(\/|$)/;

/** OpenClaw's file-writing tools, whose target path is checked like a command. */
const FILE_WRITE_TOOLS = new Set(["write", "edit", "apply_patch", "multiedit", "multi_edit"]);

/** The keys a file tool, or one entry of its `edits`, may name its file under. */
const FILE_PATH_KEYS = ["path", "file_path", "filePath", "filepath", "file"];
/** apply_patch's hunk headers (OpenClaw's parser trims each line before it matches them). */
const PATCH_TARGET_MARKERS = ["*** Add File: ", "*** Update File: ", "*** Delete File: ", "*** Move to: "];
/** A patch larger than this is not read: it needs approval. */
export const PATCH_MAX_BYTES = 1024 * 1024;
/** A file write naming more files than this is not read: it needs approval. */
export const FILE_WRITE_MAX_TARGETS = 256;

/**
 * Every file a file-writing tool call names, or the reason it cannot be read.
 * Each path key is read (a runtime may prefer any of them), at the top level
 * and in every `edits` entry; for apply_patch, every file its patch adds,
 * updates, deletes or moves to. A call whose files cannot all be read is
 * asked, never allowed.
 */
function fileToolTargets(tool: string, params: Record<string, unknown> | undefined): string[] | string {
  if (params === undefined || params === null || typeof params !== "object" || Array.isArray(params)) return "parameters that are not an object";
  const out: string[] = [];
  const collect = (obj: Record<string, unknown>, where: string): string | null => {
    for (const k of FILE_PATH_KEYS) {
      const v = obj[k];
      if (v === undefined || v === null) continue;
      if (typeof v !== "string") return `${where}${k} is not a string`;
      if (v !== "") out.push(v);
    }
    return null;
  };
  const top = collect(params, "");
  if (top !== null) return top;
  const edits = params["edits"];
  if (edits !== undefined && edits !== null) {
    if (!Array.isArray(edits)) return "edits is not a list";
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i] as unknown;
      if (e === null || typeof e !== "object" || Array.isArray(e)) return `edits[${i}] is not an object`;
      const bad = collect(e as Record<string, unknown>, `edits[${i}].`);
      if (bad !== null) return bad;
      if (out.length > FILE_WRITE_MAX_TARGETS) break;
    }
  }
  // apply_patch: the patch, unless the call only names files by a path key.
  const input = params["input"];
  if (tool === "apply_patch" && (input !== undefined || out.length === 0)) {
    if (typeof input !== "string") return "the patch is not a string";
    if (input.length > PATCH_MAX_BYTES) return `a patch over ${PATCH_MAX_BYTES} characters`;
    const lines = input.trim().split(/\r?\n/).map((l) => l.trim());
    const body = lines[0] !== undefined && /^<<['"]?EOF['"]?$/.test(lines[0]) && (lines[lines.length - 1] ?? "").endsWith("EOF") ? lines.slice(1, -1) : lines;
    if (body.length < 2 || body[0] !== "*** Begin Patch" || body[body.length - 1] !== "*** End Patch") return "a patch that cannot be read";
    let headers = 0;
    for (const line of body) {
      const m = PATCH_TARGET_MARKERS.find((mk) => line.startsWith(mk));
      if (m === undefined) continue;
      headers++;
      const target = line.slice(m.length);
      if (target !== "") out.push(target);
      if (out.length > FILE_WRITE_MAX_TARGETS) break;
    }
    if (headers === 0) return "a patch that names no file";
  }
  if (out.length > FILE_WRITE_MAX_TARGETS) return `more than ${FILE_WRITE_MAX_TARGETS} files`;
  if (out.length === 0) return "no file path";
  return out;
}

/**
 * The text with the home directory spelled out (`~/`, `$HOME`, `${HOME}`)
 * and every path's `//`, `/./` and `x/../` collapsed, so a protected path is
 * matched however it is written.
 */
export function normalizePaths(text: string, home: string = os.homedir()): string {
  let t = text.split("${HOME}").join(home).split("$HOME").join(home);
  t = t.replace(/(^|[\s=:'"])~\//g, (_m, pre: string) => `${pre}${home}/`);
  // One pass per word, with a stack (linear: a rewrite loop over the whole
  // text was quadratic, 4 s for 64 KB of ~/x/../y words).
  return t.replace(/\/\/+/g, "/").replace(/[^\s]+/g, (w: string, at: number, all: string) => collapseWord(w, at + w.length === all.length));
}

/**
 * `.` and `seg/..` collapsed in one word, the way a stack resolves them: a
 * `..` never cancels another `..`, nor the part before the first "/" (so
 * `src/../../x` stays as it is, and `/a/../../x` is `/../x`). A word that
 * ends with a collapsed part keeps its trailing "/" (`/a/b/..` is `/a/`). A
 * final `/.` is dropped only at the end of the text (`/a/.` is `/a/` there).
 */
function collapseWord(word: string, endsText: boolean): string {
  if (!word.includes("/")) return word;
  const parts = word.split("/");
  const out: string[] = [parts[0]!];
  let trail = false;
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i]!;
    const last = i === parts.length - 1;
    if (p === "." && (!last || endsText)) { trail = last; continue; }
    const top = out[out.length - 1]!;
    // "//" is already one "/", so only the first part can be empty.
    if (p === ".." && out.length > 1 && top !== "..") { out.pop(); trail = last; continue; }
    out.push(p);
  }
  return out.join("/") + (trail ? "/" : "");
}

/** True when `text` names `dir` itself or a path under it (a word boundary after it). */
function namesPath(text: string, dir: string): boolean {
  if (dir === "" || dir === "/") return false;
  let i = text.indexOf(dir);
  while (i !== -1) {
    const next = text.charAt(i + dir.length);
    if (next === "" || next === "/" || /[\s;&|)<>`'"]/.test(next)) return true;
    i = text.indexOf(dir, i + 1);
  }
  return false;
}

/**
 * True when the text names the directory itself (it is followed by a word
 * end, a "/" and a word end, or a glob or "." at its own level: ~/.cache,
 * ~/.cache/, ~/.cache/*, ~/.cache/.*), not a path below it such as
 * ~/.cache/pip. A path below it is read by the per-word check, which knows
 * which children are AxonFlow's.
 */
function namesDirItself(text: string, dir: string): boolean {
  if (dir === "" || dir === "/") return false;
  const end = (c: string): boolean => c === "" || /[\s;&|)<>`'"]/.test(c);
  let i = text.indexOf(dir);
  while (i !== -1) {
    const j = i + dir.length;
    const next = text.charAt(j);
    if (end(next)) return true;
    if (next === "/") {
      const after = text.charAt(j + 1);
      if (end(after)) return true;
      if (/[*?[]/.test(after)) return true;
      if (after === "." && (end(text.charAt(j + 2)) || /[*?[]/.test(text.charAt(j + 2)))) return true;
    }
    i = text.indexOf(dir, i + 1);
  }
  return false;
}

const DIR_WRITE = /(^|[^a-z0-9_.-])(mv|rm|rmdir|cp|ln|chmod|chown|chflags|tar|rsync|unlink|trash|install)([^a-z0-9_.-]|$)/;

/**
 * AxonFlow's protected directories, lower-cased (macOS file names are
 * case-insensitive, so ~/.CONFIG/AXONFLOW names ~/.config/axonflow): the
 * config directory (credentials, settings, local log, linked marker) and the
 * cache directory (the second linked marker, the throttle stamp), as this
 * platform resolves them, plus the XDG spellings.
 */
function protectedDirs(home: string): string[] {
  const dirs = [axonflowConfigDir(), axonflowCacheDir(), path.join(home, ".config", "axonflow"), path.join(home, ".cache", "axonflow")]
    .filter((d) => d !== "")
    .map((d) => normalizePaths(d, home).replace(/\/+$/, "").toLowerCase());
  return [...new Set(dirs)];
}

/**
 * True when the text names AxonFlow's config or cache directory, or a file
 * in them by name, in any letter case; or names a folder above them
 * (`~/.config`, `~/.cache`, `~/Library/Caches`, ...) with a command that
 * moves or removes it. Reading, moving, chmod-ing or editing anything there
 * can turn a linked install into an unlinked one, so it is the person's to do.
 */
function touchesConfig(text: string): boolean {
  const home = governanceHome();
  const t = normalizePaths(text, home).normalize("NFKC").toLowerCase();
  const lhome = home.toLowerCase();
  const dirs = protectedDirs(home);
  if (dirs.some((d) => namesPath(t, d))) return true;
  // The verb is looked for with the home directory written as ~ again: a
  // home such as /Users/cp is not a write.
  const verbs = lhome !== "" && lhome !== "/" ? t.split(lhome).join("~") : t;
  for (const parent of new Set(dirs.map((d) => path.dirname(d)))) {
    if (parent !== lhome && namesDirItself(t, parent) && DIR_WRITE.test(verbs)) return true;
  }
  // A bare, relative `axonflow` segment in a command that names one of
  // those folders (cd ~/.config; mv axonflow x).
  if (/\.config|\.cache|application support|caches/.test(t) &&
      /(^|[\s=:;&|(<>`'"])axonflow(\/|$|[\s;&|)<>`'"])/.test(t)) return true;
  if (/(^|[^a-z0-9_])axonflow_(config|cache)_dir([^a-z0-9_]|$)/.test(t)) return true;
  return /(^|[^a-z0-9_.-])(axonflow\/)?(hosted-[a-z-]+\.json|try-registration\.json|user-token\.json|install-linked|seatbelt-off|trusted-env|throttle-until|degraded-audit\.jsonl|openclaw-plugin-runtime-state\.json)([^a-z0-9_.-]|$)/.test(t);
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

/** At this size the log moves to `<log>.1` (replacing the previous one). */
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

/**
 * The text with likely secrets (keys, tokens, passwords, private keys)
 * replaced by [REDACTED]. The same rules as `_axonflow_redact` in every
 * AxonFlow plugin; like that sed, no rule reaches across a newline.
 */
export function redactSecrets(text: string): string {
  let t = text.replace(TRAILING_NEWLINES, "");
  // mysql -pSECRET: the password is glued to -p (only for the mysql family,
  // where -p takes one; find -print and gcc -pthread do not).
  if (t.includes("mysql") || t.includes("mariadb")) {
    t = t.replace(/(^|[ \t\r\f\v])-p[^ \t\n\r\f\v]+/gm, "$1-p[REDACTED]");
  }
  return t
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[^\n]*/g, "[REDACTED private key]")
    .replace(/(AKIA|ASIA)[0-9A-Z]{16}/g, "[REDACTED]")
    .replace(/(sk-|sk_live_|rk_live_|ghp_|gho_|ghs_|github_pat_|xox[abpr]-|glpat-|npm_)[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, "[REDACTED]")
    .replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/[^/:@ \t\n\r\f\v]+):[^@/ \t\n\r\f\v]+@/g, "$1:[REDACTED]@")
    .replace(/(^|[ \t\r\f\v])(-u|--user)[ \t\r\f\v]+([^: \t\n\r\f\v]+):[^ \t\n\r\f\v]+/gm, "$1$2 $3:[REDACTED]")
    .replace(/(--password|--passwd|--pass|_authToken|_auth|_password)([ \t\r\f\v=]+)[^ \t\n\r\f\v]+/g, "$1$2[REDACTED]")
    .replace(/([Bb]earer|[Bb]asic)[ \t\r\f\v]+[A-Za-z0-9._~+\\/=-]{8,}/g, "$1 [REDACTED]")
    .replace(
      /([Pp][Aa][Ss][Ss]([Ww][Oo][Rr][Dd]|[Ww][Dd])?|[Ss][Ee][Cc][Rr][Ee][Tt]|[Tt][Oo][Kk][Ee][Nn]|[Aa][Pp][Ii][-_]?[Kk][Ee][Yy])([^=: \t\n\r\f\v]{0,20}["']?[ \t\r\f\v]*[=:][ \t\r\f\v]*)["']?[^ \t\n\r\f\v"']+/g,
      "$1$3[REDACTED]",
    )
    .replace(TRAILING_NEWLINES, "");
}

/** Bytes in `file` (not following a symlink), or -1. */
function lsize(file: string): number {
  try {
    return fs.lstatSync(file).size;
  } catch {
    return -1;
  }
}

/**
 * Append one JSON line to `<config dir>/degraded-audit.jsonl` (file 0600,
 * directory 0700 when this plugin creates it). `statement` is what the hook
 * would send to check_policy: only its SHA-256 and its first 500 characters
 * are kept, with likely secrets replaced by [REDACTED] ({@link redactSecrets}).
 * Append-only; over 5 MB the file moves to `degraded-audit.jsonl.1`
 * (replacing the previous one), so it stays bounded. A symlinked log is never
 * written through; a symlink at `.1` is removed (the link, never its target),
 * and nothing moves into a `.1` that is not a regular file. Never throws.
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
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) {
      // Only a directory this plugin creates is chmod-ed.
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(dir, 0o700); } catch { /* not ours to fix */ }
    }
    let st: fs.Stats | null = null;
    try { st = fs.lstatSync(file); } catch { /* no log yet */ }
    if (st?.isSymbolicLink()) return;
    if (st !== null && lsize(file) > LOG_ROTATE_BYTES) {
      const old = `${file}.1`;
      try {
        if (fs.lstatSync(old).isSymbolicLink()) fs.unlinkSync(old);
      } catch { /* no .1, or it could not be removed */ }
      let oldStat: fs.Stats | null = null;
      try { oldStat = fs.statSync(old); } catch { /* no .1 */ }
      if (oldStat === null || oldStat.isFile()) {
        try { fs.renameSync(file, old); } catch { /* keep appending */ }
      }
    }
    const line = JSON.stringify({
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      client: `openclaw/${VERSION}`,
      kind: entry.kind,
      detail: entry.detail,
      tool_name: entry.toolName,
      session_id: entry.sessionId ?? "",
      cwd: process.cwd(),
      statement_sha256: createHash("sha256").update(entry.statement).digest("hex"),
      statement_head: redactSecrets(Array.from(entry.statement).slice(0, 500).join("")),
    });
    // O_NOFOLLOW: a symlink planted after the check above is not followed.
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(file, flags, 0o600);
    try {
      fs.writeSync(fd, line + "\n");
    } finally {
      fs.closeSync(fd);
    }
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
  return `AxonFlow governance is OFF: this Hosted account has no active plan. Each tool call needs your approval, and calls are logged locally to ${degradedLogPath()}. To turn governance on, complete checkout in the Hosted Portal: ${HOSTED_PORTAL_URL}.`;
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
  return `AxonFlow governance is OFF until ${limitResetText(limitType, deadlineMs)}: ${limitFactPlain(limitType)}. Each tool call needs your approval, and calls are logged locally to ${degradedLogPath()}.`;
}

export function limitReminder(limitType: string, deadlineMs: number | null): string {
  return `AxonFlow governance is still OFF until ${limitResetText(limitType, deadlineMs)} (${safeLimitType(limitType)}).`;
}

/**
 * The degraded-mode warning that names the Hosted plan, for a request limit
 * whose answer carried a usable plan_display_name (every field in `info` is
 * already validated). Null otherwise: the caller keeps limitMessage and
 * limitReminder.
 */
export function planLimitWarning(
  info: PlanLimit | null | undefined,
  deadlineMs: number | null,
): { full: string; short: string } | null {
  if (!info || !isRequestVolumeLimit(info.limitType)) return null;
  const until = info.reset ?? limitResetText(info.limitType, deadlineMs);
  return {
    full: `AxonFlow: Your ${info.plan} plan reached its limit (${info.fact}). AxonFlow is not governing calls until ${until} or an upgrade: ${info.upgradeUrl}. Each tool call needs your approval, and calls are logged locally to ${degradedLogPath()}.`,
    short: `AxonFlow is still not governing calls until ${until} or an upgrade (your ${info.plan} plan reached its limit).`,
  };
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
