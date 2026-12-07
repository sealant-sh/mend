---
"@sealant/mend": minor
---

Add server-side paired compute node management, compute placement preferences, and transport proxies
(pinning Sealant `0.40.0-next.1028`). Sessions can now target a paired personal compute node with
strict single-owner isolation and optional fallback to server, `dir://` blob stores expose signed
`/blob/:token` URLs for remote workspaces, and `mend server status` reports configured remote
endpoints even when Boat is not enabled.
