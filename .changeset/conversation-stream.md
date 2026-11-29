---
"@sealant/mend": minor
---

A session's conversation now has a live stream of its own, `GET /api/sessions/:id/stream`: the words
an agent writes reach it the moment the agent sends them, from the server's memory, with no database
write or read per word. A reply that streams is now saved a few times a second instead of once per
word, and still in full the moment it finishes, a request opens, or the agent stops. A client that
reconnects carries on from the last event it heard, and is told to read the conversation again when
the server no longer has what it missed. `GET /api/events` now numbers its frames and says why a
client should read everything again: it has just reconnected, the server lost or regained its
database connection, or the client fell behind. Each account may hold 24 conversation streams
(`MEND_BUDGET_ACCOUNT_CONVERSATION_STREAMS`).
