---
"@sealant/mend": patch
---

A message sent to a conversation that was idle when the Mend server restarted or upgraded now
starts its turn. Since 0.37.0-next.1833 it stayed queued, with "working" showing, until someone
stopped the session and started it again. After a restart Mend now waits only until it has read back
what the agent said before the restart, then sends what is queued.
