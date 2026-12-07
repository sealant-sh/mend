---
"@sealant/mend": minor
---

Mend says when a worktree's files change, and lists what changed. `GET /api/events` now carries a
`worktree-capture` pointer, naming the worktree and its project, each time a new capture becomes the
head of the worktree's capture chain. `GET /api/worktrees/<id>/changed-files?from=start` lists every
file that differs between what the worktree started from (a handoff's files included) and its latest
capture; `from=base` compares with its base commit instead. Each file has its path, whether it was
added, modified or deleted, its mode and size, its git blob id before and after, and a symbolic
link's target. A rename is a delete and an add. Submodules, and paths a raw read would refuse, are
listed as skipped. The answer names the capture it read, so a file fetched with
`GET /api/worktrees/<id>/raw?capture=<that capture>` has exactly the blob id listed. A listing stops
at 20,000 files and says it was cut. Both need only the read access the worktree's other reads need.
