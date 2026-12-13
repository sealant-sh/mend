---
"@sealant/mend": patch
---

`mend doctor` no longer hangs when `gh` waits on a prompt, such as a locked desktop keyring's
unlock. It waits 3 seconds for `gh`, marks the `gh cli` line as not answering and finishes the other
checks.
