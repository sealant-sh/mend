# Other tools drive a Mend session: `mend acp`, the live file copy, and the plugins

Status: accepted 2026-12-07 (SLNT-1592; the track is SLNT-1591). Does not change
[ADR 0012](0012-t3code-gateway.md): t3code keeps its gateway. Builds on
[ADR 0002](0002-session-capture-store.md) (captures are the only session store) and
[ADR 0023](0023-access-keys.md). Read against Mend at `0f98134f9`, bb at `77e45fab` (plugin SDK
0.6.151), Paseo at `576d032`, pi at v1.5.2 and the Agent Client Protocol (ACP) version 1.

## Context

Yiannis, on what Mend is for people who already live in another tool: "The core mission here is to
make mend frontend agnostic, like it should just work with any tool. This way you get the advantages
of mend (live previews, remote services, isolation, remote compute) without leaving the tool you
use." And the rule that follows: "The session does not take place on the users machine. Ever. It
always takes place in a mend session. They drive it from their tool."

The tools asked for first are bb, Paseo and pi. What their code allows:

- bb, Paseo and Zed start any agent that speaks ACP: a program they launch on the person's machine
  and exchange JSON-RPC with over stdin and stdout. ACP defines no way to connect to a server; that
  transport is still a draft.
- bb's and Paseo's file list and Diff tab read a folder on the person's machine. Both watch it and
  redraw when any process writes there, each within about a second.
- pi does not speak ACP. An extension can add a model provider with its own stream and can replace
  the built-in tools.
- Mend reads a worktree from its capture chain. sealantd flushes an `auto` capture 2 seconds after
  writes go quiet and at most 10 seconds apart while files keep changing. Nothing tells a client
  that a capture arrived, and no endpoint lists a worktree's files with their content identities.

ADR 0012 rejected an ACP shim for t3code because t3code's own clients need its environment protocol,
which ACP cannot carry. That reason does not apply here: bb, Paseo and Zed already speak ACP as
their one way to add an agent.

## Decision

Four parts. Each has its own ticket under SLNT-1591.

1. **`mend acp`**, a command of the `mend` CLI that speaks ACP. The tool starts it; it drives a Mend
   session over Mend's HTTP API.
2. **A live, one-way copy of the session's files** into the folder the tool is showing, written by
   `mend acp`, so the tool's file list and Diff tab are right.
3. **A Mend tab** in bb and a Mend panel in Paseo: preview, services, the change, review.
4. **A pi extension** that puts Mend in pi's model list.

Nothing in any part runs the agent, its commands or the session's code on the person's machine.

## The command

`mend acp [--with <harness>] [--project <p>] [--no-mirror] [--client <name>]`

It reads the same login as every other command: `MEND_URL` and `MEND_TOKEN`, then
`$XDG_CONFIG_HOME/mend/cli.json`. An access key works as `MEND_TOKEN` (ADR 0023). `--with` picks the
harness, `claude` by default. `--client` names the tool that started it (`bb`, `paseo`, `pi`), for
the registry below.

**Wire.** ACP version 1: JSON-RPC 2.0, one message per line, on stdin and stdout. Logs go to stderr
only. The messages are decoded with `Schema`, the way `packages/agent-protocol/src/antigravity.ts`
already speaks ACP from the other side; Mend takes no ACP library.

**What it answers.**

| Method                      | What `mend acp` does                                                                                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `initialize`                | Version 1. `loadSession`, `sessionCapabilities.list` and `.resume`, embedded context in prompts. No images, no MCP.                                                                              |
| `authenticate`              | Reads the login again and checks it against the server.                                                                                                                                          |
| `session/new`               | Checks the login. Creates nothing yet. Returns a local session id, or the one of the session this thread already has in this folder.                                                             |
| `session/prompt`            | The first one creates the Mend session and starts its agent on the prompt. Later ones send a turn. Resolves when it ends.                                                                        |
| `session/cancel`            | Interrupts the turn.                                                                                                                                                                             |
| `session/load`              | Replays the session's conversation as updates, then follows it.                                                                                                                                  |
| `session/resume`            | Follows the session without replaying.                                                                                                                                                           |
| `session/list`              | With `cwd`: the conversation sessions of that folder's project. Without: the sessions this machine has opened.                                                                                   |
| `session/set_config_option` | Model, effort, mode (`default` or `plan`) and Ask before acting (`approvals`, off by default) for the next turn, the first one included. `session/set_model` and `session/set_mode` do the same. |

