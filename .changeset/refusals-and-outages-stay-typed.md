---
"@sealant/mend": patch
---

The server now keeps an expected refusal or a brief storage outage apart from a bug:

- A session started in a project or worktree that is being removed is refused with "being removed",
  including from Slack, before anything is made.
- Storage that is briefly unreachable while Mend fences an evidence read, revokes a pasted image's
  token, steers a running turn or tells feeds about a committed change is handled as before: logged,
  then tried again or passed over. A bug in those places now fails the work and is logged as an
  error instead.
- A preview whose viewer's access check fails unexpectedly closes its forward pool instead of
  keeping it open.
- A preview start that fails after its caller stopped waiting, and the automatic landing's event
  stream, log their failure instead of ending silently.
