---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.982 (with sealantd 0.21.0-next.231). A run is dispatched in the
same write that creates it, and a run whose worker was lost is reaped instead of staying `running`.
A terminal attachment holds a bounded number of unread output records, names output the journal
already rotated away instead of skipping it silently, and stops at once when its access token is
revoked or expires; sealant also closes attach sockets, output streams and forwards on revocation.
An attachment whose socket breaks fails instead of hanging.
