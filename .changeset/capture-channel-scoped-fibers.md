---
"@sealant/mend": patch
---

When the Mend server stops, the checks it runs in the background on a session's saved work (the
read-back of a final save before it is confirmed, and the early read of a save's packs) now stop
with it instead of running on. A background read of a save's packs that fails now leaves a warning
in the server log instead of ending without a word. Nothing else a person sees changes.
