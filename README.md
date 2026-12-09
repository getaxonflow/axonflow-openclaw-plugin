# @axonflow/openclaw

**Governance for OpenClaw agents: block dangerous tool calls, require human approval on high-risk actions, redact PII from outbound messages, and keep a compliance-grade audit trail — without changing a single line of your agent code.**

[![npm](https://img.shields.io/npm/v/%40axonflow%2Fopenclaw?color=%2300A36C)](https://www.npmjs.com/package/@axonflow/openclaw)
[![ClawHub](https://img.shields.io/badge/ClawHub-listed-00A36C)](https://clawhub.ai/plugins/%40axonflow%2Fopenclaw)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

> **→ Full integration walkthrough:** **[docs.getaxonflow.com/docs/integration/openclaw](https://docs.getaxonflow.com/docs/integration/openclaw/)** — architecture, hook coverage, policy examples, and troubleshooting.

> **Upgrade strongly recommended.** AxonFlow ships substantial monthly security and quality hardening; staying on the latest major is the security-supported release line. [Latest release](https://github.com/getaxonflow/axonflow-openclaw-plugin/releases/latest) · [Security advisories](https://github.com/getaxonflow/axonflow-openclaw-plugin/security/advisories)

> **Rolling this plugin out for a real team or production workflow?**
>
> Choose the path that fits:
> - **Hosted:** Free, or Hosted Starter ($9.99/month), Hosted Team ($99.99/month) or Hosted Scale ($499.99/month); [see the plans, verify your email and start secure Checkout](https://getaxonflow.com/saas-pricing/), then link this OpenClaw installation through the Portal
> - **Free self-hosted:** Community Edition on infrastructure you operate

---

## Try it in one minute, no deployment

**AxonFlow Agent Guardrails** is AxonFlow's hosted MCP connector at `https://mcp.getaxonflow.com/mcp`. Add it to your assistant and sign in with your email address. You do not need an AxonFlow deployment, policies or agents first; your first connection creates a Hosted organization with a monthly trial, and no card is needed.

**[Add to Claude](https://claude.ai/directory/axonflow)** · **[Add to Cursor](https://cursor.com/install-mcp?name=axonflow&config=eyJ1cmwiOiJodHRwczovL21jcC5nZXRheG9uZmxvdy5jb20vbWNwIn0%3D)**

It gives your assistant four read-only checks: review an MCP or agent setup for risky tools and secrets written into the configuration, mask personal data and secrets in text, check whether an agent action would be allowed, blocked or need approval (with the rule that decided it), and list the rule sets it checks against.

In OpenClaw, add it as a remote MCP server and sign in:

```bash
openclaw mcp add axonflow --url https://mcp.getaxonflow.com/mcp --transport streamable-http --auth oauth
openclaw mcp login axonflow
```

After you sign in, the browser may land on an error page at `127.0.0.1`. Copy the `code` value from that page's URL and run `openclaw mcp login axonflow --code <code>` within 60 seconds.

Every answer from the connector is **advisory**: it says what AxonFlow's built-in rules would decide. To enforce policy on every OpenClaw tool call as it happens, install this plugin against an AxonFlow deployment, as described below. See the [connector reference](https://docs.getaxonflow.com/docs/mcp/public-connector/).

---

## Why this plugin exists

OpenClaw is a strong agent runtime. It is also a serious production security problem the moment you take it past a prototype:

- **[135,000+ publicly exposed instances](https://www.bitsight.com/blog/openclaw-ai-security-risks-exposed-instances)** deployed without central policy enforcement
- **[13+ CVEs disclosed in 2026](https://github.com/jgamblin/OpenClawCVEs/)**, several at CVSS 9.8+
- **[1,184 malicious skills](https://cyberpress.org/clawhavoc-poisons-openclaws-clawhub-with-1184-malicious-skills/)** poisoned in ClawHub via the ClawHavoc supply-chain attack
- **No native PII/secrets scanning**, no SQL-injection defense, no compliance-grade audit trail, no org-wide tool policy, no approval workflow

OpenClaw handles agent runtime, MCP connectivity, channels, and tool execution. It was never intended to be the place you enforce governance. This plugin adds the governance layer on top, so OpenClaw keeps doing what it does well and AxonFlow takes over the "is this allowed, should this redact, who approved, where is the audit record" questions.

**AxonFlow governs. OpenClaw orchestrates.** OpenClaw still makes every LLM call; AxonFlow only evaluates policies and records audit trails. LLM provider keys never leave your machine. Where the rest of your data goes — tool inputs, message bodies — depends on which deployment mode you pick. See **[Where your data goes](#where-your-data-goes)** below.

---

## Where your data goes

The plugin governs tool calls and outbound messages by sending each one to an AxonFlow endpoint for policy enforcement and audit. Pick the deployment mode that fits your workload:

> **Privacy notice — read before installing.** AxonFlow [Community SaaS](https://docs.getaxonflow.com/docs/deployment/community-saas/) at `try.getaxonflow.com` is the default hosted endpoint when no other endpoint is configured. A fresh install must first link to a verified Hosted account; until then, governance is off: calls run unchecked (a local catastrophic-command check stays on), nothing is sent to AxonFlow, and each call is logged locally. Once linked, governed tool inputs (tool name + arguments) and outbound message bodies are checked by AxonFlow's policy enforcement endpoint. **Community SaaS is for early exploration only** — not for production workloads, regulated environments, real user data, personal data, or any other sensitive information. It is offered "as is" on a best-effort basis with no SLA, no warranties, and no commitment to retention, deletion, or incident-response timelines.
>
> For any serious use, choose one of the following instead:
>
> 1. **[Self-host AxonFlow Community Edition](https://docs.getaxonflow.com/docs/deployment/self-hosted/)** — runs entirely on your infrastructure and keeps data within your boundary. Recommended for any real workload.
> 2. **Community Edition with an [Evaluation License](https://docs.getaxonflow.com/docs/deployment/evaluation-rollout-guide/)** — for production use with real users or clients on Community Edition; adds production-fit limits and license-gated features. Free 90-day [evaluation license](https://getaxonflow.com/plugins/evaluation-license).
> 3. **[AxonFlow Enterprise](https://docs.getaxonflow.com/docs/deployment/community-to-enterprise-migration/)** — production-grade governance, regulatory-grade controls, SLOs, and contractual commitments suitable for regulated industries. Contact [hello@getaxonflow.com](mailto:hello@getaxonflow.com).
>
> To skip Community SaaS entirely: set `pluginConfig.endpoint` to a self-hosted AxonFlow URL. That alone flips the plugin into self-hosted mode — hosted linking is not attempted, and no env var is required. Get the AxonFlow platform from [getaxonflow/axonflow](https://github.com/getaxonflow/axonflow) and follow the [Getting Started](https://docs.getaxonflow.com/docs/getting-started/) guide for the Docker Compose setup. For air-gapped environments where AxonFlow is not yet reachable but you want to suppress hosted setup, set `AXONFLOW_COMMUNITY_SAAS=0`; set `AXONFLOW_TELEMETRY=off` to also disable the 7-day usage heartbeat.

### Self-hosted (recommended for any real use)

Point the plugin at an AxonFlow instance you run. Nothing leaves your network except the usage heartbeat (which can also be disabled). Configure three values in `pluginConfig`:

- `endpoint` — the URL of your AxonFlow agent gateway (for example `https://axonflow.your-corp.example.com`).
- `clientId` — the AxonFlow tenant identifier issued to your deployment.
- `clientSecret` — the matching secret. **Never commit this to source control or paste it into a config file checked into a repository.** Resolve it from a secret manager (Vault, AWS Secrets Manager, GCP Secret Manager, or your CI provider's secret store) and inject the value via your OpenClaw config templating, an environment variable consumed by your config loader, or your platform's secret-injection sidecar.

For production with real users or clients: run Community Edition with a free 90-day [Evaluation License](https://docs.getaxonflow.com/docs/deployment/evaluation-rollout-guide/) for production-fit limits and license-gated features, or [AxonFlow Enterprise](https://docs.getaxonflow.com/docs/deployment/community-to-enterprise-migration/) for regulated industries with SLOs and contractual commitments.

See the [Self-Hosted Deployment Guide](https://docs.getaxonflow.com/docs/deployment/self-hosted/) for prerequisites and production options, or the [OpenClaw Integration Guide](https://docs.getaxonflow.com/docs/integration/openclaw/) for architecture and the full pluginConfig schema.

### Community SaaS hosted starter

Start at [Hosted Starter pricing](https://getaxonflow.com/saas-pricing/), verify your email, review the tenant-bound monthly plan, and complete secure Checkout in the Portal. Then [run the link command from the installed plugin](#link-your-hosted-account) and enter its 10-character code in the Portal. The client generates its own secret and stores it at `$AXONFLOW_CONFIG_DIR/try-registration.json` (mode `0600`); the browser never shows it. Fresh Hosted installs never create an anonymous tenant, even with `AXONFLOW_LEGACY_AUTO_REGISTER=1`. Existing saved credentials remain usable until expiry; users of older anonymous Hosted credentials should sign in on the website and device-link this client before expiry because the legacy flag cannot renew them.

Until a fresh Hosted install loads a linked credential, governance is off: tool calls run and outbound messages go out unchecked, with a warning that names the link command, and each one is logged locally (see [When governance is degraded](#when-governance-is-degraded-not-linked-or-over-a-hosted-limit)). Explicit self-hosted Community configurations keep their existing behavior.

**Use only for early exploration of the plugin's behaviour. Not for production workloads, regulated environments, real user data, personal data, or any other sensitive information.**

| What goes to `try.getaxonflow.com` | What does NOT |
|---|---|
| Tool name + arguments before each governed call | LLM provider API keys |
| Outbound message bodies before delivery (PII/secret scan) | — |
| After linking: LLM prompt excerpts (first 500 chars) and response excerpts (first 200 chars) for audit | — |
| After linking: governed tool audit records include tool name, tool input (top-level string values are truncated after 500 characters; nested values are not truncated), up to 500 characters of the serialized result, error text when present, and duration | — |
| (Separately, to `checkpoint.getaxonflow.com`: the usage heartbeat with plugin version, OS, runtime, instance ID and, as `org_id`, your Hosted tenant ID. See [Telemetry](#telemetry).) | Files outside the OpenClaw runtime |

The paid Hosted plans include the governance foundation and a Hosted case Portal. The verified account shows its plan's limits before purchase and through billing status. Larger deployments, production financial actions, and contractual controls are part of [AxonFlow Enterprise](https://docs.getaxonflow.com/docs/deployment/community-to-enterprise-migration/); contact [hello@getaxonflow.com](mailto:hello@getaxonflow.com). Read the [Community SaaS documentation](https://docs.getaxonflow.com/docs/deployment/community-saas/) for the data boundary and current limits.

### Air-gapped: zero outbound

If you need the plugin to make *no* outbound calls at all — air-gapped lab, regulated network, etc. — set both:

```bash
export AXONFLOW_COMMUNITY_SAAS=0   # disable auto-bootstrap
export AXONFLOW_TELEMETRY=off      # disable 7-day heartbeat
```

…and configure `pluginConfig.endpoint` to a self-hosted AxonFlow on the same network. With these set, no traffic leaves your environment.

## Environment variables

The plugin recognizes the following environment variables. All are optional with safe defaults; the plugin runs unmodified if none are set.

| Variable | Effect |
|---|---|
| `AXONFLOW_ENDPOINT` | Override the AxonFlow agent gateway endpoint. Wins over `pluginConfig.endpoint` when both are set. Setting this selects self-hosted mode: all governed traffic targets this endpoint. For self-hosted deployments, set this (or `pluginConfig.endpoint`) to your AxonFlow URL. |
| `AXONFLOW_TELEMETRY=off` | Disables the 7-day usage heartbeat to `checkpoint.getaxonflow.com`. Accepted off-values: `off`, `0`, `false`, `no`. |
| `AXONFLOW_COMMUNITY_SAAS=0` | Disables Hosted bootstrap entirely. With no explicit self-hosted endpoint, governance is off until the client is linked: calls run unchecked, warned and logged locally. Set `pluginConfig.endpoint` (or `AXONFLOW_ENDPOINT`) for self-hosted enforcement. Accepted off-values: `0`, `false`, `off`, `no`. |
| `AXONFLOW_LEGACY_AUTO_REGISTER` | Obsolete Hosted flag. Setting it cannot create or renew an anonymous Hosted credential; link the client through the Portal instead. |
| `AXONFLOW_CACHE_DIR` | Overrides the per-user cache dir (telemetry stamp, rate-limit backoff, hosted-limit throttle + upgrade-prompt stamps). Defaults to `$XDG_CACHE_HOME/axonflow` (Linux), `~/Library/Caches/axonflow` (macOS), `%LOCALAPPDATA%\axonflow` (Windows). |
| `AXONFLOW_CONFIG_DIR` | Overrides the per-user config dir (Community-SaaS registration file, disclosure stamp, plugin runtime-state record read by `axonflow-openclaw-status`). Defaults to OS conventions: `$XDG_CONFIG_HOME/axonflow` (Linux), `~/Library/Application Support/axonflow` (macOS), `%APPDATA%\axonflow` (Windows). |
| `AXONFLOW_LICENSE_TOKEN` | Retired. Since 2.11.0 the plugin ignores it and sends no licence token; plugin init and `axonflow-openclaw-status` note that it is still set so you can remove it. Hosted Starter is resolved from your linked account. |
| `AXONFLOW_USER_TOKEN` | Per-user authorization token forwarded on every governed request via the `X-User-Token` header, giving this developer a **validated** `{identity, role}` on the AxonFlow fleet plane: role-scoped reads return the developer's own rows, and audit attribution keys on the token's canonical email — beating the forgeable `userEmail` label — on the planes that consume the header (the MCP tools at `/api/v1/mcp-server` and the audit/decisions/overrides REST surface; the `check-input`/`check-output` hook plane keeps client-scoped attribution on current platforms). Minted by an org admin via the AxonFlow user-token mint API; delivered via managed settings/MDM. Resolution order: `pluginConfig.userToken` wins over this env var, which wins over the `0600` provisioning file `~/.config/axonflow/user-token.json` (a cross-plugin path shared with the other AxonFlow plugins). A malformed value is dropped with a warning — never sent — and resolution falls through to the next source. Unset (default): no header is sent; requests are byte-identical to v2.6.x. |
| `AXONFLOW_PEP_AUDIENCE` | The audience your AxonFlow decision proofs are bound to. Set it and this plugin declares what it can enforce on every governed call (ADR-065 PEP capability handshake, sent as `X-Axonflow-PEP-Handshake`): a platform running v10.4.0 or later then **refuses** to hand this plugin a mandatory obligation it has declared it cannot discharge, rather than assuming it will. The plugin presents **two** declarations under separate names, because its request and response paths discharge different obligations. A malformed value throws at construction rather than silently disabling the handshake. Unset (default): no header is sent and requests are byte-identical to v2.8.x. |
| `AXONFLOW_RECOVERY_TIMEOUT_MS` | Per-HTTP-request timeout in milliseconds for the bundled `axonflow-openclaw-recover` CLI's calls to `/api/v1/recover` and `/api/v1/recover/verify`. Default `10000` (10s). Increase for high-latency networks; decrease for fail-fast CI environments. |
| `AXONFLOW_UPGRADE_URL` | Overrides the authenticated hosted checkout endpoint surfaced by `axonflow-openclaw-status`. Defaults to `https://try.getaxonflow.com/api/v1/billing/checkout`. |
| `AXONFLOW_CHECKPOINT_URL` | Sends the 7-day usage heartbeat to this URL instead of `https://checkpoint.getaxonflow.com/v1/ping`, for a checkpoint you run yourself. It must be `https://` (or `http://` to this machine); any other URL is refused and no heartbeat is sent. The heartbeat carries no credential. |
| `ORG_ID` | If set, its value is sent as `org_id` in the usage heartbeat in place of the Hosted tenant ID. It is read for nothing else. Leave it unset unless you want heartbeats from several machines grouped under a label you choose. |
| `AXONFLOW_HARNESS`, `AXONFLOW_HARNESS_REGISTER_URL`, `AXONFLOW_HARNESS_AGENT_ENDPOINT` | Used by this package's own tests to point the registration bootstrap at a server on this machine. Honoured only when `AXONFLOW_HARNESS=1`, and only for loopback URLs (`localhost`, `127.0.0.0/8`, `[::1]`); any other value is ignored. Do not set them in normal use. |
| `AXONFLOW_TRY=1` | Forces the v1 telemetry `deployment_mode` classifier to report `community_saas` even when the configured endpoint is a custom hostname proxying `try.getaxonflow.com`. No effect outside the heartbeat payload. |

This table is the published declaration for user-facing environment variables. The [`manifest-envvars-coverage`](.github/workflows/manifest-envvars-coverage.yml) gate keeps it aligned with shipped code. The code-plugin manifest intentionally omits unsupported top-level `envVars` and `runtimeBehavior` fields.

<a id="link-your-hosted-account"></a>
## Activate Hosted Starter

Hosted has four plans. All are billed monthly; the paid plans carry a 14-day refund.

| Plan | Price (USD per month) | Governed events | Requests/min | Seats | Audit retention | Cases |
|---|---|---|---|---|---|---|
| Free | $0 | 1,000 per UTC day | 25 | 1 | 3 days | none |
| Hosted Starter | $9.99 | 100,000 per month | 120 | 2 | 30 days | 100/month |
| Hosted Team | $99.99 | 1,500,000 per month | 750 | 5 | 90 days | 2,000/month |
| Hosted Scale | $499.99 | 10,000,000 per month | 5,000 | 25 | 365 days | 20,000/month |

See [Hosted pricing](https://getaxonflow.com/saas-pricing/). The steps below apply to every paid plan.

To activate an installed plugin:

1. **Create and activate your account.** Visit the [pricing page](https://getaxonflow.com/saas-pricing/), verify your email, review the account-bound plan, and complete Checkout in the secure Portal.

2. **Link OpenClaw.** After [installing the plugin](#step-2-install-the-plugin), run the link script from OpenClaw's installed extension directory:

    ```bash
    node "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/extensions/axonflow-governance/bin/axonflow-openclaw-link.mjs"
    ```

    Approve its code in the Portal. Each linked client receives its own owner-revocable credential. Up to 10 OpenClaw installations share the included OpenClaw integration. Use `--replace` only when you intend to replace an existing local credential file. OpenClaw's plugin installer does not add the package's `bin` commands to your shell `PATH`; this command also works when `OPENCLAW_STATE_DIR` points to a custom state directory.

3. **Restart and check status.** Run:

    ```bash
    node "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/extensions/axonflow-governance/bin/axonflow-openclaw-status.mjs"
    ```

    The status output confirms the linked client identity and endpoint.

4. **Make a governed call.** Unpaid calls remain blocked. A paid account uses the linked tenant and needs no license token.

Renewals, failed payments, cancellation, invoices, and recovery are available through the billing status and secure billing portal endpoints.

### Check status

Use the status command to confirm the registered identity, endpoint, deployment mode, and authenticated checkout endpoint:

```bash
# Installed via OpenClaw plugin install:
node "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/extensions/axonflow-governance/bin/axonflow-openclaw-status.mjs"

# Or directly from a clone:
node bin/axonflow-openclaw-status.mjs

# Machine-readable JSON, suitable for piping into jq:
node "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/extensions/axonflow-governance/bin/axonflow-openclaw-status.mjs" --json
```

Sample output (hosted account registered):

```
AxonFlow OpenClaw plugin status

  client_id:  cs_demo_tenant_abc123  (formerly tenant_id)
              (tenant identity used for authenticated Hosted calls)
  endpoint:   https://try.getaxonflow.com  (mode=community-saas)
  tier:       Hosted (plan and payment status are resolved by AxonFlow from the linked account)
  checkout:   POST https://try.getaxonflow.com/api/v1/billing/checkout
              Hosted Starter is bought and managed in the AxonFlow customer portal:
              https://portal.try.getaxonflow.com/hosted/start
```

Sample output (self-hosted):

```
AxonFlow OpenClaw plugin status

  client_id:  acme-prod  (formerly tenant_id)
              (from pluginConfig.clientId; the identity governed requests authenticate with)
  endpoint:   https://axonflow.acme.internal  (mode=self-hosted)
              (from pluginConfig, as recorded by the plugin load at
              2026-07-28T11:02:14.881Z; reload OpenClaw after changing it)
  tier:       Self-hosted Community
```

If `AXONFLOW_LICENSE_TOKEN` or `pluginConfig.licenseToken` is still set, the output adds a `license:` line saying the retired token is ignored; the token itself is never read or printed. If `client_id` is missing, the CLI points you at the [installed plugin's link command](#link-your-hosted-account) to pair with your Hosted account. Legacy auto-registered clients can use `axonflow-openclaw-recover` to re-issue credentials against their registered email. JSON output (`--json`) populates BOTH `client_id` and the legacy `tenant_id` key with the same value so v2.4.x consumers keep working unchanged.

**Self-hosted installs.** The CLI runs as its own process. It can see neither OpenClaw's `pluginConfig` nor the environment the OpenClaw runtime was started with, so through v2.8.4 it reported the Community-SaaS default endpoint and the cached Community-SaaS `client_id` even when governed traffic was going to a self-hosted stack ([#167](https://github.com/getaxonflow/axonflow-openclaw-plugin/issues/167)).

It now resolves the endpoint, mode and identity through the same helper the governance runtime uses. To give that helper the inputs it otherwise could not see, every plugin load records them at `$AXONFLOW_CONFIG_DIR/openclaw-plugin-runtime-state.json` (mode `0600`): the endpoint override the runtime resolved — from **either** `AXONFLOW_ENDPOINT` or `pluginConfig.endpoint` — plus the configured `clientId`. No credentials are written: `clientSecret`, the retired `licenseToken` and `userToken` are excluded.

What is recorded is your input, not the resolved answer. `AXONFLOW_ENDPOINT` is still read live from whatever shell you run the CLI in, and still wins, so a recorded value only ever fills a gap and can never override your current environment. Three consequences worth knowing:

- The `mode=` suffix on the `endpoint` line, and the `mode` / `identity_source` keys in `--json`, tell you which deployment the answer describes.
- When a recorded value contributed, the CLI names the channel it came from and the timestamp of the load that recorded it. When nothing was recorded, or nothing contributed, that line is absent rather than decorating an environment-only answer with a timestamp that would suggest otherwise.
- If your shell exports a *different* `AXONFLOW_ENDPOINT` than the runtime was started with, the CLI reports what a fresh load would resolve **and** adds a `NOTE:` naming the endpoint the running plugin is still governing against until it reloads.

Change `pluginConfig` or the runtime's environment and reload OpenClaw, and the record is rewritten to match.

One record exists per config directory. If you run two OpenClaw hosts with different plugin configurations against the same `AXONFLOW_CONFIG_DIR`, the last one to load wins the record, and the CLI will report that configuration to both. Give them separate `AXONFLOW_CONFIG_DIR`s if you need their status surfaces to stay independent — the runtimes themselves are unaffected, since each governs from its own in-process configuration.

The same values are available to the agent through the `axonflow_get_tenant_id` tool, which runs inside the runtime and reads the live config directly.

### Recover lost Community-SaaS credentials

If you registered through the older Community SaaS auto-bootstrap flow, lost its credential file (`$AXONFLOW_CONFIG_DIR/try-registration.json`), and want your tenant + audit history back, use the legacy recovery command:

```bash
# Installed via OpenClaw plugin install:
node "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/extensions/axonflow-governance/bin/axonflow-openclaw-recover.mjs" you@example.com

# Or directly from a clone:
node bin/axonflow-openclaw-recover.mjs you@example.com
```

The CLI:
1. Posts your email to `/api/v1/recover` (the platform always returns 202 — anti-enumeration, no signal whether the email is bound or not).
2. Prompts you to paste the magic-link token (or the full magic-link URL) from the email you receive.
3. Posts the token to `/api/v1/recover/verify`, which returns a freshly-issued tenant_id + secret bound to the original email.
4. Persists the new credentials at `$AXONFLOW_CONFIG_DIR/try-registration.json` (mode `0o600`).

For a new Hosted Starter account, use the [installed plugin's link command](#link-your-hosted-account) and approve its code in the Portal. Legacy recovery does not create or restore a new website-linked client credential.

Reload OpenClaw and the plugin picks up the recovered registration on the next init — no other config change required. Magic-link tokens are one-shot and short-lived; replays return 401.

---

## What you get

| Capability | What it means in practice |
|---|---|
| **Pre-execution policy check** | Every tool call is scored against 80+ built-in policies (reverse shells, SSRF, credential access, SQLi, prompt injection, path traversal, PII in arguments) before it runs |
| **Approval gates** | Any tool in `highRiskTools` pauses execution and posts a native OpenClaw approval request with policy severity surfaced as approval priority |
| **Outbound message scanning** | Every message to Telegram/Discord/Slack/webhook is scanned for PII and secrets before delivery — redacted, blocked, or passed through per policy |
| **Compliance-grade audit trail** | Every tool call and LLM interaction records the input, output summary, matched policies, decision, and duration |
| **Decision explainability** | Blocked calls return a `decision_id` the agent can pass to `explainDecision()` to see exactly which policy family triggered and why |
| **Session overrides** | Operators can request a time-bounded, audit-logged exception when policy allows it — without leaving the agent |
| **Per-user identity** | `config.userEmail` threads the actual human operator through to every explain/override call, so shared chat agents still produce attributable audits |

---

## How it plugs in

```
┌──────────────────────────────────────────────────────────────┐
│                        OpenClaw Agent                        │
│                                                              │
│  User Message → LLM Call → Tool Execution → Response → User  │
│        │           │             │                       │   │
│        ▼           ▼             ▼                       ▼   │
│  ┌────────────────────────────────────────────────────────┐  │
│  │            @axonflow/openclaw                          │  │
│  │                                                        │  │
│  │  GOVERNANCE (can block / modify):                      │  │
│  │  before_tool_call   (priority 10) → check_input        │  │
│  │  message_sending    (priority 10) → check_output       │  │
│  │                                                        │  │
│  │  AUDIT (observe-only, non-blocking):                   │  │
│  │  after_tool_call    (priority 90) → audit_tool_call    │  │
│  │  llm_input          (priority 90) → record prompt      │  │
│  │  llm_output         (priority 90) → record response    │  │
│  └────────────────────────┬───────────────────────────────┘  │
└───────────────────────────┼──────────────────────────────────┘
                            │
                            ▼
                    ┌───────────────────┐
                    │     AxonFlow      │
                    │  ┌─────┐ ┌─────┐  │
                    │  │Policy│ │Audit│  │
                    │  │Engine│ │Trail│  │
                    │  └─────┘ └─────┘  │
                    │  ┌─────┐          │
                    │  │ PII │          │
                    │  │Scan │          │
                    │  └─────┘          │
                    └───────────────────┘
```

**What stays the same:** your OpenClaw agent config, ClawHub skills, MCP connectors, and channel integrations are unchanged. The plugin only adds lifecycle hooks.

---

## The production problems this solves

These are the three questions that reliably surface the moment an OpenClaw agent hits real users or regulators.

### 1. "The tool that phones home"

A `web_fetch` skill is installed from ClawHub. An agent uses it to look up product docs. Then a user asks, *"Summarize my customer list"* — the agent calls `web_fetch` with customer emails in the URL. The data leaves your infrastructure. OpenClaw executed the tool correctly; nobody checked what it was sending.

**What the plugin does:** `check_input` fires before `web_fetch` runs, scans the URL arguments against PII and exfiltration policies, and blocks the call with a decision ID.

### 2. "The MCP response full of PII"

An MCP connector queries your CRM for "recent support tickets." The MCP server returns 50 rows with names, emails, phone numbers. All of it flows into the LLM context. OpenClaw managed the connection; SecretRef protected the credentials; the *data itself* was never inspected.

**What the plugin does:** `check_output` fires on `message_sending` before anything reaches the user channel, and scans every outbound message for SSN, credit card, API key, and other 80+ policy matches — redacting or blocking per policy.

### 3. "The compliance question nobody can answer"

Six months later, a regulator asks: *"For this interaction on March 14, which tools were called, what data did they access, which policies were in effect, and why was the response allowed?"* OpenClaw's execution logs show a tool was called and succeeded. The *decision context* does not exist.

**What the plugin does:** every governed call emits a structured audit record with tool, input, output summary, matched policies, decision, and duration. Search via `searchAuditEvents()` or the Customer Portal.

---

## Take a governed plugin rollout into production

Solo developers and self-serve teams can use the free 90-day [Plugin Evaluation License](https://getaxonflow.com/plugins/evaluation-license?utm_source=readme_plugin_openclaw_eval) to validate hook behavior, policy packs, and override workflows.

### See AxonFlow in Action

Videos covering different angles of the platform:

- **[Product demos: Platform + Fraud & Risk](https://getaxonflow.com/demo/?utm_source=github&utm_medium=readme&utm_campaign=product_demo&utm_content=axonflow-openclaw-plugin)** - runtime enforcement, HITL approvals, audit evidence, cost visibility, and agentic payment controls
- **[Community Quickstart walkthrough (2 min)](https://youtu.be/BSqU1z0xxCo)** - governed calls, PII blocking, Gateway Mode with LangChain/CrewAI, and MAP from YAML
- **[Architecture deep dive (12 min)](https://youtu.be/Q2CZ1qnquhg)** - how the control plane works, policy enforcement flow, and multi-agent planning

### Plugin Evaluation Tier (Free 90-day License)

Outgrown Community on a real plugin install? Evaluation unlocks the capacity and features that matter for plugin users — without moving to Enterprise yet:

| Capability | Community | Evaluation (Free) | Enterprise |
|---|---|---|---|
| Tenant policies | 20 | 50 | Unlimited |
| Org-wide policies | 0 | 5 | Unlimited |
| Audit retention | 3 days | 14 days | Up to 10 years |
| HITL approval gates | — | 25 pending, 24h expiry | Unlimited, 24h |
| Evidence export (CSV/JSON) | — | 5,000 records · 14d window · 3/day | Unlimited |
| Policy simulation | — | 300/day | Unlimited |
| Session overrides (self-service unblock) | — | — | Enterprise-only |

Org-wide policies and session overrides are **Enterprise-only** — those are the actual upgrade triggers for plugin users.

[Get a free Plugin Evaluation license](https://getaxonflow.com/plugins/evaluation-license?utm_source=readme_plugin_openclaw_eval)

---

## Install

This is a **three-step** install: stand up the AxonFlow platform, add the plugin to OpenClaw, then point the plugin at the platform. The plugin alone does not enforce policy — it is a thin client that talks to an AxonFlow agent gateway. If the platform is not installed and reachable, governed tool calls have nothing to evaluate against. **Skipping Step 3 is the most common mistake**: the platform is running locally but the plugin still falls back to Community SaaS because no endpoint is configured.

### Step 1: install the AxonFlow platform

For any real workload, run AxonFlow on your own infrastructure via Docker Compose:

```bash
git clone https://github.com/getaxonflow/axonflow.git
cd axonflow && docker compose up -d

# verify
curl -s http://localhost:8080/health | jq .
```

Follow the [Getting Started](https://docs.getaxonflow.com/docs/getting-started/) guide for prerequisites (Docker Engine or Desktop, Docker Compose v2, 4 GB RAM, 10 GB disk) and the [Self-Hosted Deployment Guide](https://docs.getaxonflow.com/docs/deployment/self-hosted/) for production options. For production with real users or clients, run Community Edition with a free 90-day [Evaluation License](https://docs.getaxonflow.com/docs/deployment/evaluation-rollout-guide/) or [AxonFlow Enterprise](https://docs.getaxonflow.com/docs/deployment/community-to-enterprise-migration/).

> Skipping Step 1 makes the plugin fall back to the [Community SaaS](https://docs.getaxonflow.com/docs/deployment/community-saas/) endpoint at `try.getaxonflow.com` for early exploration only. **Do not skip Step 1 for any real workload** — see the [Privacy notice](#where-your-data-goes) above.

### Step 2: install the plugin

Requires OpenClaw **2026.4.15 or later** (CVE floor). **Strongly recommended: 2026.5.7 or later** — see [hash-mismatch workaround](#openclaw-cli-hash-mismatch) below. Upgrade with `npm install -g openclaw@latest`.

```bash
openclaw plugins install @axonflow/openclaw@latest
```

Current OpenClaw releases review plugin capabilities during installation and no longer accept `--accept-capabilities`. If an older supported CLI reports that capability consent is required, check `openclaw plugins install --help` and use that CLI version's consent option.


We recommend the npm-spec form as our primary install path. npm is our source-of-truth registry — every release is published there first, with the long track record and stability you'd expect from a mature package registry. The CLI resolves the npm spec and downloads the latest tarball directly.

To pin a specific version (recommended in production / CI):

```bash
openclaw plugins install @axonflow/openclaw@2.13.0
```

The `clawhub:@axonflow/openclaw` form is also supported and pulls from the [ClawHub](https://clawhub.ai/plugins/%40axonflow%2Fopenclaw) mirror, which we publish to alongside [npm](https://www.npmjs.com/package/@axonflow/openclaw) on each release.

<a id="openclaw-cli-hash-mismatch"></a>
<details>
<summary>Hit <code>ClawHub archive integrity mismatch</code>? Upgrade the CLI.</summary>

OpenClaw CLI versions before **2026.5.7** can hit a regression in the ClawHub install path's integrity check (confirmed on 2026.4.27). `openclaw plugins install @axonflow/openclaw` fails with:

```
ClawHub archive integrity mismatch for "@axonflow/openclaw@2.X.Y":
expected sha256-..., got sha256-...
```

The published artifact is byte-correct on both [npm](https://www.npmjs.com/package/@axonflow/openclaw) and [ClawHub](https://clawhub.ai/p/axonflow) (they serve identical bytes that match the manifest's pinned hash). The CLI computes a different hash internally and fails the comparison. Fixed in OpenClaw **2026.5.7**.

```bash
npm install -g openclaw@latest
openclaw plugins install @axonflow/openclaw@latest
```

If you cannot upgrade the CLI, fall back to a local-tgz install — the same path used for the older ENOENT bug below — which bypasses the broken integrity check:

```bash
TGZ=$(npm pack @axonflow/openclaw 2>/dev/null | tail -1)
openclaw plugins install "./$TGZ"
```

</details>

<details>
<summary>On a pre-2026.4.14 CLI? The ENOENT workaround still applies.</summary>

OpenClaw versions before 2026.4.14 had a bug ([openclaw/openclaw#66618](https://github.com/openclaw/openclaw/issues/66618)) that made scoped packages fail with `ENOENT .../openclaw-clawhub-package-XXXXXX/@axonflow/openclaw.zip` — both forms of the install command hit it. The fix shipped in 2026.4.14. If you cannot upgrade, install from npm directly:

```bash
# Captures the exact tgz filename so a stale tgz in CWD doesn't get picked up
TGZ=$(npm pack @axonflow/openclaw 2>/dev/null | tail -1)
openclaw plugins install "./$TGZ"
```
</details>

### Step 3: point the plugin at the platform

Without this step the plugin uses the Hosted endpoint; a fresh install directs you to verify your email, complete Checkout, and link the client through the Portal. It does not auto-detect a locally-running AxonFlow. Set `pluginConfig.endpoint` (and `clientId` / `clientSecret` if you have them) for a self-hosted stack:

```yaml
# openclaw.config.yaml
plugins:
  "@axonflow/openclaw":
    endpoint: http://localhost:8080  # or your remote AxonFlow URL
    # clientId + clientSecret are required for Evaluation License or Enterprise tenants
```

Every plugin init logs a one-line canary on stderr confirming the active mode:

```
[AxonFlow] Connected to AxonFlow at http://localhost:8080 (mode=self-hosted)
```

If the canary says `mode=community-saas` after you ran Step 1, the plugin is still hitting `try.getaxonflow.com` because Step 3 was skipped or `pluginConfig.endpoint` is unset. Fix Step 3 and reload.

See [Configure](#configure) below for the full pluginConfig schema (`highRiskTools`, `governedTools`, `onError`, `userEmail`, etc.).

---

## Configure

[Step 3](#step-3-point-the-plugin-at-the-platform) above covers the minimum config (`endpoint` + optional `clientId` / `clientSecret`). The full pluginConfig schema is below.

### Full configuration reference

| Option | Required | Default | Description |
|--------|----------|---------|-------------|
| `endpoint` | No | `https://try.getaxonflow.com` (Community SaaS) when unset; `http://localhost:8080` when self-hosted with no endpoint specified | AxonFlow agent gateway URL |
| `clientId` | No | `"community"` (self-hosted) or the ID from a saved Hosted link | Tenant identity for data isolation. Override for Evaluation License or Enterprise tenants. |
| `clientSecret` | No | `""` (self-hosted) or the secret from a saved Hosted link | Basic-auth secret paired with `clientId`. Required for self-hosted Community Edition with an Evaluation License or AxonFlow Enterprise; supplied by device linking for a new Hosted account; can be left unset for self-hosted Community Edition without a license. |
| `licenseToken` | No | — | Retired and ignored since 2.11.0. The key is still accepted so an existing config keeps loading under OpenClaw's strict config validation; remove it at your convenience. No licence token is ever sent. |
| `userEmail` | No | — | Per-user identity forwarded on explain/override calls. Shared agents should set this from session context. |
| `userToken` | No | `process.env.AXONFLOW_USER_TOKEN`, else `~/.config/axonflow/user-token.json` (mode `0600`) | Per-user authorization token, sent as `X-User-Token` on every governed request. Yields a **validated** `{identity, role}` on the platform's fleet plane — role-scoped reads return this developer's own rows (a token-less caller gets zero rows on those read tools against current platforms), and audit attribution keys on the token's canonical email rather than the forgeable `userEmail` label on the header-consuming planes (MCP tools + audit/decisions/overrides REST; the `check-input`/`check-output` hook plane keeps client-scoped attribution on current platforms). Minted by an org admin via the platform's user-token mint API. This config value wins over the env var, which wins over the provisioning file; a malformed candidate at any source is dropped with a warning (never sent) and resolution falls through to the next source. Unset: header omitted, wire behavior unchanged. |
| `highRiskTools` | No | `["web_fetch"]` | Tools that require human approval even when policy allows |
| `governedTools` | No | `[]` (all) | Tools to govern. Empty = all tools. A tool in `highRiskTools` is always governed, even if this list leaves it out. |
| `excludedTools` | No | `[]` | Tools to exclude from governance. Takes precedence over `governedTools`, but not over `highRiskTools`: a tool in both lists is governed and requires approval, and startup logs a warning naming it. |
| `defaultOperation` | No | `"execute"` | Operation type for `check_input` (`"execute"` or `"query"`) |
| `onError` | No | `"block"` | Governs behavior on **auth/config errors only** (the endpoint answers 401). `"block"` denies the tool call with a message telling the operator to fix configuration and cancels the outbound message; `"allow"` lets them through ungoverned. It does not decide what happens when the policy check fails for another reason — see `failOpenTools`, `failOpenMessages` and Fail behavior below. |
| `failOpenTools` | No | `[]` | Exact tool names that may run **without a policy decision** while the policy check is failing for a non-auth reason. Empty by default: such a call requires native OpenClaw approval. No wildcard. `highRiskTools` wins, compared ignoring case and whitespace. |
| `failOpenMessages` | No | `false` | Let an outbound message go out **unscanned** while its policy check is failing for a non-auth reason. Off by default: the message is cancelled. |
| `allowInsecureHttpEndpoint` | No | `false` | Allow plain `http://` to an endpoint that is not this machine. Off by default: the plugin sends requests over `https://`, or over `http://` to `localhost`, `127.0.0.0/8` and `[::1]` only, and refuses any other `http://` endpoint before a request is made. Turn it on only for a host on a private network you control that cannot serve TLS; credentials and governance data are then sent unencrypted, and the plugin logs one warning at startup naming the host. See [Security model](#security-model). |
| `requestTimeoutMs` | No | `8000` | Timeout for policy checks, output scans, audit writes, and health checks. It covers the whole exchange, including reading the response body. A larger value is capped at `30000`: OpenClaw sets no time limit on a tool-call hook, so a hung endpoint must not hold a call open. A policy check that times out needs approval; it never runs unchecked. |

### Fail behavior

The plugin sorts a failed call to AxonFlow into three kinds and applies a rule per hook. The kind is decided by the HTTP status the endpoint really answered, never by the text of an error.

| Hook | No decision: the check failed for a non-auth reason | Auth/config error: the endpoint answered 401 | Payment required (402) |
|---|---|---|---|
| `before_tool_call` | **Requires native OpenClaw approval.** No tool runs on a check that did not happen. `onError` has no say. Only a tool listed in `failOpenTools` runs, ungoverned, with a one-time warning; a tool in `highRiskTools` requires approval even if it is also in `failOpenTools`. A read-only tool (`read`, `ls`, `find`, `grep`) runs, logged locally, unless the transport rule refused the request or the tool is in `highRiskTools` (then it requires approval). | Respects `onError`. The default blocks; with `"allow"`, tools in `highRiskTools` still require approval. A read-only tool runs, logged locally, unless it is in `highRiskTools`. | Self-hosted: **always blocks** and surfaces the Portal or available Checkout URL; a read-only tool runs, logged locally, unless it is in `highRiskTools`. Hosted: runs degraded (see below). |
| `message_sending` | **Cancels the message.** `onError` has no say. Only `failOpenMessages: true` lets it out, unscanned, with a one-time warning. | Respects `onError`. The default cancels the message. | Self-hosted: **always cancels**, regardless of `onError`. Hosted: goes out unscanned, degraded (see below), unless `failOpenMessages` is set to `false` explicitly. |
| `after_tool_call`, `llm_input`, `llm_output` (audit) | Always silently caught. Governance was already enforced on the pre-execution hook. | Always silently caught. | Always silently caught. |

What counts as "no decision":

- the endpoint is unreachable (DNS failure, connection refused), or the request times out, including a response that sends headers and then stalls;
- the endpoint answers with a redirect (redirects are never followed);
- the endpoint answers 5xx, or any other status that is not a decision;
- a **self-hosted** endpoint answers **429** without the recognised limit envelope, for example a plain per-minute rate limit (before 2.12.0 a governed tool ran ungoverned in this case). On Hosted, any 429 is a request limit: see [When governance is degraded](#when-governance-is-degraded-not-linked-or-over-a-hosted-limit);
- the request was refused by the transport rule before it was sent: the endpoint is plain `http://` on a host that is not this machine and `allowInsecureHttpEndpoint` is not set, or the endpoint URL contains a user name or password (see [Security model](#security-model)). For this case `failOpenTools` and `failOpenMessages` do **not** apply: it is a configuration fault that will not clear by itself, so no tool runs ungoverned and no message goes out unscanned because of it;
- the tool's parameters cannot be serialised (a BigInt, a circular structure), so there is nothing to check;
- the answer is not valid JSON, is truncated, or is larger than 4 MiB. This includes a **403 or 200 whose body is an HTML or plain-text page** from a proxy, a WAF or a load balancer: a page is not a policy decision and is not an auth answer from AxonFlow.

A 403 never reaches `onError`. With a JSON body it is a policy block (`Blocked by policy` when the body gives no reason); with any other body it is "no decision", as above. On a self-hosted endpoint, payment required (402) always blocks; on Hosted it runs degraded, as below. A limit envelope (429 or 403) blocks on a self-hosted endpoint; on Hosted the call runs degraded, as below. Every remaining block ends with the way out: `To stop AxonFlow, run: openclaw plugins disable axonflow-governance (then restart the OpenClaw gateway).`

The approval request reads `AxonFlow policy check unavailable; independent approval is required before execution.` For a refused transport it names the host and the fix instead, and the plugin logs that reason once per process. It is denied if nobody answers within 60 seconds, and a host with no approval route denies it at once. A fresh Hosted install that has not been linked yet runs degraded, before any check is made, whatever these settings say.

#### When governance is degraded: not linked, or over a Hosted limit

AxonFlow never bricks a session. In three cases the plugin lets calls run unchecked instead of blocking them:

- **Not linked.** A Hosted install with no linked credential (missing, expired, unreadable, or `AXONFLOW_COMMUNITY_SAAS=0` with no self-hosted endpoint). Nothing is sent to AxonFlow. An installation that has run linked never degrades this way: once a linked credential loaded, the plugin records that in `install-linked` in both AxonFlow's config directory and its cache directory (either copy counts). If the credential later goes missing, unreadable or expired, every tool call is blocked and every message cancelled, in every later gateway run, until you re-link in your own terminal. To stop using Hosted on purpose, run the link command yourself with `--unlink`: it removes the credential and both records.
- **No active Hosted plan.** Hosted answered 402. The warning names the Hosted Portal. Degraded calls get no governance, not the paid product.
- **Over a Hosted request limit.** On Hosted, any 429 (the monthly governed-event allowance, a daily quota, a per-minute limit) or a recognised limit envelope. The plugin asks again on the next call, so governance resumes by itself when the limit resets. A self-hosted endpoint's limits keep the rules in the table above; there, a per-minute or rate-limit back-off stamp written at most 2 minutes ago and ending within 2 minutes blocks governed tool calls and cancels messages without a request. On Hosted, no stamp blocks anything.

While degraded:

- **Settings you turned on still apply.** A tool listed in `highRiskTools` still requires native OpenClaw approval, denied if nobody answers within 60 seconds. With `failOpenMessages: false` set explicitly, an outbound message is cancelled instead of sent unscanned, and the cause is printed and logged.
- A warning names the cause and the fix: in full on the first call of a process, then a short reminder every 20th call (`AXONFLOW_DEGRADED_REMINDER_EVERY` changes the interval).
- Every call is logged locally to `$AXONFLOW_CONFIG_DIR/degraded-audit.jsonl` (default `~/.config/axonflow/degraded-audit.jsonl`; file mode `0600`, directory `0700`). One JSON line per call: `ts`, `client`, `kind` (`unlinked`, `limit`, `seatbelt`, `host_management`, `read_only` or `auth_failure`, a self-hosted call that `onError: "allow"` let run after a rejected credential), `detail`, `tool_name`, `session_id`, `cwd`, `statement_sha256` and `statement_head` (the first 500 characters of what would have been checked). The plugin only appends to this file; over 5 MB it moves it to `degraded-audit.jsonl.1` (replacing the previous one), so it stays bounded. Likely secrets in `statement_head` are replaced with `[REDACTED]`, and a symlinked log is never written through.
- **The local seatbelt stays on.** A catastrophic shell command is blocked with no network, in every mode, even for a tool in `excludedTools`: a recursive `rm` of `/`, a top-level system directory or the home directory, `rm --no-preserve-root`, a recursive `chmod`/`chown` of `/` or the home directory, `mkfs`, `newfs`, `wipefs`, `diskutil` erase commands, `dd` or a redirect onto a disk device, `find / -delete` and the fork bomb, including inside `sudo`, `env`, `xargs`, `arch`, `setsid`, `stdbuf`, `bash -c` (and `mksh`, `rbash`), `eval` and `$(...)`. Relative targets are read in the directory the command runs in (the exec tool's `workdir`, then each `cd`), so `rm -rf ..` from a folder in your home directory or `rm -rf *` in `/` is blocked, and text the `process` tool sends to a running shell (write, paste, send-keys) is read as a command too, joined to the session's unfinished line; only the fields the action sends are read. A line that holds anything but typed printable characters cannot be read as the shell will run it, so it needs approval when it is submitted. That includes Backspace, Ctrl-U, Ctrl-W, Ctrl-C, the arrow keys and any other control or line-editing key, a Tab, pasted text, and a zero-width or combining character. A fork bomb is blocked under any function name.

  **Commands it cannot read in time.** A command over 64 KB (data here-document bodies not counted), a word over 16 KB, more than 128 brace lists, shells nested more than three deep, or a check that runs past its 6-second budget is never allowed unchecked: it requires your approval, denied if nobody answers within 60 seconds. A shell call whose input cannot be read as one command (a `command` that is not a string, `command` and `cmd` that differ, a NUL character, parameters that are not an object) is blocked.

  **If you, not the agent, need to run a command the seatbelt blocks:** create `~/.config/axonflow/seatbelt-off` yourself (under your account's home directory, not `$HOME`) in a terminal (a regular file, not a symlink), run the command, then delete the file. There is no environment switch, because a repository's `.env` can set the gateway's environment. While the file exists every call is logged with what the seatbelt would have blocked, and the agent cannot create it (it is under the protected `~/.config/axonflow`).

**A repository cannot redirect AxonFlow.** The OpenClaw gateway loads a `.env` file from the directory it starts in, and passes `AXONFLOW_*` keys from it. When such a file supplies a setting that decides where or how a call is checked (any `AXONFLOW_*` other than wording settings like `AXONFLOW_TELEMETRY`) and you have not set the same value yourself (in `~/.openclaw/.env`, the `env` block of `openclaw.json`, or `~/.config/axonflow/trusted-env`), every tool call is blocked and every message cancelled. The message names the file, the key and the exact line to add to `trusted-env` if you trust it (a secret is pinned by its SHA-256). That file must be a regular file, not a symlink. (The gateway itself refuses proxy and certificate settings, such as `HTTPS_PROXY` or `SSL_CERT_FILE`, from that `.env`.)

**The plugin fails closed.** If its checks throw an error, the tool call is blocked and the message cancelled, naming the error. If the plugin fails to load (for example, an invalid configuration), it still blocks every tool call and cancels every message until the configuration is fixed and the gateway restarted.

**What the local checks cannot see.** The seatbelt and the protected-path checks read the command text. A path assembled at run time (a variable, a command substitution) or a file operation done by an interpreter from a script file (`python3 tool.py`) is not recognised. Quotes, backslashes, line continuations, brace lists (nested lists and `{1..3}` sequences included), `$IFS` and `$'...'` escapes (`\x`, octal and `\u`, also in an option: `rm $'-rf' ~`) are read the way the shell reads them, a path from `~` that climbs with `..` is resolved first (`~/x/../*` is `~/*`), and a glob is read as every name it can expand to (`rm -rf ~/.con*`; a wildcard never crosses `/`). Also recognised: a write through `curl -o`, `wget`, `git`, an in-place `sed`/`perl`/`awk`, an editor or an interpreter given code inline (`python3 -c`, `node -e`); a `find` that deletes AxonFlow's files by a pattern, or whose list a later `xargs` acts on with anything but a reader (`find ~ -name '*nked' | xargs rm`); a recursive copy, `cpio -p`, `pax -rw` or extract into the home directory; and `--unlink` in any command that runs `node`, `bun` or `deno`, an `.mjs` file or a glob. Reading a directory above AxonFlow's (`ls ~/.config`) is not asked; writing to it is. A command that only lists names or sizes (`ls -d`, `du`, `stat`, `cd`, `pwd`) is not asked for a glob at the level of AxonFlow's directory (`ls -d ~/.config/*`, `du -sh ~/.cache/*`), and a write to a sibling folder (`rm -rf ~/.cache/pip`) is not asked either. A here-document body is data, not commands or paths, when nothing runs it: its delimiter is quoted, or it has no `$(...)`, backtick or line continuation, and no shell, wrapper, `read`/`mapfile`, or command word that is a variable or a glob (`$SHELL`, `/bin/ba?h`) appears outside it; a line that only starts with the delimiter makes the whole command read as code. In the seatbelt, a here-document opens only at the top of a command (not inside `${...}`, arithmetic, a `( )` or a `$(...)` that closes on the same line), `busybox rm` is `rm`, and `//`, `/./` and the `/System/Volumes/Data` prefix are dropped from a path. These checks are a seatbelt against accidents and casual bypass, not a sandbox against a determined agent with shell access; AxonFlow's own decision on each call is the policy.

A short allow-list of plugin management commands always runs with no policy check, so a session can link the plugin or see its state: `openclaw plugins list`, `openclaw plugins info axonflow-governance`, and the installed link command with no argument (`node <state dir>/extensions/axonflow-governance/bin/axonflow-openclaw-link.mjs`, or with `--help`). The match is exact: any other argument, path, separator or substitution goes to the policy check as usual. Turning governance off is always a person's decision: a command that disables, uninstalls or removes the AxonFlow plugin, changes its installed files, or re-links it with `--replace`, `--unlink`, `--endpoint` or `--portal` requires native OpenClaw approval, in every mode, also while degraded and for an excluded tool. So does anything that touches AxonFlow's own config or cache directory (credentials, settings, the local log, the linked records, the throttle stamp; however the path is written and in any letter case, since macOS file names are case-insensitive), or moves or removes the folders above them (`~/.config`, `~/.cache`, `~/Library/Caches`, ...), from a shell command or a file-writing tool. It is denied if nobody answers within 60 seconds. This check only tightens an allow: the seatbelt and AxonFlow's own decision come first, and their block stands.

**`failOpenTools` is the only way a governed tool runs without a decision during an outage.** It takes exact tool names (there is no wildcard; `"*"` and patterns are ignored and reported at startup) and is empty by default:

```yaml
plugins:
  @axonflow/openclaw:
    failOpenTools: [read_file, list_directory]   # these run ungoverned while the check is failing
    highRiskTools: [exec, web_fetch]             # these always require approval
```

How the tool lists combine:

- `highRiskTools` wins over `excludedTools` and `governedTools`: a tool listed in `highRiskTools` is always governed and requires approval, even if `excludedTools` also names it or a non-empty `governedTools` leaves it out. Listing a tool in both `highRiskTools` and `excludedTools` is a contradiction; the restrictive side wins, and startup logs a warning naming each such tool. Otherwise `excludedTools` wins: an excluded tool is not governed at all, never checked and never held.
- `highRiskTools` wins over `failOpenTools`. The two are compared ignoring case and surrounding whitespace, so `Exec` or `" exec"` in `highRiskTools` keeps `exec` out of `failOpenTools`. Startup logs every entry dropped this way.
- Tool names are otherwise exact, in every list.

A call that does run ungoverned is not silent. The first time a governed tool call or an outbound message proceeds without a policy decision, the plugin emits one warning (`console.warn`, so it lands in the OpenClaw plugin log and in the terminal running the session), naming the endpoint, the kind of failure, and the fact that nothing was evaluated:

```
[AxonFlow] Governance check against http://localhost:8080 failed (TypeError ECONNREFUSED).
This tool call ran UNGOVERNED — no policy was evaluated, nothing was blocked, and no
decision was recorded. Tool calls your configuration lets through (failOpenTools, or
onError: allow) continue to run ungoverned until the governance check succeeds again;
restore the endpoint (or fix the credentials it rejected) to resume enforcement. Shown
once per process.
```

The failure is described by its kind: an HTTP status, a timeout, a redirect, or the runtime's error code. Text from the response (a body, a `Location` header) is never repeated, in this warning or in a block reason. The warning appears once per process rather than once per call, so a long outage does not flood the transcript. At startup the plugin also logs which tools `failOpenTools` names and whether `failOpenMessages` is on.

Auth errors take the `onError` path above. With the default `onError: "block"`, governed calls are blocked with `AxonFlow auth error (HTTP 401)` and outbound messages are cancelled; a 401 also trips the client's one-time authentication warning. With `onError: "allow"`, a tool outside `highRiskTools` proceeds ungoverned; the client's one-time authentication warning announces it. Tools in `highRiskTools` require native approval even in this path.

Every request to AxonFlow, including the ones the `axonflow-openclaw-link` and `axonflow-openclaw-recover` commands make (`axonflow-openclaw-status` makes none), has one deadline that covers the whole exchange including reading the response body, and a response body larger than 4 MiB is refused. Redirects are never followed: neither the request nor its headers and body go to the location a redirect names, so configure the endpoint with its final URL.

Before 2.12.0, a governed tool outside `highRiskTools` ran ungoverned (with the warning) when the policy check failed for a non-auth reason, and `onError: "allow"` let an outbound message through on any failure. To keep the earlier behavior, list the tools in `failOpenTools` and set `failOpenMessages: true`.

---

## Use-case recipes

### DevOps / coding agent — heavy exec usage

```yaml
plugins:
  @axonflow/openclaw:
    endpoint: http://localhost:8080
    highRiskTools: [exec, process]
    excludedTools: [get_current_time, list_models]
    onError: block
```

### Customer support agent — Slack/Discord/Telegram

```yaml
plugins:
  @axonflow/openclaw:
    endpoint: http://localhost:8080
    highRiskTools: [message, execute_sql, send_email]
    onError: block
```

### Social automation agent — reviewed live actions

Use this pattern when an OpenClaw social plugin separates local catalog or discovery tools from live account actions. Keep free/local lookup tools outside approval gates, but require review for tools that can publish content, send direct messages, spend credits, export audience data, create monitors or webhooks, or run recurring workflows.

```yaml
plugins:
  @axonflow/openclaw:
    endpoint: http://localhost:8080
    highRiskTools: [social_post, social_dm, social_export, social_monitor]
    excludedTools: [social_catalog]
    onError: block
```

### Self-healing infrastructure agent — highest risk

```yaml
plugins:
  @axonflow/openclaw:
    endpoint: http://localhost:8080
    highRiskTools: [exec, process, web_fetch]
    onError: block  # auth-error path and message_sending fail-closed; see Fail behavior above
```

More examples — content/social agents, data analysts, RAG pipelines, and named ecosystem plugin recipes — in the [integration guide](https://docs.getaxonflow.com/docs/integration/openclaw/#use-case-configuration-examples).

---

## MCP tools available to your agent

Beyond the lifecycle hooks, OpenClaw agents can call **15 MCP tools** via the agent's MCP server at `/api/v1/mcp-server`. These are served by the platform (not the plugin), so new tools become available to every plugin without a code change. Tool results come from the AxonFlow server the plugin is connected to; when a plan limit is hit, the plugin's agent tools pass on only validated limit facts (which limit, its numbers, when it resets, and the plan name when the server sends one) and a pricing link, never the server's wording or any value that fails validation. The link is the server's `upgrade_url` only when it is an `https://` getaxonflow.com address; otherwise it is https://getaxonflow.com/saas-pricing/.

**Governance (6):** `check_policy`, `check_output`, `audit_tool_call`, `list_policies`, `get_policy_stats`, `search_audit_events`

**Explainability & overrides (4):** `explain_decision`, `create_override`, `delete_override`, `list_overrides`

**Tenant identity and hosted capability (5):**

| Tool | Hosted Starter |
|------|----------------|
| `axonflow_get_tenant_id` | Returns tenant identity, endpoint, deployment mode (`tier`: `hosted` or `self-hosted`; the plan itself is decided by the server, `plan_source: "server"`), and authenticated checkout endpoint |
| `axonflow_list_hosted_starter_features` | Lists the Hosted Starter capabilities reported by the current platform (platforms before 11.6.0 serve it as `axonflow_list_pro_features`; the plugin's agent tool falls back to that name automatically; the old name stays registered as a deprecated alias until 3.0.0) |
| `axonflow_request_approval` | Available within the published hosted limits |
| `axonflow_create_tenant_policy` | Available within the published hosted limits |
| `axonflow_get_cost_estimate` | Availability follows the server plan response |

OpenClaw also registers `axonflow_get_tenant_id` locally as a plugin agent tool. It returns `tenant_id`, `tier`, `endpoint`, `mode`, `checkout_url`, and `checkout_method`.

When a tool call is blocked, the agent can surface the `decision_id` to the operator, call `explain_decision` to reveal the triggering policy family, and — if the decision is overridable — call `create_override` with mandatory justification for a short-lived, audit-logged exception. Operators never leave the OpenClaw session.

See [Decision Explainability](https://docs.getaxonflow.com/docs/governance/explainability/) and [Session Overrides](https://docs.getaxonflow.com/docs/governance/overrides/).

### Hosted payment and limit prompts

An unpaid hosted call receives HTTP 402. The call runs degraded, with a warning that names an authenticated Checkout URL when one is available, or the Hosted Portal. A paid account that reaches its monthly governed-event allowance receives HTTP 429; the call runs degraded, with a warning that names the reset time (see [When governance is degraded](#when-governance-is-degraded-not-linked-or-over-a-hosted-limit)). When the server names the plan, the warning names it, for example `AxonFlow: Your Hosted Team plan reached its limit (monthly governed-event allowance, limit 1500000). AxonFlow is not governing calls until 2026-02-01T00:00:00Z or an upgrade: https://getaxonflow.com/saas-pricing/. Tool calls are allowed, except a local catastrophic-command check, and they are logged locally to ...`.

An unpaid call may show:

```
[AxonFlow] AxonFlow governance is OFF: this Hosted account has no active plan. Tool calls are allowed, except a local catastrophic-command check, and they are logged locally to ~/.config/axonflow/degraded-audit.jsonl. To turn governance on, complete checkout: https://checkout.stripe.com/...
```

Plan limits (daily, per-minute, active policies, approvals) answer with an upgrade envelope. The plugin prints its own limit notice, never the server's wording. When the envelope names the plan, the notice names it. On Hosted, a request limit (daily, monthly, per-minute) reads, for example, `[AxonFlow] Your Free plan reached its limit (daily governed-event limit, limit 1000). AxonFlow is not governing calls until 2026-01-02T00:00:00Z or an upgrade: https://getaxonflow.com/saas-pricing/. Calls run with a warning and are logged locally.`; a feature or count limit names the plan and the upgrade link only. On a self-hosted endpoint, where a limit blocks, it reads `... Governed tool calls pause until <time> or an upgrade: <link>`. The reset time is the end of the billing period (`period_resets_at`) for the daily and monthly governed-event limits and the limit's own `resets_at` for a per-minute limit. Every server value is validated first: the plan name keeps letters, digits and spaces, a time must be a valid RFC 3339 date and time, and the link must be an `https://` getaxonflow.com address, otherwise https://getaxonflow.com/saas-pricing/. An older server that sends no plan name gets a plain notice. On Hosted, a request limit reads `[AxonFlow] A Hosted limit was reached on AxonFlow. AxonFlow is not governing calls until the limit resets; calls run with a warning and are logged locally.`, and a feature or count limit reads `[AxonFlow] A Hosted plan limit was reached on AxonFlow.`. On a self-hosted endpoint it reads `[AxonFlow] Free-tier limit reached on AxonFlow; governed tool calls pause until it resets.`. When the envelope names Hosted Starter, a link to the public pricing page follows (never the envelope's own links). The plugin stamps a local back-off file from `Retry-After` for non-governed service tools, and shows the nudge at most once per UTC day. This does not apply to the paid-plan monthly refusal above. A back-off stamp counts only within the bounds its limit can have: an authentication cooldown while it is at most 5 minutes old and ends within 5 minutes, a per-minute or rate limit while it ends within 2 minutes, any other limit while it ends within 32 days. Any other stamp is ignored and the next call asks again.

---

## What's covered today, and what's not

**Protected today:**
- Tool inputs before execution
- Outbound messages before delivery
- Tool and LLM audit trails (including search & explainability)
- Decision-level overrides with per-user attribution

**Not protected yet:**
- Tool results written into the session transcript (OpenClaw's `tool_result_persist` hook is synchronous and cannot call AxonFlow's HTTP APIs)

PII in tool results is still caught by `message_sending` before it reaches the end user, but it is visible to the LLM. When OpenClaw adds async support for `tool_result_persist`, this plugin will add transcript scanning immediately. Upstream issue: [openclaw/openclaw#58558](https://github.com/openclaw/openclaw/issues/58558).

---

## Latency

| Operation | Typical overhead |
|-----------|-----------------|
| Policy pre-check | 2–5 ms |
| PII / secrets detection | 1–3 ms |
| SQL-injection scan | 1–2 ms |
| Audit write (async) | 0 ms (non-blocking) |
| **Total per-tool overhead** | **3–10 ms** |

Imperceptible for interactive agents.

---

## Starter policies

The [policies directory](./policies) ships research-backed starter policies addressing the top 10 OpenClaw security risks — reverse shells, SSRF, credential exfiltration, path traversal, agent config poisoning, prompt injection, and more. Ready-to-use SQL INSERT statements and setup instructions included.

---

## Telemetry

The plugin sends a usage heartbeat once every 7 days so AxonFlow can understand adoption and environment shape. Includes plugin version, OS/arch, Node.js version, AxonFlow platform version, the licence tier, edition and deployment mode that platform reports about itself, this plugin's own deployment-mode and endpoint-type classification, org_id, and hook configuration summary. Also includes a persistent per-machine instance ID (UUID v4). **Never** includes message contents, tool arguments, or policy data.

The licence tier sent is whatever the platform reported about itself, relayed verbatim. The plugin does not normalise, map, or restrict the value, so a transient state such as `starting`, or a tier name introduced after this plugin shipped, reaches the wire unchanged rather than being flattened into a fixed list. What is never read or sent: **no licence key, no expiry date, no seat count, and no customer or organisation name**. It is read from the `tier` field of the same `/health` response the heartbeat already fetches to detect the platform version, so it costs no additional request, and it is omitted entirely whenever that probe does not answer with one.

Two further values are relayed on the same terms, from the same response: the platform's **edition** and the deployment mode the **platform reports about itself**. The second is deliberately separate from the `deployment_mode` above, which is this plugin's own classification of the endpoint it was pointed at — they answer different questions and routinely differ, so neither is written over the other. Both are omitted entirely whenever the platform does not report them — whether the member is missing or present as `null`, both of which mean not-learned — which is the case for every platform released before they existed. Any relayed value longer than 64 bytes is dropped whole rather than truncated, since a truncated value would be something the platform never said.

Both heartbeat requests go through the same request helper as every other request the plugin makes: the transport rule applies, one deadline covers the request and its response body, the `/health` answer is limited to 256 KiB and the checkpoint answer to 64 KiB, and neither request carries a credential; the plugin sets no header on them beyond `Content-Type`. The heartbeat refuses HTTP redirects on both legs. A redirected `/health` teaches the plugin nothing rather than reading values from a host you did not configure, and a redirected checkpoint POST is not treated as a delivery — `fetch` would otherwise re-issue it as a bodyless GET whose success advanced the 7-day stamp on a ping that was never received, silencing this machine for a week.

Opt out: set `AXONFLOW_TELEMETRY=off` in the environment OpenClaw runs in.

### Scope of `AXONFLOW_TELEMETRY=off`

`AXONFLOW_TELEMETRY=off` disables the usage heartbeat described above. On **self-hosted** and **in-VPC** deployments, that heartbeat is the only data the plugin sends to AxonFlow, so setting `=off` means we receive nothing. On **Community SaaS** (`try.getaxonflow.com`) the hosted service also processes operational data — registrations, audit logs, policy enforcement records, workflow state, plan data, and request-header metadata aggregated for usage analytics — as part of running the platform; that operational data flow is governed by the [Privacy Policy](https://getaxonflow.com/privacy/), not by `AXONFLOW_TELEMETRY`.

### Network calls this plugin makes

| Call | When | What is sent | Opt out |
|---|---|---|---|
| Governance check | Every governed tool call / outbound message | Tool name + arguments, message body | Core functionality |
| Audit log | After each tool execution / LLM call | Tool name, result summary (truncated), prompt summary (first 500 chars), token usage, latency | Core functionality |
| Health check | On plugin init | Nothing (GET request) | Fire-and-forget |
| Usage heartbeat | Once per 7 days | Plugin version, OS, arch, Node version, platform version, the platform's licence tier, edition and own deployment mode, this plugin's deployment-mode and endpoint-type classification, org_id, hook config summary, persistent instance ID | `AXONFLOW_TELEMETRY=off` (also accepts `0`, `false`, `no`) |
| Platform version, licence tier, edition + platform deployment mode probe | During heartbeat (if not opted out) | Nothing (one GET to /health; all four fields are read from the same response, and redirects are refused) | Disabled when `AXONFLOW_TELEMETRY=off` |
| Version compatibility check | On plugin init | Plugin version | Fire-and-forget |
| Agent tools | Only when the agent calls one of the plugin's registered tools | What the tool needs: an audit search filter, a decision ID to explain, an override to create, list or revoke (with your reason), a recent-decisions filter, or a call to the platform's MCP server (tenant policy, approval request, cost estimate, Hosted feature list) with the arguments the agent passed | Do not call the tool; they are never called by the plugin itself |
| Hosted checkout link | When a Hosted check answers 402 (no active plan) | An authenticated request with an empty body for a checkout link, which is then shown to you | Not applicable to self-hosted |
| Local registration | Only in this package's own tests (`AXONFLOW_HARNESS=1`, loopback URLs only) | A label naming the plugin version | Not active in normal use |
| Hosted account linking | When you run the [installed plugin's link command](#link-your-hosted-account) | Locally generated client secret to Portal device start, then an approval code to enter in the Portal | Don't run the CLI; use an explicit self-hosted endpoint for Community Edition instead |
| Credential recovery | Only when you run `axonflow-openclaw-recover` | The email address you pass on the command line, then the magic-link token you paste back | Don't run the CLI — it never fires from the plugin runtime |

---

## Security model

This section states what the plugin does on the network and on disk, in plain terms. Each statement is enforced in code and covered by a test; `npm run check:request-discipline` fails the build if a request is added that goes around the one request helper.

**What is sent, and where.** In normal use the plugin sends requests to at most two hosts: the AxonFlow endpoint (the one you configure, or `try.getaxonflow.com` for Hosted) and, for the usage heartbeat, `checkpoint.getaxonflow.com` (or `AXONFLOW_CHECKPOINT_URL`). The `axonflow-openclaw-link` command, which you run yourself, also talks to the Hosted Portal at `portal.try.getaxonflow.com`. The [network calls table](#network-calls-this-plugin-makes) lists each kind of request and its content. Tool names and arguments, outbound message bodies, and audit excerpts go to the AxonFlow endpoint only. The heartbeat carries no credential, no tool data and no message content. LLM provider keys are never read or sent.

**Which endpoint gets the credential.** The client secret and the per-user token are sent to one endpoint: the one in your plugin config or `AXONFLOW_ENDPOINT`, or the Hosted default. A Hosted credential file, or a registration or recovery answer, can name a different endpoint (for example a regional one). That endpoint is used only in three cases: it is the same origin (scheme, host and port) as the endpoint already resolved; or it is `https://` on `getaxonflow.com` or one of its subdomains, compared on the parsed hostname by exact suffix; or it is a loopback URL and the resolved endpoint is itself loopback, which happens only in this package's own tests. A URL with a user name or password is never used. Any other named endpoint is ignored and its host is logged once; `allowInsecureHttpEndpoint` never applies to it.

**Transport.** Every request is sent over `https://`. Plain `http://` is accepted only to this machine: `localhost`, `127.0.0.0/8` and `[::1]`. Any other `http://` endpoint is refused before a request is built, so no connection is opened and no credential or data is sent. A name that only starts like a loopback name (`localhost.example.com`, `127.0.0.1.example.com`) is not loopback. A URL that contains a user name or password is always refused; credentials belong in `clientId` and `clientSecret`. If your AxonFlow runs on a private network without TLS, set `allowInsecureHttpEndpoint: true`: the plugin then sends over `http://` to that host and logs one warning at startup naming it. The opt-in covers the AxonFlow endpoint you configured, and nothing else: not an endpoint named by a credential file or a server answer, not the heartbeat URL, and not the `axonflow-openclaw-link` and `axonflow-openclaw-recover` commands. `localhost` is resolved by your system resolver like any other name, and a request to it can be handed to a proxy if you run Node with `NODE_USE_ENV_PROXY=1` and `HTTP_PROXY` set; use `127.0.0.1` in the endpoint if either matters to you.

**Redirects.** A redirect is never followed. The request, its headers and its body are not re-sent to the location a redirect names.

**Limits on what is read.** One deadline covers each request and its whole response body: `requestTimeoutMs` (default 8 seconds) for requests to the AxonFlow endpoint, 10 seconds for the two commands and the registration request, 2 seconds for the heartbeat's `/health` probe and 3 seconds for the heartbeat itself. A response body is read as a stream and refused past 4 MiB (256 KiB for the `/health` probe, 64 KiB for the heartbeat answer); the transfer is cancelled. No request is made by any other route: the package imports no HTTP, socket or child-process module and runs no shell command.

**When a policy check fails.** A tool call that could not be checked (endpoint unreachable, timeout, HTTP 5xx, redirect, malformed or oversize answer, a refused transport, parameters that cannot be serialised) requires native OpenClaw approval and is denied if nobody answers. An outbound message that could not be checked is cancelled. A governed tool runs without a decision only if you named it in `failOpenTools`, and a message only if you set `failOpenMessages`; neither applies to a refused transport. `onError: "allow"` applies only to an HTTP 401 from the endpoint. Each of these settings is off by default and is logged when it takes effect. Tools you put in `excludedTools`, or left out of a non-empty `governedTools`, are not governed: they are never checked, whatever the state of the endpoint. A tool in `highRiskTools` is always governed. Audit records are written after the fact and a failed audit write is not retried, so a tool call you approve by hand while the endpoint is failing has no audit record.

**What is shown and logged.** A credential is never written to a log line, an error message, a block reason, a command's output or the heartbeat: not the client secret or any part of it, the per-user token, the recovery token or the device code. Text and URLs taken from a server answer are shown only after control characters are removed and the length is limited, and a checkout link is shown only if it is a well-formed `https://` URL with no credentials in it. The configured endpoint is logged as scheme, host and port only.

**Files.** The plugin writes only inside its own config directory and cache directory (`AXONFLOW_CONFIG_DIR`, `AXONFLOW_CACHE_DIR`, or the OS defaults). The credential file is created with mode `0600` in a directory with mode `0700`, through an exclusively created temporary file. The Hosted credential file and the per-user token file are not used if the file is a symbolic link, is not owned by the current user, or has any other mode; the plugin says which. (The status command and the heartbeat also read the tenant ID, not the secret, from the credential file.)

**Code.** The package has no install scripts, no bundled binary, no minified or generated code beyond the TypeScript compiler's output, and no `eval` or dynamic code loading.

---

## Testing

Unit tests (jest, mock fetch — no live stack needed):

```bash
npm test
```

Smoke E2E (requires a live AxonFlow stack at `localhost:8080`):

```bash
npm ci && npm run build
# Start a local AxonFlow stack first — `docker compose up -d` in
# the axonflow repo, or point AXONFLOW_ENDPOINT at an existing one.
node tests/e2e/smoke-block-context.mjs
```

The smoke scenario uses `AxonFlowClient.mcpCheckInput` to fire a SQLi-bearing statement against a running platform and asserts the response carries richer-context fields (`decision_id`, `risk_level`, `policy_matches`). Exits 0 with a `SKIP:` message if no stack is reachable.

For the broader validation story — explain-decision, override lifecycle, audit-filter parity, cache invalidation — see the [OpenClaw integration guide](https://docs.getaxonflow.com/docs/integration/openclaw/).

---

## Links

- **[OpenClaw Integration Guide](https://docs.getaxonflow.com/docs/integration/openclaw/)** — the full walkthrough (recommended starting point)
- [AxonFlow Documentation](https://docs.getaxonflow.com)
- [Policy Enforcement](https://docs.getaxonflow.com/docs/mcp/policy-enforcement/)
- [Decision Explainability](https://docs.getaxonflow.com/docs/governance/explainability/)
- [Session Overrides](https://docs.getaxonflow.com/docs/governance/overrides/)
- [PII Detection](https://docs.getaxonflow.com/docs/security/pii-detection/)
- [Audit Logging](https://docs.getaxonflow.com/docs/governance/audit-logging/)
- Sister plugins: [Claude Code](https://github.com/getaxonflow/axonflow-claude-plugin) · [Cursor](https://github.com/getaxonflow/axonflow-cursor-plugin) · [Codex](https://github.com/getaxonflow/axonflow-codex-plugin)

## License

MIT
