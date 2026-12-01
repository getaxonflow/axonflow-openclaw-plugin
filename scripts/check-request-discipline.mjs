#!/usr/bin/env node
/**
 * Static guard: every network request in the plugin keeps its deadline armed
 * until the response body has been read.
 *
 * The property is enforced structurally by `src/bounded-fetch.ts`
 * (`fetchBuffered`): one helper sends the request, reads the body to the end
 * under a byte limit, and clears its abort timer only afterwards. This guard
 * keeps new code from going around that helper. It checks `src/**\/*.ts`
 * for three shapes:
 *
 *   1. A direct `fetch(...)` call outside the helper.
 *   2. A response-body read (`.json()`, `.text()`, `.arrayBuffer()`,
 *      `.blob()`, `.formData()`) outside the helper.
 *   3. A `clearTimeout(...)` that is not the first statement of a `finally`
 *      block, which is how a deadline ends up cleared before the body read.
 *   4. A request that could follow a redirect: the helper must pass
 *      `redirect: "manual"` (it refuses the 3xx itself), and every allowed
 *      direct `fetch(...)` must pass `redirect: "error"`.
 *
 * `ALLOWED` lists the exact number of occurrences each file may have. A file
 * with more is a finding; a file with fewer is a stale allowance and also
 * fails, so the list cannot rot into a blanket exemption.
 *
 * Usage:
 *   node scripts/check-request-discipline.mjs              check src/
 *   node scripts/check-request-discipline.mjs --self-test  prove both directions on fixtures
 *
 * Exit codes: 0 PASS, 1 FAIL, 2 SETUP ERROR.
 */

import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Exact allowed occurrences per file, by rule.
 *
 * - bounded-fetch.ts is the helper: it reads the body (`text()`, `json()`
 *   for response objects that carry no stream) and owns the one timer.
 * - telemetry.ts keeps two direct requests with their own short deadlines:
 *   the platform-version probe (reads a body; its timer is cleared in a
 *   `finally` after the read) and the heartbeat POST (reads no body).
 */
const ALLOWED = {
  directFetch: { "src/telemetry.ts": 2 },
  bodyRead: { "src/bounded-fetch.ts": 2, "src/telemetry.ts": 1 },
  clearTimeoutOutsideFinally: {},
};

/** Raw-source requirements (string literals matter here, so comments are stripped but strings are kept). */
const REDIRECT_POLICY = {
  helper: { file: "src/bounded-fetch.ts", pattern: /redirect:\s*"manual"/g, count: 1 },
  direct: /redirect:\s*"error"/g,
};

/** Blank out comments only, keeping strings and line structure. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`])\/\/[^\n]*/g, (m, lead) => lead + " ".repeat(m.length - lead.length));
}

const RULES = {
  directFetch: {
    describe: "direct fetch() call outside src/bounded-fetch.ts (use fetchBuffered)",
    pattern: /(?<![.\w$])fetch\s*\(/g,
  },
  bodyRead: {
    describe: "response body read outside src/bounded-fetch.ts (use BufferedResponse.parsedJson() / bodyText)",
    pattern: /\.(?:json|text|arrayBuffer|blob|formData)\s*\(\s*\)/g,
  },
};

/** Blank out comments and string/template literals, keeping line structure. */
function stripCommentsAndStrings(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  const blank = (text) => text.replace(/[^\n]/g, " ");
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
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < n && source[j] !== ch) {
        if (source[j] === "\\") j += 1;
        j += 1;
      }
      const stop = Math.min(n, j + 1);
      out += ch + blank(source.slice(i + 1, stop - 1)) + (stop - 1 > i ? ch : "");
      i = stop;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function listTsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(full);
  }
  return out.sort();
}

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