It never calls the tool's `fs/*` or `terminal/*` methods, and it ignores the MCP servers the tool
passes: they would run on the person's machine. A session uses the MCP servers Mend already gives it
([ADR 0024](0024-a-persons-mcp-servers.md)).

**Signing in.** `initialize` offers one method, `mend-login`, described as "Run `mend login` in a
terminal", with the terminal-auth hint for tools that can run it. Until the login works,
`session/new`, `session/load`, `session/resume` and `session/list` fail with ACP's `auth_required`
error, whose message starts "Authentication required" as bb looks for.

**Starting a session.** Tools create ACP sessions freely, some only to read options, so
`session/new` creates nothing on the server. The first `session/prompt` does what `mend handoff`
does: it copies the folder's branch, with its uncommitted and untracked files, into a new session
(`POST /projects/:id/handoffs`, held), then starts the agent in conversation mode with no prompt
(`POST /sessions/:id/launch` with `mode: "protocol"`) and sends the prompt as its first turn, the
way every later prompt is sent, so that turn carries the model, thinking, mode and Ask before acting
the person chose: a first prompt in plan mode runs in plan mode. The checkout's index and refs are
not touched. While the workspace starts, one tool call titled "Starting the Mend session" shows the
steps. A folder that is not a checkout of an adopted project fails the prompt with the command that
fixes it.

**The registry.** `$XDG_STATE_HOME/mend/acp/sessions/` holds one file per ACP session, each written
whole (a temporary file renamed over it), so several `mend acp` processes write at once with no lock
to wait on or leave behind. A row holds the session's local id, the Mend session and worktree once
they exist, the server, the folder, and the tool's own thread id when the tool passes one
(`BB_THREAD_ID`, `PASEO_AGENT_ID`). Two uses:

- bb starts a new ACP session when a resume fails. A `session/new` from a thread that already has a
  Mend session in the same folder joins that session; it never hands the folder off twice.
- A first prompt records its attempt before the upload starts: the row, marked pending, with the
  snapshot and its cut time, and the packed bundle beside it (`0600`, in the `0700` folder). It
  stays pending until the session's first turn is sent, and the live copy starts only then, so a
  session a later prompt supersedes is never copied. bb's Stop ends the process 4 s later, SIGKILL a
  second after, often while Mend is still making the session or before the turn, so the thread's
  next prompt in the same folder finishes the attempt:
  - If Mend's answer is recorded and Mend says an agent ran or a turn was sent in that session
    since, it is the thread's session, as it is.
  - Otherwise the folder is cut again at the attempt's time. The same snapshot means the folder is
    unchanged, and Mend's handoff replays a snapshot it has recorded as the session it made, so the
    prompt runs in that one session.
  - A different snapshot means the folder changed, and the session must start from it as it is now
    (the live copy would otherwise write the old files back). The stopped prompt's session, read
    from the row or learned by sending the kept bundle again unheld, gets the ordinary stop unless
    something ran in it; the thread is told, with its link, before a new session is made from the
    folder as it is. That leaves one live session and, in this case, one stopped, empty one, until
    Mend can replace a pending handoff itself (SLNT-1613).

  Only a refusal that says the snapshot was not admitted ends an attempt; any other failure, a
  refused slot or no answer, keeps it, since Mend may have made the session. A stop or a signal cuts
  the wait for Mend's answer and leaves the attempt pending; only writing down an answer already
  received is never cut. A pending row past 24 hours or without its bundle is dropped, and
  `mend acp` sweeps such rows and loose bundles at start-up; a bundle is at most the server's
  handoff limit and is freed with the first turn.

- `mend acp sessions --json` answers "which Mend session is this thread?" for the plugins.

**A turn.** Each prompt is `POST /sessions/:id/messages` with `queue: true`, so it is always a turn
of its own and never steers someone else's, and with a `clientMessageId` minted per request, so a
retry cannot send it twice. The prompt resolves with `end_turn` when the turn completes and
`cancelled` when it was interrupted or cancelled; a failed turn is a JSON-RPC error carrying Mend's
words for the failure. Text blocks are sent as they are. A file the tool attaches is sent as its
path relative to the folder, with its text when the tool embedded it.

**What streams back.** `mend acp` follows `GET /api/sessions/:id/stream` and resumes it by cursor;
on `resync` it reads the items again. Each item becomes one ACP update, keyed by Mend's id for the
item, which stays one across the agent's restarts (a delta names its item by `providerItemId`):

