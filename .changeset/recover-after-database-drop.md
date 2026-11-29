---
"@sealant/mend": patch
---

Keep Mend working after its database connection drops (a Postgres restart, a failover, a proxy
timing out an idle connection). Phone notifications, review prep and automatic landing pick up again
on their own, and catch up on what changed while they were not listening, instead of stopping until
the server restarts. An agent reply streaming at that moment is saved once the database answers
again, and its turn completes, instead of reading "running" until you press Stop. A workspace woken
for a preview keeps starting when the browser that asked for it goes away.
