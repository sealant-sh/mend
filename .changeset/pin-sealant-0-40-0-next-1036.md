---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.1036. A session on a Mac (host VM) or on Kubernetes that starts
with two or more connected accounts' logins, such as both Claude and Codex, starts again. Before, it
failed with "Writing credential file '$HOME/.codex/auth.json' exited with undefined" even though the
file was written. When sealant really can't see whether such a step finished, it now says so instead
of reporting "undefined".
