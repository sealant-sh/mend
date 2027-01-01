# Terminals

A session's owner opens a shell in the session's workspace, from the console or from `mend`. The
guest already runs processes on a PTY, with a journal, resize and attach (`guestproto.Io.Pty`,
`selftest.blood`'s "pty"); nothing above the guest uses them yet. This page is the design; the
pieces at the end build it. The console's words come later, from 4.2a with the `sealant-design`
skill: what is quoted here is what each state must say, not its wording.

## What a person does and sees

- **Opening one.** The session's page has a terminal beside the conversation. It opens only on a
  workspace that is running: a shell in the repository (`/workspace/repo`), sized to the window.
  With none running it says to send a message to start the workspace. Starting a workspace for a
  terminal alone is a piece of its own, after the console, with its own half page: the ledger's
  asks, the image, the policy and logins first, and since #2434 a start with no turn brings no
  code in.
- **Where it opens, once:** the agent runs as the same user and can read what is typed here, so
  type no password or token of your own; and what you run is not kept, only the repository's files.
- **A second one** is a second shell, in its own tab. At most 4 are open for a session at once; a
  fifth is refused in words.
- **Closing the tab, coming back.** Closing the page detaches: the shell keeps running for
  10 minutes with nobody attached, and opening the terminal again within them attaches to it and
  shows the recent screen (below). After them the node stops it (HUP, then KILL after 5 s), and
  everything the shell started goes with it, a job run with nohup too. A shell that exits by
  itself (`exit`, Ctrl-D) leaves its background jobs running, as a terminal's shell does.
  Closing the terminal on purpose (its close button; `exit` or Ctrl-D in it) ends the shell at
  once: the console and `mend shell` send a close frame of 1000 for that, and any other close
  detaches. A detached terminal counts toward the 4 until it ends, so the list shows it, with a
  way to close it (`POST /sessions/{id}/terminals/{terminal}/close`).
- **The workspace stopped or moved** ends every terminal of the session; the tab says why.
- **The phone:** the same terminal at the phone's width, with a row of the keys a phone lacks
  (Esc, Tab, Ctrl, arrows); usable for a short command.
- **`mend shell <session>`** opens one in the terminal `mend` runs in, in raw mode, sized to it and
  resized when it changes (read twice a second: `std.sys.Signal` has no SIGWINCH), and put back as
  it was at every end, a hang-up or a `kill` too. **Leaving:** `exit` or Ctrl-D ends it; at a
  line's start, as ssh has them, `~.` detaches and leaves it running for the same 10 minutes, `~?`
  lists the escapes and `~~` sends `~`. `mend shell <session> --attach [<terminal>]` rejoins the
  newest detached one, or the one named by the start of its id; `--list` shows them and `--close`
  ends one; opening a new one names the detached ones it leaves. A line that drops, or closes
  1001, 1005, 1006 or 1011 (the machine's own line gone: a machine that slept), is come back to
  with an attach of the same terminal, for a minute (`connection lost, reconnecting… (~. stops)`),
  each try at most 5 s and stopped by a key, so `~.` acts at once, from a line's start whatever
  was half typed, and what is typed while the line is down goes nowhere. A coming back is kept until
  its line has stayed 5 s, so a server that takes the line and drops it is waited on, not spun on.
  At every way out, a hang-up or a `kill` too, and before a replay, it writes what puts the
  person's terminal back (out of the alternate screen, the cursor shown, mouse reports, bracketed
  paste and application keys off, colours off); a replay then homes and clears the screen, never
  `ESC c`, which wipes many terminals' scrollback. While a replay is shown, and 200 ms after `live`,
  the answers the person's own terminal gives to the questions in its old output (the cursor's
  place, what the terminal is, its colours) are not typed. It says, when it opens, that the agent
  can read what is typed there. Without a terminal on its standard input it refuses, in words. The shell's bytes reach the person's own terminal, as
  with ssh: what the workspace prints (the agent's doing, or a repository's) is what their
  terminal interprets.

## Who may

The session's owner alone: a new action, `OpenTerminal`, of the session's kind, decided by
`pkg/access`: `Allow` for the owner, `Refused` for everyone else who reads the session, an
organization's owner included. Nobody watches another person's terminal at first. A key may open
one, as a key may steer the agent. The audit log keeps that a terminal was opened and closed, by
whom, for which session, how long, and how many bytes went each way (`terminal.opened`,
`terminal.closed`); never what was typed or shown.

**The guest's journal does keep what was shown**, on the workspace's own disk, so a late attach can
replay it: readable by the guest and by root in the workspace, not by the agent's user. The guest
opens each journal file 0600 (`mg_open_file`, `apps/mend-guest/src/sys.c`) in a directory it makes
0700 (`mg_make_dir`), both owned by the guest's user, which is root in a container and in a
microVM; piece 2's test asserts that the agent's user is refused. What the agent can read is what
is typed and shown as it happens, through the shell itself (below). The journal is bounded by the
guest's journal limits, taken by no save (the capture reads the repository and `HOME_SAVED`
only), and removed when the shell's process is forgotten or the guest starts again.

