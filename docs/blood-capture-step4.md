# Step 4 of Phase 3: work resumes on another node

Status: built, 30 December 2026. Ticket SLNT-1792. `docs/blood-capture.md` is the design; this file
is what step 4 built against it, the choices it made where the design left one open, and the
scenarios of today's code it ports or leaves, written before the code that covers them.

## What it is

```text
 server                                   node A (the session's)        node B (another)
 ──────                                   ──────────────────────        ────────────────
 engine: a channel per node               runs the session              connected, idle
 session.place: stay while A has it  ─►   A stops answering
            wait the lease's 30 s
            then move: A's turns settle   (maybe alive, cut off,
            as interrupted                 still writing)
 Run (prompt, thread) ────────────────────────────────────────────►   peek the heads (nothing taken)
 /node/restore: per chain, the head's                                  launch a workspace, no code
   manifest and packs, each with a GET                                 fetch, open, check, PutObject
   URL and its own data key                                            guest Restore, keeping nothing
                                                                       take the lease, last: only while
                                                                         its heads are the worktree's
                                                                       Keep under the epoch, then Codex
                                                                       resumes the thread
 A back: hello ─► Moved; A's registers                                 
   ─► lease_lost: A ships nothing, its                                 
   agent paused, its disk and queue kept,
   /node/stale; Export as branch on ask
```

- **Several nodes** (`apps/mend-server/src/engine.blood`). The engine holds a channel for each node
  that connected, known by the node its token names (`nodes.id`), never by what the node says it
  is. A node that opens a second channel replaces its first. Each session runs on one node at a
  time (`sessions.node_id`); entries of any other node's log for it are acknowledged and never
  applied, and that node is told `Moved`. How far the server has each node's log of each session
  is its own row (`node_logs`), so a session that moves away and back never applies an entry twice.
- **Placement** (`pkg/session/src/place.blood`, pure, with its model): see below.
- **A restore on the new node** (`apps/mend-node/src/restore.blood`, `apps/mend-server/src/restore.blood`).
- **The conversation**: the node logs the agent's thread id (`Body.Thread`), the server keeps it
  (`sessions.agent_thread`) and gives it with every `Run`. A node with no record of the session
  resumes that thread; Codex finds its conversation in the home chain the restore brought back. A
  resume Codex refuses fails the turn and never starts a new thread. The workspace gets a fresh
  login: logins are never in a save (`capture.disk.HOME_NEVER`).
- **The stale writer** (`apps/mend-node/src/slot.blood`, `ship.blood`, `export.blood`).

## When a session moves, and when a worktree may be taken

`session.place(current, nodes)` decides from what the server knows of each node: connected or
not, how long it has been away, whether it said its workspace ended, and its load.

| The session's node | Another node connected | Place |
| :--- | :--- | :--- |
| none yet | yes | `To` the least loaded |
| connected | | `Stay` |
| away less than 30 s | | `Wait`: the session waits, and the person reads why |
| away 30 s or more, or it said its workspace ended | yes | `To` the least loaded other |
| away 30 s or more | no | `Nowhere`: the turn waits for any node |

"Away" counts only time this server was up to hear from the node: `away_ms(now, seen, started)`
measures from the later of when the node was last heard and when this server started, or last
stood still (its machine slept, its database held it) for more than 5 s. A
server that was down for an hour gives every node the whole lease again when it starts, so it
never moves a session off a node that was up all along and only waiting for the server.

A machine that loses its power or its network closes no connection, and one behind a tunnel may
look connected for as long as the tunnel lives, so only silence says it is gone. Each side of the
channel sends a `Beat` when it has said nothing for 3 s, and closes a channel on which it has
heard nothing for 15 s. The node then connects again; the server counts the node away from when
it last heard it, so a silent machine loses the session after the same 30 s as one that died.

A lapsed lease is not an ended holder. The node that had the session may still run the agent,
cut off from the server, writing; nothing is taken from it until it has been away for the lease.
What a move does, in one transaction with the session's row locked
(`store.move_session`): the session's node becomes the new one, and every turn the old node may
have (`sending` or `running`) settles as interrupted, with the words a person reads, so it is
never sent again: the old node may still deliver it. The worktree's lease is not taken by the
move. The new node takes it (`store.take_placed`) only while the session is placed on it, again
with the session's row locked, so a move back to the old node and a takeover by the new one never
both happen.

