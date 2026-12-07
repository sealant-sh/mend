---
"@sealant/mend": patch
---

`mend acp` sends the exit code Codex recorded for a command with its tool call, as
`rawOutput.exitCode`, so a tool can say how the command ended: the pi extension shows
`Command exited with code 2` under a failed command, as pi's own shell does.
