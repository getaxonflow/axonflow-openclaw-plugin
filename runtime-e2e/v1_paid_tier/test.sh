#!/usr/bin/env bash
# OpenClaw runtime E2E: the retired licence token + free email recovery.
#
# (The directory keeps its historical name; the paid-tier path it was named
# for is retired.)
#
#   Feature 1 — the retired plugin-claim licence token
#     • Configure the plugin with a licence token (pluginConfig.licenseToken).
#     • Confirm the OpenClaw runtime still loads the plugin: the key stays in
#       the manifest's configSchema as deprecated, so strict config
#       validation accepts an existing config that still sets it.
#     • Confirm plugin init logs that the token is retired and ignored, and
#       never a Pro-tier canary.
#     • Drive a governed request and, where the agent exposes the
#       plugin-claim counter, confirm it did NOT move: no X-License-Token
#       reached the agent.
#
#   Feature 2 — clawhub-style `recover` flow (W3 free recovery)
#     • Register a fresh community-saas tenant bound to a test email.
#     • Invoke bin/axonflow-openclaw-recover <email> via the plugin's CLI.
#     • Extract the magic-link token from the agent's capture file
#       (AXONFLOW_RECOVERY_TEST_CAPTURE_FILE — must be set on the agent).
#     • Re-invoke the recover CLI with --verify <token>, asserting:
#         - new credentials are issued
#         - try-registration.json is persisted at $AXONFLOW_CONFIG_DIR
#         - the persisted credentials authenticate against the agent
#
# PREREQ ENV (on the agent container):
#   AXONFLOW_RECOVERY_TEST_CAPTURE_FILE  — path the agent writes magic links to

# PREREQ ENV (on the test-driver shell):
#   AXONFLOW_ENDPOINT       — agent base URL (default http://localhost:8080)
#   AXONFLOW_CLIENT_ID      — community-saas tenant id (default demo-client)
#   AXONFLOW_CLIENT_SECRET  — community-saas tenant secret

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
# shellcheck source=../_lib/openclaw-runtime.sh
source "$SCRIPT_DIR/../_lib/openclaw-runtime.sh"

runtime_e2e_skip_if_unavailable

CAPTURE_FILE="${AXONFLOW_RECOVERY_TEST_CAPTURE_FILE:-/tmp/axonflow-recovery-captures.txt}"
TEST_EMAIL="${TEST_EMAIL:-w3-w4-runtime-test-$$-$(date +%s)@axonflow-test.invalid}"

# Per-run synthetic source IP for X-Forwarded-For. The agent's
# /api/v1/register and /api/v1/recover share an in-memory per-IP rate
# limiter (5 calls per IP per hour). On a long-running stack the test
# host's real IP often hits that cap quickly, which silently turns the
# recover step into a no-op (the recovery handler returns generic 202
# even when rate-limited, by design, to prevent enumeration). Driving
# each test run from a unique synthetic source-IP keeps the rate-limit
# bucket fresh per run. Safe: extractClientIP() honors XFF unconditionally
# in the local stack, and this header has no effect on routing.
RUNTIME_E2E_XFF="${RUNTIME_E2E_XFF:-10.99.$((RANDOM % 250)).$((RANDOM % 250))}"

# A sentinel licence token. The plugin must ignore it; nothing about this
# test depends on it being valid.
LICENSE_TOKEN_FOR_TEST="AXON-runtime-e2e-retired-token-$(date +%s)-$$"

CONFIG_DIR_OVERRIDE="${AXONFLOW_CONFIG_DIR:-$(mktemp -d -t axonflow-recover-cfg.XXXXXX)}"
export AXONFLOW_CONFIG_DIR="$CONFIG_DIR_OVERRIDE"

cleanup() {
    echo ""
    echo "=== Cleanup ==="
    # Don't blow away a user-supplied AXONFLOW_CONFIG_DIR — only the temp
    # we created.
    if [[ "$CONFIG_DIR_OVERRIDE" == /tmp/axonflow-recover-cfg.* ]]; then
        rm -rf "$CONFIG_DIR_OVERRIDE" 2>/dev/null || true
    fi
    rm -f "$CAPTURE_FILE" 2>/dev/null || true
}
trap cleanup EXIT

