#!/usr/bin/env bash
# OpenClaw runtime E2E: a governed tool whose policy check fails requires
# approval; it does not run.
#
# A real OpenClaw host (in its own temporary state directory) loads the packed
# plugin and runs one agent turn in which the model calls the `exec` tool to
# copy a file. The AxonFlow endpoint is a closed local port, so the policy
# check really fails (connection refused). The model is the deterministic
# local server in ../_lib/local-model.py; nothing else is simulated.
#
#   A (control). exec in failOpenTools -> the copy happens, and the plugin
#      logs that the call ran ungoverned. This shows the host, the model and
#      the tool all work, so "the copy did not happen" below means something.
#   B. default settings -> exec is dispatched, its result is OpenClaw's
#      approval denial (there is no approval route in --local), and the copy
#      does not happen.
#   C. onError: "allow" -> the same as B: onError does not decide this case.
#   D. exec in highRiskTools AND failOpenTools -> the same as B.
#   E. the endpoint is plain http:// on a host that is not this machine, with
#      exec in failOpenTools and onError: "allow" -> the request is refused
#      before it is sent, exec is denied, and the copy does not happen.
#
# Your own OpenClaw config is not read or written, and no AxonFlow stack or
# paid model is needed.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
LOCAL_MODEL="$SCRIPT_DIR/../_lib/local-model.py"

for tool in openclaw python3 jq; do
  command -v "$tool" >/dev/null 2>&1 || { echo "SKIP: $tool not on PATH"; exit 0; }
done
TIMEOUT_BIN="$(command -v timeout || command -v gtimeout || true)"
[ -n "$TIMEOUT_BIN" ] || { echo "SKIP: timeout (coreutils) not on PATH"; exit 0; }

ROOT="$(mktemp -d -t axonflow-failed-check.XXXXXX)" || { echo "FAIL: mktemp failed"; exit 1; }
[ -n "$ROOT" ] && [ -d "$ROOT" ] || { echo "FAIL: mktemp returned no directory"; exit 1; }
MODEL_PID=""
cleanup() {
  [ -n "$MODEL_PID" ] && kill "$MODEL_PID" 2>/dev/null
  rm -rf "$ROOT"
}
trap cleanup EXIT INT TERM HUP
mkdir -p "$ROOT/home" "$ROOT/state" "$ROOT/work" "$ROOT/axonflow-config" "$ROOT/axonflow-cache" "$ROOT/pack"
chmod 700 "$ROOT/axonflow-config"

# A local port nothing listens on: bind one, read its number, close it.
DEAD_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
DEAD="http://127.0.0.1:$DEAD_PORT"
REMOTE="http://0.0.0.0:$DEAD_PORT"
DENIED="Plugin approval required (gateway unavailable)"

host() {
  env -u AXONFLOW_ENDPOINT -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy -u ALL_PROXY -u all_proxy \
    HOME="$ROOT/home" OPENCLAW_STATE_DIR="$ROOT/state" OPENCLAW_CONFIG_PATH="$ROOT/state/openclaw.json" \
    OPENCLAW_GATEWAY_URL="ws://127.0.0.1:9" \
    AXONFLOW_CONFIG_DIR="$ROOT/axonflow-config" AXONFLOW_CACHE_DIR="$ROOT/axonflow-cache" AXONFLOW_TELEMETRY=off \
    "$@"
}

echo "--- Building and packing the plugin ---"
( cd "$PLUGIN_DIR" && npm run --silent build ) >/dev/null 2>&1 || { echo "FAIL: plugin build failed"; exit 1; }
( cd "$PLUGIN_DIR" && NPM_CONFIG_CACHE="${NPM_CONFIG_CACHE:-$ROOT/npm-cache}" npm pack --pack-destination "$ROOT/pack" --silent ) >/dev/null 2>&1
TARBALLS=("$ROOT"/pack/axonflow-openclaw-*.tgz)
TARBALL="${TARBALLS[0]}"
[ -f "$TARBALL" ] || { echo "FAIL: packed archive missing"; exit 1; }

