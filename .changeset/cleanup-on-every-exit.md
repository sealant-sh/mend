---
"@sealant/mend": patch
---

A session start that dies or is shut down after its agent's terminal opened, but before Mend
recorded it, now closes that terminal and stops a workspace nothing else names, rather than leaving
both running until the platform's time limit. Background work on the server that fails or dies now
writes a log line instead of stopping without a trace.
