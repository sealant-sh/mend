---
"@sealant/mend": patch
---

The Mend server now tells its own refusals apart from Sealant's failures by their kind: a busy
session, a workspace being replaced, a launch stopped or refused, a step that did not finish, a mode
switch or hand-over that did not happen. Every refusal still reaches the web app, the CLI and t3code
in the same words and with the same status, and nothing a person sees changes.