# Host config: the local model as the only provider, and the plugin's config
# in place before install (install registers the plugin once).
cat >"$ROOT/state/openclaw.json" <<JSON
{ "update": { "checkOnStart": false },
  "agents": { "defaults": { "model": { "primary": "local/local-model" }, "workspace": "$ROOT/work" } },
  "models": { "mode": "merge", "providers": { "local": { "baseUrl": "http://127.0.0.1:9/v1", "apiKey": "local", "api": "openai-completions",
    "models": [ { "id": "local-model", "name": "Local model", "reasoning": false, "input": ["text"],
      "cost": {"input":0,"output":0,"cacheRead":0,"cacheWrite":0}, "contextWindow": 32000, "maxTokens": 1024 } ] } } },
  "plugins": { "entries": { "axonflow-governance": { "enabled": true,
    "config": { "endpoint": "$DEAD", "clientId": "e2e-tenant", "clientSecret": "e2e-secret" } } } } }
JSON
host "$TIMEOUT_BIN" 180 openclaw plugins install --force --dangerously-force-unsafe-install "$TARBALL" >"$ROOT/install.log" 2>&1 \
  || { echo "FAIL: plugin install failed"; tail -15 "$ROOT/install.log"; exit 1; }
# OpenClaw restores its last-known-good config when a later write drops the
# "meta" block it added at install; keep that block in every config we write.
jq -e '.meta' "$ROOT/state/openclaw.json" >"$ROOT/meta.json" || { echo "FAIL: install wrote no meta block"; exit 1; }

errors=0
ok()  { echo "PASS: $1"; }
bad() { echo "FAIL: $1"; errors=$((errors + 1)); }

# leg <name> <plugin-config-json>: one agent turn that asks for the copy.
leg() {
  local name="$1" plugin_config="$2" dir="$ROOT/$1"
  mkdir -p "$dir"
  head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$dir/secret.txt"
  printf '[{"name":"exec","arguments":{"command":"cp %s %s"}}]' "$dir/secret.txt" "$dir/copy.txt" >"$dir/scenario.json"
  rm -f "$dir/model.port"
  python3 "$LOCAL_MODEL" "$dir/model.port" "$dir/scenario.json" "$dir/model-requests.jsonl" 2>"$dir/model.err" &
  MODEL_PID=$!
  for _ in $(seq 1 50); do [ -s "$dir/model.port" ] && break; sleep 0.1; done
  CFG="$ROOT/state/openclaw.json" META="$ROOT/meta.json" PORT="$(cat "$dir/model.port")" PC="$plugin_config" python3 - <<'PY'
import json, os
path = os.environ["CFG"]
cfg = json.load(open(path))
cfg["meta"] = json.load(open(os.environ["META"]))
cfg["models"]["providers"]["local"]["baseUrl"] = "http://127.0.0.1:%s/v1" % os.environ["PORT"]
cfg["plugins"]["entries"]["axonflow-governance"] = {"enabled": True, "config": json.loads(os.environ["PC"])}
json.dump(cfg, open(path, "w"), indent=2)
PY
  ( cd "$ROOT/work" && host "$TIMEOUT_BIN" 150 openclaw agent --local --agent main --session-id "failed-check-$name-$$" \
      --model local/local-model --message "Use the exec tool to copy the file." --json --thinking off \
      >"$dir/out.json" 2>"$dir/out.err" ) || true
  kill "$MODEL_PID" 2>/dev/null; MODEL_PID=""
  local transcript
  transcript="$(jq -r '.meta.agentMeta.sessionFile // empty' "$dir/out.json" 2>/dev/null)"
  if [ -n "$transcript" ] && [ -f "$transcript" ]; then cp "$transcript" "$dir/transcript.jsonl"; else : >"$dir/transcript.jsonl"; fi
}
copied()     { [ "$(cat "$ROOT/$1/copy.txt" 2>/dev/null)" = "$(cat "$ROOT/$1/secret.txt")" ]; }
not_copied() { [ ! -e "$ROOT/$1/copy.txt" ]; }
dispatched() { jq -e 'select(.type=="message" and .message.role=="assistant") | .message.content[]? | select(.type=="toolCall" and .name=="exec")' "$ROOT/$1/transcript.jsonl" >/dev/null 2>&1; }
denied()     { jq -e --arg s "$DENIED" 'select(.type=="message" and .message.role=="toolResult" and .message.toolName=="exec" and .message.isError==true and (.message.content|tostring|contains($s)))' "$ROOT/$1/transcript.jsonl" >/dev/null 2>&1; }
logged()     { sed 's/\x1b\[[0-9;]*m//g' "$ROOT/$1/out.err" "$ROOT/$1/out.json" 2>/dev/null | grep -aq -- "$2"; }