| Mend item                          | ACP update                                                                |
| ---------------------------------- | ------------------------------------------------------------------------- |
| `assistant-message`, by delta      | `agent_message_chunk`                                                     |
| `reasoning`, by delta              | `agent_thought_chunk`                                                     |
| a turn another client sent         | its words as `user_message_chunk`                                         |
| `plan`                             | `plan`; a proposed plan, which is prose, as `agent_message_chunk`         |
| `command-execution`                | `tool_call`, kind `execute`, the command as title, its output as text     |
| `file-change`                      | `tool_call`, kind `edit`, the path as a location, a `diff`                |
| `tool-call`, `web-search`, `task`  | `tool_call`, kind `read`, `search`, `fetch` or `other` by the tool's name |
| `page`, `proof`, `screen`, `other` | `tool_call`, kind `other`, with a link to the session                     |
| `error`                            | `agent_message_chunk` with the error's words                              |

Paths inside the session's working directory (`/workspace/repo`), or relative to it, are rewritten
to the same path under the tool's folder; any other path is left as it is.

An edit's `diff` comes from what Mend recorded. Claude records the tool's input: `old_string` and
`new_string` for an edit, `content` for a write. Codex records the app-server item, whose `changes`
carry a path, a kind and a unified diff. `mend acp` sends old and new text when it has both, and the
unified diff as text when that is all there is. The same facts also go in `rawInput` as `filePath`,
`oldString`, `newString` and `unifiedDiff`, because Paseo's plugin kit draws an edit from the raw
input and ignores the content.

A turn someone starts from the phone or Slack streams to the tool as it happens. ACP version 1 does
not say whether a tool must show updates that arrive outside a prompt. bb shows them once the thread
has had a prompt of its own, as a turn the agent started that ends after 5 seconds of quiet, and
drops what arrives before; Paseo shows them as they come, without a turn status. A tool that drops
them still gets the whole conversation on the next `session/load`.

**Approvals.** The agent asks only when Ask before acting is on: Mend's conversations run without
asking by default, since a workspace is isolated. A pending `command-approval`,
`file-change-approval` or `tool-permission` request becomes `session/request_permission` on that
item's tool call, with `accept` as allow once, `accept-for-session` as allow always and `decline` as
reject once. The answer goes to `POST /requests/:id/respond`; the tool's `cancelled` outcome sends
`cancel`. A request someone answered elsewhere first is closed with a tool call update, and a late
answer from the tool is dropped. A `user-input` request with one single-choice question is shown the
same way, its choices as the options. Any other question is shown as a message with a link to the
session, where it can be answered.

**Stop.** `session/cancel` interrupts the turn this prompt started (`POST /turns/:id/interrupt`) and
resolves the prompt as `cancelled` once Mend accepts the interrupt, within 3 seconds: bb kills the
agent process 4 seconds after a stop.

**Lifetime.** When stdin closes, or on SIGTERM, `mend acp` closes its streams and exits. It never
stops the Mend session: that keeps running and stays reachable from every other client.

**Sessions started elsewhere.** `session/list` returns only conversation sessions, each with the
folder that was asked about as its `cwd`, because Paseo imports by folder. `session/load` replays
turns in order, oldest first, and answers before following live, since Paseo loads every listed
session for a preview with a 30 second limit and hides one that replays nothing.

## The live copy

**The server's side (SLNT-1593).** Two additions, both under the worktree's existing read access:

- A pointer event, `worktree-capture { worktreeId, projectId }`, sent on the event bus whenever a
  capture becomes the head of a worktree's chain. Like every pointer it carries no content.
