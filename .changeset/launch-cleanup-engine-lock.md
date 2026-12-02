---
"@sealant/mend": patch
---

Sessions and workspaces are no longer left behind when a launch, a stop or a restart goes wrong:

- A launch that fails after its workspace was created now stops that workspace and shows the session
  as failed with the reason. Before, it could leave the session reading Starting and the workspace
  running until it timed out.
- A stop the platform could not carry out no longer shows the agent as stopped. The session line
  says it could not be stopped, and Mend keeps managing the agent until it really ends.
- After a restart, an agent whose workspace did not answer at once is reconnected when the workspace
  answers. Before, Mend gave it up.
- A late status update can no longer move a stopped or failed session back to a live state.
- A session started when the account already had its maximum number of launches under way now shows
  as failed with the budget's reason instead of reading Starting forever. Sessions queued while a
  project clones wait for a free launch slot and then start.
- Only one Mend server can run sessions against a database at a time. A second server pointed at the
  same database refuses to start and says why, and a server that loses the database's engine lock to
  another one shuts down. Each server now uses one more database connection, to hold that lock.