echo "=== runtime-e2e: retired licence token + W3 recovery — OpenClaw plugin ==="
echo "Agent URL:       $AXONFLOW_ENDPOINT"
echo "Capture file:    $CAPTURE_FILE"
echo "Config dir:      $CONFIG_DIR_OVERRIDE"
echo "Test email:      $TEST_EMAIL"
echo "Retired token:   ${LICENSE_TOKEN_FOR_TEST:0:24}… (must be ignored)"
echo "Synthetic XFF:   $RUNTIME_E2E_XFF (per-IP rate-limit dodge for /api/v1/register + /api/v1/recover)"
echo ""

# -----------------------------------------------------------------------------
# Feature 1 — the retired licence token is accepted in config and ignored
# -----------------------------------------------------------------------------
echo "--- Feature 1: retired licence token ---"

# 1a. Snapshot the agent's plugin-claim counter, when exposed. A plugin that
#     still sent X-License-Token would move it.
echo "Step 1a: snapshot agent /metrics plugin-claim counter (if exposed)"
claim_total() {
    printf '%s' "$1" \
        | awk '/^axonflow_agent_plugin_claim_validations_total\{/ {sum += $2} END {print sum + 0}'
}
METRICS_BEFORE=$(curl -sf "$AXONFLOW_ENDPOINT/metrics" 2>/dev/null || true)
if printf '%s' "$METRICS_BEFORE" | grep -q "axonflow_agent_plugin_claim_validations_total"; then
    METRICS_EXPOSED=1
    BEFORE_CLAIMS=$(claim_total "$METRICS_BEFORE")
    echo "  ✓ counter exposed; baseline total=$BEFORE_CLAIMS"
else
    METRICS_EXPOSED=0
    echo "  ⚠ axonflow_agent_plugin_claim_validations_total not exposed at $AXONFLOW_ENDPOINT/metrics"
    echo "    — relying on the init-log assertions (the unit suite pins the wire)"
fi

# 1b. Build + install the local plugin, then set licenseToken in its config.
echo "Step 1b: build + install local plugin, set pluginConfig.licenseToken"
( cd "$PLUGIN_DIR" && npm run --silent build ) >/dev/null 2>&1 || {
    echo "  ✗ FAIL: plugin build failed"
    exit 1
}
INSTALL_LOG=$(mktemp -t axonflow-install.XXXXXX)
(
    cd "$PLUGIN_DIR" \
    && openclaw plugins install --force --dangerously-force-unsafe-install . 2>&1
) > "$INSTALL_LOG"

if ! grep -qE "Registered [0-9]+ agent-callable tools" "$INSTALL_LOG"; then
    echo "  ✗ FAIL: OpenClaw runtime did not log 'Registered N agent-callable tools'"
    tail -20 "$INSTALL_LOG" | sed 's/^/      /'
    exit 1
fi
echo "  ✓ plugin installed"

openclaw config set "plugins.entries.axonflow-governance.config.endpoint" "$AXONFLOW_ENDPOINT" >/dev/null
openclaw config set "plugins.entries.axonflow-governance.config.clientId" "$AXONFLOW_CLIENT_ID" >/dev/null
openclaw config set "plugins.entries.axonflow-governance.config.clientSecret" "$AXONFLOW_CLIENT_SECRET" >/dev/null
openclaw config set "plugins.entries.axonflow-governance.config.userEmail" \
    "${AXONFLOW_TEST_USER_EMAIL:-dev@getaxonflow.com}" >/dev/null
if ! openclaw config set "plugins.entries.axonflow-governance.config.licenseToken" \
    "$LICENSE_TOKEN_FOR_TEST" >/dev/null 2>&1; then
    echo "  ✗ FAIL: OpenClaw refused pluginConfig.licenseToken — the deprecated key must stay in configSchema"
    exit 1
