---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.1023. Creating and stopping a workspace, and reading or auditing
a run's commands, now share the server's one sealant connection, at the request's own priority,
instead of opening a new client for each call. A launch that never becomes ready still fails with
the same words, and one Mend started is still asked to stop.
