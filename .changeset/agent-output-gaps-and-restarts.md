---
"@sealant/mend": patch
---

A session survives gaps in its agent's recorded output, long restarts and huge tool results:

- When records of the agent's output are missing (its journal rotated them away), Mend no longer
  joins the half line before the gap to the half line after it and reads the result as something the
  agent said.
- After a restart whose replay lost the start of the output, a Claude or Antigravity session takes
  its next message instead of answering "already has a turn in progress" for good. When a turn was
  still running and the lost output could have held its words, Mend starts the agent again on the
  same conversation rather than guess whose words they were.
- A restart of a long session comes back in seconds: replayed items are no longer written to the
  database once per output record.
- A tool result too large for one live event no longer breaks the conversation's live stream; the
  page reads the stored item instead.
- An Antigravity session goes back to its own model and effort on a turn with no choice after a
  restart, a Claude model or effort change fails at once when the agent has already exited, and the
  t3 gateway catches up on what it missed when it follows a conversation again after a stop.