fi
echo "  ✓ pluginConfig.licenseToken accepted by config validation"

# 1c. One short agent turn so the plugin loads and logs its init lines.
echo "Step 1c: drive one short agent turn so the plugin loads"
TURN_LOG=$(mktemp -t axonflow-turn.XXXXXX)
TURN_PROMPT="Say only the literal words DONE. Do not call any tools."
timeout 90 openclaw agent \
    --session-id "$(openclaw_fresh_session_id)" \
    --local \
    --agent main \
    --model "$OPENCLAW_E2E_MODEL" \
    --message "$TURN_PROMPT" \
    --json \
    --thinking off \
    >"$TURN_LOG" 2>&1 || true

if grep -q "licenseToken is retired and ignored" "$TURN_LOG" "$INSTALL_LOG"; then
    echo "  ✓ PASS: init logged that the licence token is retired and ignored"
else
    echo "  ✗ FAIL: retired-token init line not found in turn log or install log"
    tail -20 "$TURN_LOG" | sed 's/^/      /'
    exit 1
fi
if grep -qE "\[AxonFlow\] Pro tier|X-License-Token forwarded" "$TURN_LOG" "$INSTALL_LOG"; then
    echo "  ✗ FAIL: a Pro-tier canary is still emitted"
    exit 1
fi
if grep -qF "$LICENSE_TOKEN_FOR_TEST" "$TURN_LOG" "$INSTALL_LOG"; then
    echo "  ✗ FAIL: the token value appeared in plugin output"
    exit 1
fi
echo "  ✓ PASS: no Pro-tier canary and no token value in plugin output"

# 1d. Drive a governed call (audit search) through the plugin.
echo "Step 1d: drive a governed call"
GOVERNED_LOG=$(mktemp -t axonflow-governed.XXXXXX)
GOVERNED_PROMPT="Use the axonflow_audit_search tool with limit=5 to fetch recent audit events. Output exactly the literal text RUNTIME_PROBE_DONE on success."
timeout 120 openclaw agent \
    --session-id "$(openclaw_fresh_session_id)" \
    --local \
    --agent main \
    --model "$OPENCLAW_E2E_MODEL" \
    --message "$GOVERNED_PROMPT" \
    --json \
    --thinking off \
    >"$GOVERNED_LOG" 2>&1 || true
sleep 1

# 1e. The plugin-claim counter must not have moved.
if [ "$METRICS_EXPOSED" = 1 ]; then
    echo "Step 1e: assert no X-License-Token reached the agent"
    AFTER_CLAIMS=$(claim_total "$(curl -sf "$AXONFLOW_ENDPOINT/metrics" 2>/dev/null || true)")
    if [ "$AFTER_CLAIMS" = "$BEFORE_CLAIMS" ]; then
        echo "  ✓ PASS: plugin-claim counter unchanged ($BEFORE_CLAIMS → $AFTER_CLAIMS)"
    else
        echo "  ✗ FAIL: plugin-claim counter moved ($BEFORE_CLAIMS → $AFTER_CLAIMS): X-License-Token was sent"
        exit 1
    fi
else
    echo "Step 1e: skipped /metrics assertion (counter not exposed)"
fi

echo ""
echo "--- Feature 1: PASS ---"
echo ""

# -----------------------------------------------------------------------------
# Feature 2 — recover flow
# -----------------------------------------------------------------------------
echo "--- Feature 2: clawhub-style recover flow ---"

# 2a. Capture file must be writable; bail clearly if not.
echo "Step 2a: ensure capture file is writable + empty"
> "$CAPTURE_FILE" 2>/dev/null || {
    echo "  ✗ FAIL: cannot write to $CAPTURE_FILE"
    echo "      Re-run with AXONFLOW_RECOVERY_TEST_CAPTURE_FILE pointing at a shared path"
    echo "      and ensure the agent has the same env var set to the same path."
    exit 1
}
echo "  ✓ capture file ready"

