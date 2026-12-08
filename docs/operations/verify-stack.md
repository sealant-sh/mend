# The verify stack

A full Mend stack built from source inside one Mend session: sealantd, sealant (API, worker, SSH
gateway) and Mend, each at a ref you name, installed with the product's own `mend server setup`. It
exists so a verifier (an agent running the `verify` skill, or you) can drive a change that spans the
three repositories as one stack, keep the evidence and tear it down. Everything runs in the
session's own Docker service, so the stack is gone with the session's workspace.

The script is `scripts/verify-stack/stack.mjs`; `mend.toml` declares it as the `stack` Service.

## Start it

From a Mend session of the `mend` project, with the project's Docker service on (the default):

```sh
mend service stack                 # the recipe in mend.toml
```

or, with refs, as a Service of your own:

```sh
mend service run --port 3305 --http --name stack -- \
  node scripts/verify-stack/stack.mjs serve --sealant '#345' --sealantd pr:152
```

`serve` builds, installs, runs the check below, then holds while the Service runs. The stack goes
when `serve` goes, however it goes: stopped as a Service (`mend service stop stack`, the web's Stop:
a hang-up, then SIGKILL two seconds later), killed, or failed.

- **A generation is one start's stack.** Each start claims the daemon with a container named
  `verify-stack-owner`, labelled with a claim id made for that start alone. Docker keeps names
  unique, so one generation exists at a time.
- **One kernel lock per daemon orders everything else.** It is flock(2), through util-linux `flock`,
  on `<cache>/locks/<daemon id hash>.lock`: a directory of the caller's, 0700 and no symlink, and a
  file opened 0600 without following a symlink and checked, once open, to be the caller's own.
  Nobody else can create it first or hold it. `serve`, `up`, `mend` and `check` hold it shared for
  their whole life (so `down` waits for no recording window: it is refused while one is open). Every
  teardown holds it exclusive: the watchdog's (it waits), `down` and `down --force` (refused at once
  while a start holds it: "stop serve to cancel it"), and a failed start's (it converts its own
  lock). Every Docker command of a holder's that may change the stack (a create, a run, a removal)
  carries the locked descriptor, so the lock is held until the last of them exits, even when the
  holder itself is killed. A pull, a build or a lookup does not carry it: one left stalled by a
  holder that ended keeps nothing waiting. So a teardown never runs beside a start that is building,
  a sweep never runs beside a new start, and nothing is admitted while a removal, or a command a
  killed teardown left running, is still at work. The kernel releases the lock when its holders end,
  however they end, so no process has to judge whether another is still alive.
- **`serve`'s watchdog makes the claim, and outlives it.** The watchdog is a process in a session of
  its own, without the lock, and `serve` asks it over IPC to create the claim. So a create still in
  flight when `serve` dies belongs to the watchdog, which waits for it however long it takes. When
  `serve` ends, the watchdog runs `teardown <claim id>` under the exclusive lock. That removes the
  generation only if the daemon's owner still carries its claim id, the state file before the owner
  and the owner last. A start that ends holding no claim stops its watchdog. A reply the watchdog
  cannot deliver (the supervisor is gone) is logged, never fatal.
