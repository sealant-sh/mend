# Phase 4.1c: agents and their logins

Status: built, 30 December 2026. Ticket SLNT-1792. `docs/blood-phase4.md` is the plan; this file
is what piece 4.1c built against it: the agent interface with Codex and Claude Code behind it,
what a person sees of a turn, what an agent asks of the person, a person's logins, the one
refresher, and where a login sits. It lists the scenarios of today's Mend it ports and those it
leaves, the choices it made where the plan left one open, and where the plan turned out wrong.

## What it is

```text
 CLI / API                 server                               node                       workspace
 ─────────                 ──────                               ────                       ─────────
 mend connect   ──► POST /logins: checked, sealed (agent_logins)
 mend claude    ──► session (agent, approvals) ── Run ──────►  slot: Adapter (codex |      claude --print
 mend answer    ──► POST /sessions/{id}/answer                   claude), one process,      stream-json, or
                    engine: Login before Run ─── Login ─────►    its inputs replayed        codex app-server
                    agent_requests, answers ──── Answer ────►    at the same points    ◄──► files: a copy that
                    the record: turn.item,  ◄── Item, Usage,                                cannot refresh, or
                    turn.request, ...           Request, ...    proxy: placeholder ─► value  a placeholder
                    refresher thread: Codex's own refresh, in a directory that outlives a crash
```

- **`pkg/agent`**: one vocabulary for every agent: `Event`, typed `Item`s (`message`, `reasoning`,
  `command`, `file_change`, `tool_call`, `plan`, and `other` for one no version knows), `Usage`,
  `RequestOpened` with `Ask` (`approval` or `question`) and `Question`s, `Answer`, and `Outcome`
  with a login refusal said by its structure. A refusal (`TurnRefused`: the agent's own no to a
  start) and an unknown (`ProtocolError`: an answer that cannot be read, or the end of output)
  are two events that cannot be mixed up.
- **`pkg/agent/codex`**: Codex 0.180.0's app-server, as before, now mapping every item type of the
  schema (an unknown one is `other`, never dropped), plans (`turn/plan/updated`), usage
  (`thread/tokenUsage/updated`), questions (`item/tool/requestUserInput`), and `unauthorized` or a
  401 in `codexErrorInfo` as a refused login. A 403 fails the turn and leaves the login as it is:
  a provider answers 403 for a model the account may not use too, and none of the recordings
  showed which a refused login gives. Claude's `api_error_status` is read the same way.
- **`pkg/agent/claude`**: Claude Code 2.1.358 in stream-json, pure, new. See below.
- **`pkg/agent/replay`**: replay agents, scripts that play both protocols with no login and no
  provider. They are not real agents. Every workspace suite runs them, and
  `mend server start --replay-agents` runs them in place of the real ones, for building a client.
  In a session asked before it acts, a prompt saying `tool` has each ask to run a command, as the
  real one asks (Codex's `item/commandExecution/requestApproval`, Claude's `can_use_tool`), and
  act on the answer: accepted, it runs; accepted for the session, it runs and is not asked again;
  declined, it does not and the turn goes on; cancelled, the turn ends.
- **`apps/mend-node`**: `agents.blood` is the one face the node drives (`Adapter`); `drive.blood`
  drives either agent; the slot keeps requests and answers on disk and the login in memory.
- **`pkg/session/request.blood`**: what the node does with a request and its answer, one pure
  transition with a `verify` model (`request_tests.blood`) and a planted bug.
- **`apps/mend-server`**: `logins.blood` (sealing, checking, placement), `refresher.blood` (the one
  refresher), the engine's `Login` and `Answer`, the routes; `pkg/store` `logins.blood`,
  `requests.blood`, and migration 9.
- **`apps/mend`**: `mend claude`, `mend answer`, `mend connect`, `mend logins`, and the stream's
  items, usage and requests.

## Today's Mend: the scenarios ported, and those left

Read from `origin/main` (Mend `packages/agent-protocol`, `packages/sessions`,
`packages/domain/src/workbench/harness-launch.ts`, `apps/cli/src/claude-setup-token.ts`, ADRs
0005, 0008, 0018) and sealant's refresher (`apps/worker/src/workers/refresh-claude-sessions.ts`,
the keep-fresh worker), before the code.