# 2b. Register a fresh tenant with email so /api/v1/recover has something to
#     bind the magic link to. Skip silently if the agent doesn't expose the
#     register endpoint (older platform or non-community-saas mode).
echo "Step 2b: register fresh community-saas tenant with email (XFF=$RUNTIME_E2E_XFF)"
REGISTER_RESP=$(curl -sS -X POST "$AXONFLOW_ENDPOINT/api/v1/register" \
    -H "Content-Type: application/json" \
    -H "X-Forwarded-For: $RUNTIME_E2E_XFF" \
    -d "{\"label\":\"openclaw-runtime-e2e\",\"email\":\"$TEST_EMAIL\"}" \
    -w "\n%{http_code}")
REG_CODE=$(echo "$REGISTER_RESP" | tail -n1)
REG_BODY=$(echo "$REGISTER_RESP" | sed '$d')
if [ "$REG_CODE" != "201" ] && [ "$REG_CODE" != "200" ]; then
    # Distinguish rate-limit (test-driver problem) from "endpoint not present"
    # (community-saas not enabled) so the user knows whether to retry from a
    # different source IP or check the stack mode.
    if [ "$REG_CODE" = "429" ]; then
        echo "  ✗ FAIL: /api/v1/register returned HTTP 429 — per-IP rate limit hit"
        echo "    body: $REG_BODY"
        echo "    The agent enforces 5 registrations per source-IP per hour and the"
        echo "    test driver is dodging it with X-Forwarded-For: $RUNTIME_E2E_XFF."
        echo "    Either an upstream proxy is stripping XFF, or this synthetic IP has"
        echo "    already been used 5+ times in this hour. Re-run with a different"
        echo "    RUNTIME_E2E_XFF=10.x.y.z to pick a fresh bucket."
        exit 1
    fi
    # #172: a non-2xx register response is a FAILURE with a named cause, not
    # a "partial pass" — the old branch reported green on ANY non-2xx,
    # including a 500, so a server error counted as a pass. Feature 1
    # (X-License-Token) did pass above, but this suite's published claim
    # covers Feature 2 (recovery) too, and Feature 2 could not run.
    echo "  ✗ FAIL: /api/v1/register returned HTTP $REG_CODE — Feature 2 (recovery) requires the"
    echo "    community-saas register endpoint and could not run. Feature 1 (X-License-Token)"
    echo "    passed above, but this suite asserts BOTH features."
    echo "    body: $REG_BODY"
    echo "    If the agent is deliberately not in community-saas mode, point AXONFLOW_ENDPOINT"
    echo "    at a community-saas stack — this suite's recovery legs are defined against it."
    exit 1
fi
ORIGINAL_TENANT_ID=$(echo "$REG_BODY" | jq -r '.tenant_id')
if [ -z "$ORIGINAL_TENANT_ID" ] || [ "$ORIGINAL_TENANT_ID" = "null" ]; then
    echo "  ✗ FAIL: register did not return tenant_id"
    echo "    body: $REG_BODY"
    exit 1
fi
echo "  ✓ original tenant_id=$ORIGINAL_TENANT_ID (bound to $TEST_EMAIL)"

# 2c. Invoke bin/axonflow-openclaw-recover <email> to fire the request step.
#     Use --token-file=<empty> so the CLI exits at the verify step (we
#     handle the verify step separately so we can pass the captured token).
#
#     The CLI cannot inject X-Forwarded-For (it's a user-facing CLI for real
#     users on real networks, not a test-driver), so the CLI's HTTP request
#     uses the test host's real source-IP and will be silently rate-limited
#     after 5 calls per hour (recovery handler returns generic 202 by design).
#     That's fine for proving the CLI's HTTP pipeline works (parses 202, logs
#     it, hands control back) — but it means the CLI alone can't reliably
#     produce a magic-link in the capture file. Step 2c-bis re-fires the same
#     request via curl with our synthetic XFF source-IP to guarantee the
#     magic link is emitted regardless of the test host's rate-limit budget.
echo "Step 2c: invoke recover CLI to verify the CLI's request pipeline against the live agent"
RECOVER_REQ_LOG=$(mktemp -t axonflow-recover-req.XXXXXX)
EMPTY_TOKEN_FILE=$(mktemp -t axonflow-empty.XXXXXX)
> "$EMPTY_TOKEN_FILE"
# CLI reads tokenFile and tries to verify with empty string → exits non-zero
# at the verify step. We tolerate the non-zero exit and grep the log to
# confirm the request step succeeded.
AXONFLOW_ENDPOINT="$AXONFLOW_ENDPOINT" \
    node "$PLUGIN_DIR/bin/axonflow-openclaw-recover.mjs" \
        "$TEST_EMAIL" \
        --token-file "$EMPTY_TOKEN_FILE" \
    >"$RECOVER_REQ_LOG" 2>&1 || true
