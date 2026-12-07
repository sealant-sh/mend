# Drive a session from an ACP tool

`mend acp` is an Agent Client Protocol agent: bb, Paseo and Zed start it and speak JSON-RPC to it on
stdin and stdout. A thread's first prompt hands the tool's folder off into a new session (as
`mend handoff` does, held), starts the agent in conversation mode with no prompt and sends the
prompt as its first turn; later prompts are turns of their own (`queue: true`, a `clientMessageId`
each). Items stream back as ACP updates, approvals as `session/request_permission`, and
`session/cancel` interrupts the turn. Closing stdin or SIGTERM ends the process and never stops the
session. `mend acp sessions` lists the ACP sessions this machine opened.

## Sub-features

- `acp-initialize` answers protocol version 1, `loadSession`, `sessionCapabilities.list` and
  `.resume`, one sign-in method `mend-login` ("Run `mend login` in a terminal") and, when the client
  says it can run the agent in a terminal, `mend-login-terminal` with `args: ["--login"]`.
- `acp-new` creates nothing on the server and answers a local id `mend-acp-<uuid>` with four config
  options: Model, Thinking, Mode (`default`, `plan`) and Ask before acting (`bypass`, `ask`).
- `acp-first-prompt` shows one tool call `Starting the Mend session` (`toolCallId`
  `mend-start:<local id>`), its steps as text, closed `completed` once the turn runs; the session
  appears in `mend sessions` as `handed off from <host>`.
- `acp-stream` turns items into updates: words as `agent_message_chunk`, reasoning as
  `agent_thought_chunk`, a command as a `tool_call` of kind `execute` titled with the command and
  its output as text, an edit as kind `edit` with its path under the tool's folder as a location, a
  `diff` or the unified diff as text, and `rawInput.filePath` / `oldString` / `newString` /
  `unifiedDiff`.
- `acp-approval` asks a pending approval as `session/request_permission` on the item's tool call,
  options `allow_once`, `allow_always`, `reject_once`; the answer reaches
  `POST /requests/:id/respond`. Needs Ask before acting on.
- `acp-cancel` answers the running prompt `{ "stopReason": "cancelled" }` within 3 seconds of
  `session/cancel`.
- `acp-stopped-start` a first prompt stopped as bb stops it (cancel, SIGTERM 4 s later, SIGKILL 1 s
  after), at any moment of the handoff, leaves the thread's next prompt in the same folder exactly
  one more session to run in, never a held one with no agent. With the folder changed meanwhile, the
  session the turn runs in holds the folder as it is now, the stopped prompt's session is stopped,
  and one tool call `Started from your folder as it is now` says so. That holds when Mend answered
  the stopped prompt inside bb's grace too. A SIGTERM while Mend has not answered the upload ends
  `mend acp` at once, with no SIGKILL needed.
- `acp-load` replays the session, user messages first in each turn, before it answers
  `session/load`; `session/resume` answers with no replay.
- `acp-list` lists, with `cwd`, the conversation sessions of the folder's project (Mend session ids)
  and, without, this machine's ACP sessions (local ids).
- `acp-exit` exits 0 when stdin closes and on SIGTERM; the session goes on.
- `acp-status`: `mend acp status <acp-session-id> [--json]` or
  `mend acp status --client <c> --thread <id> [--json]` answers, in the v1 envelope, `no-session`
  (no row, or a row with no Mend session yet), `gone` (the session's read is NotFound) or
  `attached`: the session (title, status, ask, failure, activity, `turnOpen`), the change (files,
  additions, deletions, open comments), previews and Services each with a state and an absolute
  http(s) URL without userinfo, and links to the session page and its `/change` view. Fails
  `signed_out`, `other_server`, `unreachable` (10 s), `refused` or `registry`. A Mend session id
  with no row is read as an imported session. `--no-line-counts` leaves out the line counts (a git
  run on the server) and takes `files` from Mend's last count. Each Service carries `reach` (`link`
  with a non-loopback `url`, `tunnel` with `connect: "mend service connect <name>"`, or `none`),
  from Mend's `serviceReach` for a client off the Mend host; `linksReach` is `this-machine` on a
  loopback server. A command's text in `ask`/`activity` is null, and both plain and JSON output pass
  the CLI's redactor (bearer, `mak_`, `mdt_`, `mel_`, `meg_`). The plugins parse it (`paseo.md`).
- `acp-harnesses`: `mend acp harnesses [--json]` lists what `--with` takes, Mend's
  `CONVERSATION_HARNESSES` (claude, codex, antigravity), and the default (claude); `--with pi` or
  `--with opencode` is refused before anything starts.

## How to get to it (user POV)

- A tool's custom ACP agent whose command is `mend acp` (bb's `customAgents`, Paseo's
  `agents.providers`, Zed's `agent_servers`), opened on a checkout of an adopted project.
- CLI: `mend acp sessions [--thread <id>] [--json]`, `mend acp status <id> [--json]`.

## Driving it with verify

- `.agents/skills/verify/scripts/acp-client.mjs` is a scripted ACP client: it starts
  `<mend> acp --with codex --client verify` in a checkout and runs initialize, new, Ask before
  acting on, a prompt that writes a file and runs a command (approving each request), a second
  prompt stopped mid-command by `session/cancel`, stdin closed, then a new process that loads the
  session, lists it both ways and is stopped with SIGTERM. Between them it checks the live copy
  (live-copy.md `live-copy-acp-folder`, `live-copy-kept`, `live-copy-catch-up`): the first prompt's
  file in the checkout within 5 s of the turn's last write, a local edit kept aside before a second
  prompt's edit, and a process killed mid-command whose session's later write lands once a new
  process loads the session. It writes `transcript.jsonl` (every line, both ways) and
  `observations.json` into `--out`, prints `seen · <step>` or `NOT SEEN · <step>` per step, and
  exits 1 when a step did not see what it expects.
- It needs a real agent turn, so it runs on a check VM (`real-agent-turn`):
  `node acp-client.mjs --cwd <clone of the project's origin> --out <dir> --mend "<the CLI under test>"`,
  with that CLI signed in as the box's account.
- `--stop-at <ms>` or `--stop-on-upload <the CLI's XDG_STATE_HOME>`, with `--change-folder` or
  `--sigterm-on-upload`, runs bb's Stop of a first prompt instead (`acp-stopped-start`): the prompt,
  `session/cancel` after `<ms>` or as the upload starts, SIGTERM and SIGKILL as bb sends them (or
  SIGTERM at once), then a new process of the same thread prompts again. It counts the project's
  sessions before and after with `mend sessions --all --json`, and with `--change-folder` reads the
  edited file back from the session the turn ran in (`mend pull`).
- `packages/acp/test/agent.test.ts` drives the same flow against an in-memory Mend, Claude and Codex
  item shapes included; `packages/acp/test/kill.test.ts` SIGKILLs real `mend acp` processes at each
  point of a first prompt's handoff.

## Gotchas

- The folder must be a checkout whose origin is an adopted project's origin, with
  `origin/<default branch>` fetched: a fresh `git clone` of the origin is one.
- Approvals only appear with Ask before acting on; Mend's conversations run without asking by
  default.
- The first prompt waits for the workspace to start: on Boat the turn can take minutes to begin.
