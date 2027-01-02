# Mend in Blood

Mend is your own cloud for coding agents: isolated workspaces that run Codex, Claude Code or any
command, driven from the `mend` CLI, a web console or another program over HTTP and WebSocket.

This is the `blood` branch, a rewrite of sealantd, sealant and Mend as one Blood codebase. The
TypeScript Mend stays on `main` until cut-over. Never merge between the two, and never change
`main`, its scheduled runs or the owner's servers from here. `docs/blood-architecture.md` says what
carries over, how the packages fit together and what is being built next. Work is tracked in Linear
under SLNT-1792.

Rules shared by every Sealant repo live in `../agent-home`. Its `pnpm verify`, receipt and changeset
rules describe `main` and do not apply here.

## Layout

- `apps/mend`: the CLI. Its commands use the public API only, except `mend server`, which runs
  Postgres, the server and a node on this machine (`--boot`: as a user's systemd service, with
  `uninstall`, `backup`, and `restore`; `docs/blood-operations.md`), and
  `mend node pair|install`, which hand over to mend-node. `mend nodes` lists and manages machines.
  `mend checkpoints`, `mend diff [--turn N]` and `mend land [--as NAME]` read the server's
  checkpoints and land them.
- `apps/mend-server`: the API, the engine and the event streams, on Postgres. The engine holds a
  channel for each node and places each session on one (`engine.blood`), opening an ask on the
  workspace's removal ledger row before every `Run`, `Stop` and `Export`; `restore.blood` answers
  a new workspace's restore with each object's own key and URL; `remover.blood` authorizes and
  issues the removals that are due, on a thread of its own. `mend-server forget-node` writes off a
  node that never comes back. `docs/blood-capture-step5.md`. `retention.blood`, another thread of
  its own: which captures are kept (`capture.retain`), the doom of packs nothing names under the
  project's guard, the store's deletions, the idle stop and what is left of deleted sessions;
  `recover.blood` writes the capture a person's choice after a lost pack makes. `storeslow.blood`:
  the server's own slow calls to the store on API workers (a plan's looks, a restore page, lost
  packs, a recover's walk) take a slot of their own and stop at a time budget, `store_slow`.
  `docs/blood-capture-step6-retention.md`. `checkpoints.blood` makes the commit of each `mark` and
  `final` capture of a session's repository in a repository of the server's own for each project
  (`<repos>/<project>.git`; a shallow session's is its own), on three threads, never two of one
  project at once, and answers diffs from those commits; a session of several repositories has
  one for each, from its directory in the one save, and `severaldiff.blood` answers their diffs;
  `landing.blood` lands a session's change
  as `mend/<name>` of the project's repository, a row moved step by step on another thread.
  `docs/blood-capture-step6-landing.md`. `words.blood`: the server's vocabulary of codes that may
  leave, which `words_tests.blood` checks against its sources. `machines.blood`: pairing (`/pair/start`, `/pair/claim`), a
  machine's token replaced (`/node/token`), and what people do with machines (`/machines`,
  `/sessions/{id}/machines`); the engine weighs each machine's fit, drains and removes machines,
  and refuses a node of another protocol in words before any message. `docs/blood-machines.md`.
  `terminal.blood`: a terminal asked for (`POST /sessions/{id}/terminals`, every check, a ticket)
  and opened (its WebSocket, on the reactor from memory: the ticket spent once by the credential
  that asked); `relay.blood`: every terminal's bytes on one thread that never waits on the
  database, whose access the feeder decides again each second (`termbook.blood`, in `Hub`);
  `standin.blood`: the shell of the test hook `MEND_SERVER_TEST_TERMINALS`. `docs/blood-terminals.md`.
  `standby.blood`: reconciles each connected machine's hot standby pool (`StandbyWarm`,
  `StandbyRetire`, `Hello.standbys` orphan cleanup, `claim_standby` at turn dispatch, and
  `/metrics` gauges/counters). `docs/blood-standbys.md`.
