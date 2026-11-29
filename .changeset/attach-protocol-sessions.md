---
"@sealant/mend": patch
---

Mend now pins sealant 0.40.0-next.975. A conversation's agent now talks to Mend over one held socket
to its session, input and output both, instead of an HTTP request for every message Mend sends it
beside a stream of what it says. When that socket is cut, by a deploy or a dropped connection, it
reopens where it stopped, so nothing the agent said is lost or told twice. If it cannot be kept
open, the conversation ends with a message saying so and its running turn is cancelled, instead of
reading "running" until someone presses Stop. A turn sent to an agent whose session has already
ended fails at once, with the platform's reason. Mend's calls to sealant for every person now share
one connection, each call still made as the person it is for.
