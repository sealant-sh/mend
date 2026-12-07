# Drive a session from pi

The pi extension (`integrations/pi`, `@sealant/pi-mend`) puts Mend in pi's model list. It starts
`<mend> acp --client pi --no-mirror` (or without `--no-mirror` when the copy is on) and speaks ACP
to it, so everything acp.md says of `mend acp` holds. A Mend model's stream is the Mend session:
pi's model never runs. A Mend call goes out under the extension's own tools (`mend_bash`,
`mend_edit`, `mend_write`, `mend_read`, `mend_tool`), each drawn with pi's renderer of that kind and
running nothing; pi's own `bash`, `edit`, `write` and `read` are never registered, replaced or
wrapped, and Mend's tools are active only while a Mend model is selected. Not the same as
pi-profile.md, where Mend runs pi inside a workspace.

## Sub-features

- `pi-models`: `pi --list-models mend` lists `mend/default` before first use, and one model per
  value of the session's Model option (`mend/<id>`, named `Mend · <name>`) once `mend acp` has
  answered; the list is kept in `<agent dir>/mend/settings.json`.
- `pi-turn`: a prompt on a Mend model becomes one session turn (`session/prompt` with the typed
  words only); the session's words and thinking stream as pi's; a command is a `bash` box with its
  output, an edit an `edit` box with the session's diff, a new file a `write` box, other steps
  `mend` boxes, all under the `mend_*` tool names. pi call ids start `mend-`. When another extension
  owns one of those names, nothing is sent and the reply is
  `Mend: the tool name <name> belongs to another extension (<path>) …`. The first edit of a pi
  session, with the copy off, notifies
  `Mend: the session's edits are in its workspace, not in this folder. …`.
- `pi-exit-code`: a failed command's box ends `Command exited with code <n>` when Mend recorded the
  code (Codex, `rawOutput.exitCode`), else
  `The command was declined, or failed, in the Mend session.`
- `pi-truncation`: a command's output over pi's limits (2000 lines or 50 KB) is cut as pi's own
  shell cuts it (`details.truncation.truncated`).
- `pi-approval`: `/mend approvals ask|bypass` is kept and passed as `mend acp --approvals`; a change
  restarts the child (on the same session, `session/resume`) before the next prompt. With `ask`,
  each `session/request_permission` is a pi `select` titled `Mend asks before it acts: <title>` with
  the line `Esc declines this one; the turn goes on.`; Esc answers with the request's reject-once
  option (`Decline`), so the turn goes on (`cancelled` would stop it in Mend); a question with no
  such option is `cancelled` and stays open in Mend; a refused edit's box reads
  `Mend did not make this edit to <path>: it was declined or failed in the session.` (or
  `Mend did not write <path>: …`).