rm -f "$EMPTY_TOKEN_FILE"

if grep -q "Request accepted (HTTP 202)" "$RECOVER_REQ_LOG"; then
    echo "  ✓ PASS: CLI POST /api/v1/recover returned 202"
else
    echo "  ✗ FAIL: CLI did not log a 202 from /api/v1/recover"
    tail -10 "$RECOVER_REQ_LOG" | sed 's/^/      /'
    exit 1
fi

# 2c-bis. Fire the request again via curl with our synthetic XFF so the
#         agent's per-IP rate-limit bucket is fresh and the magic link is
#         actually emitted to the capture file. The CLI's call above MAY
#         have done this if the test host's real IP is under the hourly
#         cap; if it isn't (long-running stack, repeated runs), the CLI
#         got a generic 202 with no email sent. Re-firing with curl is
#         idempotent on the agent side: the per-email rate limit allows
#         5 recovery requests per hour for a single email address.
echo "Step 2c-bis: re-fire /api/v1/recover via curl with X-Forwarded-For to guarantee email emit"
CURL_RECOVER_RESP=$(curl -sS -X POST "$AXONFLOW_ENDPOINT/api/v1/recover" \
    -H "Content-Type: application/json" \
    -H "X-Forwarded-For: $RUNTIME_E2E_XFF" \
    -d "{\"email\":\"$TEST_EMAIL\"}" \
    -w "\n%{http_code}")
CURL_RECOVER_CODE=$(echo "$CURL_RECOVER_RESP" | tail -n1)
if [ "$CURL_RECOVER_CODE" != "202" ]; then
    echo "  ✗ FAIL: curl re-fire of /api/v1/recover returned HTTP $CURL_RECOVER_CODE (expected 202)"
    echo "    body: $(echo "$CURL_RECOVER_RESP" | sed '$d')"
    exit 1
fi
echo "  ✓ curl re-fire returned 202"

# 2d. Wait for the magic link to land in the capture file, then extract.
echo "Step 2d: extract magic-link token from $CAPTURE_FILE"
for _ in 1 2 3 4 5 6 7 8 9 10; do
    if [ -s "$CAPTURE_FILE" ] && grep -q "to=$TEST_EMAIL" "$CAPTURE_FILE"; then
        break
    fi
    sleep 0.5
done
if ! grep -q "to=$TEST_EMAIL" "$CAPTURE_FILE"; then
    echo "  ✗ FAIL: no captured magic link for $TEST_EMAIL within 5s"
    echo "    capture file head:"
    head -10 "$CAPTURE_FILE" 2>/dev/null | sed 's/^/      /'
    echo "    Probable cause: AXONFLOW_RECOVERY_TEST_CAPTURE_FILE not set on agent or paths differ"
    exit 1
