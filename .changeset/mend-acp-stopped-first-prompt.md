---
"@sealant/mend": patch
---

Stopping a thread's first prompt in bb while `mend acp` copies the folder to Mend no longer leaves a
second session. bb ends `mend acp` a few seconds after Stop, often before Mend had answered, and the
next prompt then copied the folder again into a new session, leaving the first one holding a
workspace with no agent. Now `mend acp` records the copy before sending it, and the thread's next
prompt runs in the session that copy made. If the folder changed in between, even when Mend had
already answered the stopped prompt, the next prompt starts from the folder as it is now, and the
stopped prompt's session is stopped. A Stop or a SIGTERM while the copy uploads now ends the wait at
once.
