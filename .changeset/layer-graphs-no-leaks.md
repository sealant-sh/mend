---
"@sealant/mend": patch
---

A Mend server's parts now reach its database and each other only where they say so, and each is
built once. Nothing changes in what the server does. Its timing defaults can be set from the
environment: `MEND_ENGINE_LEASE_HEARTBEAT`, `MEND_MCP_SESSION_IDLE`, `MEND_RESOURCE_PREPARE_BOUND`,
and the preview and screen access rechecks (`MEND_PREVIEW_RECHECK_*`,
`MEND_PREVIEW_ADMISSION_DEADLINE`, `MEND_PREVIEW_GRANT_CLEANUP_EVERY`, `MEND_SCREEN_RECHECK_*`).
Leave them unset unless a guide says otherwise.