- `apps/mend-node`: runs sessions on a machine and keeps their durable logs, and relays each
  workspace's saves to the store and the server (`ship.blood`), with its guest's statuses. A new
  workspace of a session that moved comes back from its registered saves (`restore.blood`); a stale
  one is paused, and its work exported as a branch on the person's word (`export.blood`).
  `docs/blood-capture-step4.md`. It delivers each ask to its guest in rising order and keeps what
  it knows of the removal ledger beside each workspace (`ledger.blood`); it removes a workspace only
  on a request the server issued, keeping its answer before it gives it (`remove.blood`).
  `mend-node rm` keeps a workspace whose work is not saved unless `--discard-unsaved`. At each
  turn's end, and when a landing asks, it has the guest save the repository as a mark and says
  which capture that is: the server's checkpoint. It reaches its server over TLS (`serve.blood`,
  through `objstore.Tunnel` for the channel), pairs with a code a signed-in person approves and
  keeps a token of its own, replaces it, and installs itself as a user's systemd service
  (`pair.blood`). `docs/blood-machines.md`. A terminal the server asks for runs on one of its
  16 terminal workers (`terminal.blood`): a connection of its own to the server
  (`nodeproto.TERMINAL_PATH`) and to the guest (`connect`), and the shell on a PTY as the
  agent's user. `docs/blood-terminals.md`. It prepares its workspace image itself, in the
  background from its start (`image.blood`): the base built from the Dockerfile `pkg/runtime`
  carries (`base.blood`, tagged by its hash), any other image pulled, and a microVM's root disk;
  a session that comes meanwhile waits for it. It says how its image stands (`nodeproto.Image`), the
  server keeps it on the machine's row (migration 22) and places a new session only on a machine
  whose image is ready (`session.Fit.ImagePreparing`, `ImageFailed`), saying so
  (`api.Waiting.ImagePreparing`); `mend nodes` and `mend server status` show it. It keeps its current image and every image a
  workspace names, and forgets any other of its own a day after it was last named (`keep.blood`).
  A repository on its own machine goes into a new workspace as git's bundle, streamed into one
  process of the guest's as git makes it and cloned only once it came in whole (`code.blood`).
  It keeps the pack a start of a repository on its own disk made, for the next start of the same
  refs, for the projects and addresses its server's `ToNode.Kept` names alone (`kept.blood`,
  `mend-node serve --no-keep`, `mend-node forget-kept`), and a forge's as the forge lists it for
  the session's person, fetched by id into a kept repository through the workspace's proxy and a
  bridge of its own that lets through one host's `CONNECT` with its token (`forge_fetch.blood`,
  `forge_keep.blood`, `mend-guest bridge`). `docs/blood-kept-packs.md`.
  `docs/blood-starts.md`. `standby.blood`: warms empty, closed-egress `b-*` standbys on a
  dedicated worker, scans disk/runtime for `Hello.standbys`, fences late `StandbyRetire` with
  `is_bound_on_disk`, and binds or cold-rebuilds under the same `b-...` name on `Run`.
  `docs/blood-standbys.md`. `words.blood`: its codes that may leave; each of
  `serve`'s tasks provides its own export layer (`serve.blood` says why).
- `apps/mend-guest`: the static daemon inside a workspace. It owns the processes and their output,
  and saves the workspace into a store on its own disk (`saver.blood`, `saves.blood`, `watch.blood`),
  queues each save to ship (`queue.blood`), gives the node the oldest and sweeps what nothing needs
  (`ship.blood`), and restores a save before anything runs. `docs/blood-capture.md` steps 2 and 3.
  It takes each ask before anything acts on it and says whether its work is saved, counting its
  statuses on its own disk (`Take`, `Status`, `Close`; step 5).
