---
"@sealant/mend": patch
---

A message sent from T3 Code through Mend's gateway shows once. Mend stores the turn a moment before
it answers the send, and a read of the thread in that moment showed the same words twice: Mend's
turn and the message still being sent, one under the other. The gateway now shows that turn as the
message itself, also to a client that reconnects during the send.
