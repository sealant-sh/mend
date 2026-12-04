---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.1001 (with sealantd 0.21.0-next.239). A command run over a
workspace's SSH (`ssh host cmd`) keeps all of its output when the client stops reading for a while,
during the command or after it exits: the end of stdout and stderr is no longer cut off, stderr is
never sent twice or stranded behind stdout, and a stream that really was cut short says so and exits
1 instead of reporting success. A client that went to sleep or dropped off the network no longer
leaves its shell running until the server restarts, and a terminal resized while it opens keeps the
new size. A session attached through sealant hears from the server as soon as it connects.
