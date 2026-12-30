# Step 3 of Phase 3: saves leave the workspace

Status: built, 30 December 2026, and changed after its review the same day. Ticket SLNT-1792. `docs/blood-capture.md` is the design; this file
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
  Both are written only through presigned URLs, both write once, and both keep objects under
  `projects/<project>/<packs|manifests>/<key>`. On S3 a PUT URL signs `If-None-Match: *`, so a put
  that leaves the header out does not match the signature, and the store refuses one to a name that
  is taken; the disk store links into place, which fails on a taken name. The S3 store must refuse
  such a put: AWS S3 and MinIO do, and so does the stand-in (Versity S3 Gateway). Garage, tried first, takes the put
  over the object, and cannot keep saves.
- **Requests to the store**: a register reads its manifest and each pack no check found good, each
  in one GET; a pack found good costs no request again. A plan asks the store with a HEAD for each
  object not known good. Each request has its connection.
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

`capture.check.check` reads the manifest, reads every pack it names that no check found good before
whole, in one GET, and finds it its key's; its index and its directory objects come from those
bytes. Then it walks the tree from the root: each directory object and chunk list it reaches is
decompressed to its declared size and found to be its key's, and every chunk a file names must be
in a pack the manifest names.

What earlier checks found is kept in Postgres, by project (`capture.check.Facts`, `DbFacts` in the
server):

- `capture_packs`: each pack found good, with a number, and `capture_objects`: where each of its
  objects is, written in the same transaction as the pack. A pack found good is never read again: a
  chunk or a directory object of one is found by its key in the packs the manifest names.
- `capture_dirs`: each directory whose whole tree was walked, with the entries it holds and the
  packs its tree's objects were found in. A directory walked before is not walked again when every
  one of those packs is named by this manifest: they hold its whole tree, so this capture restores
  it. When one is not named, it is walked again, never refused for it: what it needs is looked for in
  the packs that are named, and only what is in none of them refuses the capture. A record names at
  most 64 packs. Past that it keeps the directory object's frame instead, and the directory is walked
  again each time from that frame, reading no store (the object itself must still be in a pack
  this manifest names, or the capture is refused: a restore reads it from there); those are the few near the root of a tree
  saved over many captures, since a directory past 64 makes every one above it so.
- Each lookup asks for the keys one directory names, at most 4,096 at once: a directory of a new
  pack is walked without asking, its unchanged files' chunks are asked for once.

Step 3's first version kept a directory walked before as good whatever packs the manifest named,
and loaded up to 500,000 such directories for every register: a later manifest that named the same
directory and left out a pack its tree needs was acknowledged and did not restore. The test `a
directory checked before is walked again when the manifest leaves out a pack its tree needs`
restores such a capture with `capture.disk.restore` and checks the server says so.

Memory and time, for one register:

- one new pack at a time, held whole as it is read: 64 MiB of plain bytes and its sealed bytes for a
  moment, so 128 MiB;
- of the new packs, 24 bytes for each chunk (16 of its key and its pack's number) and a place for
  each directory object and chunk list: at most 8,388,608 objects; their frames are kept up to
  128 MiB in all, past which a frame is read from the store when the walk needs it;
- at most 2 GiB of directory objects and chunk lists decompressed in all, after which it is
  refused;
- 8,388,608 entries in the tree counting a directory each time it is named, and 4,096 levels: one
  directory named a thousand times in each of four levels is refused after five objects are read;
- 300 s of wall time, after which the node is told `again` and what was found good is kept, so the
  next try goes on from there.

Checks of build chains and of the rest have slots of their own: at most 4 checks of repositories
and homes at once, 2 of one project, and at most 2 of build chains, both of which may be one
project's. A first save of `node_modules` never holds up an edit, and two workspaces of one project
check their build chains side by side. A register that finds no slot free is answered `busy`, which
the node asks again after a second, as no failure. A refusal is final; a store that failed or ran
out of time is `again`.

A pack the store holds that is not its key's, though it opens under the project's key (what a node
meaning harm could upload), refuses the capture, and the server removes it from the store, unless a
check found it good before; the rebuild that follows uploads it again. A pack that does not open is
`again`: that may be the store's moment, and a pack is never removed for it.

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
is a small part of each ship. Those S3 columns are from step 3's first version, with Garage on this
machine.

A store far away, after the review: `tooling/tcp-delay.py` in front of an S3 stand-in (MinIO then)
adds 40 ms to every round trip of the node's and the server's, and counts their connections, one
for each request (`measured over a far store`, Docker):

| | To `registered` | Requests to the store |
| :--- | ---: | ---: |
| One edit, 6 packs on its chain (2,000 ms of it is the guest's quiet time) | 2,595 ms | 6 |
| One edit, 101 packs on its chain | 2,594 ms | 6 |
| One edit, 501 packs on its chain | 2,645 ms | 6 |
| A first save of three real `node_modules` (npm, 3,888 MB, 60,723 directories, 394,288 files; 30 s of it is the build chain's quiet time, 9.7 s writing them) | 59.6 s | 101 |
| The edit after it | 2,648 ms | 6 |
| The same edit just after the server restarted | 2,909 ms | 9 |

Peak memory over the run: 16 MiB for the node, 90 MiB for the server. An edit's requests are the
plan's HEAD of its new pack, the node's puts of it and of the manifest, and the register's GETs of
the manifest and the new pack. A pack found good before is never
asked for again, so an edit costs the same with 5 packs on its chain or 500. Before the review, the
same edit read the size, trailer and index of every pack the manifest named, and a first save of
43 MiB of `node_modules` took 107 s to register over the same 40 ms, with 5,943 connections to the
store in ten minutes.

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

The server says `saved` once every chain the final save named ends in a final capture made for this
stop or a retry of it. Each stop has a number (`save_ask`), the guest's final save is asked with it,
and its manifests carry it (`stop`); a stop asked again before a prompt is a retry of the first
(`save_first`), and a stop after a prompt is a new save. So a person who asks again while the build
chain still uploads gets `saved` once it lands, and a final capture of a stop before the last prompt
never settles a later one, however late it lands. Not by its id: a final capture the server refuses
(an object missing, or one the node found not its key's) is rebuilt at its place as a final capture
again, with another id, and carries the newest stop of the captures it folds in. A frozen guest runs
such a rebuild, and nothing else: it reads the same still disk.

A register answered `wrong_parent` is not shipped again at once: the lane waits as after a failure,
and the person reads `not saving · <chain> continues a capture this server's chain does not end in`
until a register lands.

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

- **TLS to S3 is required before anyone uses S3.** The server and every node speak plain HTTP to
  the store: the objects are sealed, but the presigned URLs and the server's own reads are not, and
  a store reached over a network others share must be reached over TLS from the server and from
  each node. Until the client speaks TLS (through `pkg/ossl`), only a store on the same machine or a
  private network the operator trusts may be used.
- `PUT /store/{token}` takes up to 64 MiB of body before it looks at the token, from anyone who can
  reach the server: the server should read the token first and refuse before the body.
- A pack that does not open in the store is `again` for good, and its capture never lands; a pack
  that opens and is not its key's is removed and put again (tested).
- A pack checked once is not checked again, so a store that loses an object after its register is
  found only by a restore (step 4).
- Nothing is deleted from the server's store but a pack found not its key's (steps 5 and 6).
- **Losing the master key loses every save.** `mend server start` makes it in
  `<install>/secrets/store-key` and says so; `mend-server` says so when it makes one. Back it up
  with the database, apart from the store.
