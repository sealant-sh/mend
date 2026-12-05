---
"@sealant/mend": patch
---

A Mend server says more when something goes wrong, and cleans up after itself. A folder whose create
fails or is cut short no longer leaves its directory behind. A worktree or handoff that loses a race
for its name now gets a clear answer instead of an internal error. Failures Mend works around (a
status probe, a lease renewal, a terminal's activity stamp) are written to the server log instead of
dropped, and every internal error carries a stack trace.
