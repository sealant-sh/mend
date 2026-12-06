---
"@sealant/mend": patch
---

The server no longer exits when stopping a session hits a bug, and reports bad configuration
plainly:

- Stopping a session from inside its workspace, when the stop hits a bug, now logs a warning.
  Before, the failure ended the Mend process.
- A malformed `MEND_BLOB_STORE`, a contradictory deployment setting or a CA file Mend cannot read
  now stops the server with that setting's own error, instead of an unexplained crash at start.
- The t3 gateway logs why it stopped following Mend's event stream, instead of going quiet.
- Connecting a Boat key removes the account it just made however the connect fails, not only when
  another connect won.
- Several best-effort steps (pointers after a member is removed, MCP app capture, auto-naming on a
  message, reading back an agent's memory, preview access checks) now recover only from the failures
  they expect. A bug in them fails the work, or is logged as an error with its whole cause.