/** Returns { findings: string[], counts: {rule: {file: n}} } for the tree rooted at `root`. */
function scan(root, allowed) {
  const srcDir = join(root, "src");
  const findings = [];
  const counts = { directFetch: {}, bodyRead: {}, clearTimeoutOutsideFinally: {} };
  let files;
  try {
    files = listTsFiles(srcDir);
  } catch {
    return { setupError: `no src/ directory under ${root}` };
  }
  if (files.length === 0) return { setupError: `no .ts files under ${srcDir}` };

  for (const file of files) {
    const rel = relative(root, file).split("\\").join("/");
    const code = stripCommentsAndStrings(readFileSync(file, "utf8"));

    for (const [rule, { describe, pattern }] of Object.entries(RULES)) {
      const hits = [...code.matchAll(pattern)];
      if (hits.length === 0) continue;
      counts[rule][rel] = hits.length;
      const budget = allowed[rule][rel] ?? 0;
      if (hits.length > budget) {
        for (const hit of hits) {
          findings.push(`${rel}:${lineOf(code, hit.index)}: ${describe} [${hits.length} found, ${budget} allowed]`);
        }
      }
    }

    // clearTimeout must be the first statement of a `finally` block.
    const lines = code.split("\n");
    let outside = 0;
    lines.forEach((line, idx) => {
      if (!/\bclearTimeout\s*\(/.test(line)) return;
      let prev = idx - 1;
      while (prev >= 0 && lines[prev].trim() === "") prev -= 1;
      const before = prev >= 0 ? lines[prev].trim() : "";
      const sameLine = /\bfinally\s*\{[^}]*\bclearTimeout\s*\(/.test(line);
      if (!sameLine && !/\bfinally\s*\{$/.test(before)) {
        outside += 1;
        const budget = allowed.clearTimeoutOutsideFinally[rel] ?? 0;
        if (budget === 0) {
          findings.push(
            `${rel}:${idx + 1}: clearTimeout() is not the first statement of a finally block; ` +
              "a deadline cleared before the body is read does not bound the read",
          );
        }
      }
    });
    if (outside > 0) counts.clearTimeoutOutsideFinally[rel] = outside;
  }

  // Redirect policy. The helper refuses redirects itself; each allowed direct fetch must error on one.
  if (allowed.redirectPolicy !== false) {
    const helperPath = join(root, REDIRECT_POLICY.helper.file);
    let helperSource = "";
    try {
      helperSource = stripComments(readFileSync(helperPath, "utf8"));
    } catch {
      findings.push(`${REDIRECT_POLICY.helper.file}: missing; it must exist and pass redirect: "manual"`);
    }
    if (helperSource && (helperSource.match(REDIRECT_POLICY.helper.pattern) ?? []).length !== REDIRECT_POLICY.helper.count) {
      findings.push(`${REDIRECT_POLICY.helper.file}: must pass redirect: "manual" exactly once, so no request follows a redirect`);
    }
    for (const [rel, budget] of Object.entries(allowed.directFetch)) {
      let source = "";
      try {
        source = stripComments(readFileSync(join(root, rel), "utf8"));
      } catch {
        continue;
      }
      const errors = (source.match(REDIRECT_POLICY.direct) ?? []).length;
      if (errors < budget) {
        findings.push(`${rel}: ${budget} direct fetch() call(s) allowed but only ${errors} pass redirect: "error"`);
      }
    }
  }

  // A stale allowance is a failure too.
  for (const [rule, perFile] of Object.entries(allowed)) {
    for (const [rel, budget] of Object.entries(perFile)) {
      const actual = counts[rule][rel] ?? 0;
      if (actual < budget) {
        findings.push(`${rel}: allowance for ${rule} is ${budget} but only ${actual} found; lower ALLOWED to ${actual}`);
      }
    }
  }
  return { findings, counts, fileCount: files.length };
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "request-discipline-"));
  let failures = 0;
  let assertions = 0;
  const expect = (name, ok) => {
    assertions += 1;
    if (!ok) {
      failures += 1;
      console.error(`  FAIL ${name}`);
    } else {
      console.log(`  ok   ${name}`);
    }
  };
  const tree = (files) => {
    const root = mkdtempSync(join(dir, "case-"));
    mkdirSync(join(root, "src"), { recursive: true });
    for (const [name, body] of Object.entries(files)) writeFileSync(join(root, "src", name), body);
    return root;
  };
  const none = { directFetch: {}, bodyRead: {}, clearTimeoutOutsideFinally: {}, redirectPolicy: false };
  const withRedirects = { directFetch: { "src/t.ts": 1 }, bodyRead: {}, clearTimeoutOutsideFinally: {} };
  const helperOk = 'await fetchImpl(url, { ...init, redirect: "manual", signal });\n';
  const run = (files, allowed = none) => scan(tree(files), allowed).findings ?? ["setup"];

  try {
    expect("a clean file passes", run({ "a.ts": "export const x = 1;\n" }).length === 0);
    expect("a direct fetch() is caught", run({ "a.ts": "await fetch(url);\n" }).length === 1);
    expect("a multi-line fetch(\\n is caught", run({ "a.ts": "await fetch(\n  url,\n);\n" }).length === 1);
    expect("a method named fetch is not a direct fetch", run({ "a.ts": "client.fetch(url); this.refetch();\n" }).length === 0);
    expect("fetch passed as a value is not a call", run({ "a.ts": "fetchBuffered(fetch, url, init, opts);\n" }).length === 0);
    expect("fetch( in a comment is ignored", run({ "a.ts": "// await fetch(url)\n/* fetch(url) */\n" }).length === 0);
    expect("fetch( in a string is ignored", run({ "a.ts": 'const s = "call fetch(url) here";\n' }).length === 0);
    expect("response.json() is caught", run({ "a.ts": "const b = await response.json();\n" }).length === 1);
    expect("response.text() is caught", run({ "a.ts": "const b = await r.text();\n" }).length === 1);
    expect("parsedJson() is not a body read", run({ "a.ts": "const b = response.parsedJson();\n" }).length === 0);
    expect("JSON.parse is not a body read", run({ "a.ts": "JSON.parse(x); JSON.stringify(y);\n" }).length === 0);
    expect(
      "clearTimeout before the body read is caught",
      run({ "a.ts": "const r = await f(url);\nclearTimeout(t);\nreturn r.body;\n" }).length === 1,
    );
    expect(
      "clearTimeout as the first statement of finally passes",
      run({ "a.ts": "try {\n  await f();\n} finally {\n  clearTimeout(t);\n}\n" }).length === 0,
    );
    expect(
      "clearTimeout in a catch block is caught",
      run({ "a.ts": "try {\n  await f();\n} catch {\n  clearTimeout(t);\n}\n" }).length === 1,
    );
    expect(
      "an exact allowance passes",
      run({ "t.ts": "await fetch(a);\nawait fetch(b);\n" }, { ...none, directFetch: { "src/t.ts": 2 } }).length === 0,
    );
    expect(
      "one more than the allowance fails",
      run({ "t.ts": "await fetch(a);\nawait fetch(b);\nawait fetch(c);\n" }, { ...none, directFetch: { "src/t.ts": 2 } })
        .length === 3,
    );
    expect(
      "a stale allowance fails",
      run({ "t.ts": "await fetch(a);\n" }, { ...none, directFetch: { "src/t.ts": 2 } }).length === 1,
    );
    expect(
      "redirect policy: helper with manual + direct fetch with error passes",
      run({ "bounded-fetch.ts": helperOk, "t.ts": 'await fetch(u, { redirect: "error" });\n' }, withRedirects).length === 0,
    );
    expect(
      "redirect policy: a helper that does not pass redirect: manual fails",
      run({ "bounded-fetch.ts": "await fetchImpl(url, { ...init, signal });\n", "t.ts": 'await fetch(u, { redirect: "error" });\n' }, withRedirects).length === 1,
    );
    expect(
      "redirect policy: redirect: manual only in a comment does not count",
      run({ "bounded-fetch.ts": '// redirect: "manual"\nawait fetchImpl(url, { signal });\n', "t.ts": 'await fetch(u, { redirect: "error" });\n' }, withRedirects).length === 1,
    );
    expect(
      "redirect policy: an allowed direct fetch without redirect: error fails",
      run({ "bounded-fetch.ts": helperOk, "t.ts": "await fetch(u, { method: 'GET' });\n" }, withRedirects).length === 1,
    );
    expect(
      "redirect policy: a missing helper fails",
      run({ "t.ts": 'await fetch(u, { redirect: "error" });\n' }, withRedirects).length === 1,
    );
    expect("an empty tree is a setup error, not a pass", scan(mkdtempSync(join(dir, "empty-")), none).setupError !== undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`SELF-TEST: ${assertions} assertions, ${failures} failures`);
  return failures === 0 ? 0 : 1;
}

if (process.argv.includes("--self-test")) {
  process.exit(selfTest());
}

const result = scan(REPO_ROOT, ALLOWED);
if (result.setupError) {
  console.error(`check-request-discipline: SETUP ERROR — ${result.setupError}`);
  process.exit(2);
}
if (result.findings.length > 0) {
  console.error("check-request-discipline: FAIL");
  for (const finding of result.findings) console.error(`  ${finding}`);
  console.error(
    "\nEvery request must go through fetchBuffered (src/bounded-fetch.ts), which keeps the\n" +
      "deadline armed until the response body has been read. See the header of this script.",
  );
  process.exit(1);
}
console.log(
  `check-request-discipline: PASS — ${result.fileCount} source files; no request or body read outside ` +
    "the bounded helper beyond the listed allowances, every clearTimeout() sits in a finally block, and no request follows a redirect.",
);
process.exit(0);
