---
"@sealant/mend": patch
---

A conversation keeps saving through a database restart or a dropped connection, and a bug that fails
one streamed item no longer holds every later item of its turn behind it: that item is dropped and
logged as an error. An agent output line over 64 MiB is dropped with a warning, and the lines after
it still read, so a runaway line can no longer fill the server's memory. When the agent's recorded
output has lost its start, rebuilding the conversation keeps the fuller text already saved. The
phone and the t3 gateway now re-read, once their event stream is open, whatever they read before
asking for it, and the web app does the same when its stream opens again in a tab, so a change made
in between still shows.
