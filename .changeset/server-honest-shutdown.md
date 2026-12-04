---
"@sealant/mend": patch
---

A stopped Mend server now finishes shutting down before it exits, and reports how it was stopped:
exit code 143 after SIGTERM and 130 after SIGINT. It no longer exits with 0 five seconds after the
signal, whatever was still closing. A server that runs for weeks also stops keeping a lock for every
project, screen and session it ever touched, and the t3 gateway keeps a bounded number of pull
request and file listings per connection.
