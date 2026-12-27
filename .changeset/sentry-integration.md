---
"@sealant/mend": minor
---

Connect Sentry to your organization in Organization → Integrations: Sentry Cloud or your own server,
with a token Mend checks and then seals. Every new Claude, Codex, pi and Antigravity session gets a
`sentry` MCP server that reads issues and traces. An owner can also let agents resolve, assign and
comment, when the token has `event:write`. Each project chooses its Sentry projects and environment
in Project settings → General. Sessions under a Restricted policy can now reach the organization's
Linear, Jira and Sentry servers from the start.
