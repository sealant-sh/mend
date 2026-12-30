# agent.codex

Pure stdin/stdout adapter for Codex app-server's JSON-RPC v2 API, checked against the installed
`codex-cli 0.180.0` schema and the Codex protocol source. Both `agent` and `agent.codex` have
`caps: []`. The caller owns transport, processes, persistence and timeouts.

1. Construct `State.new(key)` with a fresh secret `std.crypto.SipKey` supplied by the host.
2. Call `start_thread(cwd)` or `resume_thread(thread_id, cwd)` and write `Request.bytes` to stdin.
3. Pass stdout bytes to `feed`. Write `Output.bytes` to stdin and handle `Output.events` in order.
   The initialize reply produces `initialized` and the thread request. `SessionReady` comes from
   the thread request's own reply. Resume asks Codex to leave the stored turns out.
4. After readiness, call `start_turn(text)`. Keep its `Request.id`. `TurnStarted.request_id`
   acknowledges precisely that request. Only one start can be pending or active at a time.
5. Use `steer(turn_id, text)` or `interrupt(turn_id)` for the acknowledged active turn. Interrupt's
   empty reply is not a terminal event; wait for `TurnEnded`.
6. Answer `RequestOpened` (an approval, or `item/tool/requestUserInput`'s questions) using its
   exact string or numeric ID and `answer`. Codex's own error reply to a start is `TurnRefused`;
   a reply that cannot be read is a `ProtocolError`, whose outcome is unknown.
7. Call `finish` on stdout EOF. It reports incomplete records, outstanding requests and an active
   turn with unknown completion. Subsequent writes fail with `Closed`.

`Request.bytes` and `Output.bytes` are complete newline-terminated frames. Feed accepts arbitrary
chunk boundaries, including inside UTF-8. A record is limited to 64 MiB by default,
excluding the newline, because one finished item can hold a whole command's output.
An overlong record produces one error and is discarded through the next newline; parsing then
continues. Pending requests, approvals and completions arriving before their reply are each
limited to 128. Unknown notifications are ignored and counted with a saturating counter; an item type no
version knows is kept as `other` with its type, never dropped. Unsupported server requests get JSON-RPC `-32601` and a protocol error. Required fields
used by the adapter are validated; optional protocol fields it does not use are left uninterpreted.

Turn lifecycle events describe **acknowledged client starts**. A `turn/started` notification never
acknowledges a request. Completions observed while a start waits are held by provider turn ID, and
only the ID in that start's own successful reply can release its completion. Unrelated or duplicate
completions never settle it. Items retain their explicit provider turn IDs even if they precede the
reply. Consumers must associate them by that ID, not whichever request happens to be pending.
The request correlation transition is explored with `verify`, including a planted provisional-bind
bug that the model must catch.

A rejected or malformed reply emits `ProtocolError` with that request's ID. In particular, a
malformed start reply or EOF provides no delivery acknowledgement. Do not retry such a prompt
automatically: this adapter cannot determine whether Codex took it. Discard a failed initialization
state and create a fresh adapter for a fresh app-server connection. The caller must enforce its own
request timeouts and transport delivery guarantees.

Messages and reasoning expose their snapshot text; commands expose aggregated output. Every item
also retains its complete original JSON in `Item.data`, including command details, file patches and
tool results. Command and file approvals support accept, accept for session, decline and cancel.
There is no image/audio input, permission-policy configuration, dynamic tool execution, provider
login or process management here.

`src/fixtures_tests.blood` holds one real 0.180.0 exchange with its ids, times and paths replaced, and
synthetic transcripts based on the schema: normal
text, approvals, interruption, failure and resume, plus reasoning, file and tool items. The tests replay the transcripts, split a Unicode transcript at every
byte position, feed single bytes, and exercise malformed, deeply nested, overlong and truncated
records. A taped property mixes random bytes with truncated transcript prefixes and checks bounds.
Approvals, interruption, failure and resume have not been recorded from a live Codex yet.
