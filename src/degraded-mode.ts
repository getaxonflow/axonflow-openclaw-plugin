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
function protectedTarget(word: string, home: string): boolean {
  let t = word;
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
  "caffeinate", "timeout", "gtimeout", "coproc", "watch",
]);
/** Shell keywords that start a command list: the next word runs too. */
const KEYWORDS = new Set(["if", "then", "do", "else", "elif", "while", "until", "!"]);
/** Wrapper options that take a value: the value is skipped too. */
const WRAPPER_VALUE_OPTS = new Set([
  "sudo:-u", "sudo:-g", "sudo:-h", "sudo:-p", "sudo:-C", "sudo:-U", "sudo:-r", "sudo:-t", "sudo:-D", "sudo:-T",
  "doas:-u", "doas:-C", "env:-u", "env:-C", "env:-S", "env:-P", "timeout:-s", "timeout:-k", "gtimeout:-s",
  "gtimeout:-k", "nice:-n", "watch:-n", "xargs:-I", "xargs:-n", "xargs:-P", "xargs:-L", "xargs:-s", "xargs:-E", "xargs:-d",
]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "eval"]);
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
  let i = 0;
  // Skip wrappers that run the next word as the command.
  let wrapper = "";
  while (i < n) {
    const w = words[i]!;
    if (WRAPPERS.has(w)) { wrapper = w; i += 1; continue; }
    if (KEYWORDS.has(w)) { i += 1; continue; }
    if (w.startsWith("-")) {
      if (wrapper === "") break;
      i += WRAPPER_VALUE_OPTS.has(`${wrapper}:${w}`) ? 2 : 1;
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
  let base = words[i]!.replace(/\\/g, "").replace(/^[\s\S]*\//, "");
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
 * fixed name (.DS_Store, __pycache__) or a pattern that ends in a literal
 * part with a letter or digit after its last wildcard (*.pyc,
 * *\/node_modules, *~). A pattern of wildcards and classes only (*, .*, ?*,
 * [a-z]*, *\/*) matches nearly everything: not a filter. A -regex counts only
 * as ".*" plus such a literal tail (.*\.pyc).
 */
function findAnchored(test: string, pat: string): boolean {
  if (pat === "") return false;
  if (test === "-regex" || test === "-iregex") {
    return /^\.\*(\\\.|\/)?[A-Za-z0-9_~-]+((\\\.|\/)[A-Za-z0-9_~-]+)*\$?$/.test(pat);
  }
  const m = /^.*[\]*?[](.*)$/.exec(pat);
  const tail = m ? (m[1] ?? "") : pat;
  return /[A-Za-z0-9_~-]/.test(tail);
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
 * cat <<EOF > x.sh && bash x.sh). Any other body is scanned as commands. A
 * delimiter with a backslash or partial quoting counts as unquoted. (The
 * first awk of the bash.)
 */
function dropHereDocBodies(cmd: string): string[] {
  const L = cmd.split("\n");
  const body: boolean[] = [];
  const qd: boolean[] = [];
  const delim: boolean[] = [];
  let skip = "";
  let strip = false;
  let quoted = false;
  for (let i = 0; i < L.length; i++) {
    const s = L[i]!;
    if (skip !== "") {
      const t = strip ? s.replace(/^\t+/, "") : s;
      body[i] = true;
      qd[i] = quoted;
      if (t === skip) { skip = ""; delim[i] = true; }
      continue;
    }
    let p = s.indexOf("<<");
    while (p >= 0 && (s.charAt(p + 2) === "<" || (p > 0 && s.charAt(p - 1) === "<"))) {
      p = s.indexOf("<<", p + 3);
    }
    if (p >= 0) {
      let rest = s.slice(p + 2);
      strip = false;
      if (rest.startsWith("-")) { strip = true; rest = rest.slice(1); }
      rest = rest.replace(/^[ \t]*/, "");
      quoted = false;
      const mq = /^'[A-Za-z_][A-Za-z0-9_]*'/.exec(rest) ?? /^"[A-Za-z_][A-Za-z0-9_]*"/.exec(rest);
      if (mq) {
        skip = mq[0].slice(1, -1);
        quoted = true;
      } else {
        const mu = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
        if (mu) {
          const nx = rest.charAt(mu[0].length);
          if (nx !== "\\" && nx !== "'" && nx !== '"') skip = mu[0];
        }
      }
    }
  }
  let outside = "";
  for (let i = 0; i < L.length; i++) if (!body[i]) outside += ` ${L[i]} `;
  outside = outside.replace(/[;&|()`$<>\t]/g, " ");
  const shellword = /(^|[ /])(sh|bash|zsh|dash|ksh|fish|eval|source|\.|exec|xargs|sudo|doas|env|nohup|command|time|watch|parallel|coproc)( |$)/.test(outside);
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
      if (nx === "\n") { buf[d] += " "; i++; continue; }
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
  const t = line.replace(/["'\\]/g, "").replace(/[;&|()`$<>{}\t\r\n]/g, " ");
  const sw = /[ /](sh|bash|zsh|dash|ksh|fish|eval|source|\.|exec|xargs|sudo|doas|env|nohup|command|time|watch|parallel|coproc) /.test(` ${t} `);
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

function catastrophicReasonDepth(depth: number, rawCmd: string, home: string, st: ScanState): string | null {
  const squeezed = rawCmd.replace(/[ \t]/g, "");
  if (squeezed.includes(":(){:|:&};:") || squeezed.includes(":(){:|:};:")) return "a fork bomb";
  if (/>[ \t\r\f\v]*\/dev\/(r?disk[0-9]|sd[a-z]|hd[a-z]|nvme[0-9]|xvd[a-z]|vd[a-z]|mmcblk[0-9])/.test(rawCmd)) {
    return "a raw write to a disk device";
  }
  // ${HOME}, ${HOME:?}, ${HOME:-x} ... all name the home directory: write them
  // as $HOME before the split below cuts the braces apart.
  let cmd = rawCmd.replace(/\$\{HOME(:?[-?+=][^}\n]*)?\}/g, () => "$HOME").replace(/\n+$/, "");
  // Expand brace lists the way the shell will (~/{tmp,cache} is ~/tmp
  // ~/cache; ~/{,x} includes ~/ itself), so a { } list is not read as a group.
  for (let k = 0; k < 20; k++) {
    const m = BRACE_LIST.exec(cmd);
    if (m === null) break;
    const [whole, pre, list, post] = m as unknown as [string, string, string, string];
    const out = list.split(",").map((item) => pre + item + post).join(" ");
    const at = cmd.indexOf(whole);
    cmd = cmd.slice(0, at) + out + cmd.slice(at + whole.length);
  }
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
  if (/axonflow-openclaw-link(\.mjs)?/.test(text) && /--(replace|unlink|endpoint|portal)\b/.test(text)) {
    return "it re-links AxonFlow to another account or endpoint";
  }
  if (/extensions\/axonflow-governance\b/i.test(text) && /\b(rm|mv|cp|unlink|rmdir|chmod|chown|truncate|tee|sed|ln)\b|>/.test(text)) {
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
  const home = os.homedir();
  const t = normalizePaths(text, home).toLowerCase();
  const lhome = home.toLowerCase();
  const dirs = protectedDirs(home);
  if (dirs.some((d) => namesPath(t, d))) return true;
  for (const parent of new Set(dirs.map((d) => path.dirname(d)))) {
    if (parent !== lhome && namesPath(t, parent) && DIR_WRITE.test(t)) return true;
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