Ported, each with a test named for it:

| Scenario | Here |
| :--- | :--- |
| Claude in `--print` stream-json, `--permission-prompt-tool stdio`, `--include-partial-messages`, a new conversation by `--session-id`, resumed by `--resume` | `agent.claude.argv`; recorded transcripts |
| A turn is one user message; its `result` ends it; `terminal_reason` `aborted_streaming`/`aborted_tools` is interrupted | `claude_tests`: "a recorded interrupt" |
| `can_use_tool` is the approval; `AskUserQuestion` is a question answered with `updatedInput.answers`; accept for session adds a session rule | `claude_tests`, the contract suite |
| An unsupported control request is refused at once, never left waiting | "a request with no turn is denied at once" |
| A connection failure is said by its structure (`api_error_status`), never by the text | "a refused login is said by its status" |
| Bash output comes as the tool result's stdout and stderr | "a recorded session of three turns" |
| Usage from the result: input, output, cache read and written, thinking | ditto |
| A prompt reaches the agent at most once; a turn whose delivery cannot be known ends interrupted, never sent again | the crash suite, run for Claude (`MEND_TEST_AGENT=claude`) |
| Codex's approvals and questions, accept for session, decline, cancel | `codex_tests` |
| A turn's text streams; several messages are set apart by a blank line | the node, unchanged, both agents |
| Copies of a subscription cannot refresh: Codex's refresh token a fixed placeholder | `codex_copy`, the refresher test |
| One refresher: only the server, one refresh at a time (a claim on the row), the refreshed login kept before anything else | `refresher.blood`, "one refresher" |
| A refreshed copy is put into running workspaces without a restart | ditto: "the running workspace was given the refreshed copy" |
| A refused refresh marks the login, says it to its person, and turns wait with words | ditto |
| Claude by a setup token (`claude setup-token`), never refreshed; either agent by an API key; a key's custom endpoint (`ANTHROPIC_BASE_URL`; Codex's `-c model_providers…` overrides, never `config.toml`) | `placement` |
| A login of one person is never placed for another's session | the agents test: Bob waits for his own |
| A login never reaches argv, a log, a record or a capture | the agents test's searches; `HOME_NEVER` |
| Connecting narrows a Codex login to what Codex needs | `narrow_codex` |
| `mend connect codex` makes a login of Mend's own (`codex login --device-auth` in a directory of its own), never the laptop's | `mend connect` |

No longer apply, and why:

