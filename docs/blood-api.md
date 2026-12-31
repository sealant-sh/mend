# Mend in Blood: the API's promises

What a client of `mend-server` may count on beyond the shape of each route (`pkg/api`). Access is
`docs/blood-access.md`'s.

## The API document

`docs/api/openapi.json` (OpenAPI 3.1) says what each route takes and answers, and is written from
the code that serves it, so it cannot say otherwise:

- `api.contract(route)` is one match with no default arm: each route's path id, query, headers
  (`Mend-Operation`, `Last-Event-ID`), body, answers by status and the error codes each status may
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

## Operation ids

A client that never heard an answer cannot tell whether the server acted. It sends the request
again under the same operation id, and the server acts on it once.

- Which requests: a new session (`POST /sessions`), a prompt (`/prompts`), an interrupt
  (`/interrupt`), a stop (`/stop`), a landing (`/land`) and an answer to an agent's request
  (`/answer`). Elsewhere the header is ignored.
- The id is the `Mend-Operation` header: 8 to 64 bytes of letters, digits, `-` and `_`. Any other
  value is refused with 400 before anything is done. A request without one works as it always
  did, and acts each time it is sent.
- Ids are the person's own: another person's request under the same id is new to the server.
- Access first. The server decides whether the person may make the request before it reads
  anything kept under the id, and decides again under the write's locks. A request refused there
  learns nothing about ids.
- What is kept, in the transaction that acted: the id, the route, a SHA-256 of the route, the
  thing it names and the body, and the ids of what the request made (the turn, the session, the
  landing, the request answered) or what it found (an interrupt's `idle`, `settled` or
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
  it, once: `save.settled` (a stop's final save saved or not), `checkpoint.made`,
  `landing.started` and `landing.ended` (however the landing ended: the server's own steps, the
  node's word on its mark, or a machine that was lost), and `workspace.placed`. Their reasons are
  the server's words for each state; what a machine, the store or git said stays on the thing's
  own route (`mend saves`, `mend land`).
- `session.waiting` is written when the words a session waits with change, and only then,
  compared in the UPDATE itself. The words never hold what changes by itself, such as a count or a
  time.