- **A teardown removes what the stack recorded making and has its shape, and nothing it would have
  to infer.** The inner server carries the product's names, which `mend server setup` fixes (Compose
  project `mend`, volumes `mend-store`, `mend-control`, `mend-garage`), so no name, label, path or
  shared network proves whose a resource is. And a session's Docker service is shared with its agent
  and its person (`pnpm dev` starts its database there), so neither does appearing while the stack
  works. A resource is the stack's when both hold:
  - **It was recorded.** Each recording window (`up` from its state volume through setup, the relay,
    the fixture and the check; every `mend` and `check`) snapshots the daemon first. While it runs
    it records, by identity, what has appeared since and has the window's shape: container and
    network ids, and volumes by name and creation time (a volume has no id). It writes every two
    seconds and once more when it ends, to a file of its own under `<cache>/ledger/<daemon>/`
    (directories 0700, files 0600, both checked as the lock's are). `up` copies the ledger into the
    state volume, and a teardown reads both.
  - **It has the stack's shape.** `up` records what the inner server and its sessions make: Compose
    project `mend` and its `mend_…` volumes and network, the volumes setup claims, and inner
    sessions. `mend` and `check` record inner sessions only. An inner session is what the inner
    Sealant makes with `docker run`, never Compose. Its executor is a `sealant-…` container with no
    Compose project that mounts the server's `mend-control` volume. Its Docker sidecar is
    `<executor>-docker`, labelled `sealant.workspace=<executor>`. Its network is
    `<executor>-network`, with no Compose project. The person's own sealant dev stack (Compose
    project `sealant`, from `docker compose up` in `/workspace/repos/sealant`) is none of these.

  A teardown, the watchdog's, a failed start's and `down`'s alike, removes what passes both, plus
  the stack's own infrastructure (its label and its `verify-stack-` prefix, both), and prints each
  removal. Nothing is followed from there. Everything else is left alone and reported with the
  commands that remove it by hand: a recorded volume made again since (every recorded creation time
  of a name counts), anything recorded that has no stack shape, and anything stack-shaped that was
  never recorded. With no ledger, `down --force` removes the stack's own infrastructure only. A
  ledger that cannot be read, or whose directory or files are not the caller's own and private,
  stops the teardown before it removes anything. When a removal fails, the ledger and the state
  volume stay, so the next teardown tries again. Every container the stack runs for a moment (the
  inner CLI, a probe, a copy) carries both the label and the prefix, so one that a killed command
  left behind is found.

- **A watchdog retries; it never assumes.** A lookup or teardown that fails is retried every 30 s at
  most, indefinitely: a daemon that does not answer cannot show that the stack is gone.

Images stay, so the next start reuses every image whose source did not change. `up` builds and
starts without a watchdog, holding the lock only while it runs; `down` removes whatever stack the
daemon holds, once no start is running. What can outlive a `serve`: only a stack whose watchdog was
killed too, which `down` removes; a session's whole Docker service goes with its workspace anyway.
`lifecycle.test.mjs` and `lifecycle.e2e.test.mjs` (real processes, the real lock, a fake Docker)
hold each of these cases.

On your machine, bring the web here and open it:

```sh
mend service connect stack --port 3305     # then http://localhost:3305
```

The port matters: the inner server's origin is `http://localhost:3305`, and a sign-in from any other
origin is refused. To sign in, ask the stack for an invitation and open it:

```sh
node scripts/verify-stack/stack.mjs mend invite --role owner --days 1
```

## Sources

Each repository takes one of:

| Spec                 | Builds                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------- |
| a path (`.`, `/…`)   | that working tree as it is: tracked files, plus untracked ones `git` does not ignore         |
| `#123` or `pr:123`   | the pull request's head on GitHub                                                            |
| a branch, tag or sha | that commit on GitHub                                                                        |
| `pinned`             | nothing: sealant and sealantd as this Mend commit pins them (`--sealant`, `--sealantd` only) |

The defaults are this checkout for Mend, and `/workspace/repos/sealant` and
`/workspace/repos/sealantd` when `mend repo add` brought them into the session (ADR 0011), else
`main`. So to verify a change across the three repositories, add the other two to the session, check
out the branches there, and start the Service: every repository builds as its working tree.

Refs are fetched anonymously from `github.com/sealant-sh/*` (all three are public) into a bare
cache, one commit deep. A working tree is read through a private index: your index, branch and files
are not touched.

## Packages from source

A change that spans the repositories often spans their npm packages too: sealant's `@sealant/sdk`
and `@sealant/api-contracts`, which Mend installs, and sealantd's `@sealant/runtime-client` and
`@sealant/runtime-protocol`, which sealant installs. A preview build takes them from npm at the
versions each repository pins ([Preview builds](preview-builds.md), "Limits"); the stack, by default
(`--packages source`), takes them from the sources it builds:

- it packs each repository's packages with `pnpm pack`, as the release workflows publish them;
- it copies the consumer's context, puts the tarballs under `.verify-stack/packages/`, adds pnpm
  overrides for them to `pnpm-workspace.yaml`, and makes a lockfile for that, so the consumer's own
  Dockerfile (`--frozen-lockfile` included) builds unchanged;