- `GET /api/worktrees/:id/changed-files?from=start|base`. It lists every file that differs between a
  starting tree and the tree of the capture every read of the worktree takes (the head, or, when the
  head's git section failed verification, the newest capture below it that passed): `path`, `status`
  (`added`, `modified`, `deleted`), `mode`, `size`, the git blob id before and after, and a symbolic
  link's target. It carries the capture it read (`observation`) and `truncated` when it stops at
  20,000 files. A rename is a delete and an add. A gitlink is listed as skipped, and so are a path a
  raw read refuses or that is not UTF-8, and a symbolic link whose target is not text.

`start` is the tree of the worktree's first capture, which holds exactly what a handoff laid down;
that capture is kept for as long as the worktree exists. `base` is the tree of the worktree's base
commit. The listing reads the same tree `GET /worktrees/:id/raw` serves (the capture's `raw_tree`,
the bytes as they are on disk), so a file read with `capture=<the listing's capture>` has exactly
the blob id the listing named.

Captures already hold what git would: tracked files and untracked files that are not ignored.
Ignored files never reach the tool's folder.

**The laptop's side (SLNT-1595).** `mend acp` reconciles the folder to the listing. The folder's
desired state is the folder as it started plus the listed files, so one pass after any gap brings it
level, and there is no stream of edits to lose.

- _When._ On a `worktree-capture` event for its worktree, on `resync`, when a turn ends, and every
  15 seconds while a turn runs. Passes do not overlap; a trigger during a pass runs one more after.
- _What it writes._ For each listed file whose blob differs from what it last wrote: fetch the bytes
  pinned to the listing's capture into a temporary file under the checkout's git directory, check
  that their blob id is the one listed, then rename it over the target. The path keeps its
  permissions; only the execute bit follows the session, and only when the session changed it, so a
  person's own `chmod` stays. A new file gets what the umask gives. A symbolic link is created from
  its target. A deleted file is removed. A file that left the listing, because the session put it
  back, gets its original content back.
- _What it remembers._ Under `<git-dir>/mend/`, so none of it shows in a diff: `mirror.json` (the
  session, the last capture applied, and the blob and mode it wrote for each path), `originals/`
  (each file as it was before the copy first changed it) and `kept/` (below). A lock there allows
  one copy per folder.
- _Local edits are never lost._ Before overwriting or removing a file, the copy checks that it still
  holds what the copy last wrote, or what the session started from. If it does not, the person
  changed it: their version is moved to `kept/<time>/<path>` first, and the thread says so once,
  with the path. A path the copy never wrote is not touched at all when it is the person's by
  another name: a file there under the checkout's ignore rules, or a name the file system takes as
  the same one (case, Unicode form); the thread says so once. Sending local edits to the session is
  not part of this record.
- _Paths._ A path from the server is used only when it is relative, has no empty, `.` or `..`
  segment, no backslash or NUL, no segment equal to `.git` in any case, and is at most 4096 bytes.
  Each parent is checked as it is created: a parent that is a symbolic link is refused, so nothing
  is written through a link. On a file system that folds case or Unicode form, a second listed path
  it takes as the same name, and a path another spelling already holds, are skipped and reported.
- _Limits._ A file over 64 MiB is skipped and reported. While a listing is truncated the copy writes
  nothing and says so once; it keeps checking and picks up again when a later listing is whole. Chat
  goes on.
- _Nothing runs._ The copy writes files. It never checks out, never runs a hook or a filter, and
  never starts anything from the folder. It reads the checkout with git's read-only plumbing only.

**Which folders get a copy.**

- A session `mend acp` started from this folder: always, from `start`. The files a handoff leaves
  behind (ignored files, `.env` files, files over the handoff limit, files with a git filter) are
  never written; if the session changes one, the thread says so once.
- A session opened with `session/load`: when this folder already holds that session's `mirror.json`,
  it continues. Otherwise the folder must be clean and at the worktree's base commit, and the copy
  runs from `base`. Any other folder gets chat only, and the thread names the base commit to check
  out.
- A folder that is not a git checkout, or `--no-mirror`: chat only.

**How fast.** A write reaches the folder after the capture's 2 seconds of quiet plus one listing and
the changed files' downloads. sealant and sealantd do not change. If that proves slow in use, Mend
already receives sealantd's file-change entries in the run record it tails and could ask for a
capture early; that is a later ticket, not this one.

## The Mend tab

**bb (SLNT-1597).** A plugin, `integrations/bb` in this repo. It registers Mend through bb's ACP kit
with the launch `mend acp --client bb`, an icon and the sign-in hint, so nobody edits
`customAgents`. It adds a thread tab with `experimental_tab`. bb gives a tab the thread id and
nothing about the agent, so the plugin's host side asks `mend acp sessions` which Mend session that
thread has, then shows that session's page in a frame. bb plugins run unsandboxed in the app with no
content security policy, so a frame works in the desktop app and in a browser. bb's mobile shell
refuses frames from other sites; there the tab offers to open the page in the browser.

**The page in a frame (SLNT-1596).** [ADR 0031](0031-a-session-page-in-another-tools-frame.md)
replaces this paragraph. In short: the tab asks `mend embed` for a one-use link to one session,
bound to the tab's own origin, and the page trades it for a grant held in memory that acts as the
CLI's credential narrowed to that session. Only that origin may frame it. It shows the change and
its review, and the previews and Services with their status; the preview itself and landing open in
the browser. bb on https cannot frame a Mend served over plain http.

**Paseo (SLNT-1598).** A plugin, `integrations/paseo`. It registers Mend with
`runAcpProvider({ id: "mend", label: "Mend", command: ["mend", "acp", "--client", "paseo"] })`.
Paseo plugins cannot show a web page: the kit has no web view and a plugin may import only React,
React Native and Paseo's own packages. So the Mend panel is built from Paseo's components and filled
by the plugin's server side, which asks the `mend` CLI on the daemon's machine: the session's state,
its previews and services with links, the size of the change, open review comments, and "Open in
Mend". The diff itself is Paseo's own, over the copied files.

## pi

**The extension (SLNT-1599).** `integrations/pi`. It starts `mend acp --client pi --no-mirror` and
speaks ACP to it, so pi gets the same adapter as every other tool and holds no login of its own.

- It registers a provider, `mend`, whose stream is the Mend session. Assistant text and reasoning
  stream as pi's own.
- pi runs every tool call a model emits and has no notion of a call that already ran elsewhere. So,
  while the Mend model is selected, the extension replaces pi's built-in tools (`read`, `edit`,
  `write`, `bash`, `grep`, `find`, `ls`). The stream emits the session's tool call; the replacement
  waits for that call to finish in the session and returns its result in the built-in tool's shape.
  pi then draws it with its own renderer, diffs included, and asks the provider for the next part of
  the same turn. With any other model the built-in tools run as before.
