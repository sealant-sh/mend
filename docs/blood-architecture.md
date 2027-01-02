# Mend in Blood: architecture and migration plan

Status: proposed, with Phases 1 to 3 done. Ticket: SLNT-1792. Written 29 December 2026 from an
inventory of sealantd `259578ed`, sealant `22222060` and Mend `bb38dddb`.

## What we are building

Mend is your own cloud for coding agents. You add a project, start a session, and an agent works in
an isolated workspace on a machine you control. You follow it from the CLI, a web console, or
another program over HTTP and WebSocket. Its work is saved off the machine as it goes, so losing a
workspace never loses the work.

One Blood workspace replaces three repos. There is no Sealant platform, SDK or second database
inside it. Panto, the local-first ADE, is a separate product and a client of this API. Feature maps,
grilling, and the API and query catalogues belong there.

Nobody depends on today's wire formats or database, so nothing here is compatible with them. What
must survive is behaviour, mostly the behaviour that protects people's work.

## Facts that shaped the design

From Blood 0.0.26. We ran the KVM, static build and Cloud Hypervisor rows ourselves. The rest come from
the package sources and docs.

| Fact | What it decides |
| :--- | :--- |
| Blood calls KVM directly, and guest code runs. | Marrow needs no C. |
| A static musl build of a small program is under 200 KB and runs in Alpine and Debian. | The guest daemon is one static binary that fits any image. |
| A trap in any handler ends the whole server process with status 101. | Untrusted input is parsed with failures, never indexing or bare `+`. The server recovers from a kill at any instant, and guests, runners and proxies are separate processes that outlive it. |
| `http` has a worker pool, an SSE hub, WebSocket hand-off and frame codecs. `sql.pg` has a pool. | Requests that touch Postgres run on workers. We write a small WebSocket session loop, not a server. |
| `std.crypto` and `tls` are unaudited. | Caddy terminates public TLS. Sealing secrets and the egress proxy's TLS use OpenSSL 3 through our own `pkg/ossl`. |
| `std` wraps epoll, eventfd, Unix sockets and processes, but not vsock, TAP or mounts. `pty` is a package. | One small package, `linux`, holds those calls. |
| Cloud Hypervisor v54 boots our kernel with our jail flags in under 0.3 s, up to the search for init. | It is the first microVM monitor. |

## What carries over

Line counts are production lines. "Port" means keep the behaviour and its tests' scenarios, and write
new code.

| Today | Size | Verdict |
| :--- | ---: | :--- |
| sealantd: processes, PTYs, journals | 6,000 | Port. Spawn and reap share a gate, and output is journalled before it is delivered. |
| sealantd: capture | 28,000 | Port the rules and the CaptureQueue model. Simplify the formats: one manifest version, no older registrars. |
| sealantd: VM boot, vm-runner | 4,000 and part of the daemon | Port. The jail, the nftables rules and the four vsock ports stay as they are. |
| sealantd: macOS launcher and Swift worker | 2,000 | Port the launcher. Keep the Swift worker, because Virtualization.framework needs it. |
| sealantd: egress proxy | 6,600 | Port the policy, DNS, credential brokering and 120 s lease. |
| sealantd: event log, file and network telemetry | 4,800 | Merge into one session record. Capture already watches files, and the proxy already sees traffic. |
| sealant: Docker, host-vm, paired nodes | 8,700 | Port, behind one `Runtime` interface. |
| sealant: images and publications | 9,500 | Simplify: digest-addressed bases, built with BuildKit, converted to ext4. |
| sealant: credentials, one refresher per login | 2,200 | Port. |
| sealant: executor identity, drains, deletion ledger | in 13,000 of worker | Port with the CaptureRemovalLedger model. |
| sealant: ssh-gateway | 3,200 | Phase 4. |
| sealant: Boat | 10,800 | Not in Phases 1 to 4. The `Runtime` interface leaves room. Open question 1. |
| sealant: Kubernetes, Cloudflare, Lambda MicroVM | 7,000 | Drop. Mend offers none of them. |
| sealant: SDK, contracts, web, CLI, marketing, profiles | 50,000 | Drop. |
| Mend: session engine and process supervision | 140,000 | Port the lifecycle and dispatch rules. Most of the size is recovery combinations and product features that go. |
| Mend: Codex and Claude adapters | 8,300 | Port, against recorded transcripts. |
| Mend: git store, capture receiver, landing | 21,000 | Port. |
| Mend: co-located store and its branches | spread | Drop. |
| Mend: auth, organizations, access, audit | spread | Port. |
| Mend: CLI | 81,500 | Rewrite the daily, account and ops commands. Drop the dashboard at first. |
| Mend: web | 128,000 | New lean app on today's `packages/ui`, which moves over as it is. |
| Mend: database | 169 tables | About 40 tables, one initial migration. |
| Mend: feature maps, grilling, catalogues, inference review | | Moves to Panto. |
| Mend: mobile, desktop, VS Code, t3-gateway, Slack, Jira, Linear, Doppler, Executor | | Not ported. Later clients of the API. |

