---
"@sealant/mend": patch
---

When the web app reports to Sentry, a session page's load holds only what the page read to show
itself. What an update from the server makes the page read again, and a read the page repeats while
it loads, is now a short trace of its own. A page that kept receiving updates used to hold one load
open for seconds and send thousands of spans in it. Mend's own spans in the browser are now named by
what they do, in a few plain words: `start session`, `send message`, `show first agent output`, and
`load session messages` for a call to the server.