- Mend takes sealant's two packages everywhere it uses them; sealant takes sealantd's in the
  packages that track sealantd's `next` line (`npm:@sealant/runtime-*-next@…`): today
  `apps/ssh-gateway`, `@sealant/workspaces` and `@sealant/telemetry`, all three. A package pinned to
  a stable line instead would keep what sealant ships it with.

The consumer's lockfile is made against the registry as it is when the stack starts: a dependency
the packed packages bring in that the consumer's lockfile lacks resolves to the newest version its
range allows then. Each image's tag covers that lockfile's bytes, and `report` names the lockfile
(by digest) each consumer was built from, so two runs that resolved differently say so. `report`
says where the packages came from. `--packages npm` installs the pinned ones, as a preview does. A
pinned source links nothing.

## What it does

1. Resolves each source to a commit and a tree, and writes each tree out once as a build context.
2. Packs the npm packages from source (above), then builds the images, each as soon as what it needs
   exists: `docker/Dockerfile` of sealantd; `apps/{api,worker,ssh-gateway}` of sealant; Mend's root
   `Dockerfile` with the build arguments `preview.yml` passes (`SEALANT_*_IMAGE`,
   `MEND_PREVIEW_SEALANTD_IMAGE`) once sealant's three exist; and the inner CLI, the `@sealant/mend`
   package packed from the same Mend source and installed with npm. An image whose tree this daemon
   built before is reused. Mend's version is its CLI version marked `-verify.t<digest>`, which no
   release carries.
3. Pulls the images setup starts (the bundle's Compose files) and, once Mend's image is built, the
   network guard image its `dev.sealant.mend.network-guard-image` label names (pulled only when the
   daemon lacks it), the way setup reads it. Then runs `mend server setup --offline` with that
   version, from the inner CLI's container: an offline setup refuses a guard image the daemon lacks.
4. Starts a relay that publishes the web where the session reaches the daemon, creates the first
   account (its password and token stay in a Docker volume), and adopts `verify-fixture`, a
   one-commit repository served on the stack's network, whose sessions run on `node:26-bookworm`
   with no Docker service.
5. Checks: an inner `mend run -- true`, until its session settles `completed`.

`mend <args…>` runs the inner CLI signed in as the first account, so anything the product does works
against the stack: `mend adopt https://github.com/sealant-sh/mend.git`, `mend run`,
`mend sessions --all`, `mend server status`. It starts in the inner account's home, a directory of
the state volume that keeps what each command left there until `down`.

`steps '<json>'` runs a list of commands there, one after the other, each its own container:
`[{"name": "01-push", "cwd": "work", "run": ["mend", "skills", "push", "--project"]}, …]`. `run` is
any argv the CLI image has (`mend`, `git`, `sh -c '…'`), `cwd` a directory under the home, and stdin
is closed, so a pipe inside `sh -c` ends as it does in a shell. The fixture's name resolves there,
so `git clone http://verify-stack-fixture:9080/repo.git work` makes a checkout of `verify-fixture`.
Each result (stdout, stderr and exit code, apart) is printed as `verify-step` lines of base64 that a
terminal cannot change; the verify skill's `steps.mjs` turns them back into evidence files.

## One stack per daemon, and how many per machine

`up` claims the daemon before it resolves or builds anything: it creates a container named
`verify-stack-owner`, labelled with its claim id, and Docker refuses a second container of that
name, so of two starts at once one goes on and the other is refused. Both hold the daemon's lock
shared while they run, so neither is ever torn down beside the other's build. Each fetched ref goes
into a ref of its own in the bare cache, so two starts never read each other's commit.

How many stacks one machine runs at once (the box: 12 vCPUs, 40 GB) is not something this script can
see or enforce: each session has its own Docker daemon. It is an operator's decision, taken from the
measurements below, and it lives with whoever starts verifier sessions (the `verify` skill, an
orchestrator).

## Evidence

```sh
node scripts/verify-stack/stack.mjs report          # or --json
```

prints the stack's `phase` (`building` until every image is built and the stack is installed;
`ready` after; the web can answer before sealantd is built), the sources (ref, commit, tree), the
time of every phase, the check's outcome, the memory of every process in the session's Docker daemon
(PSS, largest first), and the isolation check below. It only reads: nothing it measures is written
back. Build logs are under `~/.cache/mend-verify-stack/logs/<run>/`.

