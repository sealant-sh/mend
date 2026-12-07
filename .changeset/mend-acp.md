---
"@sealant/mend": minor
---

`mend acp` lets bb, Paseo and Zed drive a Mend session: add it to the tool as a custom ACP agent. A
thread's first prompt copies the tool's folder into a new session, as `mend handoff` does, and
starts the agent there; replies, reasoning, commands and edits stream back into the thread,
approvals show as the tool's own prompts, and Stop interrupts the turn. The agent and its commands
run in the Mend workspace, and the session keeps running when the tool closes. `mend acp sessions`
lists the ACP sessions this machine opened.
