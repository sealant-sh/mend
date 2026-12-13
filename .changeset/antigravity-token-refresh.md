---
"@sealant/mend": patch
---

Recycle idle Antigravity processes before dispatching a turn once Sealant refreshes their OAuth
token, and mark turns that end on an expired-OAuth warning as failed so the next turn recovers.
