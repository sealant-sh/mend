---
"@sealant/mend": patch
---

The server's logs and traces now include the requests a workspace makes to Mend over its session
channel (services, repositories, resources, git and capture uploads), and a capture upload that
fails on the server is logged with its cause. Stopping the server now also stops the channel
requests still running.
