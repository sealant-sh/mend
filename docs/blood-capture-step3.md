# Step 3 of Phase 3: saves leave the workspace

Status: built, 30 December 2026. Ticket SLNT-1792. `docs/blood-capture.md` is the design; this file
is what step 3 built against it, and the scenarios of today's code it ports or leaves, written before
the code that covers them.

## What it is

```text
 guest (mend-guest)                  node (mend-node)                     server (mend-server)
 ──────────────────                  ────────────────                     ────────────────────
 save worker: plan ─► capture        lane, two per workspace:             POST /node/lease  take the lease
 daemon: commit to chains/*/queue    Next ─► Queued (oldest entry)        POST /node/plan   presign puts
                                     ReadObject, 512 KiB at a time ─►     PUT  /store/...   or S3, sealed
                                     hash, seal to the project's key,     POST /node/register
                                     put; then register ─► answer          check, then the CAS
 Shipped ◄─ the answer               POST /node/save  a stop's word        sessions/{id}/saves, /stop
 sweep what nothing names
```

- **The queue** (`apps/mend-guest/src/queue.blood`): `chains/<chain>/queue`, `capture.Queue` kept on
  disk with each number's manifest key, written whole and renamed. Its newest entry is the chain's
  head, so a save goes in the queue in the write that makes it the head. The daemon is its only
  writer. A save worker plans its place from the queue as it read it; the daemon commits the plan
  only if the queue still puts it there, and drops the capture otherwise (it is saved again at once).
  A worker killed after its manifest and before the commit leaves a manifest no queue names, which
  the sweep removes; the chain is due again when the guest starts.
- **The relay** (`apps/mend-node/src/ship.blood`): two lanes for each leased workspace, one for its
  build directories and one for the rest, each with its own guest connection, so a first save of
  `node_modules` never holds up an edit and no workspace waits on another's. A lane holds at most
  two segments of one object (2 MiB) and one 512 KiB part. Every object is hashed against its key
  as it streams; one that is not is never stored, because the connection ends before its last
  segment. A failed try waits from 1 s, doubling to a minute. A node runs two lanes for each
  session it may run at once (64 at most); a lane whose workspace has had nothing to ship for a
  minute lets it go, so more workspaces than lanes ship in turn.
- **The store** (`pkg/objstore`): a directory on the server, or S3 through SigV4 presigned URLs.
  Both are written only through presigned URLs, both write once (`If-None-Match: *`, or a link that
  fails on a taken name), and both keep objects under `projects/<project>/<packs|manifests>/<key>`.
- **Sealing** (`pkg/capture/vault`, `pkg/ossl`): see "Where encryption happens" below.
- **The check** (`pkg/capture/check`): what the server reads before it acknowledges a capture, with
  its bounds.
