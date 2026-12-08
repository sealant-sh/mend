---
"@sealant/mend": minor
---

Terminals, TCP Services and Remote-SSH into a session on your own paired computer now connect
directly on that computer, and fall back to the Mend server when they can't. Existing SSH users
should re-run `mend ssh setup` to enable the local fast path.
