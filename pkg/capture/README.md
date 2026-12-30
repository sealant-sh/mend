# capture

The capture queue on a workspace's disk and the server's chain it feeds, as pure functions
(`src/queue.blood`, `caps: []`). The guest and the server call them and do the disk and the network
themselves. `docs/blood-capture.md` is the design. `src/queue_tests.blood` explores the functions with
`verify`, the way sealantd's `docs/formal/capture-queue/CaptureQueue.tla` explores today's queue.

The rule everything rests on: only the oldest entry is ever sent, and nothing is folded into it. A
register of it that is still on its way can only ever land as what it is, so a restart needs nothing
from the server, and the queue file's `last` says where the next snap goes.

## What the model explores

Every order of these steps, from an empty worktree:

- the person edits, the engine snaps (folding or appending, as a mark or not) and rebuilds a capture
  the server refused;
- the shipper claims and uploads the oldest entry, and sends its register;
- the server takes any register on the wire at any later step, even after its sender crashed,
  restarted or lost the worktree; it may find objects missing, and then refuses that capture for good;
- each answer reaches its sender, or is lost, and so may a register; a shipper that hears nothing
  sends again, so two copies of one register can be on the wire;
- the guest crashes at any step and restarts on the same disk, any number of times;
- the agent is stopped and the final save is reported;
- in the second row, another workspace takes the worktree at any step and restores its head. The first
  may keep running, snapping, sending and crashing.

A snap is a token, and a capture carries the tokens of every snap folded into it.

| Row | Snaps | Crashes | Refusals | On the wire | Takeover | Distinct states | Time |
| :--- | ---: | :--- | ---: | ---: | :--- | ---: | ---: |
| one workspace | 5 | any number | 2 | 2 | no | 1,973,696 | 12 to 17 s |
| two workspaces | 3 (between them) | any number | 0 | 2 | once | 1,772,840 | 13 to 28 s |

Times are on a 32-thread desktop, alone and with the rest of the suite. Crashes are not counted: a crash
only drops what is in memory, so the space is finite without a limit. An answer for an entry its
workspace no longer queues can never be read, and is dropped from the state (`prune`).

## Every message, and how the model treats it

| Step | Can it be late, lost or repeated? | Here |
| :--- | :--- | :--- |
| A register | Yes, all three | On the wire until the server takes it, at any step, or it is lost. Sent again by a shipper that gave up waiting. |
| The server's answer | Yes | Reaches only a process waiting for that entry, or is lost. |
| An upload | Yes | One step with the claim: puts are by content key and write-once, so late or repeated puts change nothing. Missing objects are the server's `missing` answer. |
| The head at a restart | | Not read: the queue file has what the next snap needs. |
| Taking the worktree | Its answer may be lost | One transaction on the server. The new workspace does nothing before it has the answer, and a second take only raises the epoch again. |
| The final save's report | Yes | A status: `pkg/removal` takes statuses in any order. This model checks it is true when written. |
| The lease's expiry | Two clocks | A takeover may come at any step while the old workspace believes it holds the lease. |

## Invariants

| CaptureQueue.tla | Here (`check`) | Note |
| :--- | :--- | :--- |
| `NoLoss` | `work lost` | Every staged token is on the chain or in a workspace's queue, either workspace. |
| `NoDoubleShip` | `shipped twice` | |
| `QueueContinuesChain` | `queue leaves the chain` | For the lease's holder. A stale writer's queue does not continue the chain, by design. |
| `AckedAreRegistered` | `acked before registered` | |
| `ClaimedNeverSuperseded` | `claimed capture superseded` | |
| `ForeignOnlyInFlight` | none | There are no foreign entries. A standby stages nothing before its claim, and entries carry no identity: the epoch is on the register. |
| `NoConflict` | `wrong parent` | A shipper is never told wrong-parent for an entry still queued. A late copy of a register gets it once the chain has moved on, for an entry no longer queued, and that answer is dropped. |
| `TypeOK` | Blood's types | |
| new | `stale epoch registered` | A workspace that lost the worktree never registers. |
| new | `sealed with work unsaved` | The final save is reported only with every staged token on the chain, and nothing changes after it. |

## Planted bugs

Each test turns one mechanism off and must be caught by the check named, alone, as a TLA+ row names
its invariant. "Found at" is the smallest bounds at which it is caught.

