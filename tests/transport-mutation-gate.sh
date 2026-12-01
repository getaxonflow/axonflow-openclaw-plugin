#!/usr/bin/env bash
# Mutation gate for the transport rule (tests/transport.test.ts).
#
# A green suite proves nothing on its own. This gate plants one defect at a
# time in the files that implement the transport rule, reruns the suite, and
# requires it to FAIL, once per property those tests claim to protect. One
# planted change is behaviour-preserving and must SURVIVE, which shows the
# suite goes red for a planted defect and not for any edit at all.
#
# Each substitution asserts it matched EXACTLY ONCE and changed the file. The
# file is mutated in place because jest compiles from src/; it is restored from
# a backup held outside the tree on every exit path, and the gate refuses to
# report success unless every file hashes identical to how it started.
#
# Exit: 0 all mutants behaved as required · 1 otherwise.

set -uo pipefail

HARNESS_DIR="$(cd "$(dirname "$0")" && pwd)"
PLUGIN_DIR="$(cd "$HARNESS_DIR/.." && pwd)"
SUITE="tests/transport.test.ts"
FILES="src/transport.ts src/bounded-fetch.ts src/governance.ts src/message-guard.ts src/index.ts src/axonflow-client.ts src/config.ts"

if ! command -v node >/dev/null 2>&1; then
  echo "SKIP: node not on PATH"
  exit 0
fi
if [ ! -d "$PLUGIN_DIR/node_modules" ]; then
  echo "SKIP: node_modules absent — run 'npm ci' first"
  exit 0
fi

BACKUP_DIR=$(mktemp -d)
hash_all() { (cd "$PLUGIN_DIR" && shasum -a 256 $FILES); }
for f in $FILES; do
  mkdir -p "$BACKUP_DIR/$(dirname "$f")"
  cp "$PLUGIN_DIR/$f" "$BACKUP_DIR/$f"
done
ORIGINAL_HASHES=$(hash_all)

restore() { for f in $FILES; do cp "$BACKUP_DIR/$f" "$PLUGIN_DIR/$f"; done; }
cleanup() { restore; rm -rf "$BACKUP_DIR"; }
trap cleanup EXIT

PASSED=0
FAILED=0
pass() { echo "  PASS: $1"; PASSED=$((PASSED + 1)); }
fail() { echo "  FAIL: $1" >&2; FAILED=$((FAILED + 1)); }

apply_mutation() {
  OLD="$2" NEW="$3" SRC="$BACKUP_DIR/$1" DST="$PLUGIN_DIR/$1" node -e '
const fs = require("fs");
const old = process.env.OLD, nw = process.env.NEW;
const src = fs.readFileSync(process.env.SRC, "utf8");
const n = src.split(old).length - 1;
if (n !== 1) { console.error(`AMBIGUOUS: pattern matched ${n} times, expected exactly 1`); process.exit(2); }
const out = src.replace(old, () => nw);
if (out === src) { console.error("NO-OP: substitution changed nothing"); process.exit(3); }
fs.writeFileSync(process.env.DST, out);
'
}

# expect_mutant <killed|survives> <label> <file> <old> <new>
expect_mutant() {
  local want="$1" label="$2" file="$3" old="$4" new="$5"

  restore
  if ! apply_mutation "$file" "$old" "$new"; then
    fail "[$label] could not plant the mutant in $file (pattern absent, ambiguous, or no-op)"
    restore
    return
  fi

  local out rc
  out=$(cd "$PLUGIN_DIR" && npx jest "$SUITE" 2>&1)
  rc=$?
  restore

  # A mutant that does not compile is not a kill: the suite never ran.
  if printf '%s' "$out" | grep -qE 'error TS[0-9]+|SyntaxError'; then
    fail "[$label] the mutant did not compile, so nothing was tested"
    return
  fi

  if [ "$want" = "killed" ]; then
    if [ "$rc" -ne 0 ]; then
      pass "[$label] mutant killed ($(printf '%s' "$out" | grep -cE '^\s+✕') test(s) went red)"
    else
      fail "[$label] MUTANT SURVIVED — the suite does not actually protect this property"
    fi
  else
    if [ "$rc" -eq 0 ]; then
      pass "[$label] control survived, as required"
    else
      fail "[$label] control was KILLED — this mutant is behaviour-preserving, so the suite is red for the wrong reason"
      printf '%s\n' "$out" | grep -E '^\s+✕' >&2
    fi
  fi
}

echo "--- Mutation gate: the transport rule in $SUITE ---"

# --- the rule itself (src/transport.ts) ---

expect_mutant killed "plain http to any host allowed" src/transport.ts \
  '  return { allowed: false, reason: "insecure-http", host, insecureRemoteHttp: true };' \
  '  return { allowed: true, host, insecureRemoteHttp: true };'

expect_mutant killed "any truthy value counts as the opt-in" src/transport.ts \
  '  if (opts?.allowInsecureHttp === true) {' \
  '  if (opts?.allowInsecureHttp) {'

expect_mutant killed "credentials in the URL allowed" src/transport.ts \
  '  if (parsed.username !== "" || parsed.password !== "") {' \
  '  if (parsed.username === "\u0000") {'

expect_mutant killed "a user name alone in the URL allowed" src/transport.ts \
  '  if (parsed.username !== "" || parsed.password !== "") {' \
  '  if (parsed.password !== "") {'

expect_mutant killed "a password alone in the URL allowed" src/transport.ts \
  '  if (parsed.username !== "" || parsed.password !== "") {' \
  '  if (parsed.username !== "") {'

