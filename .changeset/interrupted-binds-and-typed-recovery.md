---
"@sealant/mend": patch
---

The server now cleans up after an interrupted start and recovers only from failures it expects:

- A Service port whose start was stopped while its socket was still binding is closed, instead of
  staying bound until Mend restarts.
- A preview port's last use is counted only once storage has written it, so a connection that closes
  soon after an unwritten stamp still records the port as used.
- A mode switch, the delivery of a person's MCP servers, keeping their MCP sign-ins, a repository
  relink, a capture drain and a preview's idle stop still recover from the failures they expect. A
  bug in them now fails the work and is logged as an error, instead of being taken for one of those
  failures.
- A dotfiles snapshot or Mend key that the disk refuses (no space, no permission) fails with the
  store's own error instead of crashing the request.
