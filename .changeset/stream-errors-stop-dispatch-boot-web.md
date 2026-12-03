---
"@sealant/mend": patch
---

Stopping a queued message now always stops it. Stop cancels the message in the same step that reads
it, so dispatch can no longer take it in between. A Stop that lands just as dispatch takes the
message interrupts that turn once the agent starts it, instead of interrupting whatever the agent
was running then. A follow-up or opening prompt whose delivery Mend could not confirm is no longer
sent again when it is retried after a restart, as its "Mend will not resend" note already said; you
can still send the words again yourself.

A database blip no longer drops things that should survive it. A blip during a conversation stream's
keepalive check keeps the stream open, and the check runs again on the next tick. The t3 gateway
stops following a live session only when Mend answers 401, 403 or 404, and follows it again after
anything else. Recovery after a restart waits out a blip while it reads the conversation, so a
surviving agent is hosted again instead of being left running with nothing attached.

The web app's live updates come back as soon as the network does or the laptop wakes, rather than up
to a minute later. A reconnect also refreshes agent logins, GitHub, and message and settle settings.
