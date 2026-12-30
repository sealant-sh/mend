# mend-node

Starts workspaces on this machine and runs agents in them for a `mend-server`.

```sh
mend-node [--runtime docker|vm] COMMAND ...
mend-node serve --server http://127.0.0.1:PORT --token-file FILE [--image IMAGE] [--user USER] [--max-sessions N] [--access ... --allow ...] [--replay-agents]
mend-node run --image IMAGE --repo URL|PATH [--name NAME] [--user USER] [--access standard|restricted --allow HOST[/PATH],...] -- COMMAND...
mend-node diff NAME
mend-node exec NAME [--user USER] -- COMMAND...
mend-node ls
mend-node stop NAME
mend-node rm [--discard-unsaved] NAME
```

`rm` removes a workspace only when its guest says its work is saved now, and closes it to new
processes as it does; one that is not saved, does not answer, or is not running is kept, and `rm`
says why (exit 3). `--discard-unsaved` removes it anyway, losing every change since its last
registered save. A workspace made with `run` never saves, so it always needs the flag. Under
`serve`, the node removes a workspace only on a request the server's removal ledger issued
(`docs/blood-capture-step5.md`).

Workspaces run in Docker, or with `--runtime vm` (or `MEND_NODE_RUNTIME=vm`) as Cloud
Hypervisor v54 microVMs: see `pkg/runtime`'s README for how. A workspace keeps the runtime it was
made in, and a command on it with the other one is refused. The microVM runtime needs
`/dev/kvm` open to this user, the guest kernel (`kernel/`), Cloud Hypervisor v54, Docker to read
images, e2fsprogs 1.47.1 or newer, `nft`, `/dev/net/tun`, unprivileged user namespaces (or root),
and `mend-runner` and `mend-egress` beside this program.

A workspace's only way out is its own proxy, `mend-egress`, which must be beside this program
for either runtime. A microVM's network sends everything there (see `apps/mend-runner`); a
container has no network of its own, only the proxy's socket and the forwarder `mend-guest`
runs on `127.0.0.1:3128`, which every process is pointed at through `HTTP_PROXY` and the rest
(see `pkg/runtime`). A program in a container that ignores those variables reaches nothing.
`--access` sets what a new workspace may reach, the same in both runtimes: `standard` (the default) lets any public destination
through; `restricted` only the hosts `--allow` lists, on ports 80 and 443, and a host with a path
(`github.com/sealant-sh/`) only under it, which makes the proxy end that host's HTTPS with the
workspace CA. A workspace keeps the access it was made with. While it runs a command or serves,
the node tends each running workspace's network every 30 s: it renews its proxy's lease (without
it, Restricted access stops after two minutes) and starts again a runner or a proxy that is gone.
A Docker workspace made before Docker workspaces had a proxy keeps Docker's own network until it
is removed and made again; the node says so the first time it reaches one.

`serve` runs the sessions the server gives this node. The node opens the channel, never the
server: an HTTP upgrade on `/node/channel` carrying `wire` frames of `nodeproto` messages,
reconnected with backoff. It speaks plain HTTP to this machine only, because Blood's TLS is
unaudited; reach a remote server through a tunnel. It uploads saves to the presigned URLs the
server gives it: to the server itself for a disk store, or to S3 over TLS through OpenSSL
(`pkg/objstore`). `MEND_S3_CA_FILE` names the store's CA when it has one of its own, as on the
server; it is used only for the store, and a file that cannot be read stops `serve`. `--token-file` holds the token
`mend-server create-node` printed once. `mend server start` runs a node like this for the
server on its own machine. `run` streams a command's output and exits with its
status, and is how the Docker tests drive a workspace by hand.

## Sessions

Each session has one workspace, `s-<session id>`, and one long-lived `codex app-server` in it,
driven through `agent.codex`. A session runs in a slot, a thread of its own, so one slow
workspace or a Codex that never answers holds up no other session.

- **Slots are lent.** There are `--max-sessions` slots (32). A session with none waits in line,
  with its messages in order, and gets the next one free; so do unfinished sessions found when
  the node starts. A session idle for 30 seconds says how many messages it took, and the node
  takes its slot back only when it sent no more than that, so a prompt sent at that moment is
  never lost. Codex keeps running in the workspace, and the next prompt attaches to it again.
- **A session that fails in its slot**, on a full disk for example, goes back in line with the
  messages the slot had not taken, and is tried again five seconds later.
- **Codex's output is never dropped.** The guest connection keeps the events of other processes
  queued, in order, while the node runs `git` for the change; a full queue stops reading.

- **The node is the durable side of the agent.** Each session has an ordered log in
  `sessions/<id>/log`: a turn taken, pieces of the reply, its change and its end. An entry is
  appended before anything about it is sent, and the server stores each entry's position in the
  same transaction as what it changed, so nothing is applied twice. After a reconnect the node
  sends from just after what the server acknowledged.