| Scenario | Why not |
| :--- | :--- |
| A dedicated Claude subscription grant refreshed by a sweep that spends an inference turn | ADR 0008's 2026-12-23 amendment: Claude is a setup token, which never refreshes |
| Reading copies back from workspaces, newest wins | No copy can refresh, so none is newer |
| Organization keys | Withdrawn by ADR 0025 |
| Shared control, a turn billed to its sender, per-person homes | Left out of Phase 4 (`docs/blood-phase4.md`) |
| Steering a running turn (`turn/steer`, Claude's `priority: "now"`) | Not asked of this piece; `agent.codex` keeps `steer`, unused |
| Plan mode, model and effort per turn, MCP servers, background tasks, monitors, wakeups, sub-agents | Left for later by the brief; their items come through as `tool_call` or `other` |
| The terminal (TUI) harness and its hooks | Terminals come with the web console (4.2a) |
| Inference passes (tours, names, suggestions) on a person's login | No inference passes in Blood Mend yet |
| `--use-my-login` and the Keychain | `--from-file` covers a file; Linux only for now |

## Recorded transcripts

`pkg/agent/claude/src/recorded_tests.blood` holds five transcripts of the real Claude Code 2.1.358,
recorded on this machine against a stand-in for the Anthropic Messages API with a made-up key, in
a throwaway home, so no real login was read or used: three turns with a Bash call, a question and a
file write (bypass mode); the same in `default` mode, where the write asks for approval; an
interrupt mid-stream and the turn after it; a resume of the first conversation; and a resume of a
conversation the home does not hold. What they showed, which the adapter rests on:

- Claude echoes each user message with its `uuid` and `isReplay: true`
  (`--replay-user-messages`), and `command_lifecycle` names it `started`: either acknowledges the
  turn. Its `result` carries `user_message_uuid`: the turn it ends, exactly.
- `AskUserQuestion` comes as `can_use_tool` even under `bypassPermissions`; an answer is `allow`
  with `updatedInput.answers` keyed by the question's words.
- `initialize` is answered only once `--resume`'s conversation is loaded; one that is not there
  gives a `result` (`error_during_execution`) and Claude exits.
- A setup token in `CLAUDE_CODE_OAUTH_TOKEN` is sent as `Authorization: Bearer <token>` and nothing
  else.

Codex's transcripts are the ones `agent.codex` had; the new item types, usage, plan and question
shapes come from `codex app-server generate-json-schema` of the installed 0.180.0.

## Requests

An agent that asks waits for the person: on the record (`turn.request`), in the CLI
(`? the agent asks…`, `mend answer`), in the session's detail (`requests`), through a node that
restarts, and for a stated time.

- **Mend's own id, bound to the process.** A request is named `<process>/<the agent's id>`
  (`request_key`). Codex numbers its requests afresh in each process, so a later process can ask
  another under the same number; the answer to the first never reaches it.
  `session.NodeRequest.apply` is the one transition (`Open` → `Answered` → `Done { delivered }`),
  and `request_tests.blood` explores an answer racing the process that asked ending, with a
  planted bug (a node that knows a request by the agent's number alone) that it catches.
- **On disk before it is given.** The node keeps the answer in `state.json` (`answered`), then
  records the input at its point of the output and writes it, then logs `Answered`. A node that
  stops between the write and the log finds the input recorded and says it was delivered; one that
  stops before the write gives it on its next run.
- **A repeated answer is the first.** The server takes one answer (`409` after); the node says
  again how the first went.
- **The deadline.** A request waits a day (`MEND_SERVER_REQUEST_WAIT_S`), as long as the idle stop
  gives a session, then the server declines it in the person's stead and says so on the record
  (`turn.answer`, `by: server`, "nobody answered by … so the server declined it"). A turn that settles,
  however it does (the node's word, a move off a lost machine, a stop), closes its requests that
  still wait, open or answered (`turn.request_closed`, in `write_turn`), and only answers of
  running turns are given to nodes (`answers_due`). So a lost machine leaves no request waiting,
  and no answer stuck behind one. The two clocks agree: a request belongs to a
  running turn, and the idle stop never stops a session with a turn that has not settled, so a
  session waiting on its person is never stopped as idle; its idle time starts again when the turn
  settles, and when its person answers. (Before this change, a turn the node's log settled did not
  start it again, so a turn that waited a day would have been stopped as it ended.) Neither agent was seen to give up on a request of its own: none of the recordings
  shows a limit, and neither Codex's schema nor Claude Code's flags name one; it is not known
  from a real run what a person sees if one does (its turn would end, and the request close with
  `turn.request_closed`).
- **What an agent may do unasked.** Today's Mend's default holds: the workspace is the sandbox, so
  Codex runs with `approval_policy = "never"` and Claude with `bypassPermissions`, and an approval
  an agent asks for anyway is declined. Questions always reach the person. `mend claude --ask` (and
  `mend codex --ask`, `approvals: true` on the API) has the agent ask before it acts.
- **Who may answer.** The session's owner. Access (#2279) has `AnswerRequest` for it; until the
  two meet, the store's owner check is it, and anyone else's answer reads as missing.

## What a person sees of a turn

Typed items on the record, the same for both agents: `turn.item` (`message`, `reasoning`,
`command` with its line and output, `file_change` with its paths, `tool_call`, `plan` with its
steps, `other` with the agent's own name for an item no version of Mend knows), `turn.usage`, and
the request events. Text still streams as `turn.text`. An item's text and its original JSON are
each kept up to 64 KiB, and an item cut to fit says so (`cut`). The CLI prints the reply on
standard output and a line for each item on standard error (`· ran: …`, `· changed: …`), the
tokens at the end, and an event kind it does not know as such; `--json` carries each event's data
whole.

## Model and effort

A session's model and effort are chosen at its start (`SessionDraft.model`, `.effort`) and changed
by a prompt for its turn and the ones after (`PromptDraft.model`, `.effort`; left out, the
session's stay). "" each is the agent's default; `mend codex|claude|send --model M --effort E`,
with `default` for "". A queued turn keeps what its prompt chose. Names are checked as text
(`api.model_problem`: at most 100 bytes of letters, digits and `._:/@+-[]`, as Claude Code's own `sonnet[1m]`) and never put on a
command line; whether the agent has one is the agent's to say.

What the pinned agents say of it, read with no real login (Codex's schema generated with an empty
`CODEX_HOME`; Claude run with a scratch home, an `apiKeyHelper` that prints a made-up key, and
`ANTHROPIC_BASE_URL` at a port nothing listens on):

- **Codex 0.180.0.** `model/list` gives each model's `model`, `displayName`, `isDefault`,
  `hidden`, `defaultReasoningEffort`, `supportedReasoningEfforts` and `inputModalities`. `turn/start`
  takes `model` and `effort`, kept "for this turn and subsequent turns", so leaving one out never
  brings back the default. What runs is what `thread/settings/updated` says (`model`, `effort`), and
  `model/rerouted` (`turnId`, `toModel`) when the provider moves a turn. A Turn carries no model.
- **Claude Code 2.1.358.** `initialize`'s answer carries `models` (`value`: default, opus, fable,
  sonnet, haiku; `resolvedModel`; `displayName`; `supportedEffortLevels`). `set_model` takes an
  alias and answers the name it resolved; a model it doesn't know it asks the API about (offline:
  "Network error · model not changed"). `apply_flag_settings` `{effortLevel}` answers success even
  for an effort it doesn't know, and keeps the one it had; `null` puts back its default.
  `get_settings` says what it applies (`applied.model`, `applied.effort`). Each main-agent
  message carries `message.model` with `parent_tool_use_id` null; a subagent's carry the call that
  made it, and Claude Code's own the model `<synthetic>`.

What Mend does with it:

- **Nothing chosen sends nothing.** With "" for both and nothing sent on this process, Claude is
  sent the prompt alone and Codex a `turn/start` with neither, so a repository's own
  `.claude/settings.json` or Codex config stands: `set_model "default"` was measured to override a
  repository's `haiku` with `opus`.
- **Each process is told again.** A new process (restart, another machine, a resumed conversation)
  knows nothing of the last one's. Claude's first change on a process first reads what it applies
  on its own (`get_settings`); "" later goes back to that model by name, and to `effortLevel: null`.
  Codex names both in every `turn/start` once anything was chosen: "" is, on a thread this process
  started, what `thread/start` answered; on a resumed thread, the model its `model/list` marks
  default with that model's default effort, but only when the session chose something before
  (`Run.named`, from its turns): a session that never chose sends nothing there either, and
  doesn't wait for the list. A resumed thread that is named is ready only once the list answered
  or failed, as resume may bring back the thread's last model (a rollout needs a real turn, so what
  it does can't be seen offline); when the list fails, Codex's own default stands.
- **A choice an agent doesn't take never runs on another model.** Claude's refusal, or an applied
  model or effort other than the one chosen (the prompt goes only once `get_settings` agrees), or
  Codex's refusal in `turn/start`, or Codex's default asked for when it is unknown, fails the turn in
  the agent's own words, and its prompt is not sent. The choice stays the session's, so the words
  end with the way out: `mend send <session> --model default --effort default`, as do a turn's
  later failure over its model (the reason names it, or says "model"). A choice half taken (Claude
  took the model, then not the effort; a stop between the steps) leaves the process naming both
  and checking on every turn until a check agrees; Claude's own model is read once per process,
  before anything is set. Codex, once anything was named on a process, goes on naming, also after
  a refusal, as a refused start may have left the thread changed. An effort the new
  model lacks is the agent's to refuse, the same way. A provider's reroute is not a refusal: the
  turn goes on, and what ran is shown.
- **What ran** comes back as `Body.Ran` and `turn.model` (`model`, `effort`, `ran_model`,
  `ran_effort`), each time it changes: Codex's thread settings and reroutes; Claude's applied
  settings when it takes a turn it set, then the main agent's own messages. `mend --json` passes
  `turn.model` on. The console says what ran under the first turn that says it, and again only when
  it changes; and what was asked for only when that isn't what ran (a reroute, another effort),
  never for an alias the agent resolved (`sonnet` for `claude-sonnet-5-6`).

### An agent's list of models

Each agent says which models it has for the login, as it opens: Claude Code in its `initialize`
answer (`models`, with `claude_code_version`), Codex in `model/list` (its version from
`initialize`'s `userAgent`). The adapters give it as `ModelsListed`: each model's id, its name for
people, the efforts it takes and its own, and which is the default. Codex's hidden models are left
out of the list (a turn may still name one); Claude's `default` entry is named by the model it
resolves to ("Opus"), as its own name says only that it is the default. An entry that cannot be
read is left out, never the list.

- **The node** holds each entry to `nodeproto.model_option_ok` before it sends
  `ToServer.Models` (nodeproto 32): an id a turn could name, a name for people of at most
  `MAX_MODEL_SHOWN` bytes with no control character and no mark that turns text around, at most
  `MAX_MODEL_EFFORTS` efforts that are names too; at most `MAX_MODEL_OPTIONS` entries, the first of
  each id. An entry that fails is dropped, and the record says how many.
- **The server** keeps it for the session's owner (`agent_models`, one row for each person and
  agent, the newest replacing the last), and only from the node the session is on. In a shared
  session the list is the owner's, from their login, never whoever looks.
- **`GET /agents/{codex|claude}/models`** answers the caller's own newest list (`AgentModels`:
  `version`, `at`, `models`), or an empty one before their first session with the agent.
  `mend models codex|claude [--json]` prints it.
- **The console** offers it in New session (a row of its own, list or none, so the card keeps its
  shape) and in the composer, beside the agent's name. The button says "Default model", never a
  name: a repository's own settings may name another. Its menu entry says which the list marks,
  "unless the project sets its own". The efforts are the chosen model's. A choice the list doesn't
  hold (typed in the CLI, or gone since) shows by its own name, ticked. Before a list, the menu
  says it comes after the first session with the agent. There is no way to ask for a list afresh,
  and nothing is refused for not being on it: the agent decides what it runs.

Only a real login can show: whether either list changes with a subscription login rather than an
API key; Codex's hidden models; and where each provider refuses a model it doesn't allow. The code
is safe either way: an agent's own refusal fails the turn in its words.

## Logins

`mend connect codex` signs Codex in with a login of Mend's own (`codex login --device-auth` in a
directory the CLI makes and removes; the person's `~/.codex` is never read), or takes a Codex
`auth.json` with `--from-file`. `mend connect claude` takes a setup token from `claude setup-token`.
Either takes an API key with `--api-key`, and `--endpoint URL` for a gateway. `mend logins` lists
them, `mend logins remove codex|claude` removes one. One login for each agent and person: a new one
replaces the old, and `mend connect` says so. A server started without `--store-key-file` answers
`mend connect` with what to pass (`mend server` passes it).

- **Sealed at rest**: AES-256-GCM under a key derived from the server's master key (HKDF-SHA-256,
  `mend logins 1`), with the login's id, owner, agent and kind as associated data, through
  `pkg/ossl` (OpenSSL 3.0's calls). A server without `--store-key-file` keeps no logins and says
  so.
- **Never shown again, never logged.** The API returns the kind, the last four characters of a key
  and an endpoint's host. Every secret is a `std.Redacted<str>` from where it is read (the CLI's
  prompt, the request body, an opened seal) to where it is used; the protocol's `LoginFile.data`
  and `Brokered.value` show as `<redacted>`.
- **An access key may connect a login.** Access decided that an access key cannot manage
  credentials; connecting stores a login of the person's own, and `mend login`'s key must be able
  to, or connecting would ask for a password each time. Access's `ConnectLogin`, `ListLogins` and
  `RemoveLogin` allow it with a key.
- **By reference.** A session holds its owner and agent, never a login; the engine resolves the
  login where it is used, for the one node the session runs on, and gives it again when its version
  changes (`ensure_login`). A machine that runs none of a person's sessions is given none of theirs.
- **A turn without a usable login waits, with words**, never on someone else's:
  "the prompt waits for your Claude login: connect one with `mend connect claude`", or the
  provider's words for a refused one.
- **Who may use a login.** The routes go through `route_access` like every other, and each store
  write takes a `Grant` and calls `hold`. A person connects, lists and removes only their own
  logins (`ConnectLogin`, `ListLogins`, `RemoveLogin` are `.Own`). A request is answered only by
  the session's owner (`AnswerRequest` is decided for the session's owner alone): not by the
  organization's owner, nor by anyone who may read the session. Access gives its usual refusal:
  a 403 to one who can see the session, a 404 to anyone else.
- **A member who leaves lends nothing.** A session runs on its owner's login only while the owner
  is a member of the organization of the session's project and not disabled
  (`store.login_for_session`). Removal does not set `disabled_at`, so membership is what is
  checked. Every half second, the engine compares what it lent to each workspace with what its
  session's owner holds now (`session_login_keys`, run over the logins it lent). A login removed
  (`mend logins remove`), or one whose owner left, is withdrawn. A login connected again, or
  refreshed, is given. A withdrawal is a refused `Login` at a version of its own from the logins'
  sequence, so it ranks above every version the workspace was given. The node stops the agent that runs with the login, so its turn
  ends as interrupted. It blanks each login file it wrote (`login_paths`: the Codex copy) and puts
  the proxy at the new revision with no secrets. That happens even in an idle workspace: the slot
  opens it once for the withdrawal. One its final save froze is not opened (it would thaw, nothing
  would save it again, and its removal waits for that save): its proxy stops lending at once, and
  a turn sent to it ends with the login's words, unopened. Its files stay until the workspace is
  removed. For every login but a Codex subscription they are placeholders. A Codex subscription's
  copy holds a real access token, which lapses within days, and a refresh token no provider
  accepts. No save holds a login file
  (`pkg/capture/disk/src/select.blood`). A saved workspace is removed ten minutes after its saved
  evidence stands with nothing asked of it; one never saved stays, with no limit. A new login reaches an idle workspace the same way: its files
  and its proxy are replaced with nothing running. The refresher claims only the logins of people
  who belong to an organization and are not disabled. A login that turns unusable for any other
  reason (the provider refused it) is withdrawn the same way. A server or a node that starts again
  forgets nothing of this: the node's hello says which login version each session's workspace
  holds (`Mark.login`, from `state.json`), and the engine withdraws, replaces or gives it again.

### Where the login sits

| Login | In the workspace (today's Mend) | The proxy adds it (taken where it works) |
| :--- | :--- | :--- |
| Claude setup token | `CLAUDE_CODE_OAUTH_TOKEN` or a file: every process of the agent, and anything it runs, can read a token that works for a year | **Taken.** The agent has a placeholder (`sk-ant-oat01-mend-…`); the proxy puts the token in `authorization` to `api.anthropic.com` |
| Claude API key | `apiKeyHelper` reading a 0600 file: the agent can read the key, which works until it is revoked | **Taken.** `ANTHROPIC_API_KEY` is a placeholder; the proxy fills `x-api-key` and `authorization`, to the endpoint's host when one is named |
| Codex API key | `auth.json` with the key | **Taken.** `auth.json` holds a placeholder; the proxy fills `authorization` to `api.openai.com` or the endpoint |
| Codex subscription | `auth.json`, a copy that cannot refresh, rewritten on each refresh | **Not taken: the copy, which the agent and anything it runs can read inside the workspace, as no other login here can.** Codex parses its access and id tokens as JWTs (expiry, account, plan), refreshes when they look old, and may reach `chatgpt.com` over WebSockets; a placeholder JWT and the proxy's HTTP/1.1-only brokering are not proven against it without a real login (below). The copy holds an access token that lapses within days and a refresh token no provider accepts |

What the proxy route gives: a workspace holds nothing that works outside it; a copy leaked by the
agent's own tools is a placeholder; a machine that stops heartbeating its proxy stops its secrets
within two minutes (`egress.MAX_LEASE_MS`). What it costs: the proxy ends TLS for the provider's
host (it already does for any brokered host), HTTP/1.1 only, and a key over plain `http` to an
endpoint cannot be brokered, so it is refused with words. A key goes on its endpoint's port, 443
when it names none (`Brokered.ports`): before 4.2b the port was dropped on the way to the proxy,
so a key for `https://gateway.example:8443` was added nowhere, and under Restricted access its
port was not open. In a microVM the proxy reads TLS on that port too (`docs/blood-git-logins.md`,
"A forge on a port other than 443"). The node gives the proxy its secrets at
each login version (`Runtime.broker`, a policy revision above the first) and again every 15 s, so a
proxy that started again has them back. A proxy that does not answer when it is given them is
started again and given them again, up to three gives (`egress.node.broker_ensured`, whose rule is
`after_give`): before, a proxy killed a moment before a turn's prompt failed the turn ("Codex did
not start"), though nothing had reached the agent, and one killed a moment before the give every
15 s, or a refreshed login's, stopped the running agent, so the next prompt started another (it
resumes the conversation: a slower turn, or an interrupted one if it ran). Each start of an agent
process says why at Info (`reason`: `first`, `lost` with the words of what stopped the last one, or
`ended`). Giving a proxy secrets sends nothing to the
agent, so a prompt is never given twice. Whether it was down is the give's own outcome, never a
later look: no HTTP answer is down, a status is a refusal (not tried again), and a missing CA fails
at once. A proxy is started again only for a workspace that runs, by `tend`'s own check; any other
gets one give and its words, so no proxy is started that nothing would stop. One that stays down
fails in the give's own words. `ensure` starts a proxy again, the same way, when it answered and
then gave no HTTP answer as it was given its policy.

