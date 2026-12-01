# Runtime E2E: a failed policy check requires approval

Proves, through a real OpenClaw host and the packed plugin, that a governed tool does not run when its policy check fails. The AxonFlow endpoint is a closed local port, so the check really fails; the model is the deterministic local server in `../_lib/local-model.py`.

- **A (control):** `exec` in `failOpenTools` → the tool runs (the copied file matches) and the plugin logs that it ran ungoverned.
- **B:** default settings → `exec` is dispatched, its result is OpenClaw's approval denial, the copy does not happen.
- **C:** `onError: "allow"` → the same as B.
- **D:** `exec` in both `highRiskTools` and `failOpenTools` → the same as B.
- **E:** endpoint is plain `http://` on a host that is not this machine, with `failOpenTools` and `onError: "allow"` → the request is refused before it is sent, `exec` is denied, the copy does not happen.

The host runs in a temporary state directory, so your own OpenClaw config is not read or written.

**Prereqs:** `openclaw`, `python3`, `jq` and `timeout` on PATH. No AxonFlow stack and no paid model. Skips cleanly when a prereq is missing.

**Run:** `./runtime-e2e/failed-check-approval/test.sh`
