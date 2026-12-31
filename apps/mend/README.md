# mend

The CLI. `mend server` runs Mend on this machine. The other commands talk to a server over its
public API only.

```sh
mend server start [--runtime docker|vm] [--image IMAGE] [--port PORT]
mend server status | stop | logs [server|node|postgres] [-f]
mend login URL
mend project add [--name NAME] URL|PATH...
mend connect codex | claude [--api-key [--endpoint URL]] [--from-file AUTH_JSON]
mend logins [remove codex|claude]
mend codex [--project NAME] [--ask] "PROMPT"
mend claude [--project NAME] [--ask] "PROMPT"
mend answer SESSION (--accept | --accept-session | --decline | --cancel | ANSWER...)
mend send | attach | stop SESSION
mend sessions
mend diff SESSION
```

## mend server

`start` checks for Docker and the workspace image (`mend-base:dev`). Then it starts Postgres in a
container, runs the
migrations, starts `mend-server` and a `mend-node`, logs this machine's `mend` in, and waits until
the node is connected. Running it again when everything is up changes nothing. A start that fails
says why in one message and stops whatever it had started.

`mend-server`, `mend-node` and `mend-guest` (the static build) are found next to `mend`, then on
`PATH`. `MEND_SERVER_PROGRAM`, `MEND_NODE_PROGRAM` and `MEND_GUEST` override that.

The web console is `mend-web` next to `mend` (the `mend-web` archive CI builds, unpacked there, or
`web/dist` after `pnpm -C web build`), or the directory `MEND_WEB_DIR` names. `start` gives it to
the server with `--web` and says where it is; with none it says how to add one, and everything else
works the same. `status` says whether the server serves it (`console`).

- **One keeper per install.** `mend server keep` runs in a session of its own, so it outlives the
  terminal. It runs the server and the node, starts a part again when it dies (waiting longer each
  time, up to 30 s), and keeps their logs in files of at most 8 MiB, with one older file each.
  On SIGTERM it stops the node, then the server. Workspaces are not the node's children, so they
  keep running, and the next start picks them up.
- **Secrets are files.** The Postgres password, the node's token and this machine's access key
  are generated once and kept in `secrets/`, mode 0600 in a 0700 directory. Postgres reads its
  password from a mounted file, and the server and node take theirs with `--database-url-file`
  and `--token-file`. No secret is in an argument, a variable, a label or a log.
- **Saves and their key.** The server keeps workspaces' saves in `saves/`, sealed under the master
  key in `secrets/store-key`, which `start` makes once and names when it ends. Without that file no
  save can be read again: back it up with the database (the Postgres volume), and keep the copy
  apart from `saves/`.
- **Loopback only.** Postgres and the server listen on 127.0.0.1. A port another program holds is
  skipped, and the port that was chosen is remembered in `install.json`.
- **Only its own things.** The Postgres container and volume are `mend-postgres-<install id>`,
  labelled `sh.mend.install=<id>`. A container or volume of that name without the label is
  refused, never touched. A process is this install's only if it was started with this install's
  secret files, and a recorded pid counts only with its start time and the keeper's lock held.
- **A kill at any moment is safe.** Files are written whole under another name and renamed.
  `start` and `stop` hold a lock, so two at once run one after the other. Registering the person
  and the node is idempotent. A keeper that died leaves its parts running; the next keeper finds
  them by their secret files and stops them before it starts new ones.
- **Upgrades.** The server applies new migrations as it starts. A database with a migration this
  server does not know is refused, and the start says which versions.

Everything lives in `$MEND_STATE_DIR`, by default `~/.local/state/mend-blood`. Two installs with
different directories share nothing. `mend server` does not survive a reboot yet; run
`mend server start` again after one.

| Variable | |
| :--- | :--- |
| `MEND_STATE_DIR` | where `mend server` keeps everything |
| `MEND_CONFIG_DIR` | where the login is kept, by default `~/.config/mend-blood` |
| `MEND_DOCKER` | the docker program |
| `MEND_NODE_*` | passed on to the node, such as `MEND_NODE_CODEX` in tests |
| `MEND_SERVER_LOG_MAX_BYTES` | for tests: a smaller log limit |

## Tests

`src/server_e2e_tests.blood` runs `mend server` against real Docker, with the stand-in Codex the
server's tests use: from nothing through a session to its diff, a stop in the middle of a reply,
two starts at once, `start` killed at random moments (`MEND_START_KILL_ROUNDS`, 10, and
`MEND_START_KILL_SEED`), each missing requirement, taken ports, two installs side by side, an
unrelated container and process, and a database a newer Mend made. They are tagged `docker` and
need `MEND_CLI_BIN` and `MEND_SERVER_BIN` as well as what the node's Docker tests need. Without
them they say SKIPPED, and CI fails on that.
