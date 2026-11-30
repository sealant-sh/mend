---
"@sealant/mend": patch
---

The t3 gateway no longer erases queued messages when it cannot read its state file at start: it
refuses new messages and queue changes until a restart reads them, and leaves the kept queue as it
was. An open t3code connection now closes when its gateway bearer expires, not only when Mend
refuses its device. Background work in the server and the gateway that fails is now logged, and the
Slack event claim sweep, the gateway's refresh and event-stream loops and its periodic sweeps keep
running after one failed pass instead of stopping silently.
