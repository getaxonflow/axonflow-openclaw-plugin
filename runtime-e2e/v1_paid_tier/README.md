# v1_paid_tier — runtime E2E

**Asserts:** Two features, both end-to-end against a live AxonFlow community-saas stack. (The directory keeps its historical name; the paid-tier path it was named for is retired.)

1. **The retired licence token.** With `pluginConfig.licenseToken` still set, OpenClaw accepts the config (the key stays in `configSchema` as deprecated), the plugin loads and logs once that the token is retired and ignored, no Pro-tier canary or token value appears in plugin output, and, where the agent exposes `axonflow_agent_plugin_claim_validations_total`, a governed call leaves that counter unchanged: no `X-License-Token` reached the agent.
2. **`recover` CLI (W3 free recovery).** Driving `bin/axonflow-openclaw-recover` posts to `/api/v1/recover`, extracts the magic-link token from the agent's capture file, calls `/api/v1/recover/verify`, persists `try-registration.json` at `$AXONFLOW_CONFIG_DIR` with mode 0o600, and the new credentials authenticate against `$AXONFLOW_ENDPOINT/api/request` (the agent's primary Basic-auth surface — works against any community-saas deployment without depending on the orchestrator's optional `AXONFLOW_INTERNAL_SERVICE_SECRET` setting).

**Prereqs:** `openclaw` CLI on PATH (2026.4.27+); `jq`; live AxonFlow stack reachable at `$AXONFLOW_ENDPOINT` (default `http://localhost:8080`); the agent must be started with `AXONFLOW_RECOVERY_TEST_CAPTURE_FILE` pointing at a path that's *also* readable by this script (recommended: `-v /tmp:/tmp` on the agent container).

**Run:**
```bash
AXONFLOW_ENDPOINT=http://localhost:8080 \
AXONFLOW_CLIENT_ID=demo-client \
AXONFLOW_CLIENT_SECRET=demo-secret \
AXONFLOW_RECOVERY_TEST_CAPTURE_FILE=/tmp/axonflow-recovery-captures.txt \
  bash runtime-e2e/v1_paid_tier/test.sh
```

Optional — pin a specific synthetic source-IP (sent via `X-Forwarded-For`) for the agent's per-IP rate limiter on `/api/v1/register` and `/api/v1/recover`. Default is a random `10.99.x.y` per run, which is the right answer in almost all cases. Set this only when an upstream proxy strips XFF or when the random IP collides with another concurrent test:

```bash
RUNTIME_E2E_XFF=10.99.42.7 \
  bash runtime-e2e/v1_paid_tier/test.sh
```

If the agent is in self-hosted (non-community-saas) mode, Step 2 (`recover`) is skipped automatically — the test exits with a partial pass after Feature 1.
