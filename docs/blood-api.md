# Mend in Blood: the API's promises

What a client of `mend-server` may count on beyond the shape of each route (`pkg/api`). Access is
`docs/blood-access.md`'s.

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
