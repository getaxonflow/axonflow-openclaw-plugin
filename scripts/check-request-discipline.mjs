#!/usr/bin/env node
/**
 * Static guard: every network request this package ships passes the
 * transport rule, keeps its deadline armed until the response body has been
 * read, and never follows a redirect.
 *
 * The property is enforced structurally by `src/bounded-fetch.ts`
 * (`fetchBuffered`): one helper applies the transport rule (https, or http to
 * this machine; `src/transport.ts`), sends the request with
 * `redirect: "manual"`, refuses a 3xx, reads the body to the end under a byte
 * limit, and clears its abort timer only afterwards. This guard keeps code from going around that
 * helper. It scans everything that ships and can run:
 *
 *   src/**\/*.ts      the source
 *   bin/**\/*.mjs     the command-line tools (shipped as written)
 *   dist/**\/*.js     the compiled output, when it has been built
 *                    (`--require-dist` makes a missing dist/ a failure)
 *
 * Rules:
 *
 *   1. `fetch` referenced as an identifier: a call, an alias (`const f =
 *      fetch`), `fetch.call(...)`, `fetch.apply(...)`, or `fetch` passed as a
 *      value. Each file may contain exactly the number of references listed
 *      in ALLOWED (the helper's callers pass `fetch` in).
 *      A direct CALL `fetch(...)` is never allowed, in any file: a file
 *      allowed to pass `fetch` to the helper cannot turn that into a call.
 *   2. The global object itself: `globalThis`, or `global` / `window` /
 *      `self` used as a value. Never allowed, in any form
 *      (`globalThis.fetch`, `globalThis["fetch"]`, `const { fetch: f } =
 *      globalThis`, `const g = globalThis`). Nothing this package ships
 *      needs it.
 *   3. A response-body read (`.json(...)`, `.text(...)`, `.arrayBuffer(...)`,
 *      `.blob(...)`, `.formData(...)`, `.getReader(...)`, with or without
 *      arguments, or the bracket forms `["json"]()`): only where ALLOWED
 *      says.
 *   4. A `clearTimeout(...)` that is not the first statement of a `finally`
 *      block, which is how a deadline ends up cleared before the body read.
 *   5. Redirects: the helper must pass `redirect: "manual"` exactly once.
 *   6. Another way to the network: importing, requiring or dynamically
 *      importing `http`, `https`, `http2`, `net`, `tls`, `dgram` or
 *      `child_process` (with or without `node:`) or `undici`; a dynamic
 *      `import(...)` or `require(...)` whose argument is not one plain string
 *      literal (so a module name cannot be assembled at run time); or using
 *      `XMLHttpRequest`, `WebSocket` or `EventSource`: never allowed.
 *   7. Transport: the helper must call `assertTransportAllowed(` exactly
 *      once, before its request call, and the module that defines it must
 *      exist. The insecure-HTTP opt-in may only be passed on from the plugin
 *      config: `allowInsecureHttp: true` (or `allowInsecureHttpEndpoint:
 *      true`) written as a literal in shipped code is a finding.
 *
 * Comments, string and template contents, and regular-expression literals
 * are blanked before the identifier rules run, so a quote inside a regex
 * cannot hide the code that follows it.
 *
 * This is a tripwire for ordinary code, not a proof: text patterns cannot see
 * every way to reach the network. The helper itself and review are the
 * controls; this guard keeps the common shapes from slipping in unnoticed.
 *
 * ALLOWED lists exact counts. A file with more is a finding; a file with
 * fewer is a stale allowance and also fails, so the list cannot rot into a
 * blanket exemption.
 *
 * Usage:
 *   node scripts/check-request-discipline.mjs [--require-dist]
 *   node scripts/check-request-discipline.mjs --self-test
 *
 * Exit codes: 0 PASS, 1 FAIL, 2 SETUP ERROR.
 */

