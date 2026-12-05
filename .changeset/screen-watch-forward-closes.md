---
"@sealant/mend": patch
---

Closing a session's screen viewer now closes the server's connection to that screen. Before, each
time someone watched a screen, the connection stayed open until the Mend server restarted.