## Programs

```text
 browser, CLI, Panto
        │ HTTPS (Caddy)
        ▼
  mend-server ── Postgres
        │     └─ object store (disk or S3)
        │ node channel, always opened by the node
        ▼
  mend-node ──────────── one per machine, the server's own included
        │ starts and watches
        ├─ mend-egress      one per workspace: policy, DNS, brokered secrets
        └─ mend-runner      one per microVM: jail, TAP, vsock bridges
              │ Vmm
              ▼
        Cloud Hypervisor, Virtualization.framework or Marrow
              │ vsock
              ▼
          mend-guest        PID 1 in the VM, or a container's supervisor
              └─ codex, claude, shells
```

- `mend-server` holds the API, the session engine, the capture receiver and background work. One
  engine runs at a time, guarded by a Postgres advisory lock.
- `mend-node` is the only program that starts workspaces. The server's own machine is a node like
  any other, so there is one code path instead of today's separate local and paired paths.
- `mend-guest` runs processes and terminals, captures work, and holds the journal of everything it
  streams. It keeps the agent alive while the server restarts.
- `mend` is the CLI. It talks to the public API only, which keeps that API good enough for Panto.
  `mend server` is the exception: it runs Postgres, the server and a node on the person's own
  machine, through a keeper process that outlives the terminal.

## Packages

```text
apps/      mend  mend-server  mend-node  mend-runner  mend-guest  mend-egress
pkg/
  vmm           the Vmm service, and vmm.ch, vmm.vz, vmm.marrow
  runtime       the Runtime service, and runtime.docker, runtime.vm
  linux         vsock, TAP, mounts, capabilities, pidfds (the only package with those calls)
  wire          length-prefixed frames, shared by the guest and node channels
  guestproto    messages between server, node and guest
  session       turns, sessions, processes: pure transitions and their models
  lease         epochs and fencing for worktrees and the engine
  standby       hot pool claims
  capture       chunks, packs, manifests, the queue, restore
  gitstore      server-side git caches, transport, checkpoints, landing
  agent         agent.codex, agent.claude: structured protocols
  egress        rules, matching, leases
  secrets       sealing and the login refresher
  tenancy       organizations, roles, access decisions
  store         SQL, one file per area, and migrations
  api           route types, shared by the server and the CLI
web/            the TypeScript console
kernel/         guest kernel config and build
```

A pure package has `caps: []` and takes what it needs through `needs`. `session`, `lease`,
`standby`, `capture`'s queue, `egress` and `tenancy` are pure, so their tests run on the
deterministic engine with no clock, disk or network. Only the apps `provide` real layers.

## The two interfaces that matter

`Runtime` is what the node uses to run a workspace: prepare an image, launch, inspect, stop, list what
is left over, and remove. Docker and microVMs both implement it. It says what a workspace is and
nothing about virtual machines.

`Vmm` is what the runner uses inside the microVM runtime. It is deliberately small, because it is the
list of things Marrow must do:

- `start(machine)`: kernel, command line, vCPUs, memory, ordered disks, an open TAP descriptor, a
  vsock CID and socket path, an API socket path.
- `power_off`, `kill`, `poll`.
- `features()`: balloon and snapshot are optional, and callers must work without them.

The guest's serial console is the monitor's stdout. The host reaches a guest port by connecting to
the vsock socket and writing `CONNECT <port>`, and the guest reaches the host on
`<socket>_<port>`. Cloud Hypervisor and Firecracker both work this way, so Marrow will too.
Virtualization.framework gets the same behaviour from the runner's bridge. The four ports stay: 1024
control, 1025 capture, 1026 boot and exit, 1027 session.

Cloud Hypervisor runs with seccomp and Landlock on, with no capability, and with a file tree that
holds only its own files: no socket or home directory of the host. Marrow must match that before it runs anyone's work.

## State machines

Each is one pure transition function, used by the product code and explored exhaustively with
`verify`. Each has a planted bug its model must catch. Three have a TLA+ model today, and we port its
invariants before writing the code.

