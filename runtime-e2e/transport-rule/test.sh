#!/usr/bin/env bash
# OpenClaw runtime E2E: the transport rule.
#
# Drives the REAL plugin through the REAL OpenClaw host (`openclaw plugins
# install`) against a local listener that records every request it receives.
# The listener is bound to every interface, so it can be reached by two
# names: 127.0.0.1 (a loopback name, allowed over plain http) and 0.0.0.0
# (not a loopback name, so plain http to it needs the opt-in).
#
#   T1. endpoint http://127.0.0.1:PORT, no setting -> the startup /health
#       request reaches the listener; no refusal and no opt-in warning.
#   T2. endpoint http://0.0.0.0:PORT, no setting -> the listener receives
#       ZERO requests; the plugin logs one refusal that names the host and
#       the fix, and does not print the client secret.
#   T3. endpoint http://0.0.0.0:PORT with allowInsecureHttpEndpoint: true ->
#       the startup /health request reaches the listener; the plugin logs
#       one warning that names the host; no refusal.
#   T4. NO endpoint configured (Hosted mode), allowInsecureHttpEndpoint: true,
#       and a saved Hosted credential file that names http://0.0.0.0:PORT ->
#       the listener receives ZERO requests: the opt-in is about the endpoint
#       you configure and never applies to one a file names. The plugin logs
#       once that the named endpoint is not used, with its host. In this leg
#       the Hosted default endpoint is not contacted either: the host runs
#       with a closed local port as its proxy.
#
# The host runs in its own state directory (OPENCLAW_STATE_DIR,
# OPENCLAW_CONFIG_PATH, HOME, AXONFLOW_CONFIG_DIR, AXONFLOW_CACHE_DIR all
# point into a temporary directory), so your own OpenClaw config is not read
# or written. No AxonFlow stack is needed.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

command -v openclaw >/dev/null 2>&1 || { echo "SKIP: openclaw CLI not on PATH"; exit 0; }
command -v python3 >/dev/null 2>&1 || { echo "SKIP: python3 not on PATH"; exit 0; }

ROOT="$(mktemp -d -t axonflow-transport-rule.XXXXXX)" || { echo "FAIL: mktemp failed"; exit 1; }
# Everything below is created under, and finally removed from, this directory.
[ -n "$ROOT" ] && [ -d "$ROOT" ] || { echo "FAIL: mktemp returned no directory"; exit 1; }
mkdir -p "$ROOT/home" "$ROOT/state" "$ROOT/axonflow-config" "$ROOT/axonflow-cache"
chmod 700 "$ROOT/axonflow-config"
LISTENER_LOG="$ROOT/listener.log"; : >"$LISTENER_LOG"
LISTENER_PID=""
cleanup() {
  [ -n "$LISTENER_PID" ] && kill "$LISTENER_PID" 2>/dev/null
  rm -rf "$ROOT"
}
trap cleanup EXIT INT TERM HUP

