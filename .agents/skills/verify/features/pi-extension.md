# Drive a session from pi

The pi extension (`integrations/pi`, `@sealant/pi-mend`) puts Mend in pi's model list. It starts
`<mend> acp --client pi --no-mirror` (or without `--no-mirror` when the copy is on) and speaks ACP
to it, so everything acp.md says of `mend acp` holds. A Mend model's stream is the Mend session:
pi's model never runs, and pi's `bash`, `edit`, `write` and `read` are replaced so a Mend call is
drawn in pi's own box but never run locally. Not the same as pi-profile.md, where Mend runs pi
inside a workspace.

## Sub-features

- `pi-models`: `pi --list-models mend` lists `mend/default` before first use, and one model per
  value of the session's Model option (`mend/<id>`, named `Mend · <name>`) once `mend acp` has
  answered; the list is kept in `<agent dir>/mend/settings.json`.
- `pi-turn`: a prompt on a Mend model becomes one session turn (`session/prompt` with the typed
  words only); the session's words and thinking stream as pi's; a command is a `bash` box with its
  output, an edit an `edit` box with the session's diff, a new file a `write` box, other steps
  `mend` boxes. pi call ids start `mend-`. The first edit of a pi session, with the copy off,
  notifies `Mend: the session's edits are in its workspace, not in this folder. …`.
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
- `pi-esc`: Esc mid-turn sends one `session/cancel` (250 ms later) and the turn's message ends
  `aborted`; the next prompt works.
- `pi-quit`: quitting pi mid-turn sends no `session/cancel` (stdin closed, then SIGTERM after 3 s,
  SIGKILL after 2 more); the turn finishes in Mend. An Esc at least 50 ms before the quit still
  stops it.
- `pi-queue`: a message typed during a Mend turn is queued as pi's follow-up, the status line reads
  `Mend · your message is queued: it goes as its own turn when this one ends`, and it goes as its
  own turn after.
- `pi-resume`: pi keeps the ACP session id in a `mend-session` custom entry; reopening the pi
  session (`pi -c`, `/resume`) sends `session/resume` with it; `/new` starts a new ACP session.
- `pi-commands`: `/mend status` (from `mend acp status --json` when the CLI has it, else the session
  id, agent and page with
  `(this mend cannot report the session's state yet: update mend for the full status)`),
  `/mend open` (the opener on the session's page; `Opened <url>`), `/mend pull`
  (`mend pull <session>`), `/mend login`, `/mend agent [name]` (from `mend acp harnesses` when the
  CLI has it), `/mend approvals ask|bypass`, `/mend copy on|off`, `/mend help`.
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
  (approval, refused edit, exit code, truncation, Esc, quit, resume, `/mend status`, `open`, `pull`,
  signed out). It writes `transcript.jsonl` and `observations.json` and prints `seen` or `NOT SEEN`
  per step.
- The TUI is driven in a tmux server of its own (`tmux -L <name>`) with a no-op `xdg-open` first on
  `PATH`; capture the pane after each step.
- `integrations/pi/test/fake-mend.mjs` replays recorded turns for a run with no Mend
  (`PI_MEND_COMMAND=<path>`); `integrations/pi/test/*.test.ts` covers the mapping, the turn across
  pi's calls and the session's lifetime against it.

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
- `/mend status` needs `mend acp status`, which arrives with the Paseo plugin's PR (SLNT-1598);
  before that it shows the session's page only.