## Disk

A stack keeps, for its next start: its images and BuildKit's cache in the session's Docker daemon
(cargo's cache mounts included), and under `~/.cache/mend-verify-stack` the build contexts, packed
packages, bare repositories and logs. Each `up` trims the cache directories to the newest 6
contexts, 6 packed package sets and 10 runs' logs. `down --purge` removes the stack's images, all of
BuildKit's cache on the daemon and every cache directory, with or without a stack up. Pulled base
images and the inner Sealant's workspace images stay. All of it lives in the session's Docker
service and home, so it goes with the session's workspace.

One thing lands outside it: a computer paired with the stack (`mend node`, the paired-compute
checks) loads each workspace image it runs into its own Docker as an untagged image and keeps it, 4
to 9 GB each (SLNT-1665). `pnpm verify stack down` reads, in the stack's Docker before the outer
session stops, the build time and plan hash of every workspace image the inner Sealant built, and
removes from this machine's Docker each untagged image with the same two, without `--force`. An
image another check's stack built differs in its build time and is left alone; one a container still
uses is refused and named in `cleanup.left` with the command that removes it.

## Measured

**On the box** (alpha.mend.run, Mend 0.36.0-next.658, 12 vCPUs and 40 GB shared with the server):
one `st-verify-` session of the test account, per-person layout (uid 40001, home 0700), Mend #610,
sealant #347 and sealantd #129 with their packages from source:

| Measure                                          | Run 1 (2026-10-10 02:34) | Run 2 (02:52)           |
| ------------------------------------------------ | ------------------------ | ----------------------- |
| cold start to ready (no image, no build cache)   | 4 min 13 s               | 3 min 16 s              |
| sealantd (cargo, the critical path)              | 2 min 49 s               | 2 min 59 s              |
| sealant's three images, in parallel              | 1 min 34 s – 1 min 45 s  | 1 min 28 s – 1 min 39 s |
| Mend bundle, after sealant                       | 44 s                     | 45 s                    |
| `mend server setup`                              | 20 s                     | 14 s                    |
| the check (`mend run -- true`, builds its image) | 37 s, completed          | 35 s, completed         |
| start again, every image reused                  | 25 s                     |                         |
| idle, every process of the daemon (PSS)          | 1.70 GiB                 |                         |
| peak while building (PSS, sampled every 5 s)     |                          | 6.32 GiB                |

**Locally**, in a session of the same Mend in Docker-in-Docker, per-person layout, the session's
Docker service capped at 12 CPUs; sealant and sealantd at main, Mend at this branch:

| Phase                                    | Time                                       |
| ---------------------------------------- | ------------------------------------------ |
| cold start to ready (empty Docker cache) | 3 min 3 s                                  |
| sealantd (cargo, the critical path)      | 1 min 25 s – 1 min 40 s                    |
| sealant's three images, in parallel      | 50–54 s                                    |
| Mend bundle, after sealant               | 21–35 s                                    |
| `mend server setup`                      | 13–19 s                                    |
| start again, every image reused          | 20 s                                       |
| the check, first / later                 | 23–30 s (builds the workspace image) / 8 s |

| Memory                                         |                                               |
| ---------------------------------------------- | --------------------------------------------- |
| idle, every process of the daemon (PSS)        | 2.1 GiB (dockerd ≈ 0.9 GiB of it)             |
| the session's Docker service, as Docker counts | 2.6–3.1 GiB idle, 8.5 GiB peak while building |
| the session's own workspace                    | 0.6 GiB                                       |

## Security

- The inner server's secrets (its Sealant service key, auth secret, database and Garage credentials)
  are generated by `mend server setup` inside a container and live in the Docker volume
  `verify-stack-state`. The first account's password and token are written there over stdin. None of
  it is in argv, a log, or a capture root.
- Docker clients run with an environment of their own (`dockerClientEnvironment`): `PATH`,
  `DOCKER_HOST`, a private `HOME` and `DOCKER_CONFIG`. No `MEND_*` variable of the session reaches
  them. `report` checks every container's environment, command and labels for the session's
  credential (from the environment, or from `~/.mend/session-token` or `MEND_SESSION_TOKEN_FILE` in
  a per-person session) and names any place it finds one, never the value. That is all it checks:
  not files inside containers, not volumes, not whether something could reach the outer server. When
  no credential is readable it says it checked nothing.
- The stack's files (contexts, bare repositories, logs, the state file) are under
  `~/.cache/mend-verify-stack`, which is in the session's home and outside every capture root; the
  script refuses a cache inside `/workspace`.
- The relay publishes on every interface only when the daemon is the session's Docker service
  (`DOCKER_HOST=tcp://docker:2375`), which is reached on a network only the session's workspace
  shares. On any other daemon, a TCP one included, it publishes on loopback.

## Limits

- Linux only: the daemon's lock needs util-linux `flock(1)`, which Mend's workspace images and CI
  carry. macOS has flock(2) but no `flock` command; the script refuses there and says why.
- What a `serve` killed together with its watchdog leaves stays until `down` removes it.
- The lock is per person: two people whose sessions share one Docker daemon hold different locks.
  The daemon's claim still lets one stack up at a time, but one person's teardown does not wait for
  the other's start. Mend gives each session its own daemon, so this needs a daemon shared on
  purpose.
- A start that fails converts its shared lock to exclusive to remove what it made. flock(2) drops
  the shared lock while it waits for the exclusive one, so in that window (up to 10 minutes) another
  `down` or a watchdog's teardown may run first. Each removes only a generation whose claim it holds
  or, for `down`, whatever stack the daemon holds; the failed start then finds its generation gone
  and stops.
- A session's Docker service is shared with its agent and its person. What they create while a
  recording window is open is recorded only if it has the stack's shape. Something they start in
  that shape during a window would be taken for the stack's: Compose project `mend`, the product's
  volume names, a `sealant-…` container that mounts `mend-control`, or a hand-made
  `sealant-…-network` network (which holds no data). Mend's own refusal of a second Mend on one
  daemon covers the product's server. Anything else of those shapes needs a daemon of its own.
- A volume's identity has one-second resolution (Docker's creation time). A stack-shaped volume that
  someone else removes and makes again under the same name within the second the stack made it is
  taken for the stack's.