| Machine | What must hold | From |
| :--- | :--- | :--- |
| Turn | It settles once. A prompt whose delivery is unknown is never sent again. A stale runner cannot write. | Mend `turn-dispatch` (first version done) |
| Worktree lease | One writer per worktree. A lower epoch never registers work. | Mend ADR 0002 |
| Standby | A claimed standby is never discarded with work in it, and never claimed twice. | Mend `standby-discard` |
| Capture queue | No loss, no double shipping, the queue continues the chain, across a crash at any step. | sealantd `CaptureQueue` |
| Workspace removal | Nothing is deleted until its final save is confirmed, or the owner discards it. | sealant `CaptureRemovalLedger` |
| Login refresh | One refresher per login. Workspaces get copies that cannot refresh. | Mend ADR 0008 |

These models cover process crashes. They say nothing about power loss, and neither did today's.

### How a reply survives a crash

The node is the durable side of an agent. It keeps one ordered log for each session, on disk, and
writes to it before it sends anything. The server stores the node's log position in the same
transaction as the text that came with it, and skips what it already has. A turn's id reaches the
agent at most once: after a crash the server asks the node about a turn instead of guessing. A turn
settles as interrupted only when the node stopped while it was writing the prompt to the agent, or when
the node lost the turn.

## Data

Postgres through `sql.pg`, in one schema with plain SQL migrations. The areas:

- people, credentials, organizations, members, invitations, access keys, audit
- projects, repositories, project secrets and environment
- nodes, pairing codes, node tokens
- worktrees, leases, captures, packs, seals, checkpoints, landings
- workspaces, launches, images, standbys, removals
- sessions, processes, turns, items, requests, the session record
- agent logins, git keys, egress policies and revocations
- jobs

Jobs are one table claimed with `FOR UPDATE SKIP LOCKED` and a lease, not a queue library. `NOTIFY`
wakes workers, and a poll covers a lost notification. Immutable objects go to disk or S3. A
workspace's captures go over its guest channel to the node, which uploads them with presigned URLs,
so neither holds bucket credentials (`docs/blood-capture.md`).

## API

HTTP with JSON, SSE for events and WebSocket for terminals. OpenAPI is generated from `pkg/api`. The
first version is about 40 routes, against 485 today:

- sign in, access keys, members
- projects and their repositories
- sessions: create, send, interrupt, answer a request, stop, resume
- `GET /sessions/:id/events`: one ordered stream with a sequence number. A client resumes from the
  last one it saw, and the server reads the rest from the record.
- terminals over WebSocket
- changes: diff, checkpoints, land
- nodes, workspaces, logs, settings

## Web console

`web/` is a TypeScript app: Vite, React, TanStack Router and Query, and the Sheet kit from
`packages/ui`. It builds to static files that `mend-server` serves. It has no server of its own, and
its client is generated from the OpenAPI document. Screens: sign in, projects, sessions,
conversation with terminal and change, workspaces, nodes, settings, logs.

## Phases

Each phase ends with something a person can do, run on a real machine.

**Phase 0. Foundations. Done.** The workspace, CI, the `Vmm` contract, the turn model.

**Phase 1. First session, in Docker. Done.** `mend project add`, then `mend codex "..."`. The agent
runs in a container on a node, its reply streams to the CLI, and killing the server, the node or both
in the middle of a reply loses nothing and sends no prompt twice. Code goes in by `git clone`, and the
change comes out as a diff. What it does not do yet:

- A workspace had Docker's ordinary network, so an agent could reach the local network. Phase 2
  closed that.
- Workspaces are never removed, and a diff is all that comes back. Phase 3 does both.
- One node, one repository per project, Codex only. Phase 4.
- The server, the node and Postgres were started by hand. `mend server start` now starts them,
  with Postgres in Docker, but they do not come back on their own after a reboot.

**Phase 2. The same session in a microVM. Done.** In three parts that can be built side by side:

1. The guest in a VM: `mend-guest` as PID 1, `vmm.ch` starting Cloud Hypervisor, a disk image made
   from a container image, a data disk for each workspace, and the guest channel over vsock.
2. The network: `mend-egress` with standard and restricted policies, DNS, and secrets it adds outside
   the workspace. Docker workspaces use it too.
3. The runner: `mend-runner` joins them, with the TAP device, the nftables rules and the jail.

