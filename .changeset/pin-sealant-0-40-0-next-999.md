---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.999 (with sealantd 0.21.0-next.238). Over a workspace's SSH, a
slow reader now gets all of its output instead of losing everything past 64 MiB: an interactive
shell, `ssh -t host cmd`, `ssh host cmd`, SFTP and forwarded ports all wait for it to catch up, so a
terminal you pause or a long build log over a slow link no longer goes silent part-way. `ssh -t`
uses your terminal's type, and a kept-open connection (OpenSSH ControlMaster, VS Code Remote-SSH)
reconnects its next channel after the link to the workspace drops instead of failing until you
reconnect. A Docker workspace created on this version answers its gateway, so an agent's reply, a
download or the first request after a quiet spell no longer stalls for a minute or more. A session
attached through sealant notices within 90 seconds when the server vanished without closing the
connection, and attaches again from where its output stopped. A paste or write larger than 1 MiB to
an attached session arrives whole.
