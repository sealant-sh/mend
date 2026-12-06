---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.1021. A workspace's network subnet is freed however its start
fails, and a job queue that fails while starting stops cleanly. Putting a person's logins into a
workspace and applying their dotfiles now share the server's one sealant connection, at the
request's own priority, instead of opening a new client for each call.