| CaptureQueue.tla mutant | Here | Caught by | Found at (snaps, refusals, on the wire) |
| :--- | :--- | :--- | :--- |
| `resume-keeps-registered` | `fold_oldest_after_restart`: a snap folds into the oldest unless this process is shipping it | `wrong parent` | 2, 0, 1 |
| `no-journal` | `repair_in_two_writes` | `queue leaves the chain` | 2, 1, 1 |
| `no-cas` | `no_cas` (no longer needs another bug: a lost answer and a resend are enough) | `shipped twice` | 1, 0, 1 |
| `ack-before-register` | `ack_before_register` | `acked before registered` | 1, 0, 1 |
| `coalesce-in-flight` | `fold_in_flight` | `claimed capture superseded` | 2, 0, 1 |
| `keep-foreign`, `coalesce-foreign` | none | | No foreign entries exist to keep or fold. |
| `by-n` | none | | Its loss needed a foreign entry written over at the claimed `n`. Acks go by id (`Queue.ack`) anyway. |
| new | `forget_refusal`: a late copy of a refused register lands | `wrong parent` | 1, 1, 2 |
| new | `register_ignores_epoch` | `stale epoch registered` | 1, 0, 1 (takeover) |
| new | `restore_before_take` | `queue leaves the chain` | 2, 0, 1 (takeover) |
| new | `drop_on_lease_lost` | `work lost` | 1, 0, 1 (takeover) |
| new | `seal_without_snap` | `sealed with work unsaved` | 1, 0, 1 |
| new | `seal_without_freeze` | `sealed with work unsaved` | 1, 0, 1 |
| new | `next_from_oldest`: an appended snap continues the oldest entry | `queue leaves the chain` | 3, 0, 1 |

## Why the bounds are enough

- **Crashes**: unbounded.
- **Snaps**: the deepest planted bug, `next_from_oldest`, needs three, and a test shows it is missed
  at two. The one-workspace row runs five. The takeover row runs three, and its own deepest planted
  bugs need two.
- **Refusals**: the deepest planted bug needs one. A rebuild leaves the queue as one fold of the
  refused capture and those after it, a shape a snap can also make. The one-workspace row runs two.
- **On the wire**: `forget_refusal` needs a register and a late copy of it at once, and a test shows it
  is missed with one. Both rows allow two. A third copy of one register is what a second copy already
  is: the server answers it the same way and only a waiting process reads the answer.
- **Takeover**: one. `Chain.take` is one transaction, and the old workspace is fenced at its next
  answer. A second takeover is the same step from the new holder.

## What no row covers together

- A refusal and a takeover: the takeover row has no refusal, because a repair is one workspace's own
  queue and one refusal there takes the row past 10 million states.
- Five snaps with a takeover.

## How the code holds the model's steps

- **A snap is one step.** In the guest it is a worker's read and a commit by the daemon, the queue's
  only writer: the worker plans the capture's place from the queue as it read it, and the daemon
  takes it only if `Queue.snap` on the queue as it is then gives the same `n` and parent, in one
  write of the queue file. A plan the queue moved under (the oldest was taken while a fold into the
  newest was planned) is dropped and the chain saved again, so what lands is what one `snap` at the
  commit would make. A worker killed before the commit leaves an object nothing names, which the
  sweep removes; nothing in the queue changed. `apps/mend-guest/src/queue_tests.blood` plants the
  missing check and sees a fold land on what ships.
- **A rebuild is one step** the same way, with `Queue.rebuild`. Its manifest counts its rebuilds, so
  an unchanged tree rebuilt is another id, never the refused one.
- **Claiming and uploading are one step** because puts are by content key and write-once; sealed
  objects keep that: any put of a key holds the bytes of that key, sealed, and the first put stays.
- **A register is one step** on the server: the worktree's row locked, `Chain.register` deciding,
  and the head written with a compare-and-set on the epoch and heads it read
  (`pkg/store/src/captures.blood`). Taking the lease is one statement that raises the epoch and
  returns the heads.

## What the model does not cover

- Power loss. A rename survives a process crash. The queue file must be fsynced before its rename,
  and the code must do that.
- What is inside a capture (the format), the sweep of objects no queued capture names, byte quotas.
- The bulk chain. It is a second instance of the same queue with its own `n`, sharing the lease, so
  the model covers each chain alone. The final save naming both heads is the server's to check.
- More than two workspaces, and the stale writer's export as a branch.
