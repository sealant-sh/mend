---
"@sealant/mend": patch
---

Let `mend server setup` complete a fresh custom-domain HTTPS install in one pass by creating the
first operator account on localhost before opening ports 80 and 443 and printing a one-time HTTPS
password-setup link, show every DNS A record needed for Mend, T3 Code, and live previews, and
default SSH sessions to remote access with an `ssh -L` hint when loopback is chosen.
