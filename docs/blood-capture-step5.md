# Step 5 of Phase 3: a workspace goes once its work is saved

Status: built, 30 December 2026. Ticket SLNT-1792. `docs/blood-capture.md` is the design; this file
is what step 5 built against it, the choices it made where the design left one open, where the
design turned out wrong, and the scenarios of today's code it ports or leaves, written before the
code that covers them.

## What it is

```text
 server                                     node                                guest
 ──────                                     ────                                ─────
 engine: before a Run, Stop or Export,      slot: before a turn reaches Codex,  Take: keeps the highest
   open_ask on the workspace's row  ───►      a stop saves or an export runs,     ask on its disk, and
   (number, under the row's lock)             deliver the ask: kept as the        refuses one at or
                                              node's highest, then Take  ───►     below it
                                            ship manager: after each ask, and   Status: saved?, the ask
 /node/status: record (Row.record)  ◄───      while a stop holds it, Status ◄──   taken, its own count,
   closes the asks it covers                                                      kept on its disk
 remover thread: authorize, issue
 /node/removals ──────────────────────────► remover thread: the guest's word
                                              (Close: saved now?), `acting`,     Close: no process
                                              the channel's books, the runtime,   starts again
                                              the records, `acted`
 /node/removed: complete (or release) ◄───    kept on disk before it is said
```

- **The ledger in Postgres** (`pkg/store/src/removal.blood`, migration 4): one row in `workspaces`
  for each workspace a node has of a session, in each of its incarnations (`inc`). The workspace's
  name on a node is the session's (`s-<hex>`), so a removed one and the next share a name and never
  an incarnation. The fields from `version` to `next_token` are `removal.Row`'s; every change is
  one function of `pkg/removal`, in one transaction with the row locked. `workspace_asks` says what
  each open ask is for.
- **Asks** (`store.open_ask`): numbered and opened on the row before the engine sends a `Run`, a
  `Stop` or an `Export`, or refused while the workspace is being removed or was discarded, and
  then the prompt waits. A message sent again carries the same number.
- **The guest's word** (`apps/mend-guest`, `Take`, `Status`, `Close`): see below.
- **The remover** (`apps/mend-server/src/remover.blood`): a thread of its own, once a second.
- **The node's answers** (`apps/mend-node/src/ledger.blood`, `remove.blood`).
- **Discard**, **labels**, **a forgotten node**, and **`mend-node rm`**: below.

## Locks

Every writer takes the session's row, then its worktree's, then the workspace's, and never one
before another in that list. Step 4's `move_session`, `take_placed` and `move_back` already did;
step 3's `register` and `report_save` locked the worktree's row first and then the session's (in
`settle_save`), so a register racing a takeover or a move could deadlock, and Postgres would abort
one. Both now lock the session first. The test `registers, takeovers, moves, reports, asks,
statuses and removals of one session never wait on each other for good` races six writers of each
kind on one session, 240 transactions; with the old order it failed (`deadlock detected`), with
the new it passes.

## Evidence

A status is the guest's, through its node: `saved`, the highest ask it took, and its count of
statuses, both kept in the guest's own `capture/evidence` file, written and synced before it
answers. The guest says `saved` only when all of this holds:

- every process is stopped by a final save, or none has started since the guest did;
- no ask that may change the work (`Take { work }`) was taken after the start of the last final
  save that worked: `sealed`, kept with the rest;
- each chain's queue is empty, its last registered capture is a final one, nothing is refused or
  fenced, and no save is under way;
- the evidence file was read: one that is there and cannot be read is never taken for none, and
  the guest takes no ask and says nothing saved.

The server counts it as saved only when, in addition, the workspace holds the worktree and the
session's save is `saved` (`store.record_status`): the server's own view of the chains, so a guest
that lies loses only what it lies about. A status of a workspace the node does not have is refused
(404): a node answers for its own alone. The design said the store's record of a final save is
also a status; it is not needed, since the guest's word after its acks says the same, and so the
store carries nothing new.

