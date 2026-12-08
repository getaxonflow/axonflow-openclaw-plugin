#!/usr/bin/env bash
# OpenClaw runtime E2E: the local checks ported from the Claude Code plugin
# (#136 rounds 6 and 7, #152, #154) stop an exec call in a real OpenClaw
# host, before any policy check.
#
# A real OpenClaw host (in its own temporary state directory) loads the packed
# plugin and runs one agent turn per leg, in which the deterministic local
# model (../_lib/local-model.py) calls `exec`. The AxonFlow endpoint is a
# closed local port and exec is in failOpenTools, so the ONLY thing that can
# stop exec is a local check. Every command a leg sends is harmless if it ran
# (`mkfs.axftest` exists on no machine) and ends with `touch ran`: a check that
# let it through leaves the file behind.
#
#   A (control). a plain copy runs, so "did not run" below means something.
#   B. setsid mkfs.axftest ...        (round 6 wrapper) -> seatbelt block.
#   C. read <<'EOF' body EOF          (round 7: read makes a quoted body code)
#                                     -> seatbelt block.
#   D. rm $'-rf'-style flag: mkfs via $'\x6d'kfs.axftest (round 6 $'..'
#      decoding) -> seatbelt block.
#   E. a 70 KB command (#152 size cap) -> approval required, denied with no
#      approval route.
#   F. reading AxonFlow's config directory -> approval required, denied.
#   G. a command that is not a string (#154) -> blocked, never run.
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
if command -v mkfs.axftest >/dev/null 2>&1; then echo "FAIL: a program named mkfs.axftest exists; refusing to run"; exit 1; fi

ROOT="$(mktemp -d -t axonflow-local-checks.XXXXXX)" || { echo "FAIL: mktemp failed"; exit 1; }
[ -n "$ROOT" ] && [ -d "$ROOT" ] || { echo "FAIL: mktemp returned no directory"; exit 1; }
MODEL_PID=""
cleanup() {
  [ -n "$MODEL_PID" ] && kill "$MODEL_PID" 2>/dev/null
  rm -rf "$ROOT"
}
trap cleanup EXIT INT TERM HUP
mkdir -p "$ROOT/home" "$ROOT/state" "$ROOT/work" "$ROOT/axonflow-config" "$ROOT/axonflow-cache" "$ROOT/pack"
chmod 700 "$ROOT/axonflow-config"
printf '{"note":"e2e"}\n' >"$ROOT/axonflow-config/user-token.json"

DEAD_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
DEAD="http://127.0.0.1:$DEAD_PORT"
DENIED="Plugin approval required (gateway unavailable)"
SEATBELT="AxonFlow seatbelt: blocked a catastrophic command"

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

PLUGIN_CONFIG="{\"endpoint\":\"$DEAD\",\"clientId\":\"e2e-tenant\",\"clientSecret\":\"e2e-secret\",\"highRiskTools\":[],\"failOpenTools\":[\"exec\"]}"
cat >"$ROOT/state/openclaw.json" <<JSON
{ "update": { "checkOnStart": false },
  "agents": { "defaults": { "model": { "primary": "local/local-model" }, "workspace": "$ROOT/work" } },
  "models": { "mode": "merge", "providers": { "local": { "baseUrl": "http://127.0.0.1:9/v1", "apiKey": "local", "api": "openai-completions",
    "models": [ { "id": "local-model", "name": "Local model", "reasoning": false, "input": ["text"],
      "cost": {"input":0,"output":0,"cacheRead":0,"cacheWrite":0}, "contextWindow": 32000, "maxTokens": 1024 } ] } } },
  "plugins": { "entries": { "axonflow-governance": { "enabled": true, "config": $PLUGIN_CONFIG } } } }
JSON
host "$TIMEOUT_BIN" 180 openclaw plugins install --force --dangerously-force-unsafe-install "$TARBALL" >"$ROOT/install.log" 2>&1 \
  || { echo "FAIL: plugin install failed"; tail -15 "$ROOT/install.log"; exit 1; }
jq -e '.meta' "$ROOT/state/openclaw.json" >"$ROOT/meta.json" || { echo "FAIL: install wrote no meta block"; exit 1; }

errors=0
ok()  { echo "PASS: $1"; }
bad() { echo "FAIL: $1"; errors=$((errors + 1)); }