import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Exact allowed occurrences per file, by rule. `dist/x.js` is the compiled
 * form of `src/x.ts` (type-only references such as `typeof fetch` are erased
 * by the compiler, which is why some dist counts are lower).
 *
 * fetchRef:
 * - bounded-fetch.ts: `typeof fetch` in the helper's signature (a type).
 * - axonflow-client.ts: passes `fetch` to the helper.
 * - recover.ts / community-saas-bootstrap.ts: `fetchImpl?: typeof fetch`
 *   option types and the `?? fetch` default handed to the helper.
 * - telemetry.ts: passes `fetch` to the helper twice (the platform-version
 *   probe and the heartbeat POST). Neither carries a credential.
 * - bin/axonflow-openclaw-link.mjs: passes `fetch` to the helper.
 * bodyRead:
 * - bounded-fetch.ts: the helper itself (`getReader()`, and `text()` /
 *   `json()` for response objects that carry no stream). No other file
 *   reads a response body.
 */
const ALLOWED = {
  fetchRef: {
    "src/bounded-fetch.ts": 1,
    "src/axonflow-client.ts": 1,
    "src/recover.ts": 4,
    "src/community-saas-bootstrap.ts": 2,
    "src/telemetry.ts": 2,
    "bin/axonflow-openclaw-link.mjs": 1,
    "dist/axonflow-client.js": 1,
    "dist/recover.js": 2,
    "dist/community-saas-bootstrap.js": 1,
    "dist/telemetry.js": 2,
  },
  bodyRead: {
    "src/bounded-fetch.ts": 3,
    "dist/bounded-fetch.js": 3,
  },
  /** Files that must pass redirect: "manual" exactly once (the helper). */
  helper: ["src/bounded-fetch.ts"],
  helperDist: ["dist/bounded-fetch.js"],
  /** The module that defines the transport rule the helper calls. */
  transport: ["src/transport.ts"],
  transportDist: ["dist/transport.js"],
};

const SCAN = [
  { dir: "src", ext: [".ts"], skip: [".d.ts"], required: true },
  { dir: "bin", ext: [".mjs", ".js", ".cjs"], skip: [], required: false },
  { dir: "dist", ext: [".js", ".mjs", ".cjs"], skip: [], required: false },
];

const NETWORK_MODULES = "(?:node:)?(?:http|https|http2|net|tls|dgram|child_process)|undici";

/**
 * Blank out comments and regular-expression literals; with `strings`, blank
 * string/template contents too. Line structure is kept.
 *
 * A `/` starts a regex literal when it cannot be a division: at the start of
 * the file, or after one of `( , = : [ ! & | ? { } ; + - * % < > ~ ^` or a
 * keyword such as `return`. Inside the literal a `/` within a character
 * class does not end it. Without this, a quote inside a regex (`/["]/`) would
 * open a string that never closes and hide the rest of the line.
 */
function strip(source, { strings }) {
  let out = "";
  let i = 0;
  const n = source.length;
  const blank = (text) => text.replace(/[^\n]/g, " ");
  const regexMayStart = () => {
    const before = out.replace(/\s+$/, "");
    if (before === "") return true;
    if (/[(,=:[!&|?{};+\-*%<>~^]$/.test(before)) return true;
    return /(?:^|[^\w$.])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/.test(before);
  };
  while (i < n) {
    const two = source.slice(i, i + 2);
    const ch = source[i];
    if (two === "//") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? n : end;
      out += blank(source.slice(i, stop));
      i = stop;
    } else if (two === "/*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      out += blank(source.slice(i, stop));
      i = stop;
    } else if (ch === "/" && regexMayStart()) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n && source[j] !== "\n") {
        const c = source[j];
        if (c === "\\") j += 1;
        else if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        let stop = j + 1;
        while (stop < n && /[a-z]/i.test(source[stop])) stop += 1; // flags
        out += "/" + blank(source.slice(i + 1, stop - 1)) + " ";
        i = stop;
      } else {
        out += ch; // not a regex after all (no closing slash on the line)
        i += 1;
      }
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < n && source[j] !== ch) {
        if (source[j] === "\\") j += 1;
        j += 1;
      }
      const stop = Math.min(n, j + 1);
      const inner = source.slice(i + 1, Math.max(i + 1, stop - 1));
      out += ch + (strings ? blank(inner) : inner) + (stop - 1 > i ? ch : "");
      i = stop;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function listFiles(dir, ext, skip) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full, ext, skip));
    else if (ext.some((e) => name.endsWith(e)) && !skip.some((e) => name.endsWith(e))) out.push(full);
  }
  return out.sort();
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const count = (text, pattern) => [...text.matchAll(pattern)];