- **The chain and its lease** (`pkg/store/src/captures.blood`): every chain's head is in the
  worktree's row. Taking the lease is one statement (`UPDATE ... epoch = epoch + 1 ... RETURNING
  heads`). A register locks the row, decides with `capture.Chain.register`, and writes the head with a
  compare-and-set on the epoch and the heads it read; a refusal is written under the same lock.
- **What a person sees**: `GET /sessions/{id}/saves` and `mend saves`; `POST /sessions/{id}/stop` and
  `mend stop --save`.

## Where encryption happens

A node uploads straight to S3, so whatever the store holds must already be sealed when the node
sends it, and the node must not hold anything that opens it. The options:

| Option | Why not |
| :--- | :--- |
| The server seals | Every byte goes through the server: no direct upload, the server's bandwidth and memory bound every save. |
| S3 SSE-C | The key is in each request's headers: the node holds the key that opens everything. |
| S3 SSE-KMS or SSE-S3 | The provider's key, not the project's: a bucket read with the provider's grant reads the work. |
| A symmetric project key given to the node | The node holds the key that opens every save of the project. |
| **Sealed to the project's public key, at the node** | Chosen. |

Each project has an X25519 key pair. Its public half goes to the node with the lease; its private
half is kept in Postgres sealed under the server's master key (`--store-key-file`, AES-256-GCM, bound
to the project's id) and is opened only in the server, to read a capture back. For each object the
node makes a fresh X25519 key, derives the object's key with HKDF-SHA-256 from the shared secret, a
random salt, the project's public key, the space and the content key, and seals the object in
segments of 1 MiB with AES-256-GCM: segment `i` has nonce `i`, and the header and a last-segment flag
as associated data, so segments cannot be reordered, dropped or cut off. An object moved to another
name, space or project does not open. A range costs only the segments it touches, which is what
`Catalog.fetch` and a restore read. All of it is OpenSSL 3 (`pkg/ossl/src/crypto.c`); nothing of
Blood's own crypto keeps a secret.

The store still sees each object's content key (its name) and size, as today. A server without the
project's key reads nothing (tested: another master key opens nothing).

## The server's check, and its limits

`capture.check.check` reads the manifest, reads every pack it names whole once (a pack checked
before is taken as it is), and walks the tree from the root: each directory object and chunk list is
read, decompressed to its declared size and found to be its key's, and every chunk a file names must
be in a pack the manifest names. A directory whose whole tree an earlier register walked is not
walked again, but the entries it holds count. Memory and time, for one register:

- 16 bytes for each chunk the capture's packs hold, and a place for each directory object and chunk
  list: at most 8,388,608 objects, so about 130 MiB at the very most;
- one pack index (at most 1,048,576 slots) and one directory object (64 MiB) at a time;
- at most 500,000 directories an earlier register walked, about 50 MB; a project that has more
  walks the rest again, which costs time and never memory;
- at most 2 GiB of directory objects and chunk lists decompressed in all, after which it is
  refused;
- 8,388,608 entries in the tree counting a directory each time it is named, and 4,096 levels: one
  directory named a thousand times in each of four levels is refused after five objects are read;
- 300 s of wall time, after which the node is told `again` and what was found good is kept, so the
  next try goes on from there.

At most two registers check at once, and never two of one project, so a hostile workspace holds at
most one slot. A refusal is final; a store that failed or ran out of time is `again`.

Chunks are not decompressed: a pack read whole and found to be its key's holds the bytes it was
written with. A frame that does not decode only harms the capture of the workspace that wrote it.

## Measured

On this 32-core machine, the real server, node and guest (`apps/mend-server/src/saves_measure_tests.blood`,
tag `measure`):

| | Docker, disk | Docker, S3 | microVM, disk | microVM, S3 |
| :--- | ---: | ---: | ---: | ---: |
| One edit, from the write to `registered` (five times; 2,000 ms of it is the guest's quiet time) | 2,124 to 2,126 ms | 2,124 ms | 2,142 to 2,143 ms | 2,143 ms |
| A first save of `node_modules` (133 MB, 4,202 files) to `registered` (30 s of it is the build chain's quiet time) | 30.9 s | 31.5 s | 31.0 s | 31.7 s |
| That save's ship, 43 to 44 MiB of packs | 205 ms | 862 ms | 220 ms | 940 ms |
| Of which reading over the guest channel | 35 ms, 1.3 GB/s | 42 ms, 1.1 GB/s | 51 ms, 0.9 GB/s | 64 ms, 0.7 GB/s |
| Peak memory meanwhile, node and server | 16 and 55 MiB | 16 and 38 MiB | 16 and 58 MiB | 16 and 38 MiB |

Over an hour of steady edits (1,768 edits, one every 2 s, Docker, disk), the guest's store went from
44,932 KiB to 45,012 KiB, and the node's and server's peak memory stayed at 16 and 55 MiB.

The guest channel is a request and an answer for each 512 KiB, one at a time, over `docker exec`'s
pipes in Docker and vsock in a microVM; it reads at 0.7 to 1.3 GB/s, as the design estimated, and
is a small part of each ship. The S3 stand-in is Garage in a container on this machine, so its puts
are the larger part of the S3 columns; a real bucket adds its network.

## Who lets a stopped workspace go on

A final save stops every process with SIGSTOP until `Thaw`. The node records in the workspace's
`lease.json` that it is frozen, and the server's session record says where the save is:

| What goes away | What happens |
| :--- | :--- |
| The node, before it answers | The server says `not saved · no answer from the workspace · workspace kept` after 60 s. The node that starts again is told the stop again on its channel and makes the save again; a guest still frozen after a save that worked answers it at once. |
| The server, before it hears | The node keeps the answer in `lease.json` and tells the server once it is back. The lanes ship in the meantime. |
| The guest | It is the first process of its container or microVM: the workspace's processes end with it. Nothing stays stopped. |
| The person starts the session again | The next turn's slot thaws the workspace before it runs the turn, and the save reads `live`. |
| Nothing ships for two minutes after a final save | The node tells the server `not saved · an upload that stalled · workspace kept`, and goes on trying. Once everything registers the server says `saved`. |
| Another workspace took the worktree | `not saved · another workspace took over · workspace kept`; its queue stays on its disk. |

A stop asked again tries again. A save that failed with its processes stopped tries again with them
still stopped; one that worked answers the same heads.

The server says `saved` once every chain the final save named ends in a final capture at or past
the place the node reported. Not by its id: a final capture the server refuses (an object missing,
or one the node found not its key's) is rebuilt at its place as a final capture again, with another
id. A frozen guest runs such a rebuild, and nothing else: it reads the same still disk. Nothing else
can land after a final save, since every process stays stopped until a turn, and a turn makes the
save live again.

## Scenarios from today's code

From sealantd `crates/sealant-capture/tests`, `crates/sealantd/tests` and the registrar's and
shipper's unit tests, and from Mend's `capture-store`, `capture-channel`, `capture-register-safety`,
`capture-verify` and drain tests. Each is a test here, or listed as later or as not applying.

Ported:

- `no_loss` restarts (`a_restart_on_the_same_disk_resumes_the_queue_and_keeps_the_edits`,
  `a_capture_registered_before_a_crash_is_not_coalesced_with_after_the_restart`,
  `edits_staged_after_a_lost_ack_survive_a_second_restart`): the queue on disk and the guest killed
  at every moment of a save (`mend-guest` `saves_tests`), the plan that the queue moved under
  dropped (`queue_tests`), the kill rounds (`saves_faults_tests`).
- `flush_modes` `a_lost_lease_pauses_shipping...`, `a_register_refused_as_lease_lost_pauses_and_adopts_no_epoch`,
  `a_final_flush_after_a_fence_is_not_a_success`: lease lost fences the lanes, keeps the queue, and
  a stop says another workspace took over (`two workspaces on one worktree`).
- `flush_modes` `a_final_flush_over_unreadable_work_is_incomplete_for_that_reason`,
  `a_failed_final_bulk_snap_is_not_a_complete_flush`: `not saved` with the guest's reason in a
  person's words.
- `final_seal` `a_final_flush_ahead_of_an_uploading_bulk_capture_ends_the_chain_in_a_final_capture`,
  `a_complete_final_flush_seals_the_chain...`: saved only once every chain's final capture is its
  head; a later turn makes the save live again.
- `small_ahead_of_bulk` `a_small_capture_registers_while_a_bulk_capture_uploads`: a lane for each.
- `store_outage` `a_store_outage_..._backs_off`, `a_throttled_registrar_is_asked_again_after_a_backoff`:
  the store refusing and full, and the server away for a while (`the server away while the work goes on`).
- `ship_multipart` `existing_key_completes_as_already_present`, `a_failed_part_is_retried`: a put to a
  name that is there answers 412 and counts as put; a failed put is tried again.
- `register_refusals` `a_capture_naming_a_pack_the_store_lost_is_rebuilt_from_disk_in_its_place`,
  `a_final_flush_rebuilds_a_refused_capture_and_completes`: an object lost after the store said yes
  is refused at register and the capture rebuilt at its place (`refusals` in the fault test, and
  `queue_tests`).
- `final_sweep_control_peer` `...asked_again_answers_complete`: a final save asked again answers its
  heads, and one that failed tries again.
- `shutdown_deadline`: the stop whose node or server goes away.
- Registrar `cas_lost_ack_wrong_parent_and_fence`, `a_409_lease_lost_is_a_lost_lease_not_a_conflict`;
  Mend `register: the CAS advances the chain...`, `claim: concurrent claimers...`,
  `a lapsed lease is not an end...` (the epoch part), `capture.register is the CAS...`: `pkg/store`
  `captures_tests`, with a takeover raced by four copies of a shipper.
- Mend `capture.register acknowledges only what restores` and `validates the manifest as stored`:
  `pkg/capture/check` refuses a root, a chunk or a directory in no listed pack, objects that are not
  their keys', kinds swapped, and a manifest that is not the worktree's, chain's or epoch's.
- Mend `records packs idempotently by digest`, `plan.get ... another launch's token gets 409`:
  `capture_packs`, and the plan refused to a holder that is not the lease's.
