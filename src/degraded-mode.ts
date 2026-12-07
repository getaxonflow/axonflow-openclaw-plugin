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
import { realHome } from "./env-injection.js";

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

function protectedTarget(word: string, home: string): boolean {
  let t = firmlink(word);
  // A path from /, ~ or $HOME that climbs with ".." can name anything above
  // its start (~/../$USER is the home directory): treat it as protected.
  if (/^\/[\s\S]*\/\.\.$/.test(t) || /^\/[\s\S]*\/\.\.\//.test(t)) return true;
  if (t === "~/.." || t.startsWith("~/../") || t === "$HOME/.." || t.startsWith("$HOME/../")) return true;
  for (;;) {
    if (t === "/") break;
    if (t.endsWith("/*")) t = t.slice(0, -2);
    else if (t.endsWith("/.*")) t = t.slice(0, -3);
    else if (t.endsWith("/.")) t = t.slice(0, -2);
    else if (t.endsWith("/")) t = t.slice(0, -1);
    else break;
    if (t === "") { t = "/"; break; }
  }
  if (t === "/" || t === "~" || t === "$HOME" || t === "${HOME}") return true;
  if (SYSTEM_DIRS.has(t)) return true;
  if (home !== "" && home !== "/" && t === (home.endsWith("/") ? home.slice(0, -1) : home)) return true;
  if (/^\/(Users|home)\/[\s\S]*\/[\s\S]*$/.test(t)) return false;
  return /^\/(Users|home)\/[\s\S]+$/.test(t);
}

const WRAPPERS = new Set([
  "sudo", "doas", "command", "nohup", "nice", "time", "exec", "builtin", "env", "xargs",
  "caffeinate", "timeout", "gtimeout", "coproc", "watch", "busybox",
]);
/** Shell keywords that start a command list: the next word runs too. */
const KEYWORDS = new Set(["if", "then", "do", "else", "elif", "while", "until", "!"]);
/** Wrapper options that take a value: the value is skipped too. */
const WRAPPER_VALUE_OPTS = new Set([
  "sudo:-u", "sudo:-g", "sudo:-h", "sudo:-p", "sudo:-C", "sudo:-U", "sudo:-r", "sudo:-t", "sudo:-D", "sudo:-T",
  "doas:-u", "doas:-C", "env:-u", "env:-C", "env:-S", "env:-P", "timeout:-s", "timeout:-k", "gtimeout:-s",
  "gtimeout:-k", "nice:-n", "watch:-n", "xargs:-I", "xargs:-n", "xargs:-P", "xargs:-L", "xargs:-s", "xargs:-E", "xargs:-d",
]);
const SHELLS = new Set(["bash", "sh", "ash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", "su", "eval"]);
/** Lower case, ASCII only (the bash reads with `tr` and awk under LC_ALL=C). */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}
/** The shell, interpreter and wrapper words that can run text as commands. */
const SHELL_WORDS = "sh|ash|bash|zsh|dash|ksh|csh|tcsh|fish|busybox|eval|source|\\.|exec|xargs|sudo|doas|su|env|nohup|command|time|watch|parallel|coproc|script|at";
/** Taking ownership of Homebrew's prefix is its documented fix, not damage. */
const HOMEBREW_OWNERSHIP = new Set(["chown:/usr/local", "chgrp:/usr/local", "chown:/opt/homebrew", "chgrp:/opt/homebrew"]);
const FORMATTERS = /^(mkfs|mkfs\.[\s\S]*|newfs|newfs_[\s\S]*|mke2fs|mkswap|wipefs|fdisk|sfdisk|gdisk|parted)$/;
const DISKUTIL_ERASE = new Set(["erasedisk", "erasevolume", "zerodisk", "randomdisk", "secureerase", "partitiondisk", "reformat", "apfs"]);
const DISK_DEVICE_OF = /^of=\/dev\/(disk|rdisk|sd|hd|nvme|xvd|vd|mmcblk)/;
const FIND_FILTERS = new Set(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex"]);
/** A redirection is not an argument: `rm -rf ~>/dev/null` removes ~. */
const REDIRECTION = /[0-9]*(&>>|&>|>>|>\||>&|<&|<>|>|<)[ \t\r\f\v]*[^ \t\n\r\f\v]*/g;

/** What one top-level check remembers between simple commands. */
interface ScanState {
  /** A protected directory a `cd` went to (a bare cd goes home), for a later `rm -rf *`. */
  cdProtected: string;
  /** A protected path the previous command printed, for `... | xargs rm -rf`. */
  pipeProtected: string;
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
  const seg = rawSeg.replace(/["']/g, "").replace(REDIRECTION, " ");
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
    if (depth >= 3) return null;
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
      } else if (st.cdProtected !== "") {
        // After `cd <protected dir>`, *, . and ./* name that directory.
        if (w === "*" || w === "." || w === "./" || w === "./*" || w === ".*") target = `${w} (in ${st.cdProtected})`;
      }
    }
    if (recursive && target !== "") return `a recursive ${base} of ${target}`;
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
    return del && last !== "" && protectedTarget(last, home) ? `an rsync --delete into ${last}` : null;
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
      } else if (rootHit === "" && protectedTarget(w, home)) {
        rootHit = w;
      }
    }
    if (findFiltered(words.slice(i + 1))) filtered = true;
    return destructive && rootHit !== "" && !filtered ? `a find that deletes under ${rootHit}` : null;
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
function dropHereDocBodies(cmd: string): string[] {
  const L = cmd.split("\n");
  const body: boolean[] = [];
  const qd: boolean[] = [];
  const delim: boolean[] = [];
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
        if ((T[sp] === "M" || (SQ[sp] ?? 0) > 0) && /^[ \t]*[0-9]/.test(s.slice(i + 2))) { i++; continue; }
        if ((BR[sp] ?? 0) > 0 || (SQ[sp] ?? 0) > 0 || (P[sp] ?? 0) > 0 || T[sp] === "M") { unsure = true; return false; }
        if (sp > 0 && (HL === 0 || sp < HL)) HL = sp;
        let rest = s.slice(i + 2);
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
        if (t === PD[k]) { delim[i] = true; found = true; break; }
      }
      if (!found) unsure = true;
    }
    PD = []; PQ = []; PS = [];
  }
  if (sp !== 0 || Q[0] !== "" || cont) unsure = true;
  if (unsure) return L;
  let outside = "";
  for (let i = 0; i < L.length; i++) if (!body[i]) outside += ` ${L[i]} `;
  // An ANSI-C word with an escape ($'\x62ash') can spell any program.
  const ansic = /\$'[^']*\\/.test(outside);
  outside = asciiLower(outside).replace(/["'\\]/g, "").replace(/[;&|()`$<>\t]/g, " ");
  const shellword = ansic || new RegExp(`(^|[ /])(${SHELL_WORDS})( |$)`).test(outside);
  const out: string[] = [];
  for (let i = 0; i < L.length; i++) {
    if (body[i] && (delim[i] || (qd[i] && !shellword))) continue;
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

/** Brace lists the shell expands (~/{tmp,cache} is ~/tmp ~/cache). */
const BRACE_LIST = /([^ \t\n\r\f\v{};&|\\]*)\{([^{} \t\n\r\f\v]*,[^{} \t\n\r\f\v]*)\}([^ \t\n\r\f\v{};&|\\]*)/;

/**
 * Brace lists expanded the way the shell will (~/{tmp,cache} is ~/tmp
 * ~/cache; ~/{,x} includes ~/ itself; hosted-{lin,x}k.mjs is hosted-link.mjs
 * hosted-xk.mjs), so a { } list is not read as a group and a name split by
 * one reads whole.
 */
function braceExpand(c: string): string {
  let cmd = c;
  for (let k = 0; k < 20; k++) {
    const m = BRACE_LIST.exec(cmd);
    if (m === null) break;
    const [whole, pre, list, post] = m as unknown as [string, string, string, string];
    const out = list.split(",").map((item) => pre + item + post).join(" ");
    const at = cmd.indexOf(whole);
    cmd = cmd.slice(0, at) + out + cmd.slice(at + whole.length);
  }
  return cmd;
}

function catastrophicReasonDepth(depth: number, ifsCmd: string, home: string, st: ScanState): string | null {
  // $IFS and ${IFS} split words like a space (rm${IFS}-rf${IFS}~).
  const rawCmd = ifsCmd.split("${IFS}").join(" ").split("$IFS").join(" ");
  const squeezed = rawCmd.replace(/[ \t]/g, "");
  if (squeezed.includes(":(){:|:&};:") || squeezed.includes(":(){:|:};:")) return "a fork bomb";
  if (/>[ \t\r\f\v]*\/dev\/(r?disk[0-9]|sd[a-z]|hd[a-z]|nvme[0-9]|xvd[a-z]|vd[a-z]|mmcblk[0-9])/.test(rawCmd)) {
    return "a raw write to a disk device";
  }
  // ${HOME}, ${HOME:?}, ${HOME:-x} ... all name the home directory: write them
  // as $HOME before the split below cuts the braces apart.
  let cmd = rawCmd.replace(/\$\{HOME(:?[-?+=][^}\n]*)?\}/g, () => "$HOME").replace(/\n+$/, "");
  // Expand brace lists the way the shell will, so a { } list is not read as
  // a group.
  cmd = braceExpand(cmd);
  st.cdProtected = "";
  st.pipeProtected = "";
  for (const seg of simpleCommands(dropHereDocBodies(cmd).join("\n"))) {
    if (seg === "") continue;
    const reason = catastrophicSegment(depth, seg, home, st);
    if (reason !== null) return reason;
    // Remember a protected path a lister prints (echo ~, ls /, an unfiltered
    // find ~), for `... | xargs rm -rf` in the next command.
    st.pipeProtected = listsProtected(seg, home);
    // Track `cd <protected>` (a bare cd goes home) for a later rm -rf *.
    const words = readWords(seg.replace(/["']/g, ""));
    const first = (words[0] ?? "").replace(/^\\/, "");
    const arg = words[1] ?? "";
    if (first === "cd" || first === "pushd") {
      st.cdProtected = arg === "" || protectedTarget(arg, home) ? arg || "~" : "";
    }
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
  // Trailing newlines carry no command (the bash reads the command with $( ),
  // which drops them).
  const cmd = shellCommandOf(toolName, params).replace(/\n+$/, "");
  if (cmd === "") return null;
  return catastrophicReasonDepth(0, cmd, home, { cdProtected: "", pipeProtected: "" });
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

// --- the shell command as the shell reads it (#136 b830526) -----------------
// The Claude Code plugin's (#136) helpers, ported: one canonical reading of a
// command for every text check, its write verbs, and the commands that reach
// AxonFlow's files without naming one (a find that deletes by a pattern, a
// recursive copy or an extract into the home directory).

/** $'...' strings decoded the way bash reads them (\x69, \151, \n), each left in plain quotes. */
function decodeAnsiC(t: string): string {
  let out = "";
  let i = 0;
  const n = t.length;
  while (i < n) {
    const c = t.charAt(i);
    if (c === "$" && t.charAt(i + 1) === "'") {
      i += 2;
      out += "'";
      while (i < n) {
        const d = t.charAt(i);
        if (d === "'") { i++; break; }
        if (d === "\\") {
          const r = t.slice(i + 1);
          let m = /^x[0-9A-Fa-f][0-9A-Fa-f]?/.exec(r);
          if (m) { out += String.fromCharCode(parseInt(m[0].slice(1), 16)); i += 1 + m[0].length; continue; }
          m = /^[0-7][0-7]?[0-7]?/.exec(r);
          if (m) { out += String.fromCharCode(parseInt(m[0], 8)); i += 1 + m[0].length; continue; }
          const e = r.charAt(0);
          const k = "ntrabfve".indexOf(e);
          if (e !== "" && k >= 0) { out += "\n\t\r\x07\b\f\x0b\x1b".charAt(k); i += 2; continue; }
          out += e;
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
  if (t.includes("$'")) t = decodeAnsiC(t);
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
    if (/^(sudo|doas|command|nohup|nice|time|exec|env|xargs|timeout|gtimeout|caffeinate|builtin|busybox)$/.test(w)) { wrapper = w; continue; }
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
function slashes(x: string): number {
  return x.split("/").length - 1;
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
  if (ps === ts) return globRegex(p).test(t);
  if (ps > ts) return globRegex(cutLevels(p, ts)).test(t);
  if (!parent) return false;
  return globRegex(p).test(cutLevels(t, ps));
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
  const c = cmd.replace(/\$\{HOME(:?[-?+=][^}]*)?\}/g, "$HOME");
  let segCwd = cwd;
  let lastFind: string[] | null = null;
  let findCwd = "";
  for (const seg of commandSegments(c)) {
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
function wordsReachConfig(cmd: string, cwd: string, home: string, writes: boolean): string | null {
  const homeN = normPath(home, "", home) ?? home;
  const hc = slashes(homeN);
  const dirs = protectedDirs(home).map((d) => normPath(d, "", home)).filter((d): d is string => d !== null);
  const cands: string[] = [];
  for (const d of dirs) { cands.push(d); for (const f of PROTECTED_NAMES) cands.push(`${d}/${f}`); }
  const plugin = normPath(pluginDir(), "", home);
  const inHome = (x: string): boolean => asciiLower(x).startsWith(`${asciiLower(homeN)}/`);
  const names: string[] = [];
  const vals: string[] = [];
  let wcwd = cwd;
  const words = cmd.replace(/\$\{HOME(:?[-?+=][^}]*)?\}/g, "$HOME").replace(/[;|&()<>\n\t`]/g, " ").split(" ").filter((w) => w !== "");
  for (let k = 0; k < words.length; k++) {
    let w = words[k]!;
    for (let v = 0; v < names.length; v++) w = w.split(`\${${names[v]}}`).join(vals[v]!).split(`$${names[v]}`).join(vals[v]!);
    if (w === "cd" || w === "pushd") {
      const n = normPath(words[k + 1] ?? "~", wcwd, home);
      if (n !== null) wcwd = n;
    }
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(w);
    if (m) { names.push(m[1]!); vals.push(m[2]!); }
    for (const cand of [w, w.slice(w.indexOf("=") + 1)]) {
      const n = normPath(cand, wcwd, home);
      if (n === null) continue;
      const pc = slashes(n);
      for (const c of cands) if (globNames(n, c)) return c;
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

export function governanceOffReason(toolName: string, params: Record<string, unknown> | undefined): string | null {
  const filePath = FILE_WRITE_TOOLS.has(toolName.trim().toLowerCase()) ? fileToolPath(params) : "";
  if (filePath !== "") {
    const p = normalizePaths(filePath, governanceHome());
    if (touchesConfig(p)) return "it changes AxonFlow's saved credential or settings";
    if (p.includes(`/extensions/${PLUGIN_ID}/`) || p.endsWith(`/extensions/${PLUGIN_ID}`)) return "it changes the installed AxonFlow plugin";
    return null;
  }
  const cmd = shellCommandOf(toolName, params);
  if (cmd === "") return null;
  // One reading of the command for every check: #136's canonical form, with
  // brace lists expanded.
  const canon = braceExpand(canonCommand(cmd));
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
  const wd = params?.["workdir"] ?? params?.["cwd"];
  const cwd = typeof wd === "string" ? wd : "";
  const reach = commandReachesConfig(canon, cwd, governanceHome());
  if (reach !== null) return `it can reach AxonFlow's saved credential or settings (${reach})`;
  const word = wordsReachConfig(canon, cwd, governanceHome(), commandWrites(canon));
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
  const t = normalizePaths(text, home).toLowerCase();
  const lhome = home.toLowerCase();
  const dirs = protectedDirs(home);
  if (dirs.some((d) => namesPath(t, d))) return true;
  // The verb is looked for with the home directory written as ~ again: a
  // home such as /Users/cp is not a write.
  const verbs = lhome !== "" && lhome !== "/" ? t.split(lhome).join("~") : t;
  for (const parent of new Set(dirs.map((d) => path.dirname(d)))) {
    if (parent !== lhome && namesPath(t, parent) && DIR_WRITE.test(verbs)) return true;
  }
  // A bare, relative `axonflow` segment in a command that names one of
  // those folders (cd ~/.config; mv axonflow x).
  if (/\.config|\.cache|application support|caches/.test(t) &&
      /(^|[\s=:;&|(<>`'"])axonflow(\/|$|[\s;&|)<>`'"])/.test(t)) return true;
  if (/(^|[^a-z0-9_])axonflow_(config|cache)_dir([^a-z0-9_]|$)/.test(t)) return true;
  return /(^|[^a-z0-9_.-])(axonflow\/)?(hosted-[a-z-]+\.json|try-registration\.json|user-token\.json|install-linked|seatbelt-off|trusted-env|throttle-until)([^a-z0-9_.-]|$)/.test(t);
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
  let t = text.replace(/\n+$/, "");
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
    .replace(/\n+$/, "");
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
