---
"@sealant/mend": patch
---

A message sent to a stopped conversation no longer waits for its workspace to start.

- **The send answers at once.** Mend keeps the message for the agent the resume brings up, so a
  workspace that takes minutes to build or start no longer ends in a transport error after five
  minutes. While it starts, the session reads Starting and the message reads
  `Waits for Codex to start.` A message sent again meanwhile waits the same way.
- **A resume that fails says why.** The session reads failed with the launch's reason, and each
  waiting message reads `Not sent. The session didn't start.`, so it can be sent again. A message
  that was waiting when the session was stopped reads that the session was stopped.
- **A long reason keeps its lines.** The web's "The session couldn't start." banner keeps a reason's
  line breaks and scrolls past a few lines.