- Mend drain `captureSaved` (saved needs a completed final save and every chain registered; an empty
  queue is never saved on its own): `heads_reached`, `report_save`.

Later steps:

- Step 4: `a_restart_under_a_new_epoch_captures_the_disk_afresh`,
  `a_disk_that_does_not_continue_the_chain_is_materialized_over`,
  `staging_continues_across_an_epoch_only_for_the_launch_that_staged_it`, `plan.get` returning the head
  and GET URLs, recovery boots (`recovery_reboot`, `recovery_never_materialized`), the stale writer's
  export.
- Step 5: drains as removal evidence (`keeps the executor's own word...`, the fence tests), the
  `capture_overdue` report as a removal reason.
- Step 6: retention races (`capture-retention-race`), seals as retention guards.

No longer apply:

- `quota_refusals` and the byte quota: no quota is metered in step 3. Final saves would never be
  metered; this is a decision for the person running the server, not a mechanism yet.
- `local_dial`, `bound_put`, `http_sink`, `staged_objects` URL minting, `small_ahead_of_bulk` URL
  mints and 429s, upload URL quotas and authority (`capture-upload-lease`): the workspace holds no
  URL; the node asks per capture.
- `ship_multipart` parts: a pack is at most 64 MiB and goes up in one put. Parts would let a put
  resume; a put that fails is put again whole.
- `replan_in_flight`, `restage_crash`, standby placeholders: no placeholders, no restage journal.
- Key generations (`a_refused_key_is_never_put_again...`): a rebuild is another manifest
  (`rebuild` in the manifest), and objects are content keys under their project.
- `final_seal_filter`, `final_seal_raw_filter`, `capture_reap_gate`: the guest runs no git.
- `final_seal` `a_seal_naming_another_executor...`, launch-bound leases: the lease names its node
  and workspace, and the server checks the holder on every plan and register.

## What is not covered yet

See the PR. In short: TLS to a store goes through a proxy on this machine; a pack checked once is not
checked again, so a store that loses an object after its register is found only by a restore (step
4); nothing is deleted from the server's store (steps 5 and 6).
