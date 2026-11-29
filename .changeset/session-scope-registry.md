---
"@sealant/mend": patch
---

The server keeps each session's live state, locks and background work in one scope per session,
closed a few minutes after nothing holds it, and drops a worktree's or an executor's lock once
nothing waits for it. A long-running server no longer keeps something for every session it has ever
seen, and attaching the same run twice no longer starts a second supervisor.
