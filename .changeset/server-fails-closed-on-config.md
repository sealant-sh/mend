---
"@sealant/mend": patch
---

The server refuses to start when `BETTER_AUTH_SECRET` or `DATABASE_URL` is unset, unless `NODE_ENV`
is `development`, and says which variable is missing. Before, it signed sign-in sessions with a
development secret anyone could read, and connected to the development database. A `PORT` that is
not a port number also refuses to start, where before it was quietly replaced by 3101. Every image,
bundle and chart Mend ships already sets these.

Stored agent memory is no longer deleted when part of a session's harness home cannot be read: a
folder that is there but cannot be listed leaves the memory delivered there as it was. A background
job that fails is retried and logged with its whole cause, and a job queue that cannot reach its
database fails the server's start with a reason.
