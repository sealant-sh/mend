---
"@sealant/mend": patch
---

Sessions come through a Mend restart, a sealant outage and a long command intact:

- After `mend server restart`, the turns a session had already finished keep their times and their
  checkpoints. Before, each restart moved every earlier turn's end to the restart and took a fresh
  checkpoint under it, so a turn's diff and the point to go back to were lost.
- When sealant is away for longer than a few seconds, or a long session's replay outruns what Mend
  can hold, Mend attaches to the agent's output again from where it stopped and the agent's turn
  goes on. Before, Mend cancelled the turn and left the agent running with nothing to send it
  messages.
- A command with very long output shows its start and its latest output, with a note that the middle
  was left out, and live updates keep working. Before, one command printing more than about 10 MB
  stopped every live update of the session for good.
- A session Mend was starting when it restarted ends with "process restarted before the harness
  started" instead of reading "starting" for good.
- A short database outage no longer ends a healthy session, a hand-over of a shared conversation, or
  the recovery of an agent after a restart. When Mend cannot stop an agent it failed to recover, it
  no longer starts a second one in the same worktree.
- Turns imported from a terminal session show their steps in the order they happened.