What a person reads meanwhile, on the session's record: `the machine running this session is not
answering; it is waited for N s more, then the session moves to another machine`, and, on a turn
that moved, `interrupted: the machine running it stopped answering, and the session moved to
another; work after its last save is gone (its work is saved up to 12 s before the move)`.

A node's word that its workspace ended is part of the rule (`Seen.ended`) and its model; no node
says it yet (a node whose workspace is gone makes a new one and restores, which needs no move).

### The model

`pkg/session/src/place_tests.blood` explores two nodes and a server in ticks of 10 s for 70 s: a
node may die and start again, be cut off and come back, its channel may drop at any moment, it may
say its workspace ended; the server may stop and start, forgetting what it knew of each node. A
node that is up and reachable connects again before the clock moves, as `mend-node serve` does in
its 5 s backoff.

| Invariant | Says |
| :--- | :--- |
| `moved on a lapse` | A session never moves off a node that had been up and reachable since before the last tick and had not said its workspace ended. |
| `stuck` | A session whose node ended, or has been away the whole lease while the server was up, with another node connected, is placed there; a session with no node is placed on a connected one. |

| Planted bug | Caught by |
| :--- | :--- |
| `ignore_start`: the server counts its own downtime as the node's | `moved on a lapse`, 9 steps |
| `move_on_lapse`: a session moves as soon as its node is not connected | `moved on a lapse`, 6 steps |
| `only_on_word`: a session moves only on its node's word | `stuck`, 7 steps |

It runs in about 3 s. The capture queue's model already covers what a takeover does to the chain
(`pkg/capture/README.md`, the takeover row: one workspace whose saves land, a stale epoch that
never registers, its queue kept); step 4 changes no rule of `pkg/capture`, so its model is as it was.

## How the bytes reach the guest

Objects are sealed to the project's X25519 key (`capture.vault`), whose private half only the
server can open. The options:

| Option | Why not |
| :--- | :--- |
| The server reads every object and streams it to the node, opened | Every byte of every restore goes through the server: its bandwidth, memory and CPU bound every resume, and the server sits on the path of a 4 GB `node_modules`. |
| The server re-seals each object to a key of the node's | As much server traffic as the first, and as much again in CPU. |
| The node gets the project's private key | The node holds a key that opens every save of the project, today's and tomorrow's. |
| The guest gets the keys | The guest runs the agent's code: nothing that opens anything may cross into it. |
| **The server derives each needed object's own data key and gives the node those keys with presigned GET URLs, for the objects of this capture alone** | Chosen. |

Each sealed object's key is HKDF of X25519(its own ephemeral key, the project's key), salted,
bound to the project's public key, the space and the content key. The server, holding the
project's private key, derives that one object's key from its 64-byte seal
(`capture.vault.data_key`). The node reads the ciphertext straight from the store, opens it with
that key (`capture.vault.open_with_key`), checks it is its content key's, and hands it to the
guest, which checks it again. A data key opens its own object and no other: not another object of
the project, nor the same object under another name or space (tested).

Bounds on what a node can ask for: `POST /node/restore` names a session, a workspace and a chain.
The server answers only for the node the session is placed on, or the workspace that holds its
worktree, and only with the head of that worktree's chain, or a capture registered on it; the packs
come from the manifest the server reads itself through the project's key, never from the node.
Another worktree's or another project's objects are never named, keyed or signed for it (tested).
A disk store's read URL is a token of its own kind (`Grant.get`): a put token reads nothing and a
read token puts nothing.

Each object's seal is read from the store once, at register (`keep_seals`, a 64-byte range read
of each new pack and of the manifest), and kept (`capture_packs.seal`, `captures.seal`), so a
restore asks the store for the objects themselves and nothing else; one not read then is read
when a restore needs it.

### Order, and what a failed restore leaves

1. The node peeks (`/node/lease` with `peek`): the heads and the epoch, nothing taken.
2. It launches the workspace with no code brought in, and asks the guest its platform.
3. For each chain it restores (`repo`, `home`, and `bulk-<its platform>`): the plan, a page of
   2,048 packs at a time; every object the guest lacks is fetched by four fetchers of its own, at
   most 128 MiB of plain bytes out at once, opened, checked, and put in the guest's store as each
   comes back, while the next ones are fetched. An object the guest already has (from a restore
   cut short) is not fetched again.
4. The guest restores every chain, checking the manifest, each pack and the tree's bounds before
   it writes anything, before any process runs, and keeps nothing yet (`Restore` with `keep_now`
   false): it saves nothing until it knows the lease's epoch. Setup never runs over it.
5. Only then does it take the lease, as the last step that can be refused (`/node/lease` with
   `restored`, every head the peek gave, another platform's too): the epoch rises only while those
   are the worktree's heads, compared under the worktree's lock, and while the session is placed
   on this node. A head that moved meanwhile (the old workspace, cut off from the channel and not
   from the store, may still register) answers 409 `moved` and takes nothing; the workspace is made
   again for the heads there are now, since a write-back over a restored tree is not one of
   another capture's (four rounds in all, then the turn fails: the heads kept moving). A session
   that went back to its old node meanwhile answers 409 `elsewhere`, and nothing is taken.
6. The guest is told the lease's epoch (`Keep`) and saves from then on; then the workspace's
   record (its base) and its lease file are written. A node cut off between asks again, as the
   holder it is now: the same epoch, never a new one.
   A machine may die after its first save of the conversation landed and before its first save of
   the code did: a large repository takes a while to go up. Then there is no `repo` head: the
   guest restores the conversation and is not told the epoch after the take (no `Keep`), the node
   brings the code in from the repository as for a new session, and only then tells the guest what
   to keep, so the code's
   chain starts from the code and never from an empty directory. The turn the machine took says
   `nothing of its work had been saved yet`.
7. Codex starts and resumes the thread.

A restore that fails in steps 1 to 5 has taken nothing: the registered heads and the old
workspace are as they were, and the old node, if it comes back, gets the session back
(`store.move_back`). The turn that asked for it fails with why, and the person reads it
(`GET /sessions/{id}/saves`, `restore` and `restore_why`, and `mend saves`): `not restored · the
store no longer has 3 packs of repo capture 2 (3fa1c2…) · nothing runs until it is`, or that packs
are damaged in the store, or that the store answered 503. No agent starts on half a tree. The
next prompt tries again, from what the guest has; once the store is whole it goes on. Nothing
else does: with its turn answered, the node has nothing to do for the session, and it opens a
workspace with no turn to run only when it holds it (a record with a base, or the lease's file),
to put a changed login in place. Opened so, it brings no code in: one whose code never came in
whole (a start that failed, its lease taken) gets the login alone, and the next turn that runs
brings the code in, as its start would have; until then it is told nothing of what to save. A
workspace not held here, as a restore that failed leaves it,
gets the changed login in its proxy alone. Until then a login the server sent again (the proxy
given the owner's login at once, and so "holding" one older than the server's) opened it: it was
restored again, and took the worktree for a turn nobody sent, a moment after the person read that
it had failed. A project's network policy and the Git logins lent to the session never open a
workspace either: the slot keeps what the server sent (`on_network`, the `Git` message), and gives
it to a proxy that is there (`sync_network`, `sync_git`), held here or not.

Until the take was made the last step, it came between steps 3 and 4: a guest that refused its restore after the take
(`TooLate`, something having run in it) left the worktree taken by a node that restored nothing,
and the old node coming back did not get its session back. Nothing in Mend runs in a workspace
before its `Keep` but an operator's `mend-node exec`: the slot starts processes only once the
workspace is restored and kept, attaching follows an agent already started, and shipping reads
only workspaces with a lease file. Terminals or previews to come must wait for the `Keep` too.

A guest restores only before anything runs in it. A workspace in which something ran before its
restore (a person's `mend-node exec`, while the restore could not be done) is made again from
nothing: it holds nothing of the session's.

Another platform's build chain stays on the server as it is: a workspace restores its own
platform's build chain only, and the other's head is kept for a workspace of that platform. Docker
and a microVM made from the same image are the same platform, so a session moving between them
keeps its `node_modules`.

## The stale writer

The old workspace learns it lost the worktree two ways: the server says `Moved` when its node
connects, and its next register is answered `lease_lost`. Then:

- it ships nothing: its lanes stop, and its queue and disk are kept;
- its agent is paused (`SIGSTOP` to Codex's process group), not ended, and nothing more runs there:
  every turn it had ends there (the server settled them when the session moved);
- its node tells the server once (`POST /node/stale`) with how many captures it holds that no chain
  has (only a node that ran the session is heard); the person reads `workspace s-…: not saved · another workspace took over · workspace kept;
  3 captures of its work no chain has`, and `mend export <session> <workspace>` makes its work a
  branch. Discard is step 5's.

A `Moved` alone pauses; it does not fence. If the new node never took the worktree, the session
comes back to the old one and goes on there.

A node that keeps a stale workspace of a session is never given that session again: the
workspace's name is the session's, and that workspace is the person's to export or discard. If it
is the only node left, the session waits, and the person reads why.

### Export as branch

The server runs no git on a workspace's `.git`. The commits are made where the work is: the
workspace's own git, as its user, in its sandbox (`apps/mend-node/src/export.blood`):

- the tree is what `git add -A` would stage of the work tree, through an index of its own, so the
  workspace's own index is untouched;
- the first parent is the workspace's `HEAD`, with every commit made there; the others are each
  stash entry, so stashes are kept too;
- `git bundle` of that commit, without what the workspace's remote-tracking refs already hold.

The bundle is data: the node fetches it into the project's repository with
`transfer.fsckObjects` and no hooks, to a new branch `mend/export/<session>-<n>`, never forced, so
the session's own branch is never touched. What a branch cannot hold, which the workspace keeps
until it is discarded: ignored files (`node_modules`, `.env`, `*.log`), what was staged as
distinct from not, an operation in progress (a merge, rebase or bisect), other branches, tags and
reflogs, hooks and config, empty directories, and the agent's conversation.

A stale workspace whose machine died is stopped; an export starts it again on its own disk first.
A project whose repository is a path on the node's machine is exported by the node, as above. One
reached by URL is pushed by the server with the Git login of the person who asked, the node
sending it the bundle (Phase 4.2b, `docs/blood-git-logins.md`, "3b").

An export and a discard of one workspace never pass each other: both are decided under the
session's lock. While an export is `asked` or `uploaded` (its bundle with the server, not yet
pushed), a discard is refused (`export_pending`, "an export of this work is on its way: discard it
once that's done"): the person asked to keep the work, and a discard never loses it on its way. An
export asked of a workspace already discarded is refused (`discarded`). Once it is `exported`, what
a discard loses names the branch that has the work and its commit, and the code a discard is
confirmed with changes, so a discard shown before the export ended is shown again. An export that
failed or was refused holds nothing: the discard says what it loses as before
(`removal_tests.blood`, "a discard waits for an export of its work on its way").

## Scenarios from today's code

From Mend's `capture-store`, `engine-drain-lifecycle`, `capture-channel`, `capture-verify`,
`engine-launch-cold-resume`, `session-takeover`, `fenced-preservation`, `branch-export`,
`adapters`, `harness-state` and `protocol-host` tests, and sealantd's `no_loss`, `flush_modes`,
`recovery_*`, `boot/capture.rs`, `materialize.rs` and registrar tests.

Ported:

- `claim: concurrent claimers — exactly one wins`, `a lapsed lease is not an end: another executor
  waits for the release, which fences the holder`, `a lapsed lease is not an end: a second session
  is refused while the first executor may still run`: `session.place` and its model, and
  `take_placed` (only the node the session is placed on, with the session's row locked).
- `register: the CAS advances the chain; stale epoch ... 409`, `cas_lost_ack_wrong_parent_and_fence`,
  `a_409_lease_lost_is_a_lost_lease_not_a_conflict`: as in step 3; the old holder's register after
  the takeover is `lease_lost` (`placement_tests`, the resume tests).
- `an executor the platform does not answer for is unknown, never dead`: away is not ended; a node
  away less than the lease is waited for.
- `resume is lease-aware: a live lease attaches; an expired lease with a dead executor is a pickup
  that harvests from the head capture`: a connected node keeps its session; one away past the
  lease loses it, and the new node restores the heads.
- `plan.get claims the lease ... and presigns every key the head needs`: `/node/restore`, with
  per-object keys, and the lease taken after the fetch, not before.
- `a cold resume restored from a saved capture runs no setup command`: a restored workspace gets
  no code brought in and runs nothing before the restore.
- `AUDIT R16 same-platform resume preserves dependency patch`: the build chain of the workspace's
  platform is restored with the rest.
- `a_lost_lease_pauses_at_once...`, `a_lost_lease_pauses_shipping...`,
  `a_register_refused_as_lease_lost_pauses_and_adopts_no_epoch`, `a_final_flush_after_a_fence_is_not_a_success`:
  the stale writer ships nothing, pauses, keeps its queue, and a stop says another workspace took over.
- `delivers pending fence on wake-up`: `Moved` on the old node's hello.
- `preserves unsaved edits, serves export, is idempotent on retry` and `applies a preserved patch
  and pushes a real recovery branch`, `sanitizes recovery branch names and rejects unsafe refs`:
  `Export as branch`, its branch name checked on both sides (`nodeproto.export_branch_ok`); an
  export asked again is a new branch.
- `a resume whose thread Codex cannot find fails, and never starts a new thread`, `resumes a saved
  Codex session by provider id`: the stand-in Codex refuses a thread whose conversation is not in
  the home, and the resume tests check the thread was resumed and none started.
- `a_captured_harness_credential_is_never_restored`: logins are not in a save; a new workspace
  writes its own.
- `ends the process, and its running turn`, `fails a turn Codex never confirmed`: a turn on a node
  that went away settles as interrupted when the session moves, never sent again.

No longer apply:

- `launch-bound leases (0085)`, `a register in flight never crosses a launch handoff`, the
  `launch-mismatch` refusals: a lease names its node and workspace, and only the node the session
  is placed on takes it; there are no launches.
- `a_restart_under_a_new_epoch_captures_the_disk_afresh`, `a_disk_that_does_not_continue_the_chain_is_materialized_over`,
  `staging_continues_across_an_epoch_only_for_the_launch_that_staged_it`: a workspace never takes a
  new epoch over its own disk. A node that holds the worktree keeps its epoch; a workspace that
  restores is new, and its queue starts at the restored head.
- Recovery boots (`recovery_reboot`, `recovery_never_materialized`, `recovery_never_claimed`): a
  workspace whose node restarts is the same workspace on the same disk; nothing boots to recover it.
- `review 14 #3: a head git rejects by content is refused (422 unrestorable)`: the server checks
  every capture restores before it acknowledges it (step 3), and the guest checks it again before
  it writes.