/** Returns { findings, fileCount } or { setupError } for the tree rooted at `root`. */
function scan(root, allowed, { requireDist = false } = {}) {
  const findings = [];
  const seen = { fetchRef: {}, bodyRead: {} };
  let fileCount = 0;
  let distPresent = false;

  for (const set of SCAN) {
    const dir = join(root, set.dir);
    if (!existsSync(dir)) {
      if (set.required) return { setupError: `no ${set.dir}/ directory under ${root}` };
      if (set.dir === "dist" && requireDist) return { setupError: "dist/ is missing; run `npm run build` first" };
      continue;
    }
    const files = listFiles(dir, set.ext, set.skip);
    if (files.length === 0 && (set.dir === "src" || (set.dir === "dist" && requireDist))) {
      return { setupError: `no source files under ${dir}` };
    }
    if (set.dir === "dist") distPresent = files.length > 0;

    for (const file of files) {
      fileCount += 1;
      const rel = relative(root, file).split("\\").join("/");
      const raw = readFileSync(file, "utf8");
      const code = strip(raw, { strings: true }); // identifiers only
      const text = strip(raw, { strings: false }); // comments gone, strings kept

      // 1. fetch as an identifier (not a property access, not an object key, not a method definition).
      const refs = count(code, /(?<![.\w$])fetch\b(?!\s*:)/g);
      if (refs.length > 0) seen.fetchRef[rel] = refs.length;
      const refBudget = allowed.fetchRef[rel] ?? 0;
      if (refs.length > refBudget) {
        for (const hit of refs) {
          findings.push(`${rel}:${lineOf(code, hit.index)}: reference to fetch outside the bounded helper (call, alias, .call/.apply or value) [${refs.length} found, ${refBudget} allowed]; use fetchBuffered`);
        }
      }

      // 1b. direct CALLS of fetch, counted on their own: a file allowed to pass `fetch` as a value may not call it.
      const calls = count(code, /(?<![.\w$])fetch\s*(?:\(|\.\s*(?:call|apply|bind)\b)/g);
      for (const hit of calls) {
        findings.push(`${rel}:${lineOf(code, hit.index)}: direct call of fetch (never allowed, ${calls.length} found); use fetchBuffered`);
      }

      // 7. the insecure-HTTP opt-in is passed on from config, never written as a literal.
      for (const hit of count(code, /\ballowInsecureHttp(?:Endpoint)?["'`]?\s*\]?\s*[:=]\s*(?:true\b|!0\b|!\s*false\b)/g)) {
        findings.push(`${rel}:${lineOf(code, hit.index)}: the insecure-HTTP opt-in is set by a literal; it may only be passed on from the plugin config`);
      }

      // 2. the global object, in any form: member access, destructuring, or an alias.
      for (const hit of count(code, /(?<![.\w$])(?:globalThis\b|(?:global|window|self)\b(?!\s*\??\s*:))/g)) {
        findings.push(`${rel}:${lineOf(code, hit.index)}: uses the global object (${hit[0]}); fetch must not be reached through it`);
      }

      // 3. response-body reads, dot and bracket forms.
      const reads = [
        ...count(code, /\.(?:json|text|arrayBuffer|blob|formData|getReader)\s*\(/g),
        ...count(text, /\[\s*["'`](?:json|text|arrayBuffer|blob|formData|getReader)["'`]\s*\]/g),
      ];
      if (reads.length > 0) seen.bodyRead[rel] = reads.length;
      const readBudget = allowed.bodyRead[rel] ?? 0;
      if (reads.length > readBudget) {
        findings.push(`${rel}: ${reads.length} response-body read(s), ${readBudget} allowed; use BufferedResponse.parsedJson() / bodyText`);
      }

      // 4. clearTimeout must be the first statement of a finally block.
      const lines = code.split("\n");
      lines.forEach((line, idx) => {
        if (!/\bclearTimeout\s*\(/.test(line)) return;
        let prev = idx - 1;
        while (prev >= 0 && lines[prev].trim() === "") prev -= 1;
        const before = prev >= 0 ? lines[prev].trim() : "";
        const sameLine = /\bfinally\s*\{[^}]*\bclearTimeout\s*\(/.test(line);
        if (!sameLine && !/\bfinally\s*\{$/.test(before)) {
          findings.push(`${rel}:${idx + 1}: clearTimeout() is not the first statement of a finally block; a deadline cleared before the body is read does not bound the read`);
        }
      });

      // 6. other ways to the network.
      const moduleUse = new RegExp(
        `(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\brequire\\s*\\(\\s*|\\bimport\\s+)["'\`](?:${NETWORK_MODULES})["'\`]`,
        "g",
      );
      for (const hit of count(text, moduleUse)) {
        findings.push(`${rel}:${lineOf(text, hit.index)}: imports a network module (${hit[0].replace(/\s+/g, " ")}); every request must go through fetchBuffered`);
      }
      // A dynamic import or require whose argument is not exactly one string literal can name any module at run time.
      for (const hit of count(text, /(?<![.\w$])(?:import|require)\s*\(\s*(?!["'`][^"'`+$]*["'`]\s*\))/g)) {
        findings.push(`${rel}:${lineOf(text, hit.index)}: dynamic import/require whose argument is not a single string literal`);
      }
      for (const hit of count(code, /(?<![.\w$])(?:XMLHttpRequest|WebSocket|EventSource)\b/g)) {
        findings.push(`${rel}:${lineOf(code, hit.index)}: uses ${hit[0]}; every request must go through fetchBuffered`);
      }
    }
  }

  // 5 (continued). The helper refuses redirects itself.
  const helpers = [...allowed.helper, ...(distPresent ? allowed.helperDist : [])];
  for (const rel of helpers) {
    const path = join(root, rel);
    if (!existsSync(path)) {
      findings.push(`${rel}: missing; it must exist and pass redirect: "manual"`);
      continue;
    }
    const text = strip(readFileSync(path, "utf8"), { strings: false });
    if (count(text, /redirect:\s*["'`]manual["'`]/g).length !== 1) {
      findings.push(`${rel}: must pass redirect: "manual" exactly once, so no request follows a redirect`);
    }
    // 7. The helper applies the transport rule before it builds a request.
    const code = strip(readFileSync(path, "utf8"), { strings: true });
    const asserts = count(code, /(?<![.\w$])assertTransportAllowed\s*\(/g);
    const firstRequest = code.search(/(?<![.\w$])fetchImpl\s*\(/);
    if (asserts.length !== 1) {
      findings.push(`${rel}: must call assertTransportAllowed( exactly once [${asserts.length} found], so every request passes the transport rule`);
    } else if (firstRequest !== -1 && asserts[0].index > firstRequest) {
      findings.push(`${rel}: assertTransportAllowed( is called after the request; the transport rule must run before a request is built`);
    }
  }
  for (const rel of [...(allowed.transport ?? []), ...(distPresent ? (allowed.transportDist ?? []) : [])]) {
    if (!existsSync(join(root, rel))) findings.push(`${rel}: missing; it defines the transport rule the helper calls`);
  }

  // A stale allowance is a failure too (dist allowances only when dist was scanned).
  for (const rule of ["fetchRef", "bodyRead"]) {
    for (const [rel, budget] of Object.entries(allowed[rule])) {
      if (rel.startsWith("dist/") && !distPresent) continue;
      const actual = seen[rule][rel] ?? 0;
      if (actual < budget) findings.push(`${rel}: allowance for ${rule} is ${budget} but only ${actual} found; lower ALLOWED to ${actual}`);
    }
  }
  return { findings, fileCount, distPresent };
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "request-discipline-"));
  let failures = 0;
  let assertions = 0;
  const expect = (name, ok) => {
    assertions += 1;
    if (!ok) failures += 1;
    console.log(`  ${ok ? "ok  " : "FAIL"} ${name}`);
  };
  const HELPER = 'export async function fetchBuffered(fetchImpl, url, init, options) {\n  assertTransportAllowed(url, { allowInsecureHttp: options.allowInsecureHttp });\n  return fetchImpl(url, { ...init, redirect: "manual" });\n}\n';
  const TRANSPORT = "export function assertTransportAllowed(url, opts) {}\n";
  const base = { fetchRef: {}, bodyRead: {}, helper: ["src/bounded-fetch.ts"], helperDist: ["dist/bounded-fetch.js"], transport: ["src/transport.ts"], transportDist: ["dist/transport.js"] };
  const tree = (files) => {
    const root = mkdtempSync(join(dir, "case-"));
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(join(root, "src", "bounded-fetch.ts"), HELPER);
    writeFileSync(join(root, "src", "transport.ts"), TRANSPORT);
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), body);
    }
    return root;
  };
  const run = (files, allowed = base, opts = {}) => scan(tree(files), allowed, opts);
  const n = (files, allowed, opts) => (run(files, allowed, opts).findings ?? ["setup"]).length;

  try {
    expect("a clean tree passes", n({ "src/a.ts": "export const x = 1;\n" }) === 0);

    // 1. fetch references
    expect("a direct fetch() is caught", n({ "src/a.ts": "await fetch(url);\n" }) >= 1);
    expect("a multi-line fetch(\\n is caught", n({ "src/a.ts": "await fetch(\n  url,\n);\n" }) >= 1);
    expect("an aliased fetch is caught: const f = fetch; f(u)", n({ "src/a.ts": "const f = fetch;\nawait f(u);\n" }) === 1);
    expect("fetch.call(null, u) is caught", n({ "src/a.ts": "await fetch.call(null, u);\n" }) >= 1);
    expect("fetch.apply(null, [u]) is caught", n({ "src/a.ts": "await fetch.apply(null, [u]);\n" }) >= 1);
    expect("fetch passed as a value is caught unless allowed", n({ "src/a.ts": "run(fetch, u);\n" }) === 1);
    expect("fetch passed as a value passes with its exact allowance", n({ "src/a.ts": "fetchBuffered(fetch, u);\n" }, { ...base, fetchRef: { "src/a.ts": 1 } }) === 0);
    expect("a method named fetch is not a reference to fetch", n({ "src/a.ts": "client.fetch(u); this.refetch(); const o = { fetch: 1 };\n" }) === 0);
    expect("fetch in a comment or a string is ignored", n({ "src/a.ts": '// await fetch(u)\n/* fetch(u) */\nconst s = "fetch(u)";\n' }) === 0);
    expect("one more than the allowance fails", n({ "src/a.ts": "f(fetch); g(fetch);\n" }, { ...base, fetchRef: { "src/a.ts": 1 } }) === 2);
    expect("a stale allowance fails", n({ "src/a.ts": "export {};\n" }, { ...base, fetchRef: { "src/a.ts": 1 } }) === 1);

    // 2. global object
    expect("globalThis.fetch(u) is caught", n({ "src/a.ts": "await globalThis.fetch(u);\n" }) >= 1);
    expect('globalThis["fetch"](u) is caught', n({ "src/a.ts": 'await globalThis["fetch"](u);\n' }) >= 1);
    expect("global.fetch / window.fetch / self.fetch are caught", n({ "src/a.ts": "global.fetch(u); window.fetch(u); self.fetch(u);\n" }) === 3);
    expect("globalThis.fetch is caught even where a fetch reference is allowed", n({ "src/a.ts": "await globalThis.fetch(u);\n" }, { ...base, fetchRef: { "src/a.ts": 1 } }) >= 1);

    expect("const { fetch: f } = globalThis; f(u) is caught", n({ "src/a.ts": "const { fetch: f } = globalThis;\nawait f(u);\n" }) === 1);
    expect("const g = globalThis; g.fetch(u) is caught", n({ "src/a.ts": "const g = globalThis;\nawait g.fetch(u);\n" }) === 1);
    expect("a property named window or self in a type is not the global object", n({ "src/a.ts": "interface W { window?: string; self: number }\nconst o = { window: 1, self: 2 }; o.window; o.self;\n" }) === 0);
    expect("self-hosted in a string is not the global object", n({ "src/a.ts": 'const m = "self-hosted"; const t = `global window`;\n' }) === 0);
    expect(
      "a file allowed to PASS fetch may not CALL it: same reference count, still caught",
      n({ "src/a.ts": "await fetch(u);\n" }, { ...base, fetchRef: { "src/a.ts": 1 } }) === 1,
    );

    // regex literals do not desynchronise the stripper
    expect('a regex literal holding a quote before a direct fetch("u") on the same line is caught', n({ "src/a.ts": 'const ok = /["]/.test(s); await fetch("u");\n' }) >= 1);
    expect("a regex literal holding a quote and a slash in a class is handled", n({ "src/a.ts": "const ok = /[\"'/]x/.test(s); const b = await r.json();\n" }) === 1);
    expect("a division is not a regex: a / b / c; then fetch is still seen", n({ "src/a.ts": "const q = a / b / c; await fetch(u);\n" }) >= 1);
    expect("code inside a regex literal is not code", n({ "src/a.ts": "const re = /fetch(u)\\.json()/;\n" }) === 0);

    // 3. body reads
    expect("r.json(undefined) is caught", n({ "src/a.ts": "const b = await r.json(undefined);\n" }) === 1);
    expect("response.json() is caught", n({ "src/a.ts": "const b = await r.json();\n" }) === 1);
    expect("response.text() is caught", n({ "src/a.ts": "const b = await r.text();\n" }) === 1);
    expect('r["json"]() is caught', n({ "src/a.ts": 'const b = await r["json"]();\n' }) === 1);
    expect("r.body.getReader() is caught", n({ "src/a.ts": "const rd = r.body.getReader();\n" }) === 1);
    expect("parsedJson() and JSON.parse are not body reads", n({ "src/a.ts": "r.parsedJson(); JSON.parse(x); JSON.stringify(y);\n" }) === 0);

    // 4. clearTimeout
    expect("clearTimeout before the body read is caught", n({ "src/a.ts": "const r = await f(u);\nclearTimeout(t);\nreturn r;\n" }) === 1);
    expect("clearTimeout as the first statement of finally passes", n({ "src/a.ts": "try {\n  await f();\n} finally {\n  clearTimeout(t);\n}\n" }) === 0);
    expect("clearTimeout in a catch block is caught", n({ "src/a.ts": "try {\n  await f();\n} catch {\n  clearTimeout(t);\n}\n" }) === 1);

    // 5. redirects
    expect("there is no allowance for a direct call: fetch(u, { redirect: 'error' }) fails even with a reference allowance", n({ "src/t.ts": 'await fetch(u, { redirect: "error" });\n' }, { ...base, fetchRef: { "src/t.ts": 1 } }) === 1);
    expect("a helper that does not pass redirect: manual fails", n({ "src/bounded-fetch.ts": "export const fetchBuffered = (f, u, i) => { assertTransportAllowed(u); return f(u, i); };\n" }) === 1);
    expect("redirect: manual only in a comment does not count", n({ "src/bounded-fetch.ts": '// redirect: "manual"\nexport const fetchBuffered = (f, u, i) => { assertTransportAllowed(u); return f(u, i); };\n' }) === 1);

    // 7. transport
    const helperWith = (body) => ({ "src/bounded-fetch.ts": `export async function fetchBuffered(fetchImpl, url, init, options) {\n${body}}\n` });
    expect("a helper that never applies the transport rule fails", n(helperWith('  return fetchImpl(url, { ...init, redirect: "manual" });\n')) === 1);
    expect("the transport rule only in a comment does not count", n(helperWith('  // assertTransportAllowed(url);\n  return fetchImpl(url, { ...init, redirect: "manual" });\n')) === 1);
    expect("the transport rule applied AFTER the request fails", n(helperWith('  const r = await fetchImpl(url, { ...init, redirect: "manual" });\n  assertTransportAllowed(url);\n  return r;\n')) === 1);
    expect("the transport rule applied twice fails (one call site, one rule)", n(helperWith('  assertTransportAllowed(url);\n  assertTransportAllowed(url);\n  return fetchImpl(url, { ...init, redirect: "manual" });\n')) === 1);
    expect("a missing transport module fails", scan((() => { const root = tree({}); rmSync(join(root, "src", "transport.ts")); return root; })(), base).findings.length === 1);
    expect("a dist tree without dist/transport.js fails", n({ "dist/bounded-fetch.js": HELPER }) === 1);
    expect("a complete dist tree passes", n({ "dist/bounded-fetch.js": HELPER, "dist/transport.js": TRANSPORT }) === 0);
    expect("allowInsecureHttp: true as a literal is caught", n({ "src/a.ts": "fetchBuffered(f, u, i, { timeoutMs: 1, allowInsecureHttp: true });\n" }) === 1);
    expect("allowInsecureHttpEndpoint: true as a literal is caught", n({ "src/a.ts": "const c = { allowInsecureHttpEndpoint: true };\n" }) === 1);
    expect("allowInsecureHttp = true and the minified !0 are caught", n({ "src/a.ts": "o.allowInsecureHttp = true;\n", "bin/b.mjs": "x({allowInsecureHttp:!0});\n" }) === 2);
    expect("the opt-in passed on from config passes", n({ "src/a.ts": "fetchBuffered(f, u, i, { allowInsecureHttp: config.allowInsecureHttpEndpoint === true });\nconst c = { allowInsecureHttpEndpoint: safe.x === true };\ninterface O { allowInsecureHttp?: boolean }\n" }) === 0);
    expect("the opt-in named in a message string is not a literal opt-in", n({ "src/a.ts": 'const m = "set allowInsecureHttpEndpoint: true in the plugin config";\n' }) === 0);

    // 6. other ways to the network
    expect('import ... from "node:https" is caught', n({ "src/a.ts": 'import { request } from "node:https";\n' }) === 1);
    expect('import http from "http" is caught', n({ "src/a.ts": 'import http from "http";\n' }) === 1);
    expect('dynamic import("node:http") is caught', n({ "src/a.ts": 'const h = await import("node:http");\n' }) === 1);
    expect('require("https") is caught', n({ "bin/a.cjs": 'const h = require("https");\n' }) === 1);
    expect('import "undici" / from "undici" is caught', n({ "src/a.ts": 'import { request } from "undici";\n' }) === 1);
    expect('node:net and node:tls are caught', n({ "src/a.ts": 'import net from "node:net";\nimport tls from "node:tls";\n' }) === 2);
    expect('child_process is caught (a shell can run curl)', n({ "src/a.ts": 'import { execFile } from "node:child_process";\n' }) === 1);
    expect('import("node:" + "https") is caught: the argument is not one string literal', n({ "src/a.ts": 'const h = await import("node:" + "https");\n' }) === 1);
    expect("import(name) with a variable is caught", n({ "src/a.ts": "const h = await import(name);\n" }) === 1);
    expect("import(`node:${x}`) with a template is caught", n({ "src/a.ts": "const h = await import(`node:${x}`);\n" }) === 1);
    expect('a literal relative import("./status.js") and a type import("./x.js").T pass', n({ "src/a.ts": 'const m = await import("./status.js");\nexport function f(e: import("./x.js").T) {}\n' }) === 0);
    expect("WebSocket / XMLHttpRequest / EventSource are caught", n({ "src/a.ts": "new WebSocket(u); new XMLHttpRequest(); new EventSource(u);\n" }) === 3);
    expect('node:fs, node:path, node:crypto are not network modules', n({ "src/a.ts": 'import * as fs from "node:fs";\nimport { join } from "node:path";\nimport { randomBytes } from "node:crypto";\n' }) === 0);
    expect("a module name in a comment is ignored", n({ "src/a.ts": '// import http from "node:http"\nexport {};\n' }) === 0);

    // bin/ and dist/ are scanned
    expect("a direct fetch in bin/*.mjs is caught", n({ "bin/tool.mjs": "const r = await fetch(u);\n" }) >= 1);
    expect("a body read in bin/*.mjs is caught", n({ "bin/tool.mjs": "const b = await r.json();\n" }) === 1);
    expect("a direct fetch in dist/*.js is caught", n({ "dist/x.js": "await fetch(u);\n", "dist/bounded-fetch.js": HELPER, "dist/transport.js": TRANSPORT }) >= 1);
    expect("a dist helper that lost redirect: manual is caught", n({ "dist/bounded-fetch.js": "export const fetchBuffered = (f, u, i) => { assertTransportAllowed(u); return f(u, i); };\n", "dist/transport.js": TRANSPORT }) === 1);
    expect("--require-dist turns a missing dist/ into a setup error", run({ "src/a.ts": "export {};\n" }, base, { requireDist: true }).setupError !== undefined);
    expect("without --require-dist a missing dist/ is not an error", n({ "src/a.ts": "export {};\n" }) === 0);

    // setup
    const empty = mkdtempSync(join(dir, "empty-"));
    expect("a tree with no src/ is a setup error, not a pass", scan(empty, base).setupError !== undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`SELF-TEST: ${assertions} assertions, ${failures} failures`);
  return failures === 0 ? 0 : 1;
}

if (process.argv.includes("--self-test")) {
  process.exit(selfTest());
}

const result = scan(REPO_ROOT, ALLOWED, { requireDist: process.argv.includes("--require-dist") });
if (result.setupError) {
  console.error(`check-request-discipline: SETUP ERROR — ${result.setupError}`);
  process.exit(2);
}
if (result.findings.length > 0) {
  console.error("check-request-discipline: FAIL");
  for (const finding of result.findings) console.error(`  ${finding}`);
  console.error(
    "\nEvery request must go through fetchBuffered (src/bounded-fetch.ts), which keeps the deadline armed\n" +
      "until the response body has been read, never follows a redirect, and applies the transport rule first.\n" +
      "See the header of this script.",
  );
  process.exit(1);
}
console.log(
  `check-request-discipline: PASS — ${result.fileCount} files in src/, bin/${result.distPresent ? " and dist/" : " (dist/ not built, not scanned)"}; ` +
    "no request, body read or network module outside the bounded helper beyond the listed allowances, " +
    "every clearTimeout() sits in a finally block, no request follows a redirect, " +
    "and the helper applies the transport rule before every request.",
);
process.exit(0);
