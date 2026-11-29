---
"@sealant/mend": minor
---

A process's output now has a live stream, `GET /api/processes/:id/logs/stream`: each chunk arrives
as the process prints it, read from the platform's output journal, and a process that already ended
replays what it printed and then says how it ended. `mend logs --follow` and `mend service logs`
read it instead of asking the server for a new page four times a second, and a Service's log in the
web app reads it instead of every two seconds. A dropped stream carries on from the last chunk it
delivered, so nothing is printed twice. With `--follow`, `--from` and the "next sequence" it prints
count that journal; a server older than the stream is still followed page by page. Each account may
hold 24 log streams (`MEND_BUDGET_ACCOUNT_LOG_STREAMS`).

A terminal that reconnects now carries on where it was: `/api/tty` names the journal sequence of
each output frame (`{"t":"seq"}`, before the bytes), and the web app, the phone and the VS Code
extension attach again from the next one, keeping the screen as it is instead of clearing it and
replaying the whole session.
