---
name: server-setup
description:
  "Model-check, with TLA+, that mend server setup never opens public registration, never claims
  verified HTTPS without live health, recovers cleanly from crashes, gates on-demand preview TLS,
  and exposes SSH only when explicitly enabled. Use when changing server-setup bootstrap,
  createFirstAccount, Caddy on-demand preview TLS, or /__mend/tls-ask."
---

# Server setup model

`docs/formal/server-setup/` holds a TLA+ model of Mend's custom-domain setup bootstrap, crash
recovery, explicit SSH port exposure, and Caddy on-demand preview TLS gating.

## 1. Decide whether a change touches the model

Check the diff against the sync commit in `docs/formal/server-setup/COVERAGE` across:

- `apps/cli/src/server-setup-guide.ts` (extras selection, DNS check loop, fresh public bootstrap
  flags)
- `apps/cli/src/server-setup.ts` (two-step loopback -> account -> Caddy HTTPS bootstrap, live HTTPS
  verification)
- `apps/cli/src/server-account.ts` (`createFirstAccount` `users === "none"` guard and `Origin`
  header)
- `apps/cli/src/server-edge.ts` (`PREVIEW_ON_DEMAND_CADDYFILE`, `renderPreviewOverlay`)
- `apps/api/src/preview-gateway.ts` (internal `/__mend/tls-ask` handler)

## 2. Run the check

```sh
docs/formal/server-setup/check.sh --quick   # fast bounds (PRs)
docs/formal/server-setup/check.sh           # full bounds
```

Every row in `ROWS` must report `as expected` with its exact distinct-state count.

## 3. Update COVERAGE

After accounting for every covered hunk and running the full bounds cleanly, point `sync` in
`docs/formal/server-setup/COVERAGE` to the full commit SHA checked.