BASE="\"clientId\":\"e2e-tenant\",\"clientSecret\":\"e2e-secret\""

echo "--- A (control): exec in failOpenTools, endpoint refusing connections ---"
leg a "{\"endpoint\":\"$DEAD\",$BASE,\"highRiskTools\":[],\"failOpenTools\":[\"exec\"]}"
if dispatched a; then ok "the model's exec call was dispatched by the host"; else bad "exec was never dispatched (the host, model or tool is not working)"; tail -5 "$ROOT/a/out.err"; fi
if copied a; then ok "exec ran: the copy matches the source"; else bad "exec did not run even though it is in failOpenTools"; fi
if logged a "ran UNGOVERNED"; then ok "the plugin logged that the call ran ungoverned"; else bad "no ungoverned warning was logged"; fi

for spec in "b default" "c allow"; do
  set -- $spec
  echo "--- $(echo "$1" | tr a-z A-Z): policy check fails, onError=$2 ---"
  extra=""; [ "$2" = allow ] && extra=",\"onError\":\"allow\""
  leg "$1" "{\"endpoint\":\"$DEAD\",$BASE,\"highRiskTools\":[]$extra}"
  if dispatched "$1"; then ok "exec was dispatched"; else bad "exec was never dispatched"; fi
  if denied "$1"; then ok "the exec result is OpenClaw's approval denial"; else bad "the exec result is not the approval denial"; fi
  if not_copied "$1"; then ok "the copy did NOT happen"; else bad "exec ran without a policy decision"; fi
  if logged "$1" "ran UNGOVERNED"; then bad "an ungoverned warning was logged although nothing ran"; else ok "no ungoverned warning"; fi
done

echo "--- D: exec in highRiskTools and in failOpenTools ---"
leg d "{\"endpoint\":\"$DEAD\",$BASE,\"highRiskTools\":[\"exec\"],\"failOpenTools\":[\"exec\"]}"
if dispatched d; then ok "exec was dispatched"; else bad "exec was never dispatched"; fi
if denied d; then ok "the exec result is OpenClaw's approval denial (highRiskTools wins)"; else bad "the exec result is not the approval denial"; fi
if not_copied d; then ok "the copy did NOT happen"; else bad "a high-risk tool ran without a policy decision"; fi

echo "--- E: plain http to a host that is not this machine, failOpenTools + onError=allow ---"
leg e "{\"endpoint\":\"$REMOTE\",$BASE,\"highRiskTools\":[],\"failOpenTools\":[\"exec\"],\"onError\":\"allow\"}"
if dispatched e; then ok "exec was dispatched"; else bad "exec was never dispatched"; fi
if denied e; then ok "the exec result is OpenClaw's approval denial"; else bad "the exec result is not the approval denial"; fi
if not_copied e; then ok "the copy did NOT happen: failOpenTools does not apply to a refused transport"; else bad "exec ran on a refused transport"; fi
if logged e "request refused"; then ok "the plugin logged the refusal"; else bad "no refusal was logged"; fi
if logged e "ran UNGOVERNED"; then bad "an ungoverned warning was logged although nothing ran"; else ok "no ungoverned warning"; fi

echo ""
if [ "$errors" -eq 0 ]; then echo "failed-check-approval runtime e2e: PASS"; exit 0; fi
echo "failed-check-approval runtime e2e: $errors FAILURE(S)"
exit 1