expect_mutant killed "the opt-in checked before the userinfo refusal" src/transport.ts \
  '  if (parsed.username !== "" || parsed.password !== "") {' \
  '  if (opts?.allowInsecureHttp !== true && (parsed.username !== "" || parsed.password !== "")) {'

expect_mutant killed "any scheme allowed" src/transport.ts \
  '  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {' \
  '  if (parsed.protocol === "\u0000") {'

expect_mutant killed "a name that starts with localhost counts as loopback" src/transport.ts \
  '  if (hostname === "localhost") return true;' \
  '  if (hostname.startsWith("localhost")) return true;'

expect_mutant killed "a name that ends with localhost counts as loopback" src/transport.ts \
  '  if (hostname === "localhost") return true;' \
  '  if (hostname.endsWith("localhost")) return true;'

expect_mutant killed "a name that starts with 127. counts as loopback" src/transport.ts \
  '  const m = IPV4_LOOPBACK.exec(hostname);
  if (!m) return false;
  return m.slice(1).every((octet) => Number(octet) <= 255);' \
  '  return hostname.startsWith("127.");'

expect_mutant killed "the IPv4 pattern left unanchored at the end" src/transport.ts \
  'const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;' \
  'const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})/;'

expect_mutant killed "IPv6 loopback no longer recognised" src/transport.ts \
  '  if (hostname === "[::1]") return true;' \
  ''

expect_mutant killed "any IPv6 literal counts as loopback" src/transport.ts \
  '  if (hostname === "[::1]") return true;' \
  '  if (hostname.startsWith("[")) return true;'

expect_mutant killed "IPv4 loopback no longer recognised" src/transport.ts \
  '  return m.slice(1).every((octet) => Number(octet) <= 255);' \
  '  return false;'

expect_mutant killed "the refusal message repeats the whole URL" src/transport.ts \
  '  const host = parsed.host;' \
  '  const host = parsed.href;'

# Control: an equivalent rewrite of the loopback-name test.
expect_mutant survives "equivalent rewrite of the localhost comparison (control)" src/transport.ts \
  '  if (hostname === "localhost") return true;' \
  '  if (hostname.length === 9 && hostname === "localhost") return true;'

# --- the one call site (src/bounded-fetch.ts) ---

expect_mutant killed "the helper no longer applies the rule" src/bounded-fetch.ts \
  '  assertTransportAllowed(url, { allowInsecureHttp: options.allowInsecureHttp });' \
  ''

expect_mutant killed "the helper applies the rule with the opt-in forced on" src/bounded-fetch.ts \
  '  assertTransportAllowed(url, { allowInsecureHttp: options.allowInsecureHttp });' \
  '  assertTransportAllowed(url, { allowInsecureHttp: true });'

expect_mutant killed "the helper never passes the opt-in on" src/bounded-fetch.ts \
  '  assertTransportAllowed(url, { allowInsecureHttp: options.allowInsecureHttp });' \
  '  assertTransportAllowed(url);'

# --- the config key and the client (src/config.ts, src/axonflow-client.ts) ---

expect_mutant killed "the config key accepts any truthy value" src/config.ts \
  '    allowInsecureHttpEndpoint: safe["allowInsecureHttpEndpoint"] === true,' \
  '    allowInsecureHttpEndpoint: Boolean(safe["allowInsecureHttpEndpoint"]),'

expect_mutant killed "the client ignores the config key" src/axonflow-client.ts \
  '    this.allowInsecureHttp = config.allowInsecureHttpEndpoint === true;' \
  '    this.allowInsecureHttp = false;'

expect_mutant killed "the client turns the opt-in on by itself" src/axonflow-client.ts \
  '    this.allowInsecureHttp = config.allowInsecureHttpEndpoint === true;' \
  '    this.allowInsecureHttp = true;'

# --- the hooks (src/governance.ts, src/message-guard.ts) ---

expect_mutant killed "failOpenTools lets a tool run on a refused transport" src/governance.ts \
  '        const transportRefused = err instanceof AxonFlowInsecureTransportError;' \
  '        const transportRefused = false;'

expect_mutant killed "failOpenMessages / onError=allow send a message on a refused transport" src/message-guard.ts \
  '        err instanceof AxonFlowInsecureTransportError
          ? false' \
  '        err instanceof AxonFlowInsecureTransportError && false
          ? false'

# --- startup lines (src/index.ts) ---

expect_mutant killed "no startup error for a refused endpoint" src/index.ts \
  '  if (!transport.allowed) {' \
  '  if (!transport.allowed && false) {'

expect_mutant killed "no startup warning when the opt-in is in use" src/index.ts \
  '  } else if (transport.insecureRemoteHttp) {' \
  '  } else if (transport.insecureRemoteHttp && false) {'

expect_mutant killed "the startup warning fires whenever the key is set, in use or not" src/index.ts \
  '  } else if (transport.insecureRemoteHttp) {' \
  '  } else if (config.allowInsecureHttpEndpoint === true) {'

echo "--- Source integrity ---"
restore
if [ "$(hash_all)" = "$ORIGINAL_HASHES" ]; then
  pass "every mutated file restored byte-identical"
else
  fail "a source file DIFFERS from its pre-gate state — restore it from git before committing"
fi

echo "========================================"
echo " transport rule mutation gate (openclaw)"
echo "========================================"
echo "Passed: $PASSED"
echo "Failed: $FAILED"
[ "$FAILED" -eq 0 ]
