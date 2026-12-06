---
"@sealant/mend": patch
---

While Postgres is restarting or failing over, Mend waits only for storage itself to come back: a
session's run, a protocol session's turns and a rehydrate after a restart pick up once the database
answers, as before. A bug met on the way is no longer retried as if it were an outage: the run it
broke settles and the log says why.

A rollback in progress now refuses new work with a 409 that every route declares: launching,
resuming or switching a session, opening a shell, adding or running a Service, pasting an image,
taking a checkpoint, opening a review or starting a session. Slack and the start dialog show the
refusal's own words, and an agent hook reported during a rollback is answered with a 409 instead of
a server error.

A background loop that is stopped (a shutdown, a session's Stop) now stops instead of carrying on as
if the stop were a failure it could recover from.
