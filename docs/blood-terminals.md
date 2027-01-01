# Terminals

A session's owner opens a shell in the session's workspace, from the console or from `mend`. The
guest already runs processes on a PTY, with a journal, resize and attach (`guestproto.Io.Pty`,
`selftest.blood`'s "pty"); nothing above the guest uses them yet. This page is the design; the
pieces at the end build it. The console's words come later, from 4.2a with the `sealant-design`
skill: what is quoted here is what each state must say, not its wording.

## What a person does and sees

- **Opening one.** The session's page has a terminal beside the conversation. Opening it starts a
  shell in the workspace, in the repository (`/workspace/repo`), sized to the window. A session
  with no workspace running (asleep, stopped) starts its workspace first, as a turn would, and the
  terminal says it is waiting for it.
- **A second one** is a second shell, with its own tab. At most 4 are open for a session at once;
  a fifth is refused in words.
- **Closing the tab, coming back.** Closing the page detaches: the shell keeps running for
  10 minutes with nobody attached, and opening the terminal again within them attaches to it and
  shows the recent screen (below). After them the shell is stopped (HUP, then KILL).
- **The workspace stopped or moved.** A stop (a person's, or the idle stop) and a move end every
  terminal of the session; the tab says why and offers to open a new one once the session runs.
- **The phone.** The same terminal, at the phone's width, with a row of the keys a phone lacks
  (Esc, Tab, Ctrl, arrows). It is usable for a short command, not for long work; the page says
  nothing to pretend otherwise.
- **`mend shell <session>`** opens one in the terminal `mend` runs in, in raw mode, sized to it and
  resized when it changes (polled twice a second: `std.sys.Signal` has no SIGWINCH). **Leaving:**
  exiting the shell (`exit`, Ctrl-D) ends it; `Ctrl-]` then `q` detaches and leaves it running for
  the same 10 minutes; `mend shell <session> --attach` rejoins the newest one that is detached.
  Without a terminal on its standard input it refuses, in words.

## Who may

The session's owner alone: a new action, `OpenTerminal`, of the session's kind, decided by
`pkg/access`: `Allow` for the owner, `Refused` for everyone else who reads the session, an
organization's owner included (who may stop a session, but not act in it). Nobody watches another
person's terminal at first. A key may open one, as a key may steer the agent: a shell is no more
than the agent already is (below). The audit log keeps that a terminal was opened and closed, by
whom, for which session, how long it was open and how many bytes went each way
(`terminal.opened`, `terminal.closed`); never what was typed or shown.

## What a shell can reach

A shell runs as the agent's user (`agent`, the workspace record's user), in its home, with the
agent's environment: `agent_env`, the project's variables and Direct secrets, and each Brokered
secret's placeholder, as `docs/blood-project-env.md` already says a terminal gets. The network
policy holds for it as for every process of the workspace (the guest's forwarder in a container,
the host's rules in a microVM). Its `TERM` is `xterm-256color`.

**A person's shell may do nothing the agent may not, and everything the agent may.** The agent
runs as the same user, so it can already read the login copy in `.codex/auth.json` (the owner's
own), the Direct secrets in its environment, and everything in the workspace; a person who can
steer the agent can have it print any of these. A shell gives that without the agent in between;
it reaches no Brokered secret (a placeholder) and no host the policy refuses. What is new is only
that a person types the commands, so the terminal is the owner's alone, and recorded.

## The bytes' way

**Browser to server:** a WebSocket at `GET /sessions/{id}/terminal` (`?attach=<terminal>` to
rejoin), with the session cookie and an `Origin` the server allows (ADR 0004's rule, as every
cookie request), or a key in `Authorization` for the CLI; never a token in a URL. The pinned Blood
`http` has no WebSocket, so the server takes the connection over as it does `/node/channel`
(answer 101 with `Sec-WebSocket-Accept` from `std.crypto.sha1` and `std.enc`, detach the socket)
and a small pure package frames it (binary frames only, masked from the client, ping and close).

**Server to node:** not over the node's one channel. The engine is one thread, and `Entries` go to
the database on it; a busy terminal there would hold up every turn of every node. The server tells
the node on its channel (`ToNode.Terminal { id, session, inc, rows, cols, ticket, attach }`,
nodeproto 23) and the node dials back a connection of its own for it, `/node/terminal`, with its
token and that ticket (one use, 30 s), as it dials `/node/channel`. The server pairs it with the
WebSocket and copies bytes both ways on a thread of the terminal's own; TCP holds each side back.
A node that cannot start it says so on its channel (`ToServer.TerminalRefused { id, why }`).

**Node to guest:** the node opens a guest connection of its own for each terminal (the guest takes
64 clients), so the session's slot and its turns never wait on one; it starts the shell with
`Io.Pty`, or attaches to it, and relays `Write`, `Resize` and output.

**Limits.** Input: 64 KiB a frame, and the guest's own 1 MiB queue. Output: 32 KiB a frame. A
viewer that falls 1 MiB behind is not given what it missed: the server drops what is queued, tells
it to clear its screen, and asks the guest to attach again from its journal's last 256 records,
then jiggles the size by one row so a full-screen program (an editor, `top`) draws itself again.
A plain shell's scrollback from the gap is lost, and the terminal says output was skipped. An
emulator on our side (a VT parser keeping the screen, to send a true picture) would do better; it
is a pure package of some thousands of lines and its own tests, and it waits until this is used.

## What ends it

| What | What happens |
| :--- | :--- |
| Nobody attached for 10 minutes | the shell is stopped (HUP, KILL after 5 s) |
| No byte either way for 1 hour while attached | the same, and the tab says so |
| The session stopped, or a final save | every terminal of the session is stopped before the save freezes the workspace |
| The session moved | its terminals end with the old workspace's agent |
| The node started again | the shell keeps running (the guest owns it); the node dials again when the server asks, and the viewer reattaches from the journal |
| The server started again | the WebSocket drops; the page reconnects and reattaches by the terminal's id |
| The owner removed, disabled, or their key revoked | checked each second, as event streams are (`recheck_streams`): the connection is closed and the shell stopped |

An open terminal counts as activity: it touches the session's `active_at`, so the idle stop does
not stop a session someone is working in.

## Is it saved?

No process is: a restore happens before anything runs, so a shell never survives a move or a
stop. Its files are as saved as the agent's: the repository is, and the home keeps only
`HOME_SAVED`, so `.bash_history` is not. The terminal says so once, when it opens: what you run
here is not kept; files in the repository are.

## A terminal and the agent at once

Both change the same files, and nothing stops them. The turn's checkpoint holds whatever the
repository has when the turn ends, the person's edits with the agent's, and the diff shows them as
one change. The terminal says, while a turn runs: the agent is working in this workspace, and what
you change goes into its checkpoint. Nothing more at first.

## The pieces, in order

1. **Access and the API's shape:** `OpenTerminal`, the audit actions, the route and its contract
   (101, 403, 404, 409 `too_many`, `not_running`), `pkg/access`'s table and walk. Tests: the access
   table, the gate's walk.
2. **The WebSocket:** the pure frame package (fuzzed against hostile frames) and the server's
   upgrade with the cookie, `Origin` and key checks, against a stand-in terminal. Tests: plain, and
   the access suite's refusals (a cross-site Origin, a reader, no credential).
3. **Node and guest:** nodeproto 23, `/node/terminal`, the node's guest connection, the shell's
   user, environment and size, the relay. Tests: a Docker workspace running `stty size`, `tty`,
   input echoed, a resize seen, a second terminal, the network policy refusing a host from it.
4. **Lifecycle:** detach and reattach with the journal's picture, the ends in the table, the audit
   rows, `active_at`. Tests: each row of the table, the slow viewer.
5. **`mend shell`:** raw mode, resize, detach and attach, its row in `docs/blood-cli-commands.md`.
6. **The console** (4.2a): a terminal emulator, lazy-loaded so the first page's budget is untouched
   (`budget.mjs` already leaves the terminal out), against the content policy (no HTML sinks; the
   emulator's renderer must pass Trusted Types), its words and pictures.

**Left out at first:** watching or sharing another's terminal, a server-side emulator, recording,
files dragged in or out, a terminal for an organization's owner, and TLS in `mend` itself (it
speaks plain HTTP to a server behind a proxy, as it does today). No migration is needed: the audit
log holds the rows. No guest protocol change is needed: the guest already has all of it.
