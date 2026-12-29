# mend-node

Starts workspaces on this machine and runs agents in them. For now a command line drives it; later
the server does, over the node channel.

```sh
mend-node run --image IMAGE --repo URL|PATH [--name NAME] [--user USER] -- COMMAND...
mend-node codex --repo URL|PATH --login FILE [--name NAME] [--image IMAGE] [--verbose] PROMPT
mend-node diff NAME
mend-node ls
mend-node rm NAME
```

`run` streams the command's output and exits with its status. `codex` runs `codex app-server` in
the workspace through `agent.codex`, shows the reply as it streams, and ends with the change.

| Variable | Default |
| :--- | :--- |
| `MEND_NODE_STATE` | `$XDG_STATE_HOME/mend-node`, else `~/.local/state/mend-node` |
| `MEND_GUEST` | `mend-guest` beside this program. It must be the static (musl) build. |
| `MEND_NODE_DOCKER` | `docker` |
| `MEND_NODE_IMAGE` | `mend-base:dev`, for `codex` (build it from `images/base`) |

## What holds

- **A crash loses nothing.** The container and its processes keep running. Each run has a
  delivery log in the state directory, appended before output is shown, one record per sequence.
  A new mend-node finds the container by its name and labels and attaches from the log's end.
  The log holds every sequence once. What is shown on the terminal can repeat or miss the one
  chunk that was between the append and the write to standard output when the node died.
- **A launch is idempotent** by workspace id: see `pkg/runtime`.
- **Each run's process has a new name**, saved before it is started.
- **Codex resumes mid-turn.** The adapter is rebuilt by feeding it the log again, and the writes it
  asks for that the run record counts as taken are not sent again. A write that was in flight at
  the crash is never sent again: the turn is reported as unknown.
- **The login is a file.** `--login` is read here and written over the guest channel to
  `~/.codex/auth.json`, mode 0600, as the agent's user. It is never in arguments, environment,
  labels, image layers or logs.
- **Code goes in with `git clone` in the workspace**, as the agent's user. A path on this machine
  goes in as a `git bundle` of its branches, streamed in pieces. Uncommitted changes there are not
  in it. The change comes out as `git diff` against the commit it started from, with new files,
  through a separate index so the workspace's own is left alone.
- **One mend-node per workspace**, held by a lock in its state directory.

## Tests

`src/docker_tests.blood` needs Docker and is tagged `docker`. Without `MEND_NODE_TEST_BIN`,
`MEND_GUEST` and `MEND_NODE_TEST_IMAGE` its tests are reported as skipped. CI's `node-docker` job
builds what they need, runs them, and fails if any was skipped:

```sh
blood build node.main -o out/mend-node
blood build guest.main --target x86_64-linux-musl -o out/mend-guest-static
docker build -t mend-base:dev images/base
MEND_NODE_TEST_BIN=$PWD/out/mend-node MEND_GUEST=$PWD/out/mend-guest-static \
  MEND_NODE_TEST_IMAGE=mend-base:dev blood test --tag docker
```
