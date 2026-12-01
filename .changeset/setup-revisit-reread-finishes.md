---
"@sealant/mend": patch
---

Going back to First project from the Organization step in setup no longer shows "This page didn't
load" with `CancelledError`. When the web app's event stream opens again, or reconnects, a read
already under way finishes, instead of being cancelled and started again.