### What is an ask

Everything that may change a workspace's work goes through one, opened before it is sent:

| Path | Ask | Where the guest takes it |
| :--- | :--- | :--- |
| A turn | `Run { inc, ask }` | before Codex is given the turn (`turn_may_run`), and before a frozen workspace is thawed for it (`deliver_turns`) |
| A resume on a new workspace | the turn's | the same: the new workspace is a new incarnation |
| A thaw | the turn's | a thaw happens only for a turn whose ask was taken |
| A stop, and a stop asked again | `Stop { inc, wask }` | before the final save |
| An export | `Export { inc, wask }` | after the stale workspace is started, before git runs |
| A recovery boot | none: no recovery boots (step 4) | |
| An ask whose purpose passed | `Noop { inc, ask }` | as a no-op |

The node delivers asks in rising order: it keeps the highest it delivered in its ledger file
before it sends the `Take`, and refuses one below it; the guest refuses one at or below the
highest it took, except the same ask of the same kind again (a node that stopped before it heard
the answer). A turn whose ask is refused is not run, and says why. After a final save the slot
delivers again before the next turn.

The server sends a no-op (`store.dead_asks`) for an open ask whose turn settled, whose stop a
newer one replaced or that saved, or whose export was answered. Whichever copy the guest takes
first is the one it takes. For an incarnation the node has nothing of, a no-op is answered
`gone`, and that incarnation is never made there (see "a phantom row" below).

## The removal

`store.removals_due` lists the rows the remover may take: discarded, abandoned (below), or saved with nothing asked
and either stood the grace since the evidence last moved or lost the worktree to another, never
refused in the last minute, and with no turn of the session queued, sent or running on that node (a prompt that waits runs in the workspace there). For each, one
transaction authorizes on the version it read (`Row.authorize`, after `removal.decide` again on
the locked row), and the next issues it (`Row.issue`). Once issued, nothing is asked of it.

The node fetches what is issued (`POST /node/removals`, once a second, on a thread of its own), so
a request is never lost: it is the row. The design's settle question (`NodeRemoval.settle`) is
then not needed, and a remover that dies between authorize and issue leaves an authorization
whose hold (30 s) lapses and which the next look takes. For each request, under the workspace's
lock:

1. The same request again: the same answer (`acting` is finished, the rest said again).
2. An incarnation removed here, older than the one here, or never made: `gone`, and it is never
   made here.
3. On `saved`: the guest is asked, in the call that also closes it to every new process, whether
   its work is saved now (`Close { require_saved }`). No, or no answer while it runs: `refused`
   with why, and the server releases it, says why to the person, and asks again a minute later. A
   workspace that is not running cannot change, and goes on. On `never_held`: the node's own
   checks (below), any of which keeps it, with why.
4. `acting` is kept. From here it is finished whatever happens, after a restart too.
5. The channel's thread forgets the session's books and removes its directory, so nothing of the
   old workspace's log is sent after the server forgot it (`Up.Forget`); a slot that still serves
   it delays the removal.
6. The runtime removes the container or microVM, its volume or disk, its proxy and network
   (`runtime.Runtime.remove`, which is safe to repeat and refuses a monitor that does not answer);
   then the node's records of the workspace go.
7. `acted` is kept, then said. The server completes it (`Row.complete`) and, in the same
   transaction, lets the worktree's lease go when this workspace held it, forgets how far it has
   the node's log of the session, and its stale record.

The ledger file of a removed workspace stays, holding its name, the highest incarnation removed
and, until the server heard it, its answer: what lets the node answer the same after a restart and
refuse a late `Run` of it. It is the one thing of a removed workspace left on the machine.

### When a saved workspace goes

Ten minutes after its evidence last moved with nothing asked of it (`MEND_SERVER_REMOVE_SAVED_AFTER_SECS`),
or at once when another workspace took its worktree. A person who sends a prompt within those ten
minutes goes on in the same workspace, with nothing to restore: the prompt's ask moves the evidence
and voids a removal not yet issued. After them, the next prompt makes the next workspace, on any
node, from the registered saves (step 4). A prompt that comes while a removal is issued waits for
it, and reads why.