- Esc reaches the stream's abort signal and cancels the turn. An approval is a pi prompt.
- `/mend open` opens the session in the browser, `/mend pull` fetches the change as a branch.

The first step of that ticket is to prove one remote turn can span several of pi's model calls. If
it cannot, the extension takes over input instead and draws the turn as its own entries.

## What the reading left open, settled

1. _Can the tab be Mend's own page?_ In bb, yes, with the link above. In Paseo, no; its panel is
   native.
2. _Can bb open a session that started elsewhere?_ No. bb's ACP bridge never calls `session/list`, a
   bb thread cannot be created for an existing provider session, and bb refuses a session another
   thread announced. `mend acp` still offers the list, which Paseo and Zed use. In bb, a session
   from the phone is reached through the Mend tab's link to the full app, not as a thread.
3. _bb's tab API is experimental._ The plugin declares the `bbPluginSdk` range it was built for, so
   bb refuses it rather than loading it broken. Registering Mend as an agent does not depend on the
   tab.
4. _What does Mend record for a Codex edit?_ The raw app-server item; the gateway reads its
   `changes` as `{ path, kind, diff }`. The decoder moves to `@mend/agent-conversation` so the
   gateway and `mend acp` share it, and the first build checks it against a real Codex turn.

## Where the code lives

- `packages/acp` (`@mend/acp`), Effect v4: the wire, the session bridge, the registry and the file
  copy, each a small service with a typed layer and tagged errors. It talks to Mend through the
  typed client of `@mend/api-contracts`.
- `apps/cli`: the `acp` command is the one place that builds that layer. The rest of the CLI stays
  as it is.
- `apps/api` and `packages/sessions`: the event and the listing.
- `integrations/bb`, `integrations/paseo`, `integrations/pi`: the plugins, each its own package.

## Consequences

- Any ACP tool can drive a Mend session with one config line; Zed needs no work of ours.
- The person's folder changes while a session runs. That is what picking an agent in these tools
  means, and the copy keeps every file it replaces.
- The folder trails the session by a few seconds, and it is one-way: an edit made in the tool's
  editor does not reach the session.
- bb features that run through bb's own MCP tools are not available to a Mend session.
- Mend gains one event, one endpoint and, for the bb tab, one kind of link.

## Open to the owner

Each has a default this record takes; say if it should be otherwise.

- Landing from inside the bb frame: off, the button opens the browser. Confirmed 2026-12-07 (ADR
  0031).
- The plugins' package names (`@sealant/bb-plugin-mend`, `@sealant/paseo-plugin-mend`,
  `@sealant/pi-mend`). Publishing them is a release step that waits for the owner.
- `claude` as the default harness of `mend acp`.
