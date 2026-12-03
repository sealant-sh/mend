---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.991 (with sealantd 0.21.0-next.234, sealantd#271, and sealant#754
to #756). Over a workspace's SSH, a command's stderr now stays out of its stdout, so
`ssh host cmd > out.json` holds only the JSON, and input piped to a command that does not read it
for a while, such as `ssh host 'sleep 15; cat' < file`, arrives whole instead of the command being
killed after 10 seconds. A slow SSH client no longer exhausts the gateway, and a refreshed agent
login keeps its expiry. A session's agent that runs for longer than 30 minutes is followed without
Mend restarting its supervision every half hour, and a run sealant no longer knows now settles its
session instead of being retried for good.
