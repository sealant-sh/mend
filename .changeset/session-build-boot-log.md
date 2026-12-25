---
"@sealant/mend": minor
---

A starting session now says what happens after its workspace image's last build step: "preparing the
microVM disk" (or "finishing the workspace image" off MicroVMs), "booting the microVM" and
"installing dependencies", instead of staying on "step 24 of 24" for minutes. Under the starting
line, a "Build and boot log" lists each step of the session's latest launch with its time, also when
the start failed.