# Records "METHOD PATH" per request and answers 200 {"status":"ok"}.
LISTENER_LOG="$LISTENER_LOG" python3 - >"$ROOT/port" <<'PY' &
import http.server, json, os, threading
log_path = os.environ["LISTENER_LOG"]
lock = threading.Lock()
class Handler(http.server.BaseHTTPRequestHandler):
    def _record(self):
        with lock, open(log_path, "a") as f:
            f.write(f"{self.command} {self.path}\n")
        body = json.dumps({"status": "ok"}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    do_GET = _record
    do_POST = _record
    do_HEAD = _record
    def log_message(self, *args):
        pass
server = http.server.ThreadingHTTPServer(("0.0.0.0", 0), Handler)
print(server.server_address[1], flush=True)
server.serve_forever()
PY
LISTENER_PID=$!
for _ in $(seq 1 20); do [ -s "$ROOT/port" ] && break; sleep 0.25; done
PORT="$(cat "$ROOT/port" 2>/dev/null)"
[ -n "$PORT" ] || { echo "SKIP: could not start the local listener"; exit 0; }
LOOPBACK_URL="http://127.0.0.1:$PORT"
REMOTE_URL="http://0.0.0.0:$PORT"
SECRET="transport-rule-e2e-secret"
echo "--- listener on port $PORT (reachable as 127.0.0.1 and as 0.0.0.0) ---"

echo "--- Building the plugin ---"
( cd "$PLUGIN_DIR" && npm run --silent build ) >/dev/null 2>&1 || { echo "FAIL: plugin build failed"; exit 1; }

# Every openclaw invocation runs in the temporary host, with no proxy and
# with AXONFLOW_ENDPOINT cleared (the driver shell commonly exports it).
host() {
  env -u AXONFLOW_ENDPOINT -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy -u ALL_PROXY -u all_proxy \
    HOME="$ROOT/home" OPENCLAW_STATE_DIR="$ROOT/state" OPENCLAW_CONFIG_PATH="$ROOT/state/openclaw.json" \
    AXONFLOW_CONFIG_DIR="$ROOT/axonflow-config" AXONFLOW_CACHE_DIR="$ROOT/axonflow-cache" AXONFLOW_TELEMETRY=off \
    "$@"
}

# install_with <plugin-config-json>: write a fresh host config holding the
# plugin config, then install the plugin (which loads it and prints its
# startup lines). Prints the install output with colour codes removed.
install_with() {
  rm -rf "$ROOT/state"; mkdir -p "$ROOT/state"
  CFG="$ROOT/state/openclaw.json" PC="$1" python3 - <<'PY'
import json, os
cfg = {"update": {"checkOnStart": False},
       "plugins": {"entries": {"axonflow-governance": {"enabled": True, "config": json.loads(os.environ["PC"])}}}}
json.dump(cfg, open(os.environ["CFG"], "w"), indent=2)
PY
  ( cd "$PLUGIN_DIR" && host openclaw plugins install --force --dangerously-force-unsafe-install . 2>&1 ) \
    | sed 's/\x1b\[[0-9;]*m//g'
}

# Wait for the fire-and-forget startup health check to land (or not).
wait_for_health_hit() {
  local n=0
  while [ "$n" -lt 20 ]; do
    grep -q "GET /health" "$LISTENER_LOG" 2>/dev/null && return 0
    n=$((n + 1)); sleep 0.5
  done
  return 1
}

errors=0
ok()  { echo "PASS: $1"; }
bad() { echo "FAIL: $1"; errors=$((errors + 1)); }
has()   { printf '%s' "$1" | grep -qF -- "$2"; }
lacks() { ! has "$1" "$2"; }

# ---------------------------------------------------------------------------
echo "--- T1: http to 127.0.0.1 needs no setting (control) ---"
: >"$LISTENER_LOG"
OUT="$(install_with "{\"endpoint\": \"$LOOPBACK_URL\", \"clientId\": \"e2e-tenant\", \"clientSecret\": \"$SECRET\"}")"
if has "$OUT" "Registered"; then ok "the plugin loaded in the OpenClaw host"; else bad "the plugin did not load"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/      /'; fi
if wait_for_health_hit; then ok "startup /health request reached the listener by its loopback name"; else bad "no /health request reached the listener"; fi
if lacks "$OUT" "request refused"; then ok "no transport refusal is logged"; else bad "a transport refusal was logged for a loopback endpoint"; fi
if lacks "$OUT" "allowInsecureHttpEndpoint is set"; then ok "no opt-in warning is logged"; else bad "the opt-in warning was logged without the setting"; fi

# ---------------------------------------------------------------------------
echo "--- T2: http to a host that is not this machine's loopback name is refused ---"
: >"$LISTENER_LOG"
OUT="$(install_with "{\"endpoint\": \"$REMOTE_URL\", \"clientId\": \"e2e-tenant\", \"clientSecret\": \"$SECRET\"}")"
if has "$OUT" "Registered"; then ok "the plugin loaded in the OpenClaw host"; else bad "the plugin did not load"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/      /'; fi
REFUSAL="$(printf '%s\n' "$OUT" | grep -F "request refused" || true)"
if [ "$(printf '%s\n' "$REFUSAL" | grep -c "request refused")" = 1 ]; then ok "exactly one refusal is logged"; else bad "expected exactly one refusal line"; printf '%s\n' "$OUT" | grep -F "[AxonFlow]" | head -5 | sed 's/^/      /'; fi
if has "$REFUSAL" "0.0.0.0:$PORT"; then ok "the refusal names the host"; else bad "the refusal does not name the host"; fi
if has "$REFUSAL" "allowInsecureHttpEndpoint" && has "$REFUSAL" "https://"; then ok "the refusal says how to fix it"; else bad "the refusal does not say how to fix it"; fi
if lacks "$OUT" "$SECRET"; then ok "the client secret appears nowhere in the output"; else bad "the client secret was printed"; fi
# Give a request every chance to arrive before asserting that none did.
sleep 5
if [ -s "$LISTENER_LOG" ]; then bad "the listener received a request over refused plain http:"; head -5 "$LISTENER_LOG" | sed 's/^/      /'; else ok "the listener received ZERO requests"; fi

# ---------------------------------------------------------------------------
echo "--- T3: the same endpoint with allowInsecureHttpEndpoint: true ---"
: >"$LISTENER_LOG"
OUT="$(install_with "{\"endpoint\": \"$REMOTE_URL\", \"clientId\": \"e2e-tenant\", \"clientSecret\": \"$SECRET\", \"allowInsecureHttpEndpoint\": true}")"
if has "$OUT" "Registered"; then ok "the plugin loaded in the OpenClaw host"; else bad "the plugin did not load"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/      /'; fi
WARNING="$(printf '%s\n' "$OUT" | grep -F "allowInsecureHttpEndpoint is set" || true)"
if [ "$(printf '%s\n' "$WARNING" | grep -c "allowInsecureHttpEndpoint is set")" = 1 ]; then ok "exactly one opt-in warning is logged"; else bad "expected exactly one opt-in warning"; printf '%s\n' "$OUT" | grep -F "[AxonFlow]" | head -5 | sed 's/^/      /'; fi
if has "$WARNING" "0.0.0.0:$PORT"; then ok "the warning names the host"; else bad "the warning does not name the host"; fi
if lacks "$OUT" "request refused"; then ok "no transport refusal is logged"; else bad "a refusal was logged despite the opt-in"; fi
if wait_for_health_hit; then ok "startup /health request reached the listener over plain http (the opt-in is honoured)"; else bad "no /health request reached the listener with the opt-in set"; fi
if lacks "$OUT" "$SECRET"; then ok "the client secret appears nowhere in the output"; else bad "the client secret was printed"; fi

# ---------------------------------------------------------------------------
echo "--- T4: Hosted mode, opt-in set, credential file names plain http on another host ---"
: >"$LISTENER_LOG"
CRED_SECRET="transport-rule-file-secret"
rm -rf "$ROOT/axonflow-config"; mkdir -p "$ROOT/axonflow-config"; chmod 700 "$ROOT/axonflow-config"
CRED="$ROOT/axonflow-config/try-registration.json" EP="$REMOTE_URL" SEC="$CRED_SECRET" python3 - <<'PY'
import json, os
body = {"tenant_id": "cs_11111111-1111-1111-1111-111111111111", "expires_at": "2999-01-01T00:00:00Z",
        "link_method": "portal-device", "endpoint": os.environ["EP"]}
body["secret"] = os.environ["SEC"]
fd = os.open(os.environ["CRED"], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(body, f)
PY
# No endpoint in the plugin config: Hosted mode. The Hosted default is https
# on the public internet; a closed local port as the proxy keeps this leg
# from contacting it (Node honours the proxy variables with NODE_USE_ENV_PROXY=1).
hosted_install() {
  rm -rf "$ROOT/state"; mkdir -p "$ROOT/state"
  printf '%s' '{"update":{"checkOnStart":false},"plugins":{"entries":{"axonflow-governance":{"enabled":true,"config":{"allowInsecureHttpEndpoint":true}}}}}' >"$ROOT/state/openclaw.json"
  ( cd "$PLUGIN_DIR" && env -u AXONFLOW_ENDPOINT \
      HOME="$ROOT/home" OPENCLAW_STATE_DIR="$ROOT/state" OPENCLAW_CONFIG_PATH="$ROOT/state/openclaw.json" \
      AXONFLOW_CONFIG_DIR="$ROOT/axonflow-config" AXONFLOW_CACHE_DIR="$ROOT/axonflow-cache" AXONFLOW_TELEMETRY=off \
      NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 \
      NO_PROXY=127.0.0.1,localhost,0.0.0.0 no_proxy=127.0.0.1,localhost,0.0.0.0 \
      openclaw plugins install --force --dangerously-force-unsafe-install . 2>&1 ) | sed 's/\x1b\[[0-9;]*m//g'
}
OUT="$(hosted_install)"
if has "$OUT" "Registered"; then ok "the plugin loaded in the OpenClaw host"; else bad "the plugin did not load"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/      /'; fi
if has "$OUT" "mode=community-saas"; then ok "the plugin is in Hosted mode (no endpoint configured)"; else bad "the plugin is not in Hosted mode"; fi
if has "$OUT" "Hosted credential loaded"; then ok "the saved Hosted credential was loaded (the file was read)"; else bad "the saved credential was not loaded, so this leg proves nothing"; printf '%s\n' "$OUT" | grep -F "AxonFlow" | head -6 | sed 's/^/      /'; fi
IGNORED="$(printf '%s\n' "$OUT" | grep -F "names an endpoint that is not used" || true)"
if [ "$(printf '%s\n' "$IGNORED" | grep -c "names an endpoint that is not used")" = 1 ]; then ok "exactly one line says the named endpoint is not used"; else bad "expected exactly one 'not used' line"; fi
if has "$IGNORED" "0.0.0.0:$PORT"; then ok "that line names the host"; else bad "that line does not name the host"; fi
if lacks "$OUT" "allowInsecureHttpEndpoint is set"; then ok "no opt-in warning: the opt-in is not in use for any host"; else bad "the opt-in warning was logged for an endpoint the user did not configure"; fi
if lacks "$OUT" "$CRED_SECRET"; then ok "the saved secret appears nowhere in the output"; else bad "the saved secret was printed"; fi
sleep 5
if [ -s "$LISTENER_LOG" ]; then bad "the listener received a request at the endpoint the file named:"; head -5 "$LISTENER_LOG" | sed 's/^/      /'; else ok "the listener received ZERO requests (T3 shows it is reachable by this name)"; fi

echo ""
if [ "$errors" -eq 0 ]; then
  echo "transport-rule runtime e2e: PASS"
  exit 0
fi
echo "transport-rule runtime e2e: $errors FAILURE(S)"
exit 1
