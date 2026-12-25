---
"@sealant/mend": minor
---

Add organization-level Jira Cloud integration (mirroring Linear): connect a Jira site, email, and
sealed API token in Organization → Integrations to automatically deliver the `jira` MCP server
(`https://mcp.atlassian.com/v2/mcp`, with `mcp.atlassian.com` egress allowlisted) into Claude,
Codex, and pi sessions, map each project to a Jira project/space and optional Epic in Project
settings → General, browse and attach live Jira issues or start changes from them on the Feature
Map, and deepen Feature Map discovery to interview Linear Initiatives/Projects/Cycles/Issues and
Jira Spaces/Epics/Components/Issues in Phase 0. Also fixes the Agent selector in Generate feature
map to use a full-width Sheet Select dropdown.
