---
"@sealant/mend": minor
---

Every Mend client now reads the server's live updates the same way, and a reply shows word by word.
The web app, the desktop app, the phone and the t3 gateway follow a running session's conversation
stream, so an agent's words appear as it writes them, without reading the conversation again. The
web, the CLI dashboard, VS Code, the phone and the t3 gateway share one event stream client: after a
dropped connection or a sleeping laptop they carry on from the last event they heard, re-read what
they may have missed once, and drop a connection that has gone quiet. The phone no longer re-reads
its projects, sessions and conversations on a timer: it reads them when the server says they moved.