## What a shell can reach

A shell runs as the agent's user (`agent`, the workspace record's user), in its home, with the
agent's environment: `workspace_env`, the project's variables and Direct secrets, and each
Brokered secret's placeholder. The network policy holds for it as for every process in the
workspace. Its `TERM` is `xterm-256color`. The image has what a person at a terminal reaches for:
`less`, `vi` (vim-tiny), `nano`, `ps` and `top`. The agents get `PAGER=cat` and `GIT_PAGER=cat`
(`agent_env`), so no command of theirs waits in `less`; a terminal doesn't, so a person pages.

**It may do nothing the agent may not, and everything the agent may,** and that cuts both ways.
The agent can already read the login copy in `.codex/auth.json` (the owner's own), the Direct
secrets in its environment and everything in the workspace; a shell gives that without the agent
in between, and reaches no Brokered secret and no host the policy refuses. And the agent, as the
same user, can read what a person types: change `.bashrc`, trace the shell, put another program in
place of a command. A person must type no password or token of their own there, and the terminal
says so where it opens.

## The bytes' way

**Browser to server, in two steps.** The pinned Blood `http` (v0.0.28) answers an upgrade only
from the reactor: an `Outcome.Upgrade` from a worker is a plain 501. But the checks a terminal
needs read the database (who the cookie or key is, `OpenTerminal`, whether a workspace runs, how
many terminals are open). A browser reads nothing of a refused handshake either, only an `error`
event. So the checks come first, as a request of their own, and the upgrade then needs only
memory:

1. `POST /sessions/{id}/terminals` with `{ rows, cols, attach? }`, on a worker, with the cookie
   and ADR 0004's rule or a key. Every check is here, refused in JSON that the console and `mend`
   both read, each with a code of its own: 401; 403 `not_owner` for someone who reads the session
   and is not its owner (anyone else gets the 404 of every session route); 403 `origin` for a
   request from another site; 404 `no_terminal` for an `attach` that names nothing; 409
   `not_running` or `too_many`; 400 `size` (rows 1–500, cols 1–1000). It answers 201
   `{ terminal, ticket, expires_in: 30 }`, the terminal 16 hex characters and the ticket 64, and
   writes `terminal.opened`. The ticket is one use and lasts 30 s. The server keeps only its hash,
   with the session, the terminal and the hash of the credential that asked.
   `GET /sessions/{id}/terminals` lists the open ones (`terminal`, `attached`, `opened_at`,
   `last_key_at`): a page reloaded, or `mend shell --attach`, finds its ids there.
2. `GET /sessions/{id}/terminal`, a WebSocket whose `Sec-WebSocket-Protocol` offers
   `mend.terminal.v1` and `mend.ticket.<ticket>`, so no token is ever in a URL. It is answered on
   the reactor from memory: the ticket must be unexpired and for this session, and is spent on its
   first use. The request must carry the same cookie or key the ticket was made for. A cookie
   needs an `Origin` the server is reached at, always, as a write does: a cross-site page can open
   a WebSocket with the person's cookie, and ADR 0004 lets any `GET` through. Anything else is
   403 `ticket`, with no more said. The answer is 101 with `mend.terminal.v1` alone.

**Tickets.**

- A ticket counts as an open terminal from the `POST` on. It counts in the session's 4, and in the
  node's and the server's caps. A ticket that expires unused is freed, and gets its
  `terminal.closed` (0 s, 0 bytes, "never connected"), so the audit shows no terminal that never
  ends.
- The owner may be removed, or the key revoked, between the `POST` and the 101, and the reactor
  cannot ask the database. So access is decided again before the first byte, and every second
  after that (below). This happens in one pass for all terminals, on a worker that is never the
  thread moving the bytes: the feeder, beside its recheck of the event streams
  (`recheck_streams`, one read for each credential and each session). It hands each answer back.
  A slow database never holds up anyone's typing. While the database can't be asked, terminals do
  what event streams do: an open one goes on, and a new one sends no byte until its first check
  has answered.
- The ticket travels in `Sec-WebSocket-Protocol`. No access log, span, error report or refusal
  holds that header, and it is never echoed back. The access suite's terminal test reads the
  server's whole log for every ticket it was given, and `blood-secrets.md` gives the ticket a row.
- A ticket spent in vain frees its terminal at once, recorded as never connected. One spent
  whose connection never reaches the relay (it went between the reactor and the relay) is ended
  by the feeder 5 s later, recorded as `lost`, so no terminal holds a place with nobody in it.
- `attach` is checked in the `POST`: it must be a terminal of this session in the workspace's
  incarnation (below), and the ticket is bound to it.
- The server keeps tickets in memory, so a server that starts again has none. `mend shell` reads
  the 403 `ticket`, asks for a new ticket once, and says so only if that fails too. The console
  can't read a refused handshake, so its rule is about the socket: one that closes before it
  opened gets one new ticket (with `attach` when it had an id). If that one fails too, the
  console shows the words of the second `POST`'s answer.

**Frames.** Binary frames are the terminal's bytes, both ways. Text frames are one JSON object
each: `{"t":"resize","rows":R,"cols":C}` from the viewer; from the server, `ended` (`why`: `exit`
with its `status`, `idle`, `stopped`, `moved`, `access`, `replaced`) just before the close,
`skipped` (`bytes`) exactly where output was cut, `replay` (`bytes`) before a journal's tail, and
`live` after it.
A viewer's frames are masked and whole; anything else closes 1002, and one over 64 KiB 1009. Each
ending closes with a code of its own, so the console says it in its own words: 4000 exit (the
reason is its status), 4001 idle, 4002 stopped or saved, 4003 moved, 4004 access, 4005 replaced.
1001 is the server stopping, which a client treats as a connection lost (1006): it attaches again
once. 1011 is the server's own failure. **One viewer at a time:** a newer attach takes the
terminal over, and the one before closes with 4005. The server pings every 25 s and lets go of a
viewer it has neither heard from nor written to for 60 s. The names are `pkg/api`'s
`terminal.blood`.

The pinned `http` has the handshake and the frames but no socket: a probe built with the pinned
toolchain gave `http.websocket_accept_key("dGhlIHNhbXBsZSBub25jZQ==")` as RFC 6455's
`s3pPLMBiTxaQ9kYGzzhZRbK+xOo=` and decoded a masked binary frame with `http.ws_decode_frame`. So
the server takes the socket over as it does `/node/channel`, and frames it with those.

**Server to node:** not over the node's one channel. The engine is one thread, and `Entries` go to
the database on it; a busy terminal there would hold up every turn. The `POST` makes a second
ticket, the node's, and the engine tells the node on its channel
(`ToNode.Terminal { session, id, inc, rows, cols, ticket }`, nodeproto 23), just after the
session's project variables and secrets (`ToNode.Env`): a node that started again since the
session's last turn holds none. The node dials back a
connection of its own, `/node/terminal`, with its token, its protocol version and
`Mend-Terminal: <id> <ticket>`. The reactor answers it from memory, as it does a viewer's: the
node the terminal was asked of, once, within 30 s. The server pairs it with the WebSocket and
copies both ways on the relay thread (below); TCP holds each side back. On it go frames as on the
channel: `TermIn` (`Input`, `Resize`) to the node, and `TermOut` (`Output`, `Exited` with its code
or signal, `Failed` with why) back, and a `Beat` either way after `BEAT_MS` of nothing, so that
`QUIET_MS` of silence is taken for a side gone: a machine that slept, or a server that vanished.
The node takes the shell's output only while at most 256 KiB waits unsent to the server, so a
slow line holds the shell back in the guest, not in the node's memory; it reads what is typed all
the while, so a Ctrl-C still gets through. The node usually dials before the viewer opens its
WebSocket: its connection is kept while the terminal lives, and one that ends or goes silent
first is said to the viewer at once. A node that cannot start it says so on its channel
(`ToServer.TerminalRefused { session, id, why }`: the workspace is not here, or in another
incarnation, or it runs 16 terminals already), and the viewer closes 1011 with those words. So does one
that never dials within 30 s. **A reattach is checked** by the server: the id must be a terminal
of this session, in the workspace's incarnation `inc`; any other is refused as missing. **One way
to attach** (piece 3b): whether its viewer is still connected or it is detached, the `POST` makes a
node ticket too, and the node is asked to dial again as for an open
(`ToNode.Terminal { attach: true }`, nodeproto 26), so every attach gets its replay the first time.
The attach is a record of its own beside the terminal's (`TermPend`: the viewer's ticket, the
node's, until when, whether the node dialed), and changes nothing of it until its viewer spends
the ticket. Each attach has a number (`att`, 1 for the open), which the node's connection carries
from its ticket and its refusal says back (`TerminalRefused.att`), so the relay pairs a viewer only
with its own attach's connection and the book takes nothing a connection of another says. The
viewer before going, or ending, leaves an attach on its way alone: its ticket still opens, on a
terminal now detached. An attach that lapses, that its node refuses, or whose connection is lost
before its viewer comes, is dropped whole, its connection closed, and nothing else changes; a
second attach asked for meanwhile replaces it the same way. Spending it makes it the terminal's:
the viewer before is ended as replaced (4005), its node connection with it. A connection waiting
for its viewer takes in at most 320 KiB, the replay and a little more, then is read no further
until its viewer comes. On the node, an attach's worker takes the terminal's record only when the
server says its viewer has the connection (`TermIn.Taken`), so one whose viewer never comes
leaves the worker before it as it was. Only a stand-in's terminal, which has no node, is handed to
the newer viewer as it is. `termbook_model_tests.blood` explores all of it in every order: the
POST, the node dialing, refusing or losing either attach's connection, each new viewer spending,
the viewer before going or closing with 1000, and time passing, with three planted bugs caught by
name. The node takes it for a shell it holds,
of that session and incarnation, that it is not stopping, even one whose record still says
attached: the viewer before may have gone without the node knowing yet. The record goes one
generation on, and the worker before, which may still take its dead connection for open, writes
nothing more (`termrec_model_tests.blood` models two workers of one terminal). The new worker
reads the guest's journal from its start to where it ends now and keeps the last 256 KiB, scanning
what falls before for the private modes in force there (the alternate screen, the cursor, keys,
bracketed paste, the mouse, the keypad: `replay.blood`), and for the resets that put them back
(`ESC c`, and `CSI ! p` for the cursor, the keys and the keypad), as `reset` sends after a crashed
program. It cuts the tail at the first line's start within its first 8 KiB, or else where no
escape sequence and no character is cut in two, and sends `Replay`, the modes, the tail and
`Live`. Once its viewer has the connection (`TermIn.Taken`), and not before, it jiggles the
shell's size, always: one row less (one more with a single row), and 100 ms later the viewer's, so
a full-screen program sees a change and draws itself again (two SIGWINCHes at once may be seen as
one, and ncurses and Node draw only on a change). A viewer that never comes so leaves the one there
with its own size, and the redraw reaches a viewer that is there. A replaced
worker stops nothing: it removes the record by its generation first, and stops the shell only if
that took.

**Node to guest:** a guest connection of the node's own for each terminal (the guest takes 64
clients), opened with `connect` as a slot's is, on one of the node's 16 terminal workers, so the
session's slot, its turns and the node's channel never wait on one. Since #2435 that connection is
a socket the guest dials, with two threads of the node's own to carry it: a terminal costs its
worker and those two, so 16 terminals cost a node 48 threads. The shell is a guest process
named `term-<id>`: `bash -l` when the image has bash, else `sh -l`, as the agent's user, in
`/workspace/repo`, on a PTY of the size asked. Its environment is the workspace's (`HOME`,
`PATH`, the language) with `TERM=xterm-256color`, and the project's variables, Direct secrets and
Brokered placeholders the node holds for the session. The agent's own login is left out: it is
the agent's; so is its `PAGER=cat`. The guest adds the workspace's proxy, so the network policy holds for it as for the
agent. When the terminal ends the node stops the shell (HUP, then TERM and KILL after 5 s) and forgets it.
The node finds its terminals in the guest's own list of processes by that name.

