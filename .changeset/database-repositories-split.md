---
"@sealant/mend": patch
---

The Mend server reads and writes its database through many small repositories, one for each kind of
record (a session's lifecycle, its capture drains, a conversation's turns, a project's settings),
instead of a few very large ones. Nothing changes in what the server does.