fi
TOKEN_LINE=$(grep "to=$TEST_EMAIL" "$CAPTURE_FILE" | tail -1)
TOKEN=$(echo "$TOKEN_LINE" | sed 's|.*token=||')
if [ -z "$TOKEN" ] || [ ${#TOKEN} -lt 32 ]; then
    echo "  ✗ FAIL: extracted token looks malformed (length=${#TOKEN})"
    echo "    line: $TOKEN_LINE"
    exit 1
fi
echo "  ✓ extracted token (length=${#TOKEN})"

# 2e. Invoke the recover CLI with --verify <token>. Asserts:
#       - exit 0
#       - structured JSON on stdout with tenant_id + saved_at
#       - file at $AXONFLOW_CONFIG_DIR/try-registration.json exists
echo "Step 2e: invoke recover CLI --verify with the captured token"
RECOVER_VERIFY_LOG=$(mktemp -t axonflow-recover-verify.XXXXXX)
RECOVER_VERIFY_OUT=$(mktemp -t axonflow-recover-out.XXXXXX)

if AXONFLOW_ENDPOINT="$AXONFLOW_ENDPOINT" \
    AXONFLOW_CONFIG_DIR="$CONFIG_DIR_OVERRIDE" \
    node "$PLUGIN_DIR/bin/axonflow-openclaw-recover.mjs" \
        --verify "$TOKEN" \
    >"$RECOVER_VERIFY_OUT" 2>"$RECOVER_VERIFY_LOG"; then
    echo "  ✓ CLI exited 0"
else
    echo "  ✗ FAIL: recover --verify exited non-zero"
    echo "    stderr tail:"
    tail -15 "$RECOVER_VERIFY_LOG" | sed 's/^/      /'
    exit 1
fi

NEW_TENANT_ID=$(jq -r '.tenant_id // empty' "$RECOVER_VERIFY_OUT" 2>/dev/null)
NEW_SECRET=$(jq -r '.secret // empty' "$RECOVER_VERIFY_OUT" 2>/dev/null)
SAVED_AT=$(jq -r '.saved_at // empty' "$RECOVER_VERIFY_OUT" 2>/dev/null)
RECOVERED_EMAIL=$(jq -r '.email // empty' "$RECOVER_VERIFY_OUT" 2>/dev/null)

if [ -z "$NEW_TENANT_ID" ]; then
    echo "  ✗ FAIL: CLI did not emit tenant_id on stdout"
    cat "$RECOVER_VERIFY_OUT" | sed 's/^/      /'
    exit 1
fi
if [ "$NEW_TENANT_ID" = "$ORIGINAL_TENANT_ID" ]; then
    echo "  ✗ FAIL: recovery should issue a NEW tenant_id; got the original $ORIGINAL_TENANT_ID"
    exit 1
fi
if [ "$RECOVERED_EMAIL" != "$TEST_EMAIL" ]; then
    echo "  ✗ FAIL: recovered tenant email mismatch"
    echo "    got:      $RECOVERED_EMAIL"
    echo "    expected: $TEST_EMAIL"
    exit 1
fi
if [ -z "$SAVED_AT" ] || [ ! -f "$SAVED_AT" ]; then
    echo "  ✗ FAIL: persisted credential file missing or saved_at empty (saved_at='$SAVED_AT')"
    exit 1
fi
echo "  ✓ new tenant_id=$NEW_TENANT_ID (persisted to $SAVED_AT)"

# 2f. Confirm the persisted file is the same shape the bootstrap reader
#     expects: JSON with tenant_id + secret + expires_at + endpoint, mode 0o600.
echo "Step 2f: verify persisted file shape + permissions"
PERSISTED_TENANT=$(jq -r '.tenant_id // empty' "$SAVED_AT" 2>/dev/null)
PERSISTED_SECRET=$(jq -r '.secret // empty' "$SAVED_AT" 2>/dev/null)
PERSISTED_EXPIRES=$(jq -r '.expires_at // empty' "$SAVED_AT" 2>/dev/null)
PERSISTED_ENDPOINT=$(jq -r '.endpoint // empty' "$SAVED_AT" 2>/dev/null)
if [ "$PERSISTED_TENANT" != "$NEW_TENANT_ID" ] || \
   [ -z "$PERSISTED_SECRET" ] || \
   [ -z "$PERSISTED_EXPIRES" ] || \
   [ -z "$PERSISTED_ENDPOINT" ]; then
    echo "  ✗ FAIL: persisted file is missing required fields"
    cat "$SAVED_AT" | sed 's/^/      /'
    exit 1
fi
# case-glob rather than [ != "MINGW"* ]: single brackets never glob-match
# (SC2081), so the old guard compared against the LITERAL string "MINGW*"
# and ran the permission check on Windows shells too.
case "$(uname -s)" in MINGW*|CYGWIN*) UNAME_IS_WINDOWS=1 ;; *) UNAME_IS_WINDOWS=0 ;; esac
if [ "$UNAME_IS_WINDOWS" -eq 0 ]; then
    PERMS=$(stat -f '%OLp' "$SAVED_AT" 2>/dev/null || stat -c '%a' "$SAVED_AT" 2>/dev/null)
    if [ "$PERMS" != "600" ]; then
        echo "  ✗ FAIL: persisted file mode is $PERMS, expected 600"
        exit 1
    fi
