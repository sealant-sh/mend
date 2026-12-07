---
"@sealant/mend": minor
---

`mend acp status <acp-session-id>`, or `--client <name> --thread <id>`, says which Mend session an
ACP session or a tool's thread drives, and what a tool's panel shows of it: the session's title,
status and what it waits on, the size of its change and the review comments still open, its previews
and Services with their addresses, and its page in Mend. With `--json` it answers the versioned
agent result; a thread with no Mend session yet answers `no-session`, and a session this login can
no longer see answers `gone`. The Paseo and bb plugins read it for their Mend panel.
`--no-line-counts` leaves out the change's line counts, which the server runs git for, for a caller
that reads often.

`mend acp harnesses` lists the agents `mend acp --with` starts: Claude (the default), Codex and
Antigravity, the harnesses Mend runs as a conversation. `--with pi` and `--with opencode` are now
refused at once; before, the session they started failed on its first prompt.
