---
"@sealant/mend": patch
---

A first prompt through `mend acp` (bb, Paseo, pi, or any ACP client) now waits for a slow workspace
instead of failing. When the handed-off session's workspace took longer than 30 s to come up, as it
can on Boat, the prompt was refused with `This session has no live conversation; resume it first.`
and the agent never started. Now the prompt shows `Waiting for the session's workspace to come up`,
starts the agent once the workspace is up, and sends the prompt. Stopping it while it waits stops it
there.