**Limits.** Input: 64 KiB a frame, under the guest's 1 MiB queue. Output: 32 KiB a frame. A viewer
that falls 1 MiB behind is not given what it missed: the server drops what is queued, resets the
viewer's emulator (the cut may land inside an escape sequence), sends the last 256 KiB of the
journal, and jiggles the size by one row so a full-screen program redraws. What was in between is
said to be skipped. An emulator on our side, keeping the screen to send a true picture, is a pure
package of some thousands of lines; it waits until this is used. **For the whole:** at most 16
terminals on a node and 64 on a server (each costs a connection to its viewer and, from piece 2,
one to its node), refused in words past them.

**One relay thread carries every terminal,** not a thread for each. It never waits: its sockets
do not block, as the engine's channels do not, and it never asks the database (the feeder decides
access, above). Each turn of its loop does a bounded amount for each viewer: at most 64 KiB read,
at most 256 frames acted on, at most 32 KiB of output queued, and at most 4 MiB a second from
each viewer, more than any paste: past it, that viewer is not read until the next second. What
a viewer lost while behind is said (`skipped`) as soon as it catches up, not only when more
output comes, so a screen whose last lines were cut never looks whole. A viewer 1 MiB behind is not
read at all until it catches up, so TCP holds it back, and it owes at most one pong. So one that
types a flood, sends the smallest frames it can, pings without reading or never reads at all
holds up nobody else, and the server's memory for it stays bounded. Viewers are changed in place
and never copied. Measured in the access suite (`terminal_relay_e2e_tests.blood`): beside 32
viewers that never read, each sent 50 MB, an echo took 6 ms at worst, and the server's memory
grew 37 MiB. With a terminal open and idle, the server's CPU was the same 0.4 % as with none.