fi
echo "  ✓ persisted file shape + 0o600 mode confirmed"

# 2g. Use the recovered credentials to make a real authenticated call.
#     This is the "did recovery actually recover" assertion — if the
#     persisted secret doesn't authenticate, the recovery flow shipped a
#     library that compiled but didn't work end-to-end.
#
#     We deliberately use $AXONFLOW_ENDPOINT (the agent under test), NOT
#     $PERSISTED_ENDPOINT. The persisted endpoint is the platform's static
#     "where users in production should send credentials" string —
#     hardcoded to https://try.getaxonflow.com — which is correct for real
#     users but useless for a runtime-e2e test pointing at a local stack
#     (the local-DB credentials wouldn't authenticate against prod). The
#     persisted endpoint shape + value is asserted in Step 2f above.
#
#     We probe /api/request rather than /api/v1/audit/tool-call because
#     /api/request goes through the agent's apiAuthMiddleware (Basic auth)
#     end-to-end, which is exactly the auth surface recovered creds need
#     to pass. /api/v1/audit/tool-call is reverse-proxied to the
#     orchestrator and additionally requires the operator to set
#     AXONFLOW_INTERNAL_SERVICE_SECRET in non-Community deployments —
#     a stack-config detail unrelated to whether recovery worked.
echo "Step 2g: use recovered credentials to call $AXONFLOW_ENDPOINT/api/request"
NEW_AUTH=$(printf '%s:%s' "$NEW_TENANT_ID" "$NEW_SECRET" | base64 | tr -d '\n')
PROBE_RESP=$(curl -sS -X POST "$AXONFLOW_ENDPOINT/api/request" \
    -H "Content-Type: application/json" \
    -H "Authorization: Basic $NEW_AUTH" \
    -d '{"prompt":"openclaw-runtime-recovery-probe","model":"local-test"}' \
    -w "\n%{http_code}")
PROBE_CODE=$(echo "$PROBE_RESP" | tail -n1)
if [ "$PROBE_CODE" != "200" ] && [ "$PROBE_CODE" != "201" ]; then
    echo "  ✗ FAIL: recovered credentials did not authenticate (HTTP $PROBE_CODE)"
    echo "    body: $(echo "$PROBE_RESP" | sed '$d')"
    exit 1
fi
PROBE_BODY=$(echo "$PROBE_RESP" | sed '$d')
PROBE_TID=$(echo "$PROBE_BODY" | jq -r '.policy_info.tenant_id // empty' 2>/dev/null)
if [ -n "$PROBE_TID" ] && [ "$PROBE_TID" != "$NEW_TENANT_ID" ]; then
    echo "  ✗ FAIL: probe response identified a different tenant ($PROBE_TID) than recovered tenant ($NEW_TENANT_ID)"
    exit 1
fi
echo "  ✓ PASS: recovered credentials authenticate end-to-end (HTTP $PROBE_CODE${PROBE_TID:+, tenant=$PROBE_TID})"

echo ""
echo "--- Feature 2: PASS ---"
echo ""
echo "=== runtime-e2e: ALL ASSERTIONS PASSED — V1 paid tier + recovery work end-to-end ==="
exit 0
