---
"@sealant/mend": minor
---

Redesign `mend server setup` into a 6-step guided installer with pre-checked extras (T3 Code,
Workspace SSH, and Live previews), outbound public IP detection, a live DNS check loop, masked admin
password creation with Better Auth `Origin` header support, automatic Caddy on-demand HTTPS for live
previews gated by `/__mend/tls-ask`, and a TLA+ formal model in `docs/formal/server-setup/`.
