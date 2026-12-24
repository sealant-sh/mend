# Server setup: a TLA+ model

A fresh custom-domain install of Mend runs a two-step bootstrap: it starts Mend on localhost,
creates the first operator account (closing open registration), and only then opens public ports 80
and 443 with Caddy. Alongside that bootstrap, DNS can change asynchronously, the process can crash
and be re-run at any step, Workspace SSH can be toggled on or off, and Caddy queries Mend's internal
`/__mend/tls-ask` endpoint before issuing per-preview TLS certificates.

This directory holds a TLA+ model of that state machine, checked by `tlx` across every interleaving
within its bounds. The agent-facing instructions live in
[`.agents/skills/server-setup/SKILL.md`](../../../.agents/skills/server-setup/SKILL.md).

## The promises

| Invariant                  | In plain words                                                                                                      | The harm when it breaks                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `NoPublicOpenRegistration` | Ports 80 and 443 never open before the first admin account exists.                                                  | A stranger on the internet can register the admin account before the owner.  |
| `NoUnverifiedTlsClaim`     | Setup only prints "Mend is running at https://..." when Caddy is up, DNS points here, and live HTTPS health passed. | Setup claims the server is live while browsers get TLS or DNS errors.        |
| `CrashRecoveryIdempotency` | A crash and re-run at any phase never creates a duplicate bootstrap account or opens HTTPS without one.             | A half-finished setup leaves a broken install or fails to converge on retry. |
| `PreviewTlsGated`          | Caddy's on-demand TLS issues a certificate only for a kept preview approved by `/__mend/tls-ask`.                   | Arbitrary subdomains trigger Let's Encrypt certificate exhaustion.           |
| `ExplicitPortExposure`     | Workspace SSH port 2222 is published on `0.0.0.0` only when the user enabled and declared it.                       | An SSH port opens to the internet without the user choosing it.              |

## Bounds and mutants

- Full bounds: `Previews = {p1, p2}`, `MaxCrashes = 2`.
- Quick bounds (`--quick`): `Previews = {p1}`, `MaxCrashes = 1`.
- `code` checks all five invariants together and holds.
- Five mutants (`mutant-open-before-account`, `mutant-claim-live-unverified`,
  `mutant-duplicate-bootstrap-account`, `mutant-skip-tls-ask`, `mutant-expose-ssh-unasked`) each
  remove one guard from the code and are verified to violate their respective invariant.

## Assumptions

- DNS lookup and live HTTPS health check reflect the external network state at the instant they run.
- Caddy obeys the HTTP 200 vs. 403 answer from
  `on_demand_tls { ask http://mend:3130/__mend/tls-ask }`.
- `createFirstAccount` runs against `127.0.0.1` while Caddy is not yet started on ports 80 and 443.
