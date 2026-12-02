---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.988 (with sealantd 0.21.0-next.233). After a Mend restart, a
session that was idle takes a new message as soon as the replay of its output ends, at the point
sealant now names on attach, instead of waiting for the output to go quiet. Stopping a session
reaches its program, and a session ended by a signal no longer reads as `exit 0`. Live streams that
go silent for 45 seconds reconnect instead of hanging, and a session left idle behind a proxy that
closes idle connections stays attached. A run's record reads to its end past 500 events, and
interactive runs settle on their own when their program exits. A large file piped into a command
over a workspace's SSH, such as `ssh host 'tar -xzf -' < archive.tgz`, now arrives whole instead of
losing chunks from the middle once it passes about 8 MB (sealant#753, SLNT-1476).