## What ends it

| What | What happens |
| :--- | :--- |
| Its owner closes it | a close frame of 1000 from its viewer, or `POST /sessions/{id}/terminals/{terminal}/close` for one attached or detached: the server stops its shell on its node (`ToNode.TerminalStop`) and records it closed |
| Its viewer goes without closing it | a page closing (1001), a connection lost, or any close but 1000 only detaches it: its shell runs on, it stays in the list and counts toward the session's 4 |
| Nobody attached for 10 minutes | the node's sweep stops it, from the terminal's record on the node's disk, and says so (`ToServer.TerminalEnded`): so it holds with the server and the node both started again. Time the machine slept or the node was down gives a fresh 10 minutes rather than counting |
| No key typed for 12 hours | stopped, attached or not, and the tab says so |
| The session stopped, or a final save | every terminal of the session is stopped before the save freezes the workspace. The server ends them when it tells the stop, so a message that overtakes the stop before its save begins finds the session going on and its terminals closed (SLNT-1812: end them on the stop's outcome) |
| The session moved | its terminals end with the old workspace's agent |
| The node started again | the shell keeps running (the guest owns it); the node names it in its hello (`Hello.terminals`), unattached, since no viewer's connection outlives it, and the server keeps it. A terminal the node had taken and its hello does not name ended there, whether its machine lost it or its end was said while the channel was down: it is recorded `lost`, and an attached one's viewer is told. A shell no record names, a node before it left, is stopped by the node's first sweep |
| The line to its machine dropped | a machine asleep, a cut line: the viewer's connection ends, and the terminal is detached, not closed, so it stays in the list and the limits. Its owner may close it there, which frees its place at once; the stop waits for the node's next hello. Saying in the list that its machine is away is 3b's |
| The server stopped | each viewer closes with 1001; once the relay and the feeder have both stopped, `terminal.closed` is written for each as `server_stopping`, and for each unused ticket as never connected |
| The server died | nothing is written as it dies: the next server to hold the engine lease writes `terminal.closed` as `server_lost` for each terminal opened in the last two days that has none |
| The server started again | the WebSocket drops; the node names its terminals in its hello, and the server decides again for each: the session still runs there, in that incarnation, and whoever opened it (the server's own `terminal.opened` row, never the node's word) still owns it. It keeps those, detached, and stops the rest. A terminal it finds open in its audit and no node names within 15 minutes is recorded `server_lost` |
| The owner removed, disabled, or their key revoked | checked each second, as event streams are (`recheck_streams`), for detached terminals too: closed, and the shell stopped on its node. Every stop is kept by the server until its node has heard it, by saying the terminal ended or by a hello that does not name it: a node away meanwhile is told at its hello, and a terminal closed while its node was away is never kept again |

**Activity:** only an attached terminal with a key typed in the last hour touches the session's
`active_at` (the feeder, once a minute), so a forgotten `top` does not keep a session from its
idle stop.

**On the node.** Each terminal has a record on the node's disk, written before its shell starts
(no ticket, no variable; "last typed" at most once a minute). Its worker, a stop and the sweep each
change it with one pure transition (`term_step`) taken whole under the records' lock, a no-op on a
record that is gone; a model of the three interleaved (`termrec_model_tests.blood`) proves that a
removed record never comes back, a detached one is never attached again, and a stop's word stays,
and catches the sweep that wrote back a stale copy. Stops and the sweep run on a keeper of their
own, beside the 16 terminals' workers, so a stop never waits for a terminal to end; one the
keeper's queue has no room for waits in the link, never dropped. A stop that fails (no guest, or a
refusal other than "not running") keeps the record, and the next sweep tries again, unless the
workspace is known not to run. Whoever stops a shell attaches to it first, from its journal's end,
since the guest says an exit only to a client attached to the process: so it hears the shell end
at its hang-up and forgets it then, rather than waiting out the stop's 7 s. The leftover pass looks
each shell's record up again just before it stops one; it visits only the workspaces the
runtime's one list says run, and the stops that come meanwhile go between two of them. The sweep runs at the node's start,
over every running workspace's list of processes, and every 30 s after, over the records only. It
never starts, thaws or wakes a workspace: a guest that does not answer at once, a fenced one or a
frozen one is left alone. Limits count shells, detached ones among them, on the node (16) and on
the server (4 for a session), across either side starting again. A final save stops the session's
terminals just before its freeze, in a function of its own, all at once and waited for once,
attached ones too, so none is still ending when the freeze comes. What
is typed goes to the guest a piece at a time, in order, without waiting on the shell: a piece
refused for want of room goes again before the next, and while a megabyte waits the server's
connection is read no more. A resize is sent without waiting for its answer, which would drop the
answer to the input in flight. Input after the shell ended is dropped, and its exit is what the
viewer is told.

