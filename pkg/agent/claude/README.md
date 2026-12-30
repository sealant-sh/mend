# agent.claude

Pure stdin/stdout adapter for Claude Code in stream-json (`claude --print --input-format
stream-json --output-format stream-json`), checked against transcripts of the real Claude Code
2.1.358 (`src/recorded_tests.blood`, recorded against a stand-in API with a made-up key). It has
`caps: []`; the caller owns the process, its pipes, persistence and time. See
`docs/blood-agents.md`.

1. `argv(program, session, resume, ask)`: the flags Mend runs Claude with. A new conversation has
   an id the caller chooses (`--session-id`); `--resume` opens it again.
2. `State.new(key)`, then `open(session)`: an `initialize` control request, whose answer says
   Claude loaded the conversation (`SessionReady`). A resume of one the home does not hold fails
   the open.
3. `start_turn(text, uuid)`: one user message whose uuid is the caller's turn id. Claude's echo
   (`isReplay`), its `command_lifecycle` start, or its `result` naming the uuid acknowledges it
   (`TurnStarted`); only the `result` naming it ends it (`TurnEnded`).
4. `interrupt(uuid)`: a control request; the turn's result ends it, interrupted.
5. `can_use_tool` is `RequestOpened`: `AskUserQuestion` a question, anything else an approval.
   `answer(id, answer)` writes the control response once.
6. `feed` takes any chunk boundaries; a line is at most 64 MiB, and an overlong one is dropped
   through its newline with one error. `finish` on EOF says what is left unknown.

Items: text and thinking blocks, streamed and whole; tool calls (`tool_use`, kind by tool: Bash
is a command, Write and Edit a file change, TodoWrite and ExitPlanMode a plan) and their results;
a block of a type no version knows is `other`, kept with its JSON. Usage and a refused login
(`api_error_status` 401 or 403) come from the result.
