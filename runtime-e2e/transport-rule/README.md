# Runtime E2E: the transport rule

Proves, through the real OpenClaw host (`openclaw plugins install`, no mocks), that the plugin sends plain `http://` only to this machine unless `allowInsecureHttpEndpoint` is set. A local listener bound to every interface records each request it receives and is addressed by two names:

- **T1 (control):** endpoint `http://127.0.0.1:PORT`, no setting → the startup `/health` request reaches the listener; no refusal, no opt-in warning.
- **T2:** endpoint `http://0.0.0.0:PORT` (not a loopback name), no setting → the listener receives **zero** requests; the plugin logs exactly one refusal naming the host and the fix; the client secret is not printed.
- **T3:** the same endpoint with `allowInsecureHttpEndpoint: true` → the startup `/health` request reaches the listener; exactly one warning names the host; no refusal.

- **T4:** no endpoint configured (Hosted mode), `allowInsecureHttpEndpoint: true`, and a saved Hosted credential file that names `http://0.0.0.0:PORT` → the listener receives **zero** requests and one line says the named endpoint is not used, with its host. The opt-in never applies to an endpoint a file names.

The host runs in a temporary state directory, so your own OpenClaw config is not read or written.

**Prereqs:** `openclaw` and `python3` on PATH. No AxonFlow stack is needed. Skips cleanly when a prereq is missing.

**Run:** `./runtime-e2e/transport-rule/test.sh`
