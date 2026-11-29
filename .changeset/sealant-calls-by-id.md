---
"@sealant/mend": patch
---

The Mend server now reaches Sealant through one shared connection for everyone, naming each
workspace, run and session by its id, instead of keeping a separate Sealant client per person for as
long as the server runs. A person's requests keep their priority when the server is busy, and
nothing a person sees changes.
