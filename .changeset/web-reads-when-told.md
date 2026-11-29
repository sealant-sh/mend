---
"@sealant/mend": minor
---

The web app no longer re-reads what is in motion on a timer: it reads it again when the server says
it moved. A clone's progress, a session queued behind a clone, a workspace's Services and previews,
a screen and its log, who holds a screen, a session's Executor calls, the line saying what a turn
waits for under shared control, a project's ready workspaces, a Boat key's full check, and whether
your computer's key is connected for Git access all update the moment they change, with no request
every few seconds while a page is open. `GET /api/events` carries seven new pointers for them
(`screen`, `executor-call`, `conversation-wait`, `hot-workspaces`, `adoption`, `queued-session` and
`boat-key`), each reaching only the people who can see what it points at; older clients ignore them.
