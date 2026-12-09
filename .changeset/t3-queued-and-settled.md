---
"@sealant/mend": patch
---

In T3 Code through Mend's gateway, a message sent while a turn runs shows only in the Queued panel
until it is sent, then once in the thread; before, it also showed in the thread while it waited. A
tool step from a turn that has finished no longer shows as waiting forever when Mend never recorded
its result: it shows as failed, as T3 Code shows its own. A background command, task or sub-agent
that outlives its turn still shows as running until it ends.
