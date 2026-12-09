---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.1037. A session on a Mac (host VM) or on Kubernetes now gets all
its logins in one step, and sealant reads that step's own result, so a busy connection can no longer
lose it and fail the launch. If a login file is refused, the error still names the file, now with
its reason. Updating the logins in a running session reads its result the same way.
