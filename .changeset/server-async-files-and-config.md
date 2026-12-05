---
"@sealant/mend": patch
---

The Mend server no longer holds up every session while it reads or writes a file: its store,
sessions and API do their disk work without blocking. It reads its own settings once, at start, and
its idle timeouts run on its own clock. Nothing changes in what the server does.