- `pkg/session`: the turn rules on both sides, and where a session runs (`place.blood`), with
  their models; which machines may take a session, and why not (`machine.blood`: `fit`, whose
  machine it is, drained, full, short of room, platform), with the table that one person's session
  never goes to another's machine. `pkg/store`: SQL and migrations; `removal.blood` holds `pkg/removal`'s row to
  Postgres, every writer locking the session, then the worktree, then the workspace;
  `retention.blood` holds `capture.retain` and `capture.PackState` to it: the spans that say which
  packs each capture names, the project's guard a register and a doom meet on (taken after those
  three), the trash, pins, the idle stop and a session's deletion; `machines.blood`: pairings,
  guesses, whose each machine is, its limits, drain and removal, and tokens replaced. `summaries.blood`:
  what a list of sessions shows and the feed that keeps it right, by triggers on the columns it
  reads and a cursor that keeps a snapshot (`docs/blood-api.md`, "Session summaries").
- `pkg/capture`: the capture queue and the server's chain, pure, with their model; what is kept
  (`retain.blood`: `retain` and `PackState`, with the guard's model in `guard_tests.blood`).
  `pkg/removal`: when a workspace may be removed, the same way. `pkg/standby` and
  `pkg/standby/model`: pure hot-standby pool state machine and exhaustive `verify` model, backed by
  `pkg/store/src/standby.blood` (migration 38). `docs/blood-standbys.md`. `docs/blood-capture.md` is Phase 3's design, and
  `docs/blood-capture-step3.md`, `-step4.md` and `-step5.md` what steps 3 to 5 built.
- `pkg/budget` and `pkg/budget/model`: organization and per-member resource budgets (open sessions,
  daily turns, monthly billable tokens, live capture storage bytes) and exact idempotent
  `UsageDelta` rollups, pure, with an exhaustive `verify` model; `pkg/store/src/budgets.blood`
  enforces ceilings atomically (`429 budget_exceeded`) with `usage_periods` rollups and canonical
  lock ordering, and `docs/blood-budgets.md` documents the operator and owner API and CLI
  (`mend budget`, `mend members budget`, `mend operator org budget`).
- `pkg/access`: who may do what to which thing, one pure function (`decide`) with its table, and
  the `Grant` that every store function acting for a person takes, which only `check` makes.
  `pkg/store`: `actors.blood` reads who a key or a sign-in is, the facts a decision needs (`ask`),
  and decides again under the write's locks (`hold`); `accounts.blood` (logins, sign-ins, failure
  counts, the audit helper), `orgs.blood` (invitations, roles, removal, resets, sharing, keys,
  approvals, the operator, the audit log), `accounts_delete.blood` (account deletion and anonymized
  tombstones), and `orgs_delete.blood` (organization deletion and step 6c purge,
  `docs/blood-deletion.md`). `apps/mend-server`: `gate.blood` says what each route
  asks, with no default arm; `auth.blood` (scrypt through `pkg/ossl`, cookies, ADR 0004's origin
  rule, the device cookie); `people.blood` the routes of people and access; `approve.blood` the one
  HTML page, for `mend login`. `apps/mend/src/people.blood`: the CLI's access commands, which sign
  in with a password for what a key may not do. A test of access is tagged `access`, and runs in
  CI's job of that name. `docs/blood-access.md`.
- `pkg/capture/check`: what the server reads of a capture before it acknowledges it, pure, within
  stated bounds, asking what earlier checks found through its `Facts` service. `pkg/capture/vault`: sealed objects (to a project's X25519 key, AES-256-GCM in
  segments) and project keys sealed under the server's master key, through `pkg/ossl`.
