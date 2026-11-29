---
"@sealant/mend": patch
---

Mend now reads what Codex, Claude Code and Antigravity write, and their own conversation files,
through declared schemas instead of hand-written checks. It stays as lenient as before: a field an
agent adds is ignored, a field with an unexpected type reads as absent without hiding the fields
beside it, and one malformed entry in a list is skipped while the rest are kept. Nothing a person
sees changes.