To settle the Codex subscription row, with a real login, on a machine with a node: connect a
subscription, change `placement` so that its `auth.json` holds placeholder JWTs with the same
claims and the proxy brokers the real access token for `chatgpt.com`, run `mend codex "say hi"`,
and look at whether Codex answers, refreshes, or opens a WebSocket. That check is the owner's to
allow; until then the copy stays, and no real login was used to try it.

## The one refresher

Only the server refreshes, and only Codex subscriptions (setup tokens and keys never refresh). It
runs Codex itself, as ADR 0008 decided: `codex app-server` with `CODEX_HOME` a directory of the
server's (`<key file's directory>/refresh-<key file's name>/<login id>`, 0700, named after the key
file so two servers whose keys lie in one directory never sweep each other's refreshes), asked `account/read { refreshToken:
true }`. One refresh of a login at a time: a claim on its row (`refresh_holder`, five minutes).

A refresh spends the refresh token, so a refresh made and not kept is a lost login. The directory
outlives a crash of the server, and of Codex, which may still be writing it:

1. A directory a refresh left is read first: its login, when it holds tokens other than the stored
   one's, is kept before anything else.
2. The stored login is written there, and Codex is run.
3. The file is read back and kept, whatever Codex answered. **Codex 0.180.0 refreshes the file and
   then answers `account/read` with an error** (`workspace routing discovery failed`) when it can
   reach nothing else: seen with the real binary against a stand-in token endpoint, in a network
   namespace with only loopback. Its answer is no word on the refresh.
4. The kept login is read back from the database and compared before the directory goes.
5. A login removed or connected again while its refresh runs is no one's: its directory goes, and
   so does each directory whose login is gone when the server starts. No login of anyone's stays
   on disk in the clear.

A server that cannot run Codex (none on its PATH, and no `MEND_SERVER_CODEX`) says so as it
starts, and refuses to connect a subscription with what to do: a subscription it cannot refresh
lapses within days. An API key needs no refresh.

A provider out of reach is tried again later, by `schedule` (from a minute, doubling, at most half
an hour, equal jitter), while the copies go on until their access token lapses. A provider that
refuses (Codex's `refresh_token_reused`, `invalid_grant` and the like) marks the login refused, said
to its person at once (`mend logins`, `login.refused` on the record of a turn it failed) and in the
words every next turn waits with.

`schedule` was taken for the retry delays because it is pure, has no FFI and computes jittered,
capped exponential delays; its `Driver` is not, because the count of failures is the login row's,
across server restarts, not a thread's.

## Tests, and what they ran

- `pkg/agent/claude` (15), `pkg/agent/codex` (37), `pkg/nodeproto` (6): recorded transcripts, a
  transcript split at every byte and fed a byte at a time, an overlong line dropped with the
  buffer bounded, unknown messages counted and unknown blocks kept, results before echoes and
  repeated, other turns' results, a request with no turn, EOF.
- **The contract** (`apps/mend-node/src/agents_tests.blood`): both adapters through `Adapter`, the
  same scenarios, strict in what goes out, with named gates: `ended before acknowledged`,
  `joined again in the middle` (the same output and inputs ask for the same writes), and an
  unreadable answer that is unknown and never a refusal.
- **The request model** (`pkg/session/src/request_tests.blood`): proved, and the planted bug caught.
- **The agents suite** (`--tag agents`, Docker): a Claude session of several turns with tools and
  a question answered through a node that restarts, a second answer refused, another person's
  refused as missing, a question nobody answers declined by the server in three seconds, Bob's turn
  waiting for his own login and running once he connects it, and the searches: each made-up token
  is nowhere on either workspace's disk, in none of their processes' arguments or variables (each
  read as the agent's own user; one that cannot be read fails the test, never passes it), in no
  log, in nothing of the node's state, and in the database only sealed. The refresher against its
  stand-ins: a refresh while a turn runs, two server kills, the provider down and refusing, a
  workspace's copy refused by the provider, and each refresh token spent once.
- **The suites again with Claude** (`MEND_TEST_AGENT=claude`): the random kills (20 rounds of the
  server, the node, both, and the proxy, plus a node killed in the middle of writing the prompt),
  the first join test with a 1 MiB prompt and the agent killed between turns, and the seven resume
  tests (a session moved to another machine after its machine dies, after a stop, a machine cut off
  mid-write, a takeover killed on both sides): every prompt reached Claude once, every reply
  whole, every turn settled, and the conversation came back on the other machine by its id.
- **In microVMs** (Cloud Hypervisor v54): the join suite with Codex and with Claude (8 rounds of
  random kills each) and the agents suite.
- **Access and logins together** (`logins_access_e2e_tests.blood`, `--tag agents`): a member runs a
  Codex session on her subscription (a copy) and a Claude session on her token (the proxy's), with
  a question waiting. The organization's owner cannot answer it, by key or signed in. She is
  removed. At once the copy is blanked, the proxy's revision rises and the node says it holds no
  secret, both turns end without completing, no agent process is left, and she cannot answer or
  prompt. The refresher, with her login due first, refreshes the owner's login and never claims
  hers or sends it to the provider.
- **The two clocks** (`retention_e2e_tests.blood`, `--tag retention`): a Claude session whose
  question waits, with its idle clock moved a day back, is not stopped in 15 s of the retention
  thread's ticks. When the request's day ends, the server declines it and the turn settles. The
  idle clock starts again then, and a day later the session stops, once.
- The whole `--tag db` suite with Codex, and the saves, removal, retention, recover, landing and
  resume suites, on Postgres 18 and Docker, on the rebased head.

## Measured

On this machine, Blood 0.0.26, native.

- **A million tokens read again**: a node that starts again feeds the agent's output since its
  process started back through a new adapter. 1.5 million tokens of reply (100 turns of 10,000
  pieces, 111 MiB of output) take 1.6 s through Codex's adapter and 1.7 s through Claude's
  (about 70 MiB/s), with at most 115 bytes buffered. A conversation's own history is never read by
  Mend: Codex resumes with `excludeTurns`, Claude from its own file in the saved home.
- **A turn's added latency**, with replay agents that answer at once (`--replay-agents`), Docker,
  20 turns each after two to warm up, from the prompt accepted:

  | | accepted | running | first text | settled |
  | :--- | ---: | ---: | ---: | ---: |
  | Codex | 12 ms | 133 ms | 171 ms | 507 ms |
  | Claude | 7 ms | 95 ms | 114 ms | 414 ms |

  Medians. "Settled" includes the checkpoint: the repository saved as a mark at the turn's end. The
  adapter itself is not what costs: it reads 70 MiB/s.

## Not covered

- The Codex subscription in the proxy (above), and every real login: no real provider was called.
- A setup token's expiry is not known to Mend (a year); a refused one is said when Claude is
  refused.
- `mend server start` says how to connect a login, once; it does not run `mend connect` for the
  person.
- Logs, traces and metrics stay as they are for 4.1d to convert.
