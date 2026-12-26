---
"@sealant/mend": minor
---

Read the server's logs without SSH. Operators get Settings → Server → Logs: what the Mend
container's processes print, live, with secrets removed, a process, level and search filter, Pause,
Copy and Download, and the workspaces starting now. `mend server logs` gains `--follow` (`-f`) and
`--service <all|worker|api|sealant-api|web|ssh|t3|supervisor>` to read one of those processes.
