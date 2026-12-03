---
"@sealant/mend": patch
---

A Codex reply no longer repeats its opening when Codex loses the model's response partway and asks
again. Mend used to keep the lost words, cut mid-sentence, in front of the new reply, and stored the
reply that way. The reply now starts over in place and reads once.