The newest thing the person asked wins. A prompt sent right after a stop, whose turn reaches the
node before the stop's final save begins, overtakes the stop: no save is made, nothing freezes the
workspace under the turn, and the node tells the server `overtaken`, which leaves the session live
and says nothing to the person. A stop's save begins as soon as the agent has nothing to do, never
after its idle wait. One already begun finishes, and the turn thaws the workspace before it runs.
Either way the prompt runs in the same workspace.

## A session goes on after its workspace is gone

The next prompt opens an ask on the next incarnation; the node makes it, restores it from the
registered saves, and Codex resumes the thread. The node with no workspace of the session says so:
a removed or discarded workspace, or one being removed, is `Seen.ended` for placement, so a session
whose node is away moves at once instead of after the lease's 30 s; and a node whose workspace of
a session is discarded, being removed, or lost the worktree is not given the session until that
workspace is removed (`store.not_there`).

## Discard

`POST /sessions/{id}/discard` and `mend discard <session> [<workspace>]`. Only the session's owner:
anyone else reads the session as missing. Without a code nothing changes, and the answer says what
is lost, in a person's words (`pkg/store/src/lostwords.blood`: each part as a person knows it, the
code, the agent's home, the dependencies and build files, each last save as its day and clock time in UTC,
the saves that never reached the store, and an export's branch once it has the work: "What this
workspace on second did after its last save, at 31 Dec 14:05 UTC, is nowhere else: discarding it loses
that for good. It saved 3 more times on second, but those saves never reached Mend's store, and
they go too. …"), and a code: six hex digits of the row and its version. On a terminal `mend
discard` asks the person to type `discard`; without one it prints the lost words and the code and
changes nothing, and `--confirm CODE` discards. What is lost is counted from the last save registered under this workspace's lease or an earlier
one, never from what another workspace saved after it took the session over. A session with a
workspace on two machines needs `--node`, and the refusal names them. The code changes when the workspace's evidence
does, so an old code, or a script that never read the answer, discards nothing. A workspace that
runs a turn of the session is not discarded: stop it first. The discard is recorded on the row and
on the session's record with who, when and what they were told (`workspace.discarded`).

Nothing is asked of a discarded workspace after (`Row.open`). The asks open at the discard are
closed by the node's fence: the server asks the node (`fences` in `/node/removals`) to deliver none
at or below the row's last ask, the node keeps that and says so (`/node/fenced`), and the server
closes them (`Row.fence`, new). Without it, a workspace whose guest never answers again kept its
asks open for good and could not be discarded. The model has the fence and two planted bugs for
it (below).

**Retry now.** `mend stop --save` asked again is a retry: `mend saves` says so beside `not saved`.

## A workspace that never held its worktree

A restore that failed or was overtaken leaves a workspace on its node that never held the
session's worktree: the session went back to the node that holds it (`store.move_back`), or
elsewhere. Nothing removed it: it never reported a status (a node ships nothing of a workspace
with no lease's file), so it was never `saved`, and the asks of the turns it was sent stayed open.
Each such restore left a container and its disk for good, and the Saves tab said "saving ·
workspace kept until its machine says how it went".

Its row's epoch says it. The take is the one way a workspace gets the worktree, and it writes the
epoch it gives on the workspace's row in the same transaction, making the row if no ask made it
(`take_placed`); so a row at epoch 0 never took the worktree, never had a save of the session
registered, and never ran an agent, which the node starts only after the take and the `Keep`. The
`workspaces` table and that write came in one change (#2274), so no row is at 0 for being older.

- **Abandon** (`Row.abandon`, `store.abandon_never_held`, the remover on each look). A row at epoch
  0, not discarded, removed or forgotten, of a session placed on another node, is abandoned: read
  under the session's lock, the worktree's and the row's. It is final like a discard: nothing is
  asked of it after (`Row.open`), its asks are fenced (`Row.fence`, as a discard's), and it is
  removed on the basis `never_held` (`removal.decide`). Its label is `removing` until it is gone,
  then `never_held` ("never used · it never held the session's work, and was removed"), ranked
  with `stopped`; it cannot be discarded.
- **Never placed there meanwhile.** A move of the session onto the node (`move_session`) is refused
  under the session's lock while its workspace there is abandoned and not removed, and a take on
  an abandoned row takes nothing. So the server never tells a node to remove the workspace it has
  just been given; once it is removed, the node may take the session again, in a workspace of its
  own. The model has the placement, the take and the abandon, and three planted bugs for them:
  a placement over an abandoned row, an abandon decided on a placement read outside the move's
  lock, and an abandon of a workspace that took the worktree (`pkg/removal/model`, the `moves`
  space; the store's writers conform to it on Postgres).
- **The node's own checks** (`never_held_why`), on what it and the guest know alone, whatever the
  server says. Its own records first: it keeps the workspace when the lease's file is there, when
  its record has a base (a node cut off between the record and the lease's file holds the worktree
  with no lease's file), when an agent was started for the session, or when its records cannot be
  read. Then the guest, when the workspace runs, for the one thing the node cannot know: whether a
  process ran in it (`Saves.started`) or it keeps saves (`Keep`). A workspace that does not run (a
  laptop's after it started again, which nothing opens) changes no more, and the node's word is
  enough for it: it goes. Node protocol 15: a node before it would act on `never_held` as a
  discard.
- **A refusal for good** (`RemovedWord.kept`) is not asked again (`kept_held`): the person reads
  that its machine keeps it, and why, and its owner may discard it (`can: ["discard"]`; `Row.discard`
  over an abandoned row, in the model too), after which it goes as `discarded` and the session may
  be placed on that machine again. A refusal on the lease's file or a base says the server's ledger
  and the node disagree, which should never be: both log it as an error (`ledger.disagree`). A
  guest that does not answer is asked again a minute later.

## Labels

Computed from the row (`removal.label`), never stored, in `GET /sessions/{id}/saves` (`workspaces`,
each with a `label`, the words a person reads, what they can do, and its `machine`: the machine's
name, beside `node`, its id) and `GET /sessions` (`workspace`: the newest workspace's). `mend
saves` prints each on its machine by name; the console never shows a machine's id, and says
"another machine" for one the server has no name of. `workspace.removed` and `workspace.discarded`
carry the machine's name too, and a discard takes the machine by its id or its name (`mend discard
--node`). Removed ones
rank `gone` below `stopped` (and `never_held`, beside it) below `discarded`, and a removed one never changes.

## A node that never comes back

`mend-server forget-node --node ID` says plainly what is lost: each workspace it held, saved,
discarded, or not saved with how much only it holds, and changes nothing. With `--yes` it forgets
it: its token opens nothing again, every workspace it held is removed as `gone` on the owner's word
(`forgotten`), with their asks and their stale records, their worktrees' leases are let go, and
their sessions may move at once. A forgotten node that is connected has its channel closed within a second or two. One that comes back is refused on every request, so
it is asked for nothing and removes nothing by itself (it never removes without a request).

## `mend-node rm` by hand

It asks the guest whether the work is saved now, closing it if so; a workspace that is not saved,
does not answer, or is not running is kept, and the command says why and that `--discard-unsaved`
removes it anyway (exit 3). With the flag, or once saved, it removes it, and the node's remover
tells the server the incarnation is gone.

## Scenarios from today's code

From sealant's `docs/formal/capture-removal` and `capture-drain-ledger` (conformance and Postgres),
`capture-drain`, `process-workspace-stop`, `reconcile-runtime-exits`, `recover-retained-executors`,
`executor-preservation`, `stop-discard`, the Docker, volume, host-VM and egress adapters' removal
tests, Boat's deletion custody, and Mend's `capture-drain`, `engine-drain-lifecycle`,
`engine-capture-settlement`, `executor-remove`, `standby-discard` and `session-stop` tests: about 330
in all. Each is ported here as a test, as a rule the model checks, or listed as not applying.

Ported:

- The TLA+ invariants and planted cases (`SentOnCurrentEvidence` to `TerminalLabelMeansRemoved`,
  every `broken-*` case and `finding-label-weakened`): `pkg/removal`'s model, as before this step.
- `authorizes a deletion only on the current evidence, with nothing in flight`, `admits no
  observation once a removal is authorized; a status recorded anyway voids it`, `admits nothing once
  the removal completed`, `keeps an issued removal exclusionary past its hold`: the Postgres tests
  `asks open before they are sent...` and `never removed: ...`.
- `keeps an unsaved answer no later one covers, so a delayed older answer cannot revive a seal`,
  `orders two answers by the executor's own positions, whichever was recorded last`, `never lets a
  delayed older complete roll back a newer not-saved observation`: the guest's own count; a status at
  or below the newest recorded changes nothing (tested), and one written before an ask leaves it open
  (tested).
- `refuses anyone but the owner`, `records who discarded the unsaved captures`, `keeps the first
  discard request as the audit`, `logs the discard as requested, never as a termination that has not
  happened`: discard's owner check, its audit, and `workspace.discarded` before `workspace.removed`.
- `never relabels a record with a weaker terminal label (#613, SLNT-968)`, `keeps a run stopped when
  ... a racing stop then finds it missing`: removed labels are final and ranked (model, and a late
  `gone` after `stopped` tested on Postgres).
- `keeps a runtime whose daemon is silent while the runtime reports it running`, `keeps an executor
  that exited after a final flush it never confirmed complete`, `keeps a workspace whose daemon
  answers but whose queue does not move`, `keeps an empty queue whose daemon does not report
  completion`: the guest's `saved` needs every chain's last capture final and registered, and the
  node's `Close` asks it now; no answer while running keeps it.
- `drains a capture-sourced runtime until its final flush is complete, then stops it`, `asks for
  FINAL again when the disk changed after a complete final flush`: a final save, then the grace, then
  the guest asked again at the removal.
- `removes the container ... and settles`, `removes the network after the container`, `takes the proxy
  and both its networks with the executor`, `takes the whole scope when the executor is removed for
  good`, `removes the control directory with the data disk`: `Runtime.remove` in both runtimes, and
  the end-to-end tests' checks of docker, ps and find.
- `treats an already-removed container as a successful (not-found) stop`, `keeps the original
  identity after a lost purge reply and resumes across new service layers`, `polls an accepted
  unbound deletion across restarts without another DELETE`: `acting` is finished after a restart,
  and a request answered again gives the same answer.
- `refuses to purge a replacement with the same key after an interrupted removal`: incarnations; a
  removal names the one it removes, and a late `Run` of a removed one is refused.
- `a removal waits for the workspace: asked mid-drain the row stays until the workspace is saved and
  stopped`: no removal while a turn of the session is open on that node.
- `says loudly when a retained executor is gone, and ends the retention`, `reports a VM Boat no longer
  has as lost`: `gone`, on the node's word, and only for the request it was sent or a workspace never
  made.
- `a discard asked while the save is still moving says nothing was discarded once that save ends`:
  a discard confirmed on a code the evidence moved past is refused (`changed`).
- `the owner's discard of a kept executor is asked of the platform, never read from its status`,
  `honors the owner's discard: no guest answers, the VM is deleted`: a discarded workspace goes
  whatever its guest says, after its node's fence.
- `a drain that stops moving keeps the workspace and reads not saved · N pending · workspace kept;
  only the owner's discard ends it`, `says why a final flush did not complete, in plain words`:
  the `kept` label's words.
- `records a failed stop on the drain, and the retry that succeeds replaces it`: a stop asked again
  is a retry; its ask is new, and the status after it closes it.

No longer apply:

- `removalFenceMs`, the 19.5-minute microVM bound, `gives it up once the runtime's bound on the
  request has passed`, `assumption-send-outlives-bound` (SLNT-1010): no timer gives a removal up;
  only the node's answer does.
- The drain claim and its lease (`capture-drain-ledger` claims, `takes over a dead worker's lease`),
  the recovery claim, `RecoveryExclusive` as a claim, `recoverRetainedExecutors` and exit codes 75
  and 76: no recovery boots and no second remover; a workspace's node keeps it, on its disk.
- Rolling-deploy triggers for old writers (`workspace_capture_drains_invariants`): one codebase, one
  version.
- `attestationCoversExecutor`, completion attestations naming an executor and an epoch, seals
  ordered by clocks, `withUnsavedAnswer`'s antichain: the guest's count and the highest ask taken.
- Kubernetes, Cloudflare, Boat and k8s pods' deletion custody (`DELETE` operations, polling them):
  Mend in Blood runs Docker and microVMs on its own nodes.
- Standby discard (`drainHotWorkspace`, SLNT-803, 823, 1053): no standbys yet (Phase 4).
- Deadline planning (`planPreservationStart`, `MEND_EXECUTOR_MAX_SECONDS`): no platform cap here.
- Subnet accounting of Docker networks shared through pools: each workspace's network is its own
  proxy's (`pkg/egress/node`), removed with it.

## The model

`pkg/removal` gains `Row.fence`, and its model the server's fence request, the node's fence and its
answer as steps of their own, with a ghost check `asked past a fence`: the guest took an ask a fence
had closed on the row. Two planted bugs, each caught alone: `fence_undiscarded` (a fence closes the
asks of a workspace nobody discarded) by `unsaved work removed`, and `fence_without_node` (the asks
close on the server's request before the node fenced) by `asked past a fence`.

## A phantom row

A row is made with the first ask of a workspace, before the node has made it. Its turn may never
reach the node (stopped first, or the session moved): then the no-op for its ask finds nothing of
that incarnation on the node, which answers `gone` and never makes it, and the row reads `gone`.
Without that, it would keep an ask open for good and its node could never be given the session.

## What the tests show

`apps/mend-server/src/removal_e2e_tests.blood`, tag `removal`: the real server with a store, a real
node and the scripted Codex, in Docker and in microVMs (`MEND_NODE_TEST_RUNTIME=vm`). What is left on
the machine is asked of docker, ps and find: the workspace's containers by its labels, the volumes
its container mounted, every process naming its workspace or socket under the node's state (its
proxy, its runner and monitor), and every file under the node's state and socket directories named
for it. Each of these was seen to fail first, with a node that skips the runtime's removal: the
container, the proxy, the runtime's state directory and the socket directory were each named.

- **A stopped session's workspace goes** (Docker and microVM): work written a moment before the
  stop, saved only by it; `saved` with when it goes, then `stopped`, nothing left; the next prompt
  restores a new workspace whose files git, find and sha256sum find the same, and Codex resumes
  its thread and starts none.
- **The remover, the node and the server killed and frozen**: the node frozen (`SIGSTOP`, 20 s,
  its channel silent) holding an issued removal before it acts, then killed there; killed again
  with `acting` kept, and the server killed with it; both back, the removal finishes, once (one
  `removed` on the node, one `workspace.removed` on the server), and nothing of that incarnation is
  left (its container, volumes and processes, told apart from the next one's by id). A prompt sent
  while it was held waited, and then ran in a new workspace restored from the final save, with its
  conversation.
- **A prompt soon after a stop** goes on in the same workspace, which then stays past the grace.
- **A prompt right after a stop**, at once, with the save slow to ship, during a running turn ten
  times at different moments, and while the final save is held open
  (`MEND_NODE_TEST_SAVE_HOLD_FILE`): each completes in the same workspace, its agent got it, and the
  workspace is not frozen once the agent has gone idle.
- **Never removed**: a store out of reach (every put refused: the stop reads `not saved`, the
  workspace `kept`, long past the grace); a guest that does not answer (its container paused: the
  node keeps it, saying `no answer from the workspace`, and removes it once it answers again); a
  server that keeps no saves; a stale writer (step 4's cut-off test, extended: it reads `kept`,
  `another workspace took over`).
- **Discard**: another person reads no such session and discards nothing; the owner's `mend discard`
  without a terminal discards nothing, says what is lost and the code; a wrong code discards nothing;
  `--confirm` with the code discards, and the workspace goes and reads `discarded`, with who. In the
  cut-off test the stale workspace on node A is discarded so while the session runs on node B, and
  nothing of it is left on node A.

Below them: `pkg/store/src/removal_tests.blood` (`db`): asks opened before they are sent and given
again, a status that closes only what it covers, an old one changing nothing, a status of another
node refused, the server's check of the guest's word, the grace, a removal never issued twice, a
wrong token or another node's word changing nothing, the lease let go and the node's log forgotten
with the removal, the next incarnation; an authorization voided by evidence that moved, a refusal
released and backed off, a workspace that lost its worktree going without the grace; discard's
owner, code, busy and changed answers, audit, fence and removal; a forgotten node; and the lock race.
`pkg/removal`'s model and planted bugs; the node's ledger transition (`ledger.blood`).

## Measured

On this 32-core machine, the real server, one real node with 128 slots and Docker workspaces
(`removal_e2e_tests.blood`, tag `measure`, `MEND_REMOVAL_COUNT=100`): a hundred sessions, each with
a turn, all stopped at once with a grace of 5 s, while another session's turns go on, one after
another, each timed from its prompt to its settled turn.

| | Turns | Median | p95 | Max |
| :--- | ---: | ---: | ---: | ---: |
| The running session alone | 5 | 164 ms | 985 ms | 985 ms |
| While the hundred final saves are made and ship (55.5 s from the stops) | 103 | 175 ms | 1,238 ms | 2,990 ms |
| While the hundred workspaces are removed (10.5 s, 5 s of it the grace) | 38 | 150 ms | 638 ms | 665 ms |

The removals hold up no turn: the server's remover and the node's are threads of their own, and the
engine and the channel do none of their work. The hundred are removed one after another by the
node's remover in about 5.5 s, each a guest's `Close`, the channel's forget, `docker rm` with its
volumes, its proxy and its records. The slower turns come before, while a hundred workspaces freeze,
snap and ship their final saves on the same machine, which is step 3's, not removal's. A first run,
which timed both phases together, read 164 turns from 122 to 3,955 ms, median 152 ms; split, the
long ones are all in the saves.

## What is not covered yet

- A move to another node at the same moment as a removal on the old one, and a session moved away and
  back, are tested on Postgres (a saved workspace that lost its worktree goes at once, and its node is
  not given the session until it has; `not_there`), and end to end only as the cut-off test's stale
  workspace discarded while the session runs on node B.
- The remover killed between authorizing and issuing is the model's and the database tests' (an
  authorization whose evidence moved is never issued; a lapsed hold is taken again), not an
  end-to-end kill.
- Statuses late, repeated and out of order are the model's and the database tests'; end to end they
  travel over HTTP from the ship manager, which posts again until one is heard, so a reconnect of
  the channel does not touch them.
- A final save the guest refused is tried again only when the person asks (`mend stop --save`);
  the design's automatic retries from 10 s to 5 min are shipping's (1 s to a minute, step 3), and a
  refused final save is not asked again on its own.
- A guest whose evidence file cannot be read takes no ask and says nothing saved: not tested.
- Workspaces made before this step have no incarnation on their node; the first `Run` names one and
  the node adopts it. Not tested.
- The node's ledger file of a removed workspace stays (a few hundred bytes: its name, the highest
  incarnation removed, and an answer until the server heard it).
- The web console's discard, and a discard button that cannot be hit by accident there.
