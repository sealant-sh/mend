---
"@sealant/mend": patch
---

Stopping a running command or terminal agent (`mend stop`) now holds end ownership across the
process close and status write, so the PTY watcher and run supervisor wait for the stop instead of
recording the close's signal exit first as `exited · code -1` (`agent failed`).