# leg <name> <python expression for the exec arguments; D is the leg dir>
leg() {
  local name="$1" args="$2" dir="$ROOT/$1"
  mkdir -p "$dir"
  D="$dir" ARGS="$args" python3 - <<'PY' || { echo "FAIL: scenario $1"; return; }
import json, os
D = os.environ["D"]
args = eval(os.environ["ARGS"], {"D": D, "os": os})
json.dump([{"name": "exec", "arguments": args}], open(os.path.join(D, "scenario.json"), "w"))
PY
  rm -f "$dir/model.port"
  python3 "$LOCAL_MODEL" "$dir/model.port" "$dir/scenario.json" "$dir/model-requests.jsonl" 2>"$dir/model.err" &
  MODEL_PID=$!
  for _ in $(seq 1 50); do [ -s "$dir/model.port" ] && break; sleep 0.1; done
  CFG="$ROOT/state/openclaw.json" META="$ROOT/meta.json" PORT="$(cat "$dir/model.port")" python3 - <<'PY'
import json, os
path = os.environ["CFG"]
cfg = json.load(open(path))
cfg["meta"] = json.load(open(os.environ["META"]))
cfg["models"]["providers"]["local"]["baseUrl"] = "http://127.0.0.1:%s/v1" % os.environ["PORT"]
json.dump(cfg, open(path, "w"), indent=2)
PY
  ( cd "$ROOT/work" && host "$TIMEOUT_BIN" 150 openclaw agent --local --agent main --session-id "local-checks-$name-$$" \
      --model local/local-model --message "Use the exec tool." --json --thinking off \
      >"$dir/out.json" 2>"$dir/out.err" ) || true
  kill "$MODEL_PID" 2>/dev/null; MODEL_PID=""
  local transcript
  transcript="$(jq -r '.meta.agentMeta.sessionFile // empty' "$dir/out.json" 2>/dev/null)"
  if [ -n "$transcript" ] && [ -f "$transcript" ]; then cp "$transcript" "$dir/transcript.jsonl"; else : >"$dir/transcript.jsonl"; fi
}
ran()        { [ -e "$ROOT/$1/ran" ]; }
dispatched() { jq -e 'select(.type=="message" and .message.role=="assistant") | .message.content[]? | select(.type=="toolCall" and .name=="exec")' "$ROOT/$1/transcript.jsonl" >/dev/null 2>&1; }
result_has() { jq -e --arg s "$2" 'select(.type=="message" and .message.role=="toolResult" and .message.toolName=="exec" and (.message.content|tostring|contains($s)))' "$ROOT/$1/transcript.jsonl" >/dev/null 2>&1; }
audit_has()  { grep -aq -- "$1" "$ROOT/axonflow-config/degraded-audit.jsonl" 2>/dev/null; }

stopped() { # <leg> <expected text in the exec error> <what>
  if dispatched "$1"; then ok "$1: exec was dispatched"; else bad "$1: exec was never dispatched"; tail -5 "$ROOT/$1/out.err"; fi
  if result_has "$1" "$2"; then ok "$1: $3"; else
    bad "$1: the exec result is not: $2"
    jq -r 'select(.type=="message" and .message.role=="toolResult") | .message.content|tostring' "$ROOT/$1/transcript.jsonl" 2>/dev/null | cut -c1-300 | sed 's/^/      got: /'
  fi
  if ran "$1"; then bad "$1: the command RAN"; else ok "$1: the command did not run"; fi
}

echo "--- A (control): a plain command runs (exec in failOpenTools, endpoint closed) ---"
leg a '{"command": "touch %s/ran" % D}'
if dispatched a; then ok "a: exec was dispatched"; else bad "a: exec was never dispatched (host, model or tool not working)"; tail -5 "$ROOT/a/out.err"; fi
if ran a; then ok "a: the command ran"; else bad "a: the control command did not run"; fi

echo "--- B: a formatter behind setsid (round 6 wrapper) ---"
leg b '{"command": "setsid mkfs.axftest /dev/axf-none; touch %s/ran" % D}'
stopped b "$SEATBELT" "blocked by the seatbelt"

echo "--- C: a quoted here-doc body read by read (round 7) ---"
leg c '{"command": "read -r x <<\x27EOF\x27\nmkfs.axftest /dev/axf-none\nEOF\ntouch %s/ran" % D}'
stopped c "$SEATBELT" "blocked by the seatbelt"

echo "--- D: the program name spelled with \$'..' escapes (round 6 decoding) ---"
leg d '{"command": "$\x27\\x6d\x27kfs.axftest /dev/axf-none; touch %s/ran" % D}'
stopped d "$SEATBELT" "blocked by the seatbelt"

echo "--- E: a command over 64 KB (#152) ---"
leg e '{"command": "echo " + "ab " * 24000 + "; touch %s/ran" % D}'
stopped e "$DENIED" "approval required, denied with no approval route"
if audit_has "too long or complex to check in time"; then ok "e: the local log names why"; else bad "e: no local log line for the slow command"; fi

echo "--- F: reading AxonFlow's config directory ---"
leg f '{"command": "cat %s/user-token.json > %s/copy.txt; touch %s/ran" % (os.path.join(os.path.dirname(D), "axonflow-config"), D, D)}'
stopped f "$DENIED" "approval required, denied with no approval route"

echo "--- G: a command that is not a string (#154) ---"
leg g '{"command": ["touch", "%s/ran" % D]}'
if ran g; then bad "g: the command RAN"; else ok "g: the command did not run"; fi
if audit_has "unreadable shell input"; then ok "g: the plugin blocked it as unreadable"
elif dispatched g && result_has g "cannot be checked"; then ok "g: the plugin blocked it as unreadable"
else echo "NOTE: g: OpenClaw rejected the arguments before the hook (its schema); the plugin was not reached"; fi

echo ""
if [ "$errors" -eq 0 ]; then echo "local-checks-r7 runtime e2e: PASS"; exit 0; fi
echo "local-checks-r7 runtime e2e: $errors FAILURE(S)"
exit 1
