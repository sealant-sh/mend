---
"@sealant/mend": patch
---

The Mend server no longer exits when it cannot record whether a Service is reachable (a database
outage while someone connects to a Service port, say). It logs a warning and keeps serving. A
`MEND_DISPATCH_INTERVAL` that is not a duration now fails at startup instead of falling back to the
default.