- `pkg/objstore`: the server's store, a directory or S3, written only through presigned URLs
  (SigV4, or the server's own tokens), each pack under a name that carries its generation, and a
  small HTTP client for it: TLS through `pkg/ossl`,
  names resolved with a deadline, kept connections (`docs/blood-store-tls.md`), and a connection
  switched by an HTTP upgrade, read and written without blocking (`tunnel.blood`): a node's channel.
- `pkg/gitdata`: a git repository read as bytes, pure, each parser bounded and fuzzed: refs,
  `packed-refs`, the config, the index, `.gitignore`, `.gitattributes`, line endings, loose objects
  and packs (`PackCheck`), the names git's fsck refuses, and the server's own trees, commits and packs.
  `pkg/capture/git`: a checkpoint's commit from a capture, what `git add -A` stages, through its
  `Objects`, `Repo` and `Cache` services, pure. `pkg/gitrepo`: the server's own git, with no system
  or global config and no hooks, only on repositories of the server's, `Repo` over it, and the
  fast-forward push, with the Git login its caller works out (`apps/mend-server/src/gitpush.blood`).
- `pkg/capture/format`: the one capture format (chunks, packs, directory objects, manifests),
  pure, with decoders that take hostile bytes, and the `Store` service. `pkg/capture/disk`: reading
  a directory into it and writing one back, with `openat`-style calls in its own C, a store on
  disk, and which names of a root are each chain's (`select.blood`). `pkg/czstd`: zstd 1.5.7, vendored C. `apps/mend-capture`: both by hand, to measure.
- `pkg/api`, `pkg/nodeproto`, `pkg/guestproto`, `pkg/wire`: what is said between them; what a client may count on, such as operation ids and each event's shape, is `docs/blood-api.md`.
- `pkg/runtime`, `pkg/runtime/docker` and `pkg/runtime/vm`: starting workspaces. `pkg/guesthost`:
  talking to a guest.
- `apps/mend-runner`: one for each microVM. It gives the monitor a network namespace whose only
  way out is the workspace's proxy, jails it, and keeps it. `pkg/runnerproto`: its plan, rules
  and jail check, pure. `pkg/linux`: the host's Linux calls, the only C on the host side.
- `pkg/agent`: what every agent says, in one vocabulary: events, typed items (`other` for one no
  version knows), usage, requests (approval or question) and their answers, and a refusal kept
  apart from an unknown. `pkg/agent/codex`: Codex's app-server protocol. `pkg/agent/claude`:
  Claude Code's stream-json, tested against transcripts of the real 2.1.358.
  `pkg/agent/replay`: replay agents for both, which are not real agents: the workspace suites run
  them, and `mend server start --replay-agents`. The node drives either through `Adapter`
  (`apps/mend-node/src/agents.blood`); `pkg/session/request.blood` is a request and its answer,
  with a model. `apps/mend-server/src/logins.blood` seals a person's logins (migration 9) and says
  what each workspace gets of one; `refresher.blood` is the one refresher, running Codex's own
  refresh in a directory that outlives a crash. `docs/blood-agents.md`.
- `pkg/telemetry`: how every program starts `std.Log` (`Setup.from_env`: `MEND_LOG_FORMAT`,
  `BLOOD_LOG`), the keys records carry, and the one list of what may leave the machine
  (`allow.blood`: `allowed()`, a program's `Vocabulary` of codes), and a trace from a person's
  command to the agent (`trace.blood`: a client's `traceparent` taken only from a signed-in
  request, and only its ids; a turn's passed on with the server's answer to whether it is kept).
  `pkg/telemetry/export`
  (`telemetry.export`): logs, spans and metrics over OTLP/HTTP and errors as Sentry envelopes, off
  until `OTEL_EXPORTER_OTLP_ENDPOINT` or `SENTRY_DSN`, through one bounded queue and a thread of
  its own, over `pkg/ossl`. `docs/blood-telemetry.md`.
- `pkg/vmm`: the `Vmm` service, `pkg/vmm/ch` for Cloud Hypervisor v54, and `pkg/vmm/marrow` for Marrow.
- `apps/mend-egress` and `pkg/egress`: a workspace's only way to the network, and its pure rules;
  `git.blood`: the Git login the proxy sets on fetches of named repositories, and pushes refused
  (`docs/blood-git-logins.md`). `pkg/forge`: GitHub and GitLab, pure: a forge's place, the check
  of a token and its answer. `apps/mend-server/src/gitlogins.blood`: a person's Git logins,
  checked with their forge through `objstore`'s address guard (`Dial.public_only`, which keeps a
  host a member names off the server's own network unless `--forge-host` names it) and sealed.
  `pkg/ossl` is the small OpenSSL 3 binding it does TLS and certificates through, and the crypto
  saves are sealed with (X25519, HKDF, HMAC-SHA-256, AES-256-GCM). On NixOS, source
  `tooling/env-openssl.sh` before building anything that links it. `pkg/egress/node`: how a node
  runs one proxy for each workspace, and how the last one ended (`ended.blood`: a trap, out of
  memory from the cgroup's `memory.events`, a signal), the words the runtimes say a guest's and a
  monitor's end in too (`say_ended`).
- `pkg/projectenv`: a project's variables and secrets, pure: the names and values a project may
  hold (the agents' own names refused, with a way that works), its limits, and `.env` files read.
  `pkg/store/src/projectenv.blood` keeps them at a revision (migration 24), a secret sealed;
  `apps/mend-server/src/projectenv.blood` is the route, the seal and `ToNode.Env` before each turn;
  the node starts the agent again when the revision moved; `mend env` (`apps/mend/src/env.blood`).
  `docs/blood-project-env.md`.
- `pkg/wait`: waiting in a test for a condition, with a deadline, in place of a fixed sleep.
  `pkg/testport`: the one way a test picks a port to listen on, below the kernel's range for
  outgoing connections and out of the ports our jobs use by number, never a port-0 listener's.
- `web/`: the web console, a static TypeScript app (Vite, React, TanStack Router and Query) on the
  kit copied from `main`'s `packages/ui` into `web/ui` (`scripts/kit.mjs check` lists what differs,
  each with its reason). `mend-server --web DIR` reads its build whole into memory and serves it
  (`apps/mend-server/src/console.blood`); a build it cannot serve stops nothing. Its pages answer at
  `api.console_pages()`, never an API path. `pnpm -C web check` before a commit, and
  `pnpm -C web e2e` (Playwright against a real server, `MEND_SERVER_BIN`) for the browser suite and
  every state's picture. `web/README.md`.
- `tooling/gates`: the gates CI runs beside the tests (`gates.py`, proved by `test_gates.py`): the
  lint baseline, pure packages, long sleeps, the `Check` job, and each suite's list of tests
  (`suites.json`, `suites/`). `docs/blood-gates.md` says what each is for and what to do when it
  fails.

Marrow, our own microVM monitor, is a separate repo, `../marrow` (`sealant-sh/marrow`). Mend starts
its program through a `Vmm` layer, as it does with Cloud Hypervisor, when `MEND_NODE_MARROW` names it.

## Working here

Read the Blood skill at `~/.blood/default/share/skill/SKILL.md` first. The compiler is young and its
diagnostics are good, so trust them over memory.

Native tests and builds need Clang 16 or newer. On NixOS:
`export BLOOD_CC=$(nix build --no-link --print-out-paths nixpkgs#llvmPackages_19.clang)/bin/clang`.

Before a commit, run these and see each pass:

```sh
blood check
blood lint
blood test
python3 -I tooling/gates/test_gates.py
python3 -I tooling/gates/gates.py static
```

A new test goes on its suite's list (`gates.py lists --update`). A dropped failure that is meant says
why with `// discard:`, and a sleep of a second or more in a test says why with `// wait:`.
`docs/blood-gates.md` has the rest.

- Give every package a `caps` list. A pure package has `caps: []`: no C, and no `std.sys` service in
  a `needs` row (`gates.py purity`; the exceptions are in `tooling/gates/purity-allowed.tsv`). Only
  an app provides `std.sys.Host`.
- A test that needs Postgres is tagged `db`, one that needs Docker `docker`, and one that needs the
  private `marrow` program `marrow`, which no CI job runs. The end-to-end suites are tagged by their
  step too (`saves`, `resume`, `removal`, `retention`, `recover`, `machines`, `systemd`), each run by a CI job of its
  own. A skipped test has proved nothing: say so, and make CI fail on it. `gates.py run` does, for every suite in CI.
- Tests wait for a condition with a generous deadline (`pkg/wait`), never for a fixed short time.
- No test starts a server, a node or a container, or signals any process, unless its run was started
  with `MEND_TEST_MAY_KILL=1`: CI sets it, and `gates.py run SUITE` sets it for that suite. A bare
  `blood test`, which runs the whole workspace even from inside `pkg/x`, skips each such test at its
  start, saying why, and `testkill` refuses every signal; a test that starts processes checks
  `testkill.may_not` first (its rig or kit does), and CI fails a suite with a skipped test. A db
  test of the server's takes its database through `server_database_url`, which holds it to the
  same switch. A tag alone names no target: `blood test --tag db` is the whole workspace too.
- A test kills only a process it started and holds as its child, or one it has checked is its own
  program in its own temp directory, or the one that started then: through `pkg/testkill`, which
  reads `/proc/<pid>/cmdline` and signals through a pidfd. Never a parent's pid, which for an
  orphan is init or `systemd --user` (killing that ends a person's desktop session), and never by
  a pattern (`pkill`, `pgrep … kill`). A process the test must kill and did not start writes its
  own pid in the test's directory, as a keeper writes `<exit>.keeper`. In tests `gates.py kills`
  refuses every other signal, and every read of a parent's pid (`/proc/<pid>/stat`, `PPID`),
  unless the line says why with `kill:` (inside a container, whose pids are its own; a script's
  own `$!`). Suites that kill nodes, proxies, keepers or servers run in CI, never on someone's
  desktop unless they ask for it.
- Output from an agent, a repository or a diff may be any bytes. Never turn a decoding failure into
  an empty result.
- C and raw pointers stay inside the package that needs them. Everything else calls a `service`.
- A state machine with more than one writer is one pure transition function plus a `verify` model of
  it. The model also has a planted bug that it must catch by name (`verify.breaks`), with every
  check on, and a space explored whole asserts `assert_proved()`.
- Use the standard packages, and the skill's references on them, before a helper of
  one's own: `std.Log` with `log`'s sinks, `metrics`, `otel`'s encoders, `schedule`, `cache`,
  `ratelimit`, `config`. Read their sources, not only their signatures.
- Operations are records, never `eprintln`: `std.Log.log(level, target, msg, fields)` with a target
  (`guest.saver`), the keys of `pkg/telemetry/src/fields.blood`, and for an error `error.kind` and
  `error.place`. What a person reads from a command stays on `Stdio`. A new piece comes with its
  records, spans, metrics and error reports from the start, and its tests assert records from
  `log.Ring.Buffer`, not standard error. A code that may leave goes on its program's `Vocabulary`.
- Every token, password, key, DSN and signed URL is held in `std.Redacted` from where it is read
  (`std.Redacted` does not wipe: keys that must be wiped stay with `pkg/ossl` or
  `std.crypto.Secret`). Nothing is added to what may leave without a change to
  `pkg/telemetry/src/allow.blood` and its tests. `docs/blood-secrets.md` says where each secret
  may be; a new one gets a row there, and a marker in `secrets_e2e_tests.blood`.
- Blood's own crypto and TLS are unaudited. Put TLS in front with a reverse proxy, and use OpenSSL
  through `pkg/ossl` for real secrets (Blood 0.0.28 replaced `crypto.openssl` with `crypto.awslc`).

Changes land by PR into `blood`, squash-merged once `Check` passes: the one job that
needs every other job in `.github/workflows/blood.yml`.
