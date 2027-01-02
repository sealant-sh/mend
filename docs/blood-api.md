# Mend in Blood: the API's promises

What a client of `mend-server` may count on beyond the shape of each route (`pkg/api`). Access is
`docs/blood-access.md`'s.

## The API document

`docs/api/openapi.json` (OpenAPI 3.1) says what each route takes and answers, and is written from
the code that serves it, so it cannot say otherwise:

- `api.contract(route)` is one match with no default arm: each route's path id, query, headers
  (`Mend-Operation`, `Last-Event-ID`, and `traceparent` on every person's route), body, answers by status and the error codes each status may
  carry (`x-mend-codes`). A new route does not build until it says.
- Every body is a type of `pkg/api` with a JSON Schema (`@derive(std.JsonSchema)`), named in
  `api.Body`. The eight that carry a secret (`std.Redacted`, which has no schema of its own) are
  written by hand in `secrets.blood`, the secret `writeOnly`; a test holds each to its struct.
- Events are `components.schemas` too, and `x-mend-events` maps each kind to its data's type, from
  `api.EventKind`, the same table `read_event` reads them by.
- `mend-server api-doc` writes it, byte for byte the same on every machine. `gates.py api` fails
  when the committed file is not what the server writes (`docs/blood-gates.md`).
- `api.check_reply(route, status, body)` says whether an answer is what the contract names: a
  status it names, and a body that decodes as its type with no field its schema does not name and
  none it requires missing, or an `ErrorBody` with a code named for that status. The access walk
  runs it on every answer, so a handler that answers otherwise fails a test.
- No reply holds a secret except where it shows one once (a new key, an invitation's or a reset's
  link), and the lists of those show none.

## Traces

A client may send a W3C `traceparent` (`00-<trace>-<span>-<flags>`) on any person's request, and
an operator can then follow that request from the client to the agent: the server's request span,
the turn it queues and the node's turn are all in that trace (`docs/blood-telemetry.md`).

- Only a signed-in person's request is read. Without a key or a sign-in, the header is ignored.
- Only its two ids are taken. Its flags never say whether the trace is kept: the server decides,
  by `MEND_TRACE_SAMPLE` on the trace's id. `tracestate` is never read.
- A header that does not parse is ignored, and the request goes on without one. The header never
  changes an answer.

## Operation ids

A client that never heard an answer cannot tell whether the server acted. It sends the request
again under the same operation id, and the server acts on it once.

- Which requests: a new session (`POST /sessions`), a prompt (`/prompts`), an interrupt
  (`/interrupt`), a stop (`/stop`), a landing (`/land`), an answer to an agent's request
  (`/answer`), a pull request (`/pull-requests`) and its merge (`/pull-requests/merge`), and an
  export of a stale workspace (`/export`). Elsewhere the header is ignored.
- The id is the `Mend-Operation` header: 8 to 64 bytes of letters, digits, `-` and `_`. Any other
  value is refused with 400 before anything is done. A request without one works as it always
  did, and acts each time it is sent.
- Ids are the person's own: another person's request under the same id is new to the server.
- Access first. The server decides whether the person may make the request before it reads
  anything kept under the id, and decides again under the write's locks. A request refused there
  learns nothing about ids.
- What is kept, in the transaction that acted: the id, the route, a SHA-256 of the route, the
  thing it names and the body, and the ids of what the request made (the turn, the session, the
  landing, the request answered, the pull request, an export's workspace and branch) or what it found (an interrupt's `idle`, `settled` or
  `stopping`). Never the prompt or any other body, and never a secret. A deleted session's go with
  it.
- Only a request that took effect, or found nothing to do, is kept. A refusal (400, 401, 403, 404,
  409, 429) or a server error (5xx) keeps nothing, and the same id may be sent again once what
  refused it has changed.
- The same id with the same request is answered as the first was: the same status, and what the
  first made as it is now (the turn, the session, the landing). "Nothing to do" is answered again
  too, so an interrupt sent again never stops the next turn. An answer sent again is answered as
  taken, not as "no longer waits".
- The same id with another request is refused with 409 `operation_reused`.
- Requests under one id that arrive at once act once: each claims the id in the transaction that
  acts, a second claim waits for the first to commit and then acts on nothing, and the server
  answers it from what the first kept. `pkg/session/src/operation_tests.blood` explores it.
- Ids are kept for 7 days (`store.OPERATION_DAYS`). The retention thread forgets older ones, and a
  request sent again after them is a new one.
- `mend` makes one id for each command that changes something. It sends the request again under
  that id when the server cannot be reached or the connection breaks before the answer: three
  tries, one and then two seconds apart. Ctrl-C ends it at once.

## Events

`GET /sessions/{id}/events` streams a session's record as server-sent events: the SSE `id` is the
event's sequence number in the session, `event` its kind, `data` its JSON. Each kind has its own
shape in `pkg/api/src/events.blood`, and `api.read_event` reads one.

- A kind keeps reading as servers grow. A field added later has a default, so a row an older
  server wrote reads. A field a newer server adds is ignored. A word a field did not have before
  (an outcome, a decision, a state) is kept as the text it is and shown plainly.
- An event is broken only when a field every server writes is missing or has the wrong type.
  Every test database is read this way before it is dropped (`store.drop_scratch`), so an event
  any writer writes that a client cannot read fails the test that wrote it.
- A kind a client does not know is a newer server's: it moves its cursor past it and goes on.
  `mend` says once a command that the server is newer, on standard error, and with `--json`
  passes the event to standard output as it came.
- A kind a client knows and cannot read stops it before its cursor moves past it. `mend` exits 1
  and says which event it was and that the session goes on; `mend attach --json` shows the record
  as it is.
- The server reads a stream's events at most 256 and at most 1 MiB at a time, cut in the query;
  one event larger than that comes alone and whole.
- What changes besides turns is on the record too, each written in the transaction that changed
  it, once: `save.settled` (a stop's final save saved or not), `checkpoint.made` (with its
  `repository` for a session of several),
  `landing.started` and `landing.ended` (however the landing ended: the server's own steps, the
  node's word on its mark, or a machine that was lost), `pull_request.changed` (a pull request on
  GitHub, or a merge request on GitLab, as its `forge` says: made, refused, failed, being merged, or
  read again as merged or closed), `export.changed` (an export of a stale workspace asked,
  uploaded, exported, refused or failed, with its branch, its machine, its commit once made and
  why), and `workspace.placed`. Each that names a machine carries its name (`machine`) beside its
  id (`node`), as `workspace.removed` and `workspace.discarded` do: a person reads the name, never
  the id. Their reasons are
  the server's words for each state; what a machine, the store or git said stays on the thing's
  own route (`mend saves`, `mend land`).
- `turn.step` `{turn_id, step, words, name?, at?, of?}`: a step of the start a turn waits for, said
  as it begins, by the machine that runs it: `workspace` ("Preparing the workspace"), `code`
  ("Getting the code"; with several repositories, which one and of how many: "Getting the code:
  web, 2 of 3"), `agent` ("Starting the agent") and, once the agent has the prompt, `working`
  ("The agent is working"), said before anything of the turn the agent says. It is for showing
  only: nothing decides anything by it, a step may be said again when a start tries again, and
  none is said once the turn settled or of a workspace that is open already. A client shows
  `words`, whatever `step` is, so a step a newer server adds shows too; `mend` shows it on one line
  of standard error, replaced by the next and taken away when the agent says anything, and the
  console under the turn; a step that comes after the agent said something shows nothing. A start
  that fails names its step in the same words in the turn's reason: "the workspace could not be
  opened, in its step "Getting the code: docs, 2 of 3": …". An agent that never became ready says
  only that: "Codex did not start: …".
- `turn.model` `{turn_id, model, effort, ran_model, ran_effort}`: what a turn runs on as its agent
  says it, beside what its prompt chose ("" each for the agent's default), each time what it runs
  on changes; `ran_effort` is "" where the agent doesn't say it. `turn.queued` carries the turn's
  `model` and `effort` too; a session's start takes them (`SessionDraft`), a prompt changes them
  for its turn and the ones after (`PromptDraft`, left out: the session's stay), and `Session` and
  `Turn` say them (docs/blood-agents.md, "Model and effort").
- `session.renamed` `{title}`: the session's name, written when its owner renames it or its
  first prompt names it.
- `session.waiting` is written when the words a session waits with change, and only then,
  compared in the UPDATE itself. The words never hold what changes by itself, such as a count or a
  time.
- `repository.changed` `{url, words}`: the project's repository was given a new address that shares
  its history (`POST /projects/{id}/address`, docs/blood-projects.md), said in each of its sessions
  after the change. A workspace whose `origin` was an earlier address follows it at its next turn or
  start; each person is asked again whether their Git login may be used.
- `network.refused` `{turn_id?, host, code, count, words, command?, agent_own?}`: the session's
  workspace's proxy refused `host`, as Mend's own parser reads it, lowercased, whole (`""` for a
  name that isn't a host, never its bytes), in turn `turn_id` (left out outside one). `words` are a
  sentence alone; `command` is the command that helps, as a person types it, shown on a line of its
  own, and left out where none does. `code` is one of:
  - `not_listed`: an owner can allow it, with `command` `mend project network <project> allow
    <host>`, the project's name quoted for a shell;
  - `path_not_listed`: the host is listed for other paths;
  - `not_a_git_fetch`: only the project's repositories reach that host;
  - `git_push_refused`: pushes go from the server, `mend land`;
  - `never_reachable`: a private, link-local, loopback, metadata or this machine's own address,
    which no policy opens, so there is no command;
  - `git_login_needed`: a fetch of one of the project's repositories that went with no login was
    answered 401: the repository is private, or doesn't exist. `command` is `mend connect github`
    or `gitlab` (with `--host` for any host but github.com and gitlab.com) where the host's name
    says its forge; otherwise the words name `mend connect` and there is no command;
  - `repository_moved`: one of the project's repositories answered its `info/refs` with 301 or 308.
    `words` give its new address where it is a clean `https://` one, and `command` is
    `mend project address <id:…> <address>`, in both modes: the creator or an owner gives the project
    that address, which the server takes only if it shares the repository's history. Without an
    address, the words say to check it, with no command;
  - `more`: the last a turn says, past its bound (`NETWORK_REFUSED_PER_TURN`, 20); the next
    turn says what is refused in it again.

  Not every refusal is said: a connection a policy change closed is said as what its next try is,
  and a name or port that does not match its connection, the DNS port and a secret out of scope
  are not said at all, as no one can act on them. `count` is how many times the proxy refused that
  host and kind since it started, for a reader's own use, never in `words`.
  `agent_own` (`claude`, `codex`) marks a host the session's agent calls by itself, from the
  node's table of what each agent calls (`apps/mend-node/src/agent_hosts.blood`): a reader may
  show it quietly, but it is never a reason to hide it, as a person's own code may need the same
  host, and its `words` say so. Said once for each host and code in a turn, outside a turn once
  until the next; an `agent_own` host once in the whole session; a session that lives for weeks
  says a new refusal in each turn. `turn_id` is the turn it was refused in, or `""`.

## Session summaries

What a list of sessions shows, and how a page keeps it right without reading anyone's record
(`pkg/store/src/summaries.blood`, migrations 14 and 16):

- `GET /summaries?after=&limit=` is the person's sessions newest first, at most 500 a page, with
  `next` (the id to go on after) and `cursor`. A summary is a session's state, what it waits on,
  its last turn's outcome, its change's counts, its last landing, whether it worked on since its
  last landing that pushed (`since_landing`: its newest checkpoint is past the one that landing
  took, with another tree; false when no landing pushed, or when the newest checkpoint holds
  nothing new), its save (`not_saved`: its last save failed, and its work is at risk) and the
  person's own marks. A landed session that works on comes back to review by `since_landing`. It reads no content: no event,
  prompt, reply, diff, request text or reason. A test holds the plans of the list and of a look
  to that.
- `GET /summaries/feed?cursor=` follows the list from its cursor as SSE: `session.summary` (the
  row as it is: replace it) and `session.gone` (drop it), each frame's `id` the cursor to come
  back with (`Last-Event-ID`). A later frame for a session is never older than an earlier one, or
  than the list. A cursor from before a restore, or of another cluster, is `409 cursor_stale`:
  read the list again.
- A session is gone to those who saw it by its project when the project is made private (if it
  was made before then: one made in the private project they never saw, and hear nothing of,
  even coming back with an old cursor), and to everyone who could see it when it is deleted.
  Anyone else hears nothing of a session they cannot see: not that it changed, nor that it
  exists. A member removed, or whose sign-in or key ended, has the stream end at the next look.
- A waiting summary says who must act (`waiting_on`: `request`, `login` and `git_consent` its owner,
  `operator` whoever runs the server, `machine` a machine, `server` no one, `other` a reason this
  server does not map, never read as a machine) and why (`waiting_reason`, `session.waiting`'s
  code). A page works out "waiting on you" from those and who reads it. A restore that waits for
  the store to give back its files (`store_slow`, `server`) reads `waiting` though its turn was
  sent: said once, after its node's second miss or 5 s, in words with no time in them, and gone
  when the restore goes on or ends. So does a turn whose agent has finished while its checkpoint
  is still being saved 10 s after (`checkpointing`, `machine`): "the agent has finished; its
  checkpoint is being saved", said once, and gone with the turn's end. Every code `waiting_reason` says, and every `waiting_on`, are in
  the document's `x-mend-waiting`, written from `api.Waiting` (`pkg/api/src/waiting.blood`), the one
  place the codes live: the engine says a wait only with one of them, and the summary maps each by
  it. Not an `enum`: a newer server's code reads as text, never as an answer that does not decode.
- `POST /sessions/{id}/mark` marks a session done, or snoozed until a time, for the person only.
- `POST /sessions/{id}/title` `{name}` renames a session, for its owner only (`RenameSession`):
  `renamed`, or `unchanged` for the name it has. A session made with no name takes one from its
  first prompt, with no model pass (`api.name_from_prompt`: the first line of words outside a code
  fence; Markdown's line marks dropped only with a blank after them, emphasis only in pairs at a
  word's edges, backticks with what they hold kept; no control characters or marks that turn the
  text's direction; cut at a word within 60 characters and 200 bytes). A name that would not pass
  the route's own check is no name: a prompt never fails for its name. A name a person gave is
  kept.
  Either way the summary's `title` moves, and `session.renamed` `{title}` is on the record.
- `Me.single_organization` says a page need not name the organization.

How it holds:

- Every write of a column a summary reads moves a touch, by a trigger that names the columns it
  watches (`UPDATE OF`): a session's own (`touched_xid`; its turns, requests, checkpoints and
  landings move their session's), its project's (a name, sharing, a take-over; `hidden_xid` when
  made private), its owner's (a name), and a mark's. A test reads every column the summary SQL
  names and fails on one it does not list, and writes each one it lists to see the touch move.
- An event's write sets none of them: a reply's pieces move nothing but the record, and
  `activity_at` moves at most every 15 s. On one session, events a second were 6,768 with no
  summary and no triggers, 6,493 as built, and 6,245 touching the summary at every event (medians
  of five runs, a loaded machine).
- A cursor keeps the snapshot its last span read in (`xmax` and the transactions running then,
  at most 64 of them, past which only the oldest). A look reads the rows whose touch that snapshot
  could not see, each touch found by its own index, so a transaction that commits late is never
  missed, a long one does not make every look send again, and a look costs what changed: at
  10,000 sessions, 1.7 ms with one change and 1.2 ms with none, access checks included. A look
  sends at most 500 rows; a span of more goes on from the last it sent, keeping its first look's
  snapshot. Looks run with `jit` off, which cost fifteen times the query.
- A look decides access again with the facts as they are, taking no lock (`still_allowed`): it
  writes nothing, so it takes no transaction id and marks no row.
- A list is looked at when something a summary shows may have changed, at most every
  `FEED_LOOK_MS` (500 ms) unless its last look was a full page, and at the feeder's sweep every
  second, which catches the activity. A reply's pieces, items and usage wake only their session's
  streams, and a round looks at most four lists, so a busy session's text does not wait on them.
  With 20 lists open and 10 sessions streaming text, a feeder round took 2.3 ms on average and
  9 ms at worst; before, 16 ms and 25 ms, every list looked at every round.
- Locks: a writer of a session's turns, requests, checkpoints or landings takes the session's row
  first, then its things, and re-reads its project and owner under that lock (`hold`). A change
  of many sessions (a rename, sharing, a take-over) moves one project's or person's row and takes
  no session row, so it never waits on a writer the other way round. A race of renames against
  turns, landings and checkpoints on the same sessions shows no deadlock; touching the sessions
  themselves deadlocked at once.
- A cursor names the cluster (`pg_control_system()`, which an owner of only its database may
  call; where it is refused, the server's start time, so cursors go stale at each restart) and
  the server's generation. At start, under the migration lock, rows touched by transactions this
  cluster has not reached (a dump restored into another) are touched now and the generation rises.

## The record and the change, a piece at a time

- `GET /sessions/{id}/record?after=&upto=` is a span of a session's record as JSON, bounded as its
  stream is (256 events, 1 MiB; the first always comes whole): `events` (`seq`, `event`, and
  `data` as `x-mend-events` names it for that kind), `more` when the span holds more, and
  `last_seq`. With a turn's `first_seq` as `upto`, a page reads the turns it shows and older ones
  as it scrolls. `after` ahead of the record, or `upto` before `after`, is `400 invalid`, and so is
  `after`, `upto` or `turn` past 9223372036854775807 (the most the database holds): never wrapped.
- `GET /sessions/{id}/change?turn=` lists the files of the change, in git's order, at most 10,000
  (`cut` when there were more): `path`, `old_path` when renamed or copied, `status` (`added`,
  `modified`, `deleted`, `renamed`, `copied`, `type_changed`), `added`, `removed`, and `binary`. A
  path that is not UTF-8 is shown with its bad bytes replaced and its bytes in `path_hex`: never
  dropped. It is read from the same checkpoint as `diff`, with the same answers when there is none.
  When git's list of the files is more than 16 MiB it is `413 too_large` in words, never a change
  with no files.
- A session of several repositories has a checkpoint row for each repository, each with
  `repository`, and `bases` for where each started (docs/blood-repositories.md, "4. As built").
  Its `diff` is each repository's, every path under the repository's name, so `git apply` at the
  top of the workspace takes it, opening with lines `git apply` passes over: each repository
  `gone` (not in the workspace when it was saved) and the files in no repository. A repository
  really refused refuses the whole diff in words, with the command for the others. Its `change`
  gives what there is, each file with its `repository`, every repository's state in
  `repositories`, and `beside`. `?repository=NAME` is one repository's alone, with its own paths;
  `404 no_repository` for a name the session has none of.
- `GET /sessions/{id}/diff?path=` is one file's diff, at most 1 MiB (`413 too_large` past it: too
  large to show), by its path as the change lists it, percent-encoded; a renamed file's old path
  comes with it. A path that is not UTF-8 is `400 path_not_text`: the server's git takes text, and
  its diff is in the whole one. A path the change does not touch is `404 no_file`. Finding the file
  runs git's list of names only (a rename is found only over the whole change), then its diff.
- The change and diffs are made by git on API workers: 4 at once for everyone, and 2 for one
  person, so a page that asks for several files leaves others theirs. Past either it is
  `503 busy`, at once; try again in a moment.

## Terminals

A terminal is asked for, then opened (docs/blood-terminals.md). The wire is `pkg/api`'s
`terminal.blood`: the server, `mend shell` and the console read the same names.

- `POST /sessions/{id}/terminals` with `{rows, cols, attach?}` (rows 1–500, cols 1–1000) is the
  owner's alone, by key or signed in. It answers `201 {terminal, ticket, expires_in}`. `terminal`
  is 16 lowercase hex characters, the ticket 64, and the ticket opens the terminal once within
  `expires_in` (30) seconds. Its refusals each have a code: `401 unauthorized`, `403 not_owner`
  (someone who reads the session; anyone else is `404 not_found`, as every session route answers),
  `403 origin` (a request of another site with the sign-in), `404 no_terminal` (an `attach` that
  names no open terminal of this session and incarnation; a detached one is attached to again), `409 not_running`, `409 too_many` (4 for
  a session, 64 on the server, unused tickets counted), `400 size`. A server started with the test hook
  `MEND_SERVER_TEST_TERMINALS` answers with a stand-in shell and no node, and refuses with
  `503 stand_in` once a node connects.
- `GET /sessions/{id}/terminals` lists the open terminals, newest first, detached ones among
  them: `terminal`, `attached`, `opened_at`, `last_key_at`. A page reloaded finds its ids here.
- `POST /sessions/{id}/terminals/{terminal}/close` ends one, attached or detached: its shell stops.
  `200 {result: "closed"}`, or `404 no_terminal`. Its access is the `POST`'s.
- `GET /sessions/{id}/terminal` is the WebSocket (version 13). Its `Sec-WebSocket-Protocol` offers
  `mend.terminal.v1` and `mend.ticket.<ticket>`, and its credential is the one that asked for the
  ticket: the same key, or the same cookie from an `Origin` the server is reached at. The 101
  answers `mend.terminal.v1` alone. Anything else is `403 ticket`, and the ticket is spent whatever
  was wrong.
- Binary frames are terminal bytes, both ways: at most 64 KiB from a client (more closes 1009), at
  most 32 KiB from the server. Text frames are one JSON object each: `{"t":"resize","rows":R,"cols":C}`
  from the client; `ended` (`why`: `exit` with its `status`, `idle`, `stopped`, `moved`, `access`,
  `replaced`), `skipped` (`bytes`, where output was cut), `replay` (`bytes`, before the shell's
  recent output on an attach: the client resets its screen first) and `live` (after it: what
  follows is the shell's as it comes) from the server. A client's frames are masked and whole; anything else closes 1002.
- A client's close frame of 1000 closes the terminal on purpose: its shell stops. Any other close,
  or a connection lost, only detaches it, and its shell runs on.
- Each ending closes with its own code: 4000 `exit` (reason: its status), 4001 `idle`, 4002
  `stopped`, 4003 `moved`, 4004 `access`, 4005 `replaced` (one viewer at a time: a newer attach
  takes it over once its own connection opens, with its replay the first time; until then, and if
  it never opens, the viewer before goes on). 1001 is the server stopping, and 1011 its own failure. The server pings every
  25 s and lets go of a viewer it has not heard from in 60 s.