- **A turn reaches Codex at most once.** "Run this turn" is idempotent by turn id. The turn is
  marked as being written in the same save as the write in flight, so a node that stops during
  the write knows it cannot tell whether Codex has it, ends the turn as interrupted, and never
  writes it again. The rules are `session.NodeTurn`, and `pkg/session`'s model explores them
  with the server's.
- **Either agent, one face.** A session runs Codex (`codex app-server`) or Claude Code
  (`claude --print` in stream-json), driven through `Adapter` (`agents.blood`); what is true of
  one agent alone is in `pkg/agent/codex` or `pkg/agent/claude`. `$MEND_NODE_CODEX` and
  `$MEND_NODE_CLAUDE` name their programs; `--replay-agents` runs `pkg/agent/replay`'s scripts in
  their place, which are not real agents. See `docs/blood-agents.md`.
- **The agent resumes mid-turn.** A restarted node feeds the agent's output from its delivery log
  to a new adapter, with every input (a turn's start, a stop, an answer) given again at the point
  of the output it was first given at. The adapter then asks for the same writes; those taken already are not
  sent again, and entries already logged are not logged again.
- **The second prompt goes to the same conversation.** When the agent's process is gone, the next
  one resumes it by id: Codex's thread, Claude's session id (chosen by the node before Claude
  starts, and told to the server once a turn of it began).
- **Requests wait for the person.** An approval or a question is logged, kept in `state.json`
  under Mend's own id (the process that asked and the agent's id), and answered only to that
  process, once (`session.NodeRequest`).
- **The change** goes into the log after each turn, as `git diff` bytes in 512 KiB parts, up
  to 16 MiB; a larger one is reported by its size.
- **Logins come from the server**, the session owner's own, for the one node the session runs on
  (`ToNode.Login`), held in memory only: files written into the agent's home (a Codex
  subscription's copy, which cannot refresh), variables the agent starts with (placeholders), and
  secrets the workspace's proxy puts in place of the placeholders (`Runtime.broker`). A turn waits
  for one. No part of one is ever logged.

| Variable | Default |
| :--- | :--- |
| `MEND_NODE_STATE` | `$XDG_STATE_HOME/mend-node`, else `~/.local/state/mend-node` |
| `MEND_GUEST` | `mend-guest` beside this program. It must be the static (musl) build. |
| `MEND_NODE_DOCKER` | `docker` |
| `MEND_NODE_IMAGE` | `mend-base:dev`, the image sessions run in (build it from `images/base`) |
| `MEND_NODE_CODEX` | `codex app-server`. Tests set it to a scripted stand-in. |
| `MEND_NODE_RUNTIME` | `docker`; `vm` for microVMs |
| `MEND_NODE_KERNEL` | `$MEND_NODE_STATE/vm/vmlinux` |
| `MEND_NODE_CLOUD_HYPERVISOR` | `cloud-hypervisor` on `PATH` |
| `MEND_NODE_MARROW` | not set. The path of a static `marrow` runs microVMs on it instead of Cloud Hypervisor: see `pkg/vmm/marrow`. |
| `MEND_NODE_MKE2FS` | `mke2fs` |
| `MEND_NODE_VM_MEMORY_MIB`, `MEND_NODE_VM_CPUS`, `MEND_NODE_VM_DISK_GIB` | 2048, 2, 20: a new microVM workspace's memory, vCPUs and data disk |
| `MEND_NODE_RUNNER`, `MEND_NODE_EGRESS` | `mend-runner` and `mend-egress` beside this program. `mend-egress` is needed for both runtimes. |
| `MEND_NODE_NFT` | `nft` on `PATH` |
| `MEND_NODE_EGRESS_DNS` | the first nameserver of `/etc/resolv.conf`, port 53: what the proxies ask |
| `MEND_NODE_EGRESS_ROOTS` | `/etc/ssl/certs/ca-certificates.crt`: what upstream certificates must chain to |
| `MEND_NODE_HOST_ADDRESSES` | addresses of this machine its interfaces do not show, comma-separated, refused like its own |
| `MEND_NODE_VM_NO_UFO` | `1` turns UDP fragmentation offload off on the guest's NIC |
| `MEND_NODE_TEST_EGRESS_OPEN`, `MEND_NODE_TEST_TEND_MS`, `MEND_NODE_TEST_PLANT_JAIL` | For tests only: ranges a proxy opens for a stand-in internet, a shorter tending time, a jail the runner must refuse. |
| `MEND_NODE_TEST_IDLE_MS`, `MEND_NODE_TEST_HOLD_TURN_WRITE_MS`, `MEND_NODE_TEST_KVM` | For tests only: a shorter idle time, a pause inside the write of a prompt to Codex, another KVM device. |

## Saves

