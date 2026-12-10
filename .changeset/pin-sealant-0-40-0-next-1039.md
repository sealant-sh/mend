---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.1039. A session on Docker now gets all its logins in one step,
and its launch reuses one connection to the workspace instead of opening a new one for each step.
Applying dotfiles and setting up the session's user read their result from their own step, so a busy
connection can no longer lose it and fail the launch.