- `distinguishes files already saved in capture N from genuine unsaved tail edits`: the export
  carries the whole work tree on its own `HEAD`; a branch needs no diff against a capture.
- Standby claims and their placeholders: no standbys yet (Phase 4).

## What the tests show

`apps/mend-server/src/resume_tests.blood`, tag `resume`: the real server with a store, two real
nodes, each with its own state and token, and the scripted Codex, which keeps each thread's
conversation in the agent's home and refuses a resume whose conversation is not there. In Docker,
in microVMs (`MEND_NODE_TEST_RUNTIME=vm`), and from Docker to a microVM
(`MEND_NODE_TEST_RUNTIME_B=vm`); on the disk store and in S3.

- **The machine dies without a final save, in the middle of a turn**, and **after a stop that said
  saved**: a session with commits, a stash, untracked and ignored files, a `node_modules`, a name
  that is not UTF-8, a sparse file and a conversation moves to the second node after the lease's
  30 s. What `find`, `sha256sum` and git (refs, stashes, status) say of the second workspace is what
  they said of the first, and of the server's registered save restored by `capture.disk` on its
  own; the turn the machine took with it settles as interrupted, saying what is gone and from
  when; the agent answers with its history, Codex resumed its thread and started none, and the new
  workspace has a login of its own.