`ship.blood` is how a workspace's saves leave it (`docs/blood-capture-step3.md`). When a session's
workspace is first opened the node takes the worktree's lease from the server (`POST /node/lease`)
and keeps it in the workspace's `lease.json`, with the project's public key; the guest is told the
worktree and the epoch. Each leased workspace gets two lanes, its build directories and the rest:
a lane asks its guest for the oldest capture, reads the manifest and each pack the store lacks (the
server's plan says which, with a presigned URL each) 512 KiB at a time, hashes each object as it
streams and sends its last segment only once it is found to be its key's, seals each to the
project's key, puts it, registers the capture and tells the guest the answer. A lane that fails
waits from 1 s to a minute and tries again; the guest queues meanwhile.

A stop (`Stop` on the channel) makes the final save in the session's slot: every process in the
workspace stops, `lease.json` records that it is frozen and what the save came to, and the ship
manager tells the server (`POST /node/save`) until it has heard. The next turn lets the processes go
on. `mend-node saves NAME` shows each chain's queue.

## What holds

- **A crash loses nothing.** The container, or the microVM, and its processes keep running. Each run has a
  delivery log in the state directory, appended before output is shown, one record per sequence.
  A new mend-node finds the container by its name and labels and attaches from the log's end.
  The log holds every sequence once. What is shown on the terminal can repeat or miss the one
  chunk that was between the append and the write to standard output when the node died.
- **A launch is idempotent** by workspace id: see `pkg/runtime`.
- **Each run's process has a new name**, saved before it is started.
- **A login's file** is written over the guest channel into the agent's home, mode 0600, as the
  agent's user; its secrets the proxy holds. Neither is in arguments, labels, image layers or
  logs, and the home's save leaves the files out (`capture.disk`'s `HOME_NEVER`).
- **Code goes in with `git clone` in the workspace**, as the agent's user. A path on this machine
  goes in as a `git bundle` of its branches, streamed in pieces. Uncommitted changes there are not
  in it. The change comes out as `git diff` against the commit it started from, with new files,
  through a separate index so the workspace's own is left alone.
- **The state directory is private.** The node makes it with mode 0700, since workspaces' disks,
  prompts and replies are in it. One that is already there keeps its mode.
- **One mend-node per workspace**, held by a lock in its state directory.

## Tests

`src/docker_net_tests.blood` drives a container's network on real Docker against the same
stand-in internet, in the same rig as the microVM's (tagged `docker` and `net`; it needs
`MEND_NODE_NET_TEST_IMAGE` too): what a container reaches and what it does not, Restricted
access, the node, the proxy, its keeper and the forwarder killed in every combination, a
workspace that takes every connection, and one made before the proxy. CI's `docker-net` job
runs them.

`src/docker_tests.blood` runs each test twice from the same code: tagged `docker` on Docker, and
tagged `vm` on microVMs, which also need `/dev/kvm`, `MEND_NODE_KERNEL` and
`MEND_NODE_CLOUD_HYPERVISOR`. `src/vm_net_tests.blood` drives the network against a stand-in
internet in namespaces of the test's own (it needs `MEND_NODE_NET_TEST_IMAGE`, built from
`apps/mend-runner/testdata`). `src/vm_crash_tests.blood` kills the monitor at random moments of
writes (`MEND_VM_CRASH_ROUNDS`, `MEND_VM_CRASH_SEED`), and `src/vm_preflight_tests.blood` covers
a machine that cannot run a microVM and a data disk that cannot be mounted. With
`MEND_NODE_TEST_RUNTIME=vm`, the server's node tests run their scripted Codex in microVMs. CI's
`vm` job runs them all.

With `MEND_NODE_MARROW` set, and `MEND_NODE_KERNEL` a kernel with virtio-mmio, every `vm` test runs on
Marrow. `src/marrow_tests.blood`, tagged `marrow`, takes one workspace on it from start to removal.
No CI job runs either on Marrow.


The server's tests in `apps/mend-server/src/join_tests.blood` run this node against a real
server and Postgres, with a stand-in Codex; see that file. Its crash rounds kill the server,
the node, the workspace's proxy and its keeper at random moments of a turn.
`src/docker_tests.blood` needs Docker and is tagged `docker`. Without `MEND_NODE_TEST_BIN`,
`MEND_GUEST` and `MEND_NODE_TEST_IMAGE` its tests are reported as skipped. CI's `checks` and
`docker-net` jobs build what they need, run them, and fail if any was skipped:

```sh
. tooling/env-openssl.sh                       # NixOS only
blood build node.main -o out/mend-node
blood build proxy.main -o out/mend-egress
blood build guest.main --target x86_64-linux-musl -o out/mend-guest-static
docker build -t mend-base:dev images/base
docker build --build-arg BASE=mend-base:dev -t mend-nettest:dev apps/mend-runner/testdata
MEND_NODE_TEST_BIN=$PWD/out/mend-node MEND_GUEST=$PWD/out/mend-guest-static \
  MEND_NODE_TEST_IMAGE=mend-base:dev MEND_NODE_NET_TEST_IMAGE=mend-nettest:dev blood test --tag docker
```

The network tests need unprivileged user namespaces, which Ubuntu 24.04 keeps from users
(`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`).
