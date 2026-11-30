---
"@sealant/mend": patch
---

Attaching to a session whose agent has ended takes you back into its open shell again. In the
dashboard, `a` on an `idle · agent ended · 1 shell` session prints
`no live terminal · rejoining the open shell` and lands in that shell, instead of ending at once
with `terminal ended`; `mend attach <id>` now does the same, where it used to stop with
`tty attach unavailable`. Mend no longer opens the ended agent's terminal for typing at all: a
`/api/tty?session=` attach to it is refused, and the ended process's output is still read by its
process, with no keys or resizes sent to it.

Closing a shell while a command runs in it no longer lists it under "Shells that exited" on the
session page. A shell that exits by itself (`exit`, `exit 3`) is still listed there, with its code.
