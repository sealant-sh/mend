---
"@sealant/mend": patch
---

A message sent through the t3 gateway just after its session's agent stopped for idleness no longer
waits an extra 2 seconds or more before the agent is launched again. When Mend refused the send
because the agent had stopped, the gateway could send again on a read of the session that began
before the stop and still showed the agent running. Mend refused it again, and the wait doubled each
time. The gateway now sends again only after a read of the session's project that began after Mend
refused.