Part 3 is built. Each microVM has a user, a network and a mount namespace of its own, made by
`mend-runner` without root: `lo` and `tap0`, nothing else. The proxy runs on the host's side,
one for each workspace, and accepts on listeners the runner bound inside the namespace and
handed over by descriptor; nft redirects the guest's DNS and TCP to them, and the proxy reads
each connection's destination from the kernel. A missing rule cuts the guest off; it never lets
it out. The monitor inherits the TAP and runs with no capability and no_new_privs, which the
runner reads back before it lets the node use it, and it is recorded before it runs. The guest
gets its address, its resolver and the workspace CA at boot. A proxy or runner that dies is
started again on the same listeners, or new ones in the same namespace, by the next node that
reaches the workspace. What part 3 leaves:

- Policy is Standard or a Restricted host list, set by node flags. The server's policy model,
  brokered secrets from the server, and a Git login through the proxy come later.
- A node not run as root keeps its own supplementary groups in the monitor (docker's, for
  instance): the kernel lets an unprivileged user namespace drop none. The monitor's file tree has
  nothing they open. A node run as root keeps kvm's alone.
- The monitor shares the host's process ids. The proxy (`mend-egress`) self-jails after binding
  its sockets and reading its CA roots into memory — before accepting any connection or secret —
  into an empty read-only `nosuid,nodev,noexec` tmpfs root with all capabilities dropped,
  `no_new_privs`, `PR_SET_DUMPABLE(0)`, an empty Landlock filesystem ruleset, and an arch-checked
  seccomp-BPF allowlist, verified by both `mend-egress` itself and `egress.node` before any policy
  or secret is loaded.

Docker workspaces now go through the same proxy. A container has no network of its own
(`--network none`): `lo`, and one directory of this machine mounted read-only that holds the
proxy's socket and nothing else. `mend-guest` forwards `127.0.0.1:3128` in the container to it,
byte for byte, and every process gets the proxy variables. The proxy is run by `egress.node`
as for a microVM, with the same `--access`. What that leaves:

- A program in a container that ignores proxy variables reaches nothing, where in a microVM
  the rules send it to the proxy: SSH, ping, plain UDP. Git over SSH needs the brokered Git
  login that comes later.
- A container made before this keeps Docker's own network until it is removed and made again.
  The node says so once.
- The node and the Docker daemon must share a filesystem: a remote `DOCKER_HOST` cannot mount
  the proxy's socket.

What Phase 2 leaves for later: the server's policy model and the secrets it brokers, a Git login
through the proxy, and a jail for the proxy itself.

**Phase 3. Work survives the machine. Done.** Capture, restore, seals, the removal ledger, resume on a new
workspace, checkpoints and landing. This is the riskiest phase. It ports the models first and is
tested by killing processes at every step. `docs/blood-capture.md` is its design: what is
kept, the path of a change, the one format, leases, removal, landing, the rules carried over and the
order to build it. Its two state machines are `pkg/capture` and `pkg/removal`.

**Phase 4. A cloud for more than one person.** Web console, organizations and access, paired nodes,
Claude Code, login refresh, hot standbys, macOS, SSH. `docs/blood-phase4.md` is its plan: what holds
from today's Mend, what is left out, the pieces and their order.

**Cut-over.** The owner decides when. `main` moves to `ts-legacy`, `blood` becomes `main`, and the
sealant and sealantd repos are archived. Existing installs start fresh.

### Marrow, in its own repo

Marrow is a separate project, `sealant-sh/marrow`, with its own roadmap. It runs on its own schedule
and no phase here waits for it. Mend's part is one layer, `pkg/vmm/marrow`, that starts the `marrow`
program and talks to its sockets. It is written, and passes the
same tests as `vmm.ch`. A node uses it when `MEND_NODE_MARROW` names the program.

Cloud Hypervisor stays the default until someone outside the team has reviewed Marrow's isolation.

## Risks

- **Blood is pre-alpha.** We pin the compiler by version and hash, and upgrade on purpose. A compiler
  bug that blocks us goes upstream with a small reproduction.
- **A trap stops the server.** The Phase 1 test that kills the server mid-reply is permanent.
- **Capture is subtle.** 28,000 lines exist because git and filesystems have many edge cases. We port
  the test scenarios as a list before the code.
- **The library is young.** `http` clients dial IPv4 only, and `crypto.openssl` and `tls.openssl` are
  marked early. We test each before we rely on it.

## Open questions for Mend's owner

1. Does Blood Mend support Boat? The plan leaves it out until after Phase 4.
2. Existing installs start fresh at cut-over, with no data migration. Is that right, given there are
   no users today?