- **Cut off, alive, and back**: node A cut off from the server for less than the lease (the
  session waits, the person reads that it does and for how long, and nothing is taken), then for
  longer while its agent writes, commits and stashes. The session goes on on node B from the
  registered saves, with nothing of the cut-off work; node A, back, registers nothing more, its
  agent is paused (`T (stopped)`), its disk is kept, the person reads `not saved · another
  workspace took over · workspace kept`, and `mend saves` and `mend export`, run as a person types
  them, make its work a branch. git says what the branch holds: the uncommitted edit, the commit
  made while cut off as its first parent, both stashes as its others, no ignored file; the
  session's branch is as it was, and `git fsck` finds the repository whole.
- **Silent, not cut** (`resume_quiet_tests.blood`): the network between node A and the server
  passes nothing and closes nothing. An idle channel outlives the quiet that ends a dead one;
  both sides notice the silence, the session goes on on node B after the lease, and node A, back,
  stands down.
- **Only the conversation saved** (`resume_quiet_tests.blood`): node B's workspace has the
  project's code at its commit and the session's history, and registers all three chains.
- **A restore the store cannot give**: the store out of reach half way, every pack damaged (a bit
  flipped after the seal), every pack lost. Each fails its turn saying why, takes nothing (the
  worktree stays node A's under its epoch), and runs no agent; once the store is whole the same
  restore goes on, and Codex starts once, after it.
- **What a node can ask for**: node A, once the worktree is taken, gets nothing of it; node B gets
  nothing of a session of another project; a read token changed to name another object reads
  nothing.
- **The takeover killed**: the server killed in the middle of the restore, then the new node
  killed in the middle of the next one (every read of the store slowed to 1.5 s, so a restore takes
  seconds). One take, the epoch rising once; no agent on half a tree; and after the old node comes
  back, nothing of it lands and the session stays where it is.

Below them: `pkg/store/src/placement_tests.blood` (`db`): a move settles what the old node may
have, the lease goes only to the node the session is on, each node's log counts alone, a session
goes back to the node that still holds its worktree, stale workspaces and exports;
`pkg/session/src/place_tests.blood`, the placement model; `capture.vault` (an object's own key
opens it and nothing else) and `objstore` (read tokens) unit tests.

## Measured

On this 32-core machine, the real server, two real nodes and their guests
(`apps/mend-server/src/resume_tests.blood`, tag `measure`). Node B reaches the server, or the S3
stand-in, through `tooling/tcp-delay.py`, so every round trip of its requests takes 40 ms; the
connections are counted there. "Asked for to ready" runs from the node being asked for a
workspace it does not have to Codex having resumed its thread in it; the person's wait adds the
lease's 30 s to it, since the old node may still be alive.

| | Small repository | Real `node_modules` |
| :--- | ---: | ---: |
| What is restored | 6 MB, 36 directories, 61 files | 2,091 MB, 53,239 directories, 470,494 files |
| **Docker, disk store**: asked for to agent ready | 1,274 ms | 18,607 ms |
| of which the restore, and the fetch in it | 786 ms; 12 objects in 732 ms | 18,072 ms; 39 objects, 411 MiB, in 2,821 ms |
| the guest writing the tree | 39 ms | 14,674 ms |
| node B's connections through the delay (to the server, and the store behind it) | 20 | 47 |
| peak memory: node B, server, the guest's restore | 13, 14, 2 MiB | 144, 194, 181 MiB |
| **Docker, S3 over TLS**: asked for to agent ready | 1,332 ms | 20,334 ms |
| of which the restore, and the fetch in it | 999 ms; 12 objects in 945 ms | 19,986 ms; 39 objects, 411 MiB, in 3,980 ms |
| the guest writing the tree | 40 ms | 15,390 ms |
| connections to the store through the delay (node B's GETs, the server's manifest reads) | 15 | 42 |
| peak memory: node B, server, the guest's restore | 16, 17, 2 MiB | 165, 171, 181 MiB |
| **microVM, disk store**: asked for to agent ready (the microVM's boot in it) | 2,153 ms | not measured |
| of which the restore, and the fetch in it | 624 ms; 12 objects in 505 ms | |
| the guest writing the tree | 81 ms | |
| node B's connections through the delay | 5 | |
| peak memory: node B, server, the guest's restore | 14, 14, 2 MiB | |
| **microVM, S3 over TLS**: asked for to agent ready (the microVM's boot in it) | 2,663 ms | not measured |
| of which the restore, and the fetch in it | 1,104 ms; 12 objects in 985 ms | |
| the guest writing the tree | 83 ms | |
| connections to the store through the delay | 15 | |
| peak memory: node B, server, the guest's restore | 16, 17, 2 MiB | |
Connections are counted where the delay is; the HTTP client keeps an idle connection for 4 s and
uses it again, at most four for each place, so a connection may carry several requests. The four
fetchers fit that limit.

The `node_modules` is five real npm installs side by side (`apps/*/node_modules`: Next, Angular,
Nuxt, Strapi, Gatsby, react-scripts, AWS SDKs and more), with the 405 files over 1 MiB (prebuilt
binaries, 2 GB) taken out to keep this machine's disk use within its budget.

The large `node_modules` is not measured in a microVM: the test streams it into the workspace with
`docker exec`, and a microVM has no such way in (the base image has no npm to install it there).

What limits each: the small restore is round trips, about 18 of them at 40 ms (the heads, a plan
per chain, the lease, and the GETs four at a time). The large one is the guest writing 470,000
files and 53,000 directories with their modes and times (14.7 s of 18.1 s); the fetch, 411 MiB
over 40 ms round trips four objects at a time, is 2.8 s. A first version fetched with
`std.tasks.par_map` over the whole thread pool: each of the pool's 32 threads kept its last
object's memory, and a large restore peaked at 4 GiB. Four fetchers of its own, fed one object at a
time with at most 128 MiB out, keep the node at 144 MiB.

Found while measuring, and gone with checkpoints (step 6): the node's diff after a turn (`code.diff`, step 1) held
the whole `git diff` in memory, so a repository that does not ignore a large `node_modules` makes
the node take gigabytes for it after every turn.

## What is not covered yet

- The takeover is killed at two moments (the server, then the new node, while it fetches), not at
  every step: between the lease taken and the guest's restore done, and between the restore and
  Codex's start, are covered by what makes each step safe to repeat (the lease is kept by its
  holder, a guest's restore goes on over one cut short), not by a test that kills there.
- A full disk on the new node is said (`the new workspace's disk is full`, from the guest's
  `ENOSPC`) and not tested. A hostile capture restored on a node is the guest's restore's
  (`pkg/capture/disk` hostile tests, step 2), behind the node's check of every object against its
  key; no end-to-end test sends one.
- The large `node_modules` is measured in Docker only: the test puts it into the workspace with
  `docker exec`.
- A node's word that a restore failed is lost if the server is away just then; the session's
  `restore` reads `restoring` until the next restore says otherwise.

- A node's word that its workspace ended (`Seen.ended`) is in the rule and its model, and no node
  says it.
- `Export as branch` to a repository reached by URL (needs the brokered Git login).
- After a restore that failed on a lost pack, the person can read what is lost and wait or retry;
  restoring an earlier capture, or everything but the files that need the lost pack, is step 6's
  (`docs/blood-capture-step6-retention.md`, `mend recover`).
- The diff a session shows after it moved was against the commit the new workspace restored, not
  the one the session started from. Fixed by checkpoints (`docs/blood-capture-step6-landing.md`):
  diffs come from the server's commits, against the commit the first workspace started from.
- Discarding a stale workspace, and removing anything, is step 5's.
- `docs/blood-capture.md` says the workspace's git runs with `gc.auto=0`; step 6 sets it, with
  `maintenance.auto=false`, when the code is brought in.