- `mend …` holds the daemon's lock for as long as it runs (`mend attach` can last hours), and `down`
  is refused meanwhile; a watchdog's teardown waits for it.
- A window cut short by a kill (`serve` stopped during setup, say) has recorded all but its last two
  seconds. The teardown removes what was recorded and says the recording was cut short. What it
  missed is left: product-named leftovers, listed with the commands that remove them by hand. It
  never guesses.
- An inner session started from the inner web while no window is open is not in the ledger. If it
  still runs at teardown, its containers are reported, not removed. Stop it in the inner web first,
  or remove it with the printed commands. A session's whole Docker service goes with its workspace
  anyway.
- Someone with access to the daemon who deliberately gives a container or volume both the stack's
  label and its `verify-stack-` prefix makes it the stack's own infrastructure, and a teardown
  removes it.

- One stack per Docker daemon: the inner server uses the product's own names (Compose project
  `mend`, volumes `mend-store`, `mend-control`, `mend-garage`), which `mend server setup` does not
  let a caller change. On a daemon that already has a container of Compose project `mend` or one of
  those volumes, the script refuses to start, and a teardown never removes them (above). The stack's
  own containers and volumes are named `verify-stack-…`: `mend server setup` refuses to install
  beside a container named `mend-…` it did not make.
- The fixture's sessions run without a Docker service: a Docker daemon inside the session's own
  rootless one was not tried.
- A session's workspace image has the Docker CLI and Compose but no buildx; the script copies the
  plugin out of `docker:27.5.1-cli` into its own Docker configuration.
- Images are pulled anonymously; until the server's mirrors exist, a cold start pulls `rust`,
  `node`, `alpine`, `postgres`, `garage` and `docker` images from Docker Hub.
