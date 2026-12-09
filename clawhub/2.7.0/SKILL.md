---
name: governance-policies
description: AxonFlow plugin setup for OpenClaw — install, choose a Hosted plan and link it, or connect a self-hosted deployment.
homepage: https://github.com/getaxonflow/axonflow-openclaw-plugin/tree/main/policies
tags: agent-security, approvals, audit, compliance, explainability, governance, human-in-the-loop, llm-governance, mcp, openclaw, overrides, pii, policies, safety, security, sqli
---

# AxonFlow Governance for OpenClaw

Setup guide for the AxonFlow governance plugin.

## Install

```bash
openclaw plugins install @axonflow/openclaw@2.13.0
```

Requires OpenClaw 2026.6.6+ and `@axonflow/openclaw` 2.13.0+.

## What you can do with it

| Feature | Read more |
|---|---|
| 80+ built-in governance policies | [Policies](https://docs.getaxonflow.com/docs/policies/overview/) |
| Decision explainability | [Explainability](https://docs.getaxonflow.com/docs/governance/explainability/) |
| Human approval gates | [Human in the loop](https://docs.getaxonflow.com/docs/governance/human-in-the-loop/) |
| PII detection and redaction | [Compliance](https://docs.getaxonflow.com/docs/compliance/) |
| Decision history and audit trail | [Decisions](https://docs.getaxonflow.com/docs/governance/decisions/) |
| Hosted plans | [Plans and purchase](https://getaxonflow.com/saas-pricing/) |

## Choose a Hosted plan

Hosted has four plans, all billed monthly. The paid plans carry a 14-day refund.

| Plan | Price (USD per month) | Governed events | Requests/min | Seats | Audit retention |
|---|---|---|---|---|---|
| Free | $0 | 1,000 per UTC day | 25 | 1 | 3 days |
| Hosted Starter | $9.99 | 100,000 per month | 120 | 2 | 30 days |
| Hosted Team | $99.99 | 1,500,000 per month | 750 | 5 | 90 days |
| Hosted Scale | $499.99 | 10,000,000 per month | 5,000 | 25 | 365 days |

1. Visit [Hosted pricing](https://getaxonflow.com/saas-pricing/), verify your email, review the account-bound plan, and complete secure Checkout for a paid plan.
2. Run the link script from OpenClaw's installed extension directory:

```bash
node "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/extensions/axonflow-governance/bin/axonflow-openclaw-link.mjs"
```

3. Enter the displayed 10-character code in the Portal, restart OpenClaw, and make a governed call.

The client creates its credential locally; the browser never displays it.

Until the plugin is linked, governance is off: nothing is sent to AxonFlow, and tool calls and outbound messages run unchecked, with a warning that names the link command. Each call is logged locally. With no active Hosted plan, or over a Hosted request limit, each request is still sent to AxonFlow and refused; each governed tool call then needs your approval in OpenClaw (denied if nobody answers within 60 seconds), the prompt names the fix (the Hosted Portal, or when the limit resets), outbound messages go out with that warning, and each call is logged locally. Governance resumes by itself once the plan is active or the limit resets. An installation that has run linked never degrades this way: if its credential later goes missing or expires, governed calls are blocked and messages cancelled until you link again. A local check blocks catastrophic shell commands in every mode.

## Connect a self-hosted deployment

Configure `pluginConfig` with your AxonFlow `endpoint`, `clientId`, and `clientSecret`. Store credentials in a secret manager and do not commit them to source control. See the [OpenClaw configuration reference](https://docs.getaxonflow.com/docs/integration/openclaw/).

Setup guides:
- [Self-Hosted Deployment](https://docs.getaxonflow.com/docs/deployment/self-hosted/) (recommended for production)
- [Getting Started](https://docs.getaxonflow.com/docs/getting-started/)
- [Enterprise](https://docs.getaxonflow.com/docs/deployment/community-to-enterprise-migration/)

## Starter policies

Ready-to-use templates: [policies/](https://github.com/getaxonflow/axonflow-openclaw-plugin/tree/main/policies)

## Reference

- [AxonFlow docs](https://docs.getaxonflow.com/)
- [Plugin reference](https://docs.getaxonflow.com/docs/integration/openclaw/)
- [Plugin GitHub](https://github.com/getaxonflow/axonflow-openclaw-plugin)
- [Platform GitHub](https://github.com/getaxonflow/axonflow)

## License

Plugin: MIT. Platform: BSL 1.1. See [licensing](https://docs.getaxonflow.com/docs/deployment/licensing/).