## Is it saved?

No process is: a restore happens before anything runs, so a shell never survives a move or a
stop. **Edits made in a terminal are saved as the agent's are, by the workspace's saves**, but they
enter a checkpoint only at the next turn's end or a landing. The Change tab shows the last
checkpoint, so a terminal's edits are not there until then, and the terminal says so where it
opens, with the other two things above. A stop makes a final save, so those
edits are kept in it and come back with the workspace; the next turn's checkpoint holds them.
The home keeps only `HOME_SAVED`, so `.bash_history` is not kept.

## A terminal and the agent at once

Both change the same files, and nothing stops them. The turn's checkpoint holds whatever the
repository has when the turn ends, the person's edits with the agent's, and its diff shows them as
one change. While a turn runs the terminal says the agent is working in this workspace, and that
what you change goes into its checkpoint.

## Hostile output

What a shell prints can come from the agent or a repository. In the console the emulator writes
nothing to the clipboard (OSC 52 off), opens no link without a click that shows its address first,
and keeps a title a program sets inside its own tab; its renderer writes no HTML and passes
Trusted Types. In `mend shell` the bytes are the person's terminal's, as above.

## The console

**The emulator, in a frame of its own.** The console draws a terminal with xterm.js 6.0.0 in
`<iframe sandbox="allow-scripts" src="/frame/terminal">`, a page of its own (`web/terminal.html`, a
second entry of the console's build), with no origin of its own. What a shell prints, the agent's
or a repository's, then reaches no cookie, no storage and no API even through a hole in the
emulator. The console keeps the WebSocket and its ticket; the frame never sees either. Nothing in
the frame scrolls but xterm's own viewport: its html, body and `#terminal` are `overflow: clip`,
since a box that is only `hidden` is still scrolled to bring a focused element into view, and a
narrowed frame's textarea, still at the wide screen's cursor until xterm draws again, shifted every
row some 70 px left on a phone.

- **Its policy** (`FRAME_CSP`, `apps/mend-server/src/console.blood`): `default-src 'none';
  script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self';
  connect-src 'none'; frame-ancestors 'self'`, Trusted Types as in the console, and `sandbox
  allow-scripts`, so the page has no origin even when opened directly at `/frame/terminal`. Inline styles are
  the emulator's, and only here: the console's own policy (`CONSOLE_CSP`) stays as it was, with
  `frame-src 'self'` added.
- **Its files, by name.** A frame with no origin loads its script and stylesheet as cross-origin
  requests. The build's `manifest.json` names the frame's files (`frame`: its page, and what Vite's
  manifest says it loads, followed through its imports), and the server gives those alone
  `Access-Control-Allow-Origin: *`, never a path or a pattern. They hold nothing of anyone's. A
  manifest that names a frame file the build lacks is a console not served.
- **Its messages** (`web/src/terminal/messages.ts`), each side taking only these shapes, only from
  the other's window (the console checks `e.source` and the opaque origin `"null"`; the frame checks
  `window.parent` and posts to the console's origin, read from its own address):
  - to the frame: `out` (bytes, at most 1 MiB, with the console's epoch), `reset`, `ended`, `key`
    (a phone's arrow, by name), `theme` (plain colours, the 16 ANSI ones among them, and a font
    size), `focus`;
  - from the frame: `ready` and `size` (rows 1–500, cols 1–1,000), `themed`, `in` (keys, at most
    64 KiB, and whether a person's event gave them; a longer paste comes in pieces, never
    splitting a surrogate pair), `title` (200), `link`
    (an address, 2,048), `drawn` (bytes, and the epoch they came with), `copied`, `copy` (1 MiB),
    `leave`.
- **Back-pressure.** A browser can't stop reading a WebSocket, so the server's 1 MiB cut for a slow
  viewer may never come (a hidden tab's timers slow its drawing). The frame says what it drew
  (xterm's `write` callback). The console gives it at most 1 MiB it hasn't drawn, whatever was
  started afresh since, and holds the rest (`Backlog`, `web/src/lib/terminal.ts`, tested with a
  frame that draws slowly however often too much is held). Past 8 MiB held, it drops what it holds,
  says output was skipped (in a line of its own outside the terminal's text), closes with 4100 and
  attaches again to the same terminal, once the page is shown: the node replays the screen as it
  is, with the modes in force (the alternate screen, a hidden cursor, bracketed paste, application
  keys), which a tail kept in the browser could not set again. A reset from the server goes to
  xterm as `ESC c`, written in its turn, so nothing given before it is drawn after it (xterm's own
  `reset()` leaves its write buffer to be drawn after).
- **Old questions drawn again.** A replay may hold questions to the terminal (`ESC[6n`, `ESC[c`,
  colour queries), which xterm answers as if typed. From `replay` until the frame has drawn
  everything before `live` (by the frame's `drawn`, not `live`'s arrival), the console drops what
  is both shaped, as a whole, like one of xterm 6.0.0's answers (cursor place, device attributes,
  status, mode reports, window reports, colours, DECRQSS; `answerShaped` names the lines of
  xterm's source) and not given by a person's key, paste, input or composition event (the frame
  tags each `in` it gives while one is under way). Everything else is a person's and goes, in
  order: keys typed as a line comes back (between the socket's `open` and the attach's `replay`,
  and inside it), and a phone's or an input method's text, which xterm gives after its event.
- **Copy, paste, links, titles.** Ctrl+Shift+C (⌘C) copies the selection, at most 1 MiB, with the
  browser's own copy in the frame (`execCommand("copy")` on the person's key), which needs no https:
  many people reach their own server over plain http, where the page has no `navigator.clipboard`.
  Where the frame's copy is refused, it sends the selection to the console, which writes it only
  while `navigator.userActivation.isActive`; where it can't (plain http, or the browser refuses),
  it says so in words. Either way a key in the frame allows a copy for a few seconds, so a
  compromised frame could put text of its own on the clipboard just after any key typed in it:
  paste what came from a terminal with the care owed to what a program printed. Paste is the
  browser's own, Ctrl+Shift+V (⌘V); Ctrl+V is the shell's ^V. A link the shell prints (OSC 8) is only reported: the console shows its address in a
  dialog of its own and opens http and https alone, with `noopener`. OSC 52 is off (no clipboard
  add-on). A title a program sets stays in its terminal's entry; the shell's own `user@host:
  directory`, which every prompt sets, does not (a workspace's host name is `mend`, so the prompt
  is `agent@mend:/workspace/repo$`).
- **Keyboard.** Tab is the shell's; Esc then Tab, with nothing typed between, leaves the terminal
  (Esc then Shift+Tab goes back), so no keyboard is trapped. On a phone a row of keys a phone lacks:
  Ctrl+C, Esc, Tab, the arrows, `/`, `-`, `|`, and a Ctrl that takes the next key and goes off. An
  arrow goes to the frame by name, which sends `ESC O A` once a program turned on application
  cursor keys (less, htop, anything with ncurses) and `ESC [ A` otherwise.
- **Ending and leaving.** Only a terminal's × ends its shell: "End Terminal N" closes with 1000.
  Looking at Change or Conversation only hides the terminals (kept mounted, their frames never
  moved, never fitted to no size). Leaving the session or the page detaches them: the console
  closes with 4100 (a page closing, with 1001), and the shell runs on. × while the ticket is asked
  for opens nothing and closes the terminal the ticket names (`CloseTerminal`), so its place among
  the four is free at once; × while the socket connects closes it with 1000 as it opens. A socket
  that closes before it opens (a server started again forgets its tickets) is asked for once more,
  with the same `attach`: a fresh one fresh, since the server frees a terminal whose socket never
  opened.
- **A line that drops.** A close that isn't an ending the server said (1006, 1005, 1001 while the
  server starts again, 1011 when a machine's line goes) keeps the pane and its last screen,
  dimmed, with "Connection lost. Reconnecting…" in a line of its own, and attaches again to the
  same terminal: at once, then after 1, 2, 4, 8 and 15 s, for a minute. It tries at once when the
  page is shown or the browser is online again, and never while the page is hidden. Keys typed
  meanwhile go nowhere, and nothing types them later. The server not there yet, or there before
  its machine (`not_running`), is another try; `no_terminal` says "The shell ended while the
  connection was down." and stops, as access gone does, in its words. After the minute: "Couldn't
  reconnect. The shell keeps running for 10 minutes.", with Try again. A pane whose shell may still
  run keeps its terminal; an ended one never hides it from the list of those running without a
  window.
- **Coming back.** The tab remembers which terminals it left, and when (its session storage).
  Back on the session's Terminal tab it attaches to them at once: each attach answers `replay`, the
  recent output, then `live`. It reads the list first only so as not to take a terminal another
  window shows: one still shown attached more than 5 s after this tab left it is left to that
  window; sooner, it is this tab's own old viewer, not yet seen gone, and the new attach wins. The
  list of those running without a window offers Close (`CloseTerminal`) and Open again for the rest.
- **Colours.** The terminal follows the console's light or dark theme from its first paint (the
  frame is shown once it says `themed`). Its 16 ANSI colours are chosen to read at 4.5:1 or more on
  each background (`web/src/lib/terminal.ts`, measured in its test).
- **Tests** run against the server's stand-in shell (`MEND_SERVER_TEST_TERMINALS`): the browser
  suite's `terminal.spec.ts` reads what the console sends off the socket itself, holds a ticket or a
  socket at each moment (`page.route`, `page.routeWebSocket`), and the states `terminal-*` picture
  each state in light and dark at 1280 and 390 px. The stand-in's terminals never detach, so
  leaving and coming back is tested on a real node: `console_node_e2e_tests.blood` (suite
  `console-node`, in CI's `landing` job) starts the server with the console's build, a node and a
  Docker workspace, and runs `web/e2e/node` in Chromium: typed in a real shell and read back, a
  coloured listing and diff, a resize reaching the PTY, `top` and `vi` run and left, the session
  left and the same shell attached to again, the server stopped and started again while the
  terminal is open and the same shell taking keys with no click, with pictures kept three days.

**Two checks need what the browser suite hasn't:** a real phone, for its keyboard over the terminal
(the key row staying above it and the prompt in view), and a real screen reader (VoiceOver or
NVDA), for new output heard as it comes without the whole screen read again. Both are asked of a
person once it is built.

## The pieces, in order

1. **Access and the API, with the WebSocket** (one PR, #2440): `OpenTerminal`, the audit
   actions, the `POST` with every refusal's code and the list, the tickets, the upgrade with the
   credential and `Origin` checks, the frames and close codes, and the one relay thread, against
   the test hook `MEND_SERVER_TEST_TERMINALS`: a stand-in shell with no node, which refuses once
   a node connects.
   Tests: the access table and walk, plain frame and ticket tests, the access suite's refusals (a
   cross-site Origin, a reader, an organization's owner, no credential; a spent ticket, another
   session's, another credential's, a missing Origin), the relay beside viewers that never read,
   the smallest frames and pings never read, and the records of a stopped and a dead server.
2. **Node and guest** (built on #2440): nodeproto 23, `/node/terminal`, the node's terminal
   workers and their guest connections, the shell's user, environment and size, the relay's node
   side, a viewer's input budget, and `skipped` said at once. Tests: a Docker workspace (CI only)
   running `stty size`, `tty`, `pwd` and `id -un`, the project's variable and the proxy in the
   shell's environment, a resize, a second terminal, the journal refused to the agent's user, an
   exit's status, and the shells gone afterwards; the node tickets and refusals in the book; the
   shell's environment on the node. The policy refusing a host is not tested here: changing a
   policy needs a signed-in owner, and the shell's proxy is what the agent's is.
3. **Lifecycle**, in two:
   - **3a, the lifecycle on the node and every stop** (nodeproto 25): the node's records and
     sweep, detaching, the stops (`TerminalStop`, `TerminalEnded`, `TermOut.Ended`), the hello's
     terminals decided again, the close route and close code 1000, the limits counting shells,
     the final save's stop, activity, input held in order, the guest connected before the server
     is dialed.
   - **3b, reattach with replay** (nodeproto 26): the `POST`'s `attach` dials the node again for
     a running shell; the journal's last 256 KiB, cut at a line's start in its first 8 KiB or
     outside any sequence and character, with the modes in force before it; `replay`, then
     `live`, and the size jiggled 100 ms apart; a record's generation so the newer attach wins; reattach after the server and after
     the node start again. Left for later: a node terminal's viewer 1 MiB behind is not yet reset
     as the stand-in's is (SLNT-1811).

   Tests: each row, the slow viewer, a reattach of another session's id refused. Two things it
   must cover that piece 2 leaves:
   - A node that dies leaves its `term-` shells running in their guests with nobody attached:
     the node's sweep of the guest's list of processes, which the table's first row needs anyway,
     must stop them when it starts again.
   - Once the guest waits for room rather than refusing a full input (#2435), a `Write` to a
     shell that is not reading waits, and its worker waits with it: no output and no Ctrl-C for
     that terminal meanwhile. It takes more than 1 MiB of unread paste, so it is rare; a write
     with a deadline, or one sent and not waited for, is the fix.
4. **`mend shell`:** raw mode, resize, detach and attach, its row in `docs/blood-cli-commands.md`.
   A replay's old output may hold questions to the terminal (`ESC[6n` where is the cursor,
   `ESC[c` and `ESC[>c` what are you, `ESC]10;?` and `ESC]11;?` the colours), and the person's own
   terminal answers them as if typed: a reply a shell then reads as a command line. So input that
   is such an answer (`ESC[`…`R`, `ESC[?`…`c`, `ESC[>`…`c`, `ESC]`…`BEL`/`ST`) is dropped between
   `replay` and `live`, and for the answers still on their way, for 200 ms after `live`; anything
   else typed meanwhile goes as it is. The console does the same (4.2a).
5. **The console** (4.2a): an emulator lazy-loaded outside the first page's budget, with the
   hostile-output rules, its words and pictures.
6. **Starting a workspace for a terminal**, with its own half page first.

**Left out at first:** watching or sharing a terminal, a server-side emulator, recording, files
dragged in or out, a terminal for an organization's owner, and TLS in `mend` itself (it speaks
plain HTTP to a server behind a proxy, as today). No migration is needed (the audit log holds the
rows), and no guest protocol change.
