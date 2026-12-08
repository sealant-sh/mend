# Local compute (`mend node`): run Mend sessions on a paired PC

Status: proposed 2026-12-07 ([SLNT-1580](https://linear.app/sealant/issue/SLNT-1580),
[SLNT-1581](https://linear.app/sealant/issue/SLNT-1581)). Read against `mend` at `0f98134f9`,
`sealant` at `5d95e97de` and `sealantd` at `38187d5`. Builds on
[ADR 0002](0002-session-capture-store.md) (capture store, worktree leases and read-only copies),
[ADR 0004](0004-access-without-a-private-network.md) (single HTTPS origin and single-use upgrade
tickets), [ADR 0012](0012-t3code-gateway.md) (t3code gateway),
[ADR 0016](0016-per-person-harness-homes.md) (per-person workspaces),
[ADR 0017](0017-live-preview.md) (live preview), [ADR 0019](0019-shared-services.md) (resources),
[ADR 0022](0022-executor-per-organization.md) (organization Executor) and `sealantd` ADR-0015
(capture engine and epoch fencing). Reserves `0030`; `0029` is reserved for ACP.

## Context

Developers who run a 24/7 Mend server want Mend's always-on control plane — central capture store,
web/mobile/Slack/t3code steering, reviews, checkpoints, shared Resources and live previews — while
still putting an overpowered desktop or laptop to work when they sit in front of it.

Today they face a bad binary choice:

1. **Make the personal PC the Mend server.** The moment the laptop sleeps, loses Wi-Fi or reboots,
   every remote surface (phone, Slack, previews, shared databases) goes dark.
2. **Run local sessions outside Mend (e.g. standalone T3 Code or a raw terminal).** They lose
   co-location with Mend's projects, reviews, provenance, shared Resources, previews and mobile
   continuation.

The platform already has almost all of the hard machinery needed to separate **where truth lives**
from **where compute runs**:

- **Capture store and fenced worktree leases** ([ADR 0002](0002-session-capture-store.md),
  `sealantd` ADR-0015): object storage plus Postgres (`worktree_leases`, `worktree_chain`,
  `captures`, `packs`) is the single source of truth; executors are disposable compute holding a
  fenced lease epoch. `sealantd` (`crates/sealant-capture/src/cadence.rs`) already ships periodic
  `auto` captures (`small` preempting `bulk`, with per-platform `sections.other_bulk.<platform>`)
  and `SIGSTOP`s its agent process group on `409 lease-lost`.
- **Docker-managed runtimes on both Linux and macOS**: `sealant` already runs workspaces through
  `DockerRuntimeAdapter` (`packages/workspaces/src/runtime/docker/*`) and `HostVmRuntimeAdapter`
  (`packages/workspaces/src/runtime/host-vm-runtime-adapter.ts`, using Cloud Hypervisor on Linux KVM
  and `sealant-vmd` / Apple `Virtualization.framework` beside Docker on Apple Silicon,
  `apps/cli/src/server-host-vm-mac.ts`). Both implement `RuntimeAdapter` over the same
  `OciPublication`.
- **Outbound remote workspace endpoints**: Mend already serves `SessionChannelNetworkHost`
  (`packages/sessions/src/session-channel.ts`) over `MEND_SESSION_ENDPOINT_URL` and presigned S3
  URLs over `MEND_BLOB_STORE_PUBLIC_URL` (`apps/cli/src/server-remote-endpoints.ts`).
- **NAT-free resource tunneling**: Boat already proved WireGuard-over-WebSocket resource tunneling
  (`sealant/packages/workspaces/src/runtime/boat/tunnel-carrier/`, `tunnel-credentials/`) so a
  remote workspace reaches Mend-hosted Postgres, Redis and custom resources with zero inbound ports
  and no host VPN.
- **Executor replacement and retirement**: Mend already drains, seals, releases leases and replaces
  executors (`packages/sessions/src/engine/capture/worktree-leases.ts`, `drain-registry.ts`,
  `engine/drains/drain-passes.ts`, `workspace-termination.ts`, `engine/recovery/retirements.ts`).
- **Pure Effect v4 SDK & runtime client**: `mend` now consumes `sealant` exclusively through
  `@sealant/sdk/effect` (`packages/sealant/src/platform-*.ts`, zero `onFacade`), `sealant` runs
  WebSocket liveness and bounded backpressure in `apps/api/src/routes/web-sockets.ts`, and
  `sealantd`'s `@sealant/runtime-client` provides scoped Effect channels.

### Rejected: bare-host "observer mode" and zero-Docker host VMMs

Two alternatives were evaluated and rejected for v1:

- **Bare-host observer mode** (watching an unmanaged local folder/terminal outside `sealantd` and a
  container/VM): breaks the `@sealant/sdk`-only boundary ([PRODUCT.md](../../PRODUCT.md)), forces a
  parallel local runner for PTY/protocol/hooks/MCP, creates cross-OS toolchain drift, risks
  clobbering dirty user checkouts on `Server → PC` return, and requires transcript path rewriting on
  every move.
- **Spawning raw microVM processes on the host without Docker** (custom userspace TCP/IP stack such
  as `smoltcp`/`passt`/`gvproxy` plus custom OCI-to-ext4 disk distribution): adds a large
  OS-specific networking and disk pipeline when `sealant` already ships Docker-managed `docker` and
  `host-vm` runtimes across Linux, macOS and Windows/WSL2.

## Product language

- **Paired node** (CLI: `mend node`): a personal machine paired to one person's account on a Mend
  server that executes Sealant workspaces locally using Docker (`docker` containers or
  Docker-managed `host-vm` microVMs). Never call a paired node an "Executor" (capital E is the
  organization's integration gateway, [ADR 0022](0022-executor-per-organization.md),
  `ExecutorInstancesRepo` in `packages/db/src/repos/executor-instances.ts`).
- **Placement**: where a session's workspace runs — `server` (the Mend server's default compute) or
  a specific paired node (`node:<id>`), plus the chosen runtime (`docker` or `host-vm`).
- **Move**: draining a live session's executor and continuing the same worktree, session,
  conversation and t3code thread on another placement (`PC → server` or `server → PC`).
- **Takeover**: continuing on the server when the paired node holding the worktree lease is offline
  or unreachable, fencing the old epoch so the node cannot overwrite server work when it wakes.
- **Server preview**: an explicit read-only preview executor on Mend server hardware materialized
  from the latest capture, keeping a shareable preview URL alive while the coding session stays on a
  paired node (and surviving PC sleep/shutdown).
- **Status wording** follows Mend's evidence contract: e.g.
  `running on yiannis-pc · host-vm · saved 9 s ago · observed` and
  `yiannis-pc offline · last saved capture 14 · 12 s ago`.

## Decision

### 1. Paired personal compute as a Sealant runtime (`paired-node`)

Mend stays built **only on `@sealant/sdk/effect`**. Paired nodes are a general Sealant platform
capability:

- **In `sealant`**:
  - A persistent node registry (`compute_nodes`, `compute_node_tokens`, `compute_node_pairings`)
    owned by one principal (`owner_user_id`, scoped to the caller's organization/tenant).
  - An **outbound multiplexed WebSocket hub** (`NodeWssHub`) hosted on Sealant's API using
    `apps/api/src/routes/web-sockets.ts` (`acceptWebSocket`, `keepAlive`, `boundedSend`,
    `WebSocketLiveness`). The PC dials out over HTTPS/WSS; neither the PC nor any home router needs
    an inbound port or a VPN ([PRODUCT.md](../../PRODUCT.md) Principle 7).
  - A **`PairedNodeRuntimeAdapter`** implementing `RuntimeAdapter`
    (`packages/workspaces/src/runtime/runtime-adapter.ts`) that routes `launch`, two-phase `stop`
    (`end` / `remove`), `inspect`, `recover`, `locate`, `watchExits`, `controlChannel` and `forward`
    to the connected node over `NodeWssHub`.
  - **Public API & `@sealant/sdk/effect`**: a new `Nodes` service (`pair`, `list`, `get`, `revoke`)
    plus optional `nodeId` on `workspaces.create` alongside `runtime: "docker" | "host-vm"`.
- **On the user's PC (`mend node`)**:
  - `mend node pair`, `mend node up [--runtime docker|host-vm]`, `mend node status`,
    `mend node revoke`.
  - Runs Sealant's **existing** `DockerRuntimeAdapter` (`packages/workspaces/src/runtime/docker/`)
    and `HostVmRuntimeAdapter` (`packages/workspaces/src/runtime/host-vm-runtime-adapter.ts`)
    directly against the PC's Docker daemon (and macOS `sealant-vmd` when `host-vm` is chosen on
    Apple Silicon).
  - Advertises its exact observed capabilities on connect and heartbeat: `runtimes` (`["docker"]` or
    `["docker", "host-vm"]`), `os`, `arch`, `cpuCount`, `memoryBytes`, `diskFreeBytes`,
    `cachedImageDigests` and `nodeAgentVersion`.

### 2. User choice: `docker` vs Docker-managed `host-vm`

Because both `DockerRuntimeAdapter` and `HostVmRuntimeAdapter` implement the exact same
`RuntimeAdapter` interface over `OciPublication` and Docker:

- `mend node` probes the PC on startup (reusing `mend server`'s Docker, `/dev/kvm` and
  `probeMacVmdHealth` checks) and advertises whichever of `docker` and `host-vm` the PC can run.
- The user sets a node default (`docker` or `host-vm`) and may override it per session
  (`mend claude --on yiannis-pc --runtime host-vm`).
- **Fail closed on explicit request:** when a launch asks for `host-vm` with `mode: "require"` and
  the PC lacks `/dev/kvm` or healthy `sealant-vmd`, `selectRuntimeAdapter` refuses with
  `unsupported-runtime` — it never silently downgrades `host-vm` to `docker`.
- **Full cross-runtime mobility:** both runtimes produce the exact same `/workspace/repo`,
  per-person layout ([ADR 0016](0016-per-person-harness-homes.md)) and capture format, so a session
  moves cleanly across `PC docker ↔ Server host-vm ↔ PC host-vm ↔ Boat` with zero transcript path
  rewriting.
- **Architecture mismatch (`arm64` Mac PC ↔ `amd64` Linux Server):** git packs, tracked/untracked
  files and harness homes are architecture-independent, and `ADR 0002` decision 29
  (`sections.other_bulk.<platform>`) already stores per-platform dependency trees (`node_modules`,
  build outputs) independently on the same capture chain. Multi-arch OCI images (or per-arch local
  builds of the project blueprint) cover the base image.

### 3. Security, pairing, authentication and tenancy (fail closed)

Every access path obeys Effect audit `A27` (never default open) and
[ADR 0003](0003-organizations-and-tenancy.md) /
[ADR 0004](0004-access-without-a-private-network.md):

1. **Pairing flow:**
   - The signed-in owner requests a short-lived, single-use pairing code
     (`POST /api/nodes/pairings`, 5-minute TTL, bound to `ownerUserId` and `organizationId`).
   - `mend node pair <server-url> <code>` exchanges the code once for a 256-bit node bearer token
     plus `nodeId`. The pairing code is atomically consumed on exchange; replay returns `401`.
   - The server stores only `sha256(token)` in `compute_node_tokens` (never plaintext); in memory
     the token is wrapped in `Redacted`. On the PC it is written mode `0600` under Mend's config
     directory (`~/.config/mend/node.json`).
2. **Strict owner-scoped placement (default & invariant for v1):**
   - A paired node belongs to **one person** (`owner_user_id`). Every launch targeting `nodeId`
     verifies `ActingOwner === node.ownerUserId` inside Sealant **and** Mend verifies session
     ownership and active org membership before calling Sealant. A teammate's session is never
     scheduled onto another person's PC, and shared-control turns from another member on a session
     currently running on a personal node are refused with a clear prompt to **Move to server**
     first (or deferred until org-shared runner nodes are explicitly designed).
3. **Revocation & member removal:**
   - `mend node revoke <id>` (or Settings → Devices / Compute) marks the token revoked in Postgres,
     audits `node.revoked`, and immediately closes the live WSS with close code `4001` (matching
     `docs/WORKSPACE-SSH.md`'s active-connection revocation discipline).
   - Removing a member from an organization revokes all of their paired nodes in the same removal
     transaction and sends an ordered stop for any live workspaces on those nodes.
4. **Secret boundary:**
   - Organization Executor credentials ([ADR 0022](0022-executor-per-organization.md)) and Mend's
     copy of GitHub tokens ([ADR 0028](0028-mends-copy-of-a-github-login.md)) never leave the Mend
     server; agents on a paired node still call Mend MCP / Executor over
     `MEND_SESSION_ENDPOINT_URL`.
   - The paired node receives only the ephemeral session channel token and launch credentials for
     the specific workspace running on it, over TLS, never written to logs or errors.

### 4. Outbound WSS control/data protocol, image delivery & remote endpoints

#### A. Multiplexed WSS (`mend node` → Sealant `NodeWssHub`)

`mend node` opens one persistent TLS WebSocket to Sealant (`GET /v1/nodes/connect`, authenticated
with `Authorization: Bearer <node-token>`). One connection per `nodeId`: a newer authenticated
connection replaces the older with close code `1012` (same replacement discipline as
`BoatTunnelCarrier`).

Frames carry a compact binary header (`version`, `kind`, `streamId`, `flags`, `payload`) over
`web-sockets.ts`'s `boundedSend` (`SEND_HIGH_WATER_BYTES = 1 MiB`, `SEND_STALL_LIMIT = 60 s`) and
`keepAlive` (`PING_EVERY = 30 s`), multiplexing four logical channels:

| Channel                       | Direction                    | Purpose                                                                                                                                                                                                    |
| :---------------------------- | :--------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rpc` (stream 0)              | Server → Node (req/res)      | `capabilities`, `launch`, `stop` (`end` / `remove`), `inspect`, `recover`, `locate`, `preserve-diff`, `drain-hint`                                                                                         |
| `event` (stream 0)            | Node → Server (push)         | `heartbeat`, `runtime-exit` (feeds `watchExits`), `image-cache-updated`, `fenced-preservation`                                                                                                             |
| `control` (per streamId)      | Bidirectional byte stream    | Raw `sealantd` protobuf/length-prefixed stream bridged to the local container's `/run/sealantd.sock` or `host-vm` `control.sock`; fed directly into `@sealant/runtime-client` (`SealantClient.fromStream`) |
| `forward` (per streamId)      | Bidirectional TCP/UDP stream | Bounded `workspace.forward(port)` stream for `ServiceHost` (`packages/sessions/src/service-host.ts`) and Preview Gateway (`ADR 0017`)                                                                      |
| `resource-tunnel` (per runId) | Bidirectional datagrams      | Encrypted WireGuard datagrams bridging the PC's local Docker gateway container to Sealant's server-side resource gateway (below)                                                                           |

#### B. Shared WireGuard-over-WSS resource tunnel (extracted from Boat)

Today `BoatTunnelCarrier` (`sealant/packages/workspaces/src/runtime/boat/tunnel-carrier/service.ts`)
and `BoatTunnelCredentialsOwner` (`tunnel-credentials/service.ts`) carry WireGuard datagrams over
WebSocket so Boat VMs reach Mend-hosted project Resources (Postgres, Redis, Mailpit,
[ADR 0019](0019-shared-services.md)) with zero inbound ports.

In Phase 2 (`SLNT-1585`), extract both into a shared Sealant module under
`packages/workspaces/src/runtime/resource-tunnel/`:

- `ResourceTunnelCredentialsOwner` (`service.ts` + `layer.ts`): unchanged SQL port reservation (UDP
  61000–61511 per gateway host) and sealed X25519 key custody, keyed by `(runId, runtimeKind)`
  rather than Boat-only `BoatTunnelBinding`.
- `ResourceTunnelCarrier` (`service.ts` + `layer.ts`): transports datagrams over **either** an
  outbound dial to Boat's `/sealant/tunnel` **or** a `resource-tunnel` stream on `NodeWssHub`.
- On the PC, `mend node` runs one lightweight WireGuard gateway sidecar container on its local
  Docker workspace network (the same `100.127.x.x` subnet + DNS forwarder model Boat uses),
  requiring **zero** host WireGuard interfaces, **zero** host `/etc/resolv.conf` edits and **zero**
  inbound ports. Every `MEND_<NAME>_URL` / `_HOST` / `_PORT` env var works identically inside PC
  `docker` and `host-vm` workspaces.

#### C. Workspace image delivery to paired nodes

A paired PC needs the project's published OCI image before `DockerRuntimeAdapter` or
`HostVmRuntimeAdapter` can boot:

1. **External registry configured (GHCR / private registry):** `mend node` receives a short-lived
   pull token in the launch payload and runs `docker pull` directly (cached in the PC's Docker
   daemon).
2. **Single-box Mend server with local-only images (no external registry):** Sealant exposes an
   authenticated read-only OCI distribution pull endpoint (`GET /v1/nodes/images/:digest/...`,
   backed by the server's local registry mirror or streaming `docker save` layers over HTTP with
   content-digest verification). `mend node` pulls once into local Docker and caches it (and for
   `host-vm`, converts it once via `HostVmStorage` into `<digest>.img`). An archive saved by digest
   carries no name, so `mend node` names what it loads
   `mend-node/n-<pairing>/<repository>:<tag>-<digest 12>` and records it in the pairing's state
   directory with the project each launch named (Mend puts the project id in a paired-node launch's
   env as `MEND_NODE_IMAGE_PROJECT`; the node keeps it out of the container). It finds the image
   again by that record after a restart. Once a project has started a container from a newer image,
   the node removes, by that name and never with `--force`, every image it loaded that is no longer
   any project's most recently run one, as soon as no container uses it. `mend node revoke` removes
   all of them the same way. It never removes an image it did not load (SLNT-1665).
3. **Optional local build fallback:** when the server cannot export the image or the PC's CPU
   architecture differs from a single-arch server image, `mend node` can build the same project
   blueprint locally via BuildKit and report the resulting local digest.

#### D. Remote capture/session endpoints without requiring Boat

`sealantd` inside a PC workspace dials `MEND_SESSION_ENDPOINT_URL` (for `/plan.get`, `/upload.urls`,
`/capture.register`, `/lease.heartbeat`, git tunnel, Mend MCP) and `MEND_BLOB_STORE_PUBLIC_URL` (for
direct S3/R2/Garage PUT/GET).

Two cleanups unlock paired nodes on **every** Mend install (not just Boat-configured servers):

1. Decouple `SessionChannelNetworkHost` (`packages/sessions/src/session-channel.ts`) and
   `apps/cli/src/server-remote-endpoints.ts` from Boat enablement: when a server already has an
   HTTPS `APP_URL`, it can serve the session channel and presigned bucket under its existing edge
   (or paired remote endpoints) automatically when paired nodes are enabled.
2. **Single-machine `dir://` blob stores:** a PC cannot PUT to a `dir:///var/lib/mend/blobs` path on
   the server. When `MEND_BLOB_STORE` uses `FsLive` (`dir://`), Mend's session channel serves an
   authenticated, single-object, expiry-signed PUT/GET proxy route (`/blob/:token`) that writes
   through `BlobStore` with the exact same `PUT_URL_TTL_MIN_SECONDS` and `BOUND_URL_LIFETIME_MS`
   guarantees as S3 presigned URLs.

### 5. Lease epoch fencing, session moves & sleep/wake split-brain safety

The capture store's single-statement Postgres CAS (`ADR 0002`, `worktree_leases` + `worktree_chain`)
already guarantees **at most one writer epoch per worktree**. Paired nodes preserve that invariant
unchanged across four lifecycles:

#### A. Normal run on paired PC (`mend claude`, web, mobile, Slack, `t3-gateway`)

- User configures a default placement per device or account (e.g. _Prefer `yiannis-pc` (`host-vm`)
  when online, fall back to server_) or passes `--on yiannis-pc` / `--on server`.
- **t3code requires zero changes:** `apps/t3-gateway` calls Mend's normal `POST /sessions` and
  `/launch`; Mend resolves placement transparently.
- **Home-uplink capture cadence:** `small` captures (git packs, `.git` bookkeeping, harness home)
  always run on the standard ~10 s / turn-boundary / checkpoint cadence and preempt `bulk`. For
  paired nodes, `bulk` (`node_modules` / build outputs, ~775 MiB on Mend-sized repos) stays cached
  locally on the PC (`HostVmStorage` / local capture cache) and uploads upstream lazily/throttled
  (or is skipped upstream when the server has its own dependency cache), so a home uplink never
  chokes interactive turns or backups.

#### B. Planned move (`PC → Server` or `Server → PC`, `SLNT-1588`)

Extends Mend's existing retirement/replacement machinery (`engine/recovery/retirements.ts`,
`engine/drains/drain-passes.ts`, `engine/capture/worktree-leases.ts`) with a new `SessionMoves`
service (`POST /sessions/:id/move` taking `{ targetPlacement }`):

1. Verify caller is the session owner (or change owner for the worktree), target node is online and
   supports the requested runtime, and no active turn is mid-tool-call (or wait for turn boundary /
   require `force: true`).
2. Persist move intent (`session_moves` / launch record) and run `drainThenTerminate` on the source
   executor: `sealantd` flushes a **`final` sealed capture** (`n = K`), verifies git fsck, and stops
   cleanly; source lease releases immediately (`expires_at = now()`).
3. Claim epoch `E + 1` on the worktree, launch the workspace on the target placement, materialize
   head capture `K`, restore per-person harness home and resume the exact Claude/Codex conversation
   and t3code thread.
4. On failure before target launch (e.g. target node disconnects mid-move): capture `K` is already
   durably sealed in Mend's store, so the session lands cleanly as `stopped · saved at capture K`
   and can be resumed on either server or PC with zero data loss.

#### C. Unplanned takeover when PC sleeps or disconnects (`SLNT-1589`)

When a user closes their laptop and picks up on their phone:

1. `NodeWssHub` detects ping timeout within ≤ 30–60 s and marks `yiannis-pc` `offline`. Separately,
   the worktree lease expires 30 s after the PC's last `lease.heartbeat` (`LEASE_EXPIRES_IN_SECS`).
2. Mend **does not** hang for the 10-minute planned drain timeout when the node is already offline.
   The session card shows: `yiannis-pc offline · last saved capture 14 · 12 s ago` with **Continue
   on server**.
3. Clicking **Continue on server** asks for explicit owner confirmation naming the unsaved window
   (_"Work written on yiannis-pc after capture 14 (12 s ago) is not on the server yet"_).
4. On confirmation, Mend fences the worktree lease in Postgres (`epoch = E + 1`, updating
   `worktree_chain.head_epoch = E + 1` in one CAS statement) and boots a server executor from
   capture `14`.

#### D. Split-brain protection when the PC wakes up later (`SLNT-1589`)

When the laptop lid opens hours later while (or after) the owner worked on their phone:

1. The laptop's `sealantd` (still carrying epoch `E`) attempts `lease.heartbeat` or
   `capture.register` → Mend answers **`409 lease-lost { live_epoch: E + 1 }`**.
2. `sealantd` immediately stops all uploads and pauses the agent's process group with `SIGSTOP`
   (`sealantd` ADR-0015). Because Postgres rejects every register/upload-url call for epoch `E`, it
   is **cryptographically and transactionally impossible** for the waking PC to overwrite capture
   `15+` written from the phone.
3. `mend node` reconnects its WSS, receives a `fence-notice` for the stale `runId` / `epoch E`,
   stops the container/VM **preserving its disk/writable layer** (reusing `executor-preservation`
   semantics), computes a lightweight diff summary against capture `14` (whether any unsaved tail
   bytes exist), and reports `fenced-preservation` to Mend.
   - If **no unsaved tail bytes exist** (the PC slept at idle after capture `14`): `mend node`
     cleans up the stale container/VM automatically and silently.
   - If **unsaved tail bytes exist**: `mend node` retains the local snapshot (bounded by disk budget
     and TTL, e.g. 7 days) and Mend shows a non-destructive notice on the session:
     `yiannis-pc had unsaved edits from before takeover · Export as branch | Discard`. Nothing is
     silently lost and nothing corrupts the live worktree.

### 6. Live previews & read-only server previews (`SLNT-1586`)

- **While the PC is online:** Mend's existing Preview Gateway ([ADR 0017](0017-live-preview.md),
  `engine/services-and-previews/preview-starts.ts`) works unchanged by forwarding HTTP/WS requests
  through `workspace.forward(port)` over `NodeWssHub` to the Service running inside the PC's
  container/microVM.
- **Persistent "Preview on server" (survives PC sleep/shutdown):**
  - Implements the relaxation explicitly reserved in [ADR 0002](0002-session-capture-store.md) (_"a
    second session on a busy worktree may get its own executor holding a read-only copy that cannot
    capture; only the lease holder writes"_).
  - The server launches a dedicated **read-only preview workspace** on server compute with a
    read-only capture scope (`plan.get` returns head capture `K` under a synthetic read-only epoch;
    `upload.urls` and `capture.register` return `403 read-only-preview`; no `worktree_leases` row is
    claimed).
  - The preview executor runs the worktree's `mend.toml` Service recipe on server hardware and binds
    to the preview's existing `PreviewBinding` (`ADR 0017`).
  - When a new `turn` or `checkpoint` capture lands from the PC, the server optionally triggers a
    debounced refresh of the read-only preview workspace (opt-in or on-demand **Refresh preview**)
    and idles it out after the normal preview idle window.

### 7. Local fast path: terminal, Services & Remote-SSH (`SLNT-1587`)

In Phase 1, `mend claude`, Services and Remote-SSH already work end-to-end via the Mend server
(hairpinning `PC client → Mend server → NodeWssHub → PC workspace`, ~10–40 ms RTT on LAN/fiber).
Phase 2 (`SLNT-1587`) adds an optional **loopback fast path** for sub-millisecond local feel while
preserving Mend's auth and recording invariants:

1. **Detection:** `mend` CLI / VS Code reads the local `~/.config/mend/node.json`'s `nodeId` and
   compares it with `session.placement.nodeId`.
2. **Single-use local ticket (`ADR 0004` model):** Client asks Mend server
   `POST /api/sessions/:id/local-ticket` (`kind: "tty" | "service" | "ssh"`, 30 s TTL, bound to
   `accountId`, `nodeId`, `sessionId`, `workspaceId` and `target`). Mend signs/registers the ticket
   and pushes a lightweight `local-ticket-grant` (or verifies via HMAC with a per-connection session
   secret negotiated on `NodeWssHub` connect, revocable on WSS close).
3. **Loopback listener on `mend node`:** `mend node` binds `127.0.0.1:<ephemeral-port>` only (never
   `0.0.0.0`), requires a valid unexpired single-use ticket on every connection, and bridges:
   - **`tty`**: directly to the local workspace's `sealantd` PTY stream — sub-ms keystrokes while
     `sealantd` still streams every byte to Mend's durable record.
   - **`service`**: loopback port forward straight to the local container/VM port (`ServiceHost`
     semantics, no server hairpin).
   - **`ssh` (VS Code Remote-SSH):** `packages/workspace-ssh` configures a local `ProxyCommand`
     (`mend ssh proxy --workspace <id>`) that checks whether the workspace is local; if local, it
     opens a local SSH tunnel to `mend node`'s loopback SSH bridge (using the server's registered
     key verification and 60 s re-validation contract from
     [docs/WORKSPACE-SSH.md](../WORKSPACE-SSH.md)); if on the server (or after a move), it falls
     back seamlessly to the Mend server's SSH gateway.

### 8. Failure-mode matrix

| Failure mode                                                        | Detection                                        | System behavior & recovery                                                                                                                                                                                                                                                                                                            |
| :------------------------------------------------------------------ | :----------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **WSS drops briefly (Wi-Fi blip) while PC is awake**                | `keepAlive` misses pong (≤ 30 s)                 | `mend node` reconnects with exponential backoff + jitter. Local containers/VMs **keep running**; `sealantd` continues heartbeating and shipping captures directly over HTTPS to `MEND_SESSION_ENDPOINT_URL`, so **no false lease expiry and no lost turn**. On reconnect, `NodeWssHub` re-attaches live `runId` streams idempotently. |
| **PC sleeps / powers off mid-turn**                                 | WSS closes / ping timeout + lease expires (30 s) | Session displays `yiannis-pc offline · last saved capture N · <age>`. Owner confirms **Continue on server** → epoch bumped to `E+1` → server boots from capture `N`. On wake, PC gets `409` → `SIGSTOP` → preserves unsaved tail edits non-destructively (Section 5.D).                                                               |
| **Home uplink saturated by `node_modules` (`bulk`)**                | Capture shipper queue                            | `small` captures always preempt `bulk` (`cadence.rs`). Paired-node capture policy keeps `bulk` local on PC and throttles/defers upstream `bulk` uploads.                                                                                                                                                                              |
| **Docker daemon stopped or restarted on PC**                        | `mend node` health check / launch error          | Node advertises `runtimes: []` (`degraded: docker unreachable`) and refuses new launches with typed `NodeRuntimeUnavailableError`; existing launches report `exited` via `watchExits` reconciliation.                                                                                                                                 |
| **`host-vm` requested on PC without `/dev/kvm` or `sealant-vmd`**   | Node capabilities + `selectRuntimeAdapter`       | Fails closed with `unsupported-runtime` and plain remediation (`enable KVM`, `run mend node setup-vm`, or switch to `--runtime docker`). Never silently downgrades `require`.                                                                                                                                                         |
| **Project image missing or pull fails on PC**                       | Pull step before container create                | Fails launch cleanly before claiming/dirtying worktree state; surfaces typed `NodeImagePullError` with exact reason (auth, network, arch mismatch).                                                                                                                                                                                   |
| **Node revoked or member removed while PC offline**                 | Postgres token revocation + WSS close `4001`     | Immediate denial of new launches and capture-channel calls (`401`); when PC reconnects, WSS refuses handshake and `mend node` tears down orphaned local workspaces for that server.                                                                                                                                                   |
| **Clock skew between PC and S3/Garage bucket**                      | Presigned URL check                              | Covered by existing `PUT_URL_CLOCK_MARGIN_SECONDS` (5 min) and `PUT_URL_TTL_MIN_SECONDS` (5 m 30 s) in `packages/sessions/src/capture-channel/policy.ts`.                                                                                                                                                                             |
| **Two `mend node` processes started on the same PC with one token** | `NodeWssHub` connect                             | Newer connection replaces older with close code `1012`; older backs off (`replacedHoldOffMs`) and exits on persistent conflict rather than flapping.                                                                                                                                                                                  |

## Effect v4 architecture & A1–A28 compliance blueprint

Every new service follows the post-overhaul Effect v4 standards
(`agent-home/.agents/skills/effect/references/audit.md` `A1`–`A28`):

### In `sealant` (module layout: `service.ts` + `layer.ts` + `memory.ts`)

| Service                                                    | Package / path                                     | Responsibility & Effect rules                                                                                                                                                                                                                                                               |
| :--------------------------------------------------------- | :------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ComputeNodesRepo`                                         | `packages/db/src/repos/compute-nodes/`             | Typed CRUD for `compute_nodes`, `compute_node_tokens`, `compute_node_pairings`; token hashes only (`Redacted` input); `Effect.orDie` only on non-recoverable SQL defects, typed `NodeNotFoundError` / `PairingExpiredError` (`Schema.TaggedError`).                                         |
| `NodePairingService`                                       | `packages/workspaces/src/nodes/pairing/`           | Single-use pairing code creation/exchange, token rotation/revocation, owner-only enforcement (`A27`: no fail-open default).                                                                                                                                                                 |
| `NodeWssHub`                                               | `packages/workspaces/src/nodes/hub/`               | Manages connected paired nodes over `web-sockets.ts` (`acceptWebSocket`, `keepAlive`, `boundedSend`), multiplexed RPC/stream routing, `1012` replacement, `Effect.acquireRelease` connection lifecycle, observed `Effect.forkScoped` (`A24`), `capturedServices` at `ws` callbacks (`A22`). |
| `PairedNodeRuntimeAdapter`                                 | `packages/workspaces/src/runtime/paired-node/`     | Implements `RuntimeAdapter` over `NodeWssHub`; cleanly enforces `ActingOwner === node.ownerUserId`; delegates `controlChannel`, `forward`, `watchExits`.                                                                                                                                    |
| `ResourceTunnelCredentialsOwner` & `ResourceTunnelCarrier` | `packages/workspaces/src/runtime/resource-tunnel/` | Extracted from `runtime/boat/tunnel-credentials/` and `tunnel-carrier/`; shared by Boat and `PairedNodeRuntimeAdapter` (`A28`: small single-concern modules).                                                                                                                               |
| `Nodes` (`@sealant/sdk/effect`)                            | `packages/sdk/src/effect/nodes/`                   | Public Effect SDK service (`service.ts` + `layer.ts`) exposing `pair`, `list`, `get`, `revoke` plus `nodeId` option on `Workspaces.create`.                                                                                                                                                 |

### In `mend` (statics layout: `static readonly layer` + `layerNoDeps`)

| Service              | Package / path                                                             | Responsibility & Effect rules                                                                                                                                                                                     |
| :------------------- | :------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SealantNodes`       | `packages/sealant/src/platform-nodes.ts`                                   | Thin Effect adapter over `@sealant/sdk/effect`'s `Nodes` service (`static readonly layer` + `layerNoDeps`); zero Sealant internal imports.                                                                        |
| `ComputePlacement`   | `packages/sessions/src/engine/placement/`                                  | Pure placement resolution (`server` vs `node:<id>`, runtime `docker` vs `host-vm`, offline fallback policy) plus persisted device/session defaults.                                                               |
| `SessionMoves`       | `packages/sessions/src/engine/moves/`                                      | Orchestrates planned `moveExecutor` (`PC ↔ server`) and confirmed offline takeover (`epoch` fence + capture resume), coordinating `WorktreeLeases` and `DrainRegistry` without inflating `SessionEngine` (`A28`). |
| `ReadOnlyPreviews`   | `packages/sessions/src/engine/services-and-previews/read-only-previews.ts` | Launches and refreshes read-only server preview workspaces from head capture without acquiring a write lease.                                                                                                     |
| `LocalAttachTickets` | `packages/sessions/src/local-attach-tickets.ts`                            | Issues and validates single-use 30 s loopback tickets (`ADR 0004` style) for local PTY, Services and Remote-SSH fast paths; `Context.Reference`s fail closed (`A27`).                                             |

All layers keep build/config errors typed up to the composition root (zero `Layer.orDie`, `A19`),
every service interface stays under 20 methods and 500-line `make` (`A28`), every resource uses
`Effect.acquireRelease` / `Effect.onError` (`A23`), and every composition root keeps its build test
(`A20`).

## Phased delivery plan (Linear Epic `SLNT-1580`)

Each ticket maps to one small, independently verifiable PR (or paired `sealant` → `mend` stack with
a published `-next` SDK bump between repos):

| Phase    | Ticket      | Repo              | Scope & verification target                                                                                                                                                                                                                                                                                              |
| :------- | :---------- | :---------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M0**   | `SLNT-1581` | `mend`            | This ADR (`0030-local-compute-mend-node.md`) + Principal Engineering sign-off.                                                                                                                                                                                                                                           |
| **M1.1** | `SLNT-1582` | `sealant`         | `compute_nodes` DB schema/migrations, `ComputeNodesRepo`, `NodePairingService`, fail-closed auth, `NodeWssHub` over `web-sockets.ts` + unit/DB/WS liveness tests.                                                                                                                                                        |
| **M1.2** | `SLNT-1583` | `sealant`         | `PairedNodeRuntimeAdapter`, single-box OCI image pull proxy, `@sealant/api-contracts` + `@sealant/sdk/effect` `Nodes` service & `workspaces.create({ nodeId, runtime })` + changeset.                                                                                                                                    |
| **M1.3** | `SLNT-1584` | `mend`            | `mend node` CLI daemon (`pair`, `up`, `status`, `revoke`) running local `docker` / `host-vm`, `SealantNodes` + `ComputePlacement`, remote endpoints decoupled from Boat + `dir://` blob proxy, session launch on PC from `mend claude`, web, mobile and `t3-gateway`. Live-verified on a real local stack + paired node. |
| **M2.1** | `SLNT-1585` | `sealant`         | Extract Boat's WireGuard-over-WSS tunnel into shared `runtime/resource-tunnel/` and wire `NodeWssHub` + PC Docker gateway container so PC workspaces reach server Postgres/Redis.                                                                                                                                        |
| **M2.2** | `SLNT-1586` | `mend`            | Live previews through `NodeWssHub` + `ReadOnlyPreviews` ("Preview on server" without stealing write lease, surviving PC sleep/shutdown). Live-verified with screenshots.                                                                                                                                                 |
| **M2.3** | `SLNT-1587` | `mend`, `sealant` | `LocalAttachTickets` + `mend node` loopback fast path for `mend claude` PTY, Services and `packages/workspace-ssh` Remote-SSH with 60 s key-revocation enforcement.                                                                                                                                                      |
| **M3.1** | `SLNT-1588` | `mend`            | `SessionMoves` (`POST /sessions/:id/move`) for planned `PC → server` and `server → PC` moves (preserving Claude/Codex conversation and T3 thread) + home-uplink `bulk` capture policy.                                                                                                                                   |
| **M3.2** | `SLNT-1589` | `mend`, `sealant` | Offline PC takeover from phone (skip 10-min drain, owner confirm, epoch fence) + wake-up `409`/`SIGSTOP` non-destructive preservation and recovery UI. Live-verified with forced disconnect/wake chaos test.                                                                                                             |

## Open questions for Principal Engineering sign-off

1. **Single-box OCI image delivery (`SLNT-1583`):** Prefer serving an authenticated read-only OCI
   pull proxy from Sealant's API by default (so the PC never rebuilds images), or building locally
   on the PC from the project blueprint when no external registry is configured? (Recommendation:
   **OCI pull proxy first** for byte-identical images and fast boot, with local BuildKit fallback
   only when host architectures differ.)
2. **Local hot pool on paired PCs:** Worth keeping 1 optional warm standby container/VM on
   `mend node` (`--warm 1`) in M1.3, or deferring to a follow-up after M1.3 cold-boot latency is
   measured? (Recommendation: **measure first in M1.3**, add `--warm` as a small follow-up if cold
   boot exceeds 5 s.)
3. **Shared-control turns on a personal node:** Confirm v1 refuses another member's turn while the
   session is on a personal PC node (prompting the owner to **Move to server**), keeping personal
   nodes strictly single-owner until org-shared runner nodes are explicitly specified.