- `pi-esc`: Esc mid-turn (pi's `app.interrupt` key, read through `ctx.ui.onTerminalInput` in the
  same dispatch as the abort) sends one `session/cancel` at once and the turn's message ends
  `aborted`; `/mend stop` does the same, and is the way in RPC mode; the next prompt works. Either
  one while the session is still starting (`mend acp`, a reconnect, the turn's options) keeps the
  message from reaching Mend: no `session/prompt`, no turn in `mend history`.
- `pi-quit`: quitting pi mid-turn sends no `session/cancel`, however long the quit takes (an abort
  with no interrupt key behind it never reaches Mend); the child ends (stdin closed, then SIGTERM
  after 3 s, SIGKILL after 2 more) and the turn finishes in Mend (`completed` in `mend history`).
- `pi-model-switch`: `/model` to or from a Mend model while a run goes waits for the run to settle
  (`Mend: the model changes to <name> when this turn ends.`), so a Mend turn's next part never goes
  to another provider.
- `pi-untouched`: on any other model, pi's active tools and each tool's source are exactly those of
  pi without the extension (a read-only `defaultTools` stays read-only).
- `pi-tree`: Mend's five tools are active exactly while a Mend model is selected, after `/tree`
  (which restores a branch's tool set with no model change), a new, resumed or forked session and a
  reload, as after `/model`; a branch's other tools, and a Mend name another extension owns, are
  left as they are.
- `pi-transcript`: pi's saved session file holds no URL user name or password and no Mend token
  (`mak_`, `mdt_`, `mel_`, `meg_`), whether they came in a command, its output, a diff, a link, the
  agent's words or an error; the rest of what the agent ran and wrote is kept as it was.
- `pi-queue`: a message typed during a Mend turn is queued as pi's follow-up, the status line reads
  `Mend · your message is queued: it goes as its own turn when this one ends`, and it goes as its
  own turn after. Several queued messages pi hands over together go as one turn, in order, each
  once.
- `pi-resume`: pi keeps the ACP session id in a `mend-session` custom entry; reopening the pi
  session (`pi -c`, `/resume`) sends `session/resume` with it; `/new` starts a new ACP session.
- `pi-commands`: `/mend status` (from `mend acp status --json` when the CLI has it, else the session
  id, agent and page with
  `(this mend cannot report the session's state yet: update mend for the full status)`),
  `/mend open` (the opener on the session's page; `Opened <url>`), `/mend pull`
  (`mend pull <session>`), `/mend login`, `/mend agent [name]` (from `mend acp harnesses` when the
  CLI has it), `/mend approvals ask|bypass`, `/mend copy on|off`, `/mend stop`, `/mend help`.
  `/mend open` opens only an `http:`/`https:` address with no user name or password, through
  `xdg-open`, `open` or `rundll32 url.dll,FileProtocolHandler` (never `cmd /c start`).
- `pi-troubles`: one line each, as the reply: `Mend: not signed in. Run `mend
  login` in a terminal, then send your message again.`, `Mend: the mend CLI is not on pi's PATH. …`,
  `Mend: mend acp stopped (…). Check that the Mend server is up (`mend
  doctor`), then send your message again.`
- `pi-guards`: with a Mend model selected, `/compact` is cancelled with
  `Mend: pi does not compact a Mend session; its history lives in the session.`, a tree summary is a
  fixed line, and a request that is not the person's message gets the error
  `Mend answers only what you type here; …`.

## How to get to it (user POV)

- `pi install ./integrations/pi` from a clone (or `pi -e ./integrations/pi` for one run), then
  `/model` → a `mend/…` model, in a checkout of an adopted project.
- pi's RPC mode (`pi --mode rpc`): the same, approvals as `extension_ui_request` `select`.

## Driving it with verify

- Every pi this map starts runs with `HOME` and `PI_CODING_AGENT_DIR` in a scratch folder, and
  `PI_OFFLINE=1`; never the owner's own pi or its folders, and never sign that pi in to a provider.
- `.agents/skills/verify/scripts/pi-client.mjs --cwd <checkout> --out <dir> --mend "<CLI under test>"`
  drives pi in RPC mode with the extension through every sub-feature above that a script can see
  (approval, declined step, exit code, truncation, `/mend stop`, quit, resume, `/mend status`,
  `open`, `pull`, another extension's `bash`, the untouched tool set, a model switch mid-call, a
  slow quit, `/new` during a reconnect, the saved transcript, `/tree`, `/mend stop` at start, signed
  out). It writes `transcript.jsonl` and `observations.json` and prints `seen` or `NOT SEEN` per
  step.
- The TUI is driven in a tmux server of its own (`tmux -L <name>`) with a no-op `xdg-open` first on
  `PATH`; capture the pane after each step.
- `integrations/pi/test/fake-mend.mjs` replays recorded turns for a run with no Mend
  (`PI_MEND_COMMAND=<path>`); `integrations/pi/test/*.test.ts` covers the mapping, the turn across
  pi's calls and the session's lifetime against it, and `pi.integration.test.ts` drives real pi
  1.8.0 (the devDependency's CLI, RPC mode) with `test/fixtures/probe.ts`, a second extension that
  can own `bash` or `mend_bash`, slow pi's quit, add a local model, report the active tools and move
  around the session tree (`/probe-leaf`, `/probe-tree <id>`). `FAKE_MEND_SLOW_NEW_MS` slows the
  fake's `session/new`, for a stop during start-up.
- On Windows, `src/launch.ts` runs npm's `mend.cmd` as its own script under Node, with no shell; it
  is unit-tested with a fake `PATH` and layout and has not been run on Windows.

## Gotchas

- After a quit mid-turn, the reopened pi session shows that turn as pi left it (`Command aborted`,
  `Operation aborted`); Mend records it `completed` (`mend history`).
- On the very first use, the Mend model already selected keeps "thinking off" until it is picked
  again or pi restarts; the other Mend models, listed once `mend acp` answers, have thinking.
- Mend records a Codex command the person declined as `completed` with no output (SLNT-1623), so its
  `bash` box shows `(no output)`; the agent's reply says it did not run.

- The owner's pi is a Bun-compiled binary: the extension runs under Bun there and under Node for a
  pi from npm. A missing `mend` is found by looking on `PATH` before spawning.
- A call that starts in the session while pi waits on another shows only once that one finishes.
- With the copy off the folder never shows the session's work; `/mend pull` brings it as a branch.
- `/mend status` reads `mend acp status`; with a `mend` older than that command (before #2112) it
  shows the session's page only, and `/mend agent` takes a typed name, which `mend acp` checks.
