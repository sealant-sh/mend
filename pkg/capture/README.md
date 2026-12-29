# capture

The capture queue on a workspace's disk and the server's chain it feeds, as pure functions
(`src/queue.blood`, `caps: []`). The guest and the server call them and do the disk and the network
themselves. `docs/blood-capture.md` is the design. `src/queue_tests.blood` explores the functions with
`verify`, the way sealantd's `docs/formal/capture-queue/CaptureQueue.tla` explores today's queue.

## What the model explores

Every order of these steps, from an empty worktree:

- the person edits (a file changes), the engine snaps (folding or appending, as a mark or not), and
  rebuilds a capture the server refused for missing objects;
- the shipper claims, uploads, registers and acks;
- the guest crashes at any step and restarts on the same disk, any number of times;
- the agent is stopped and the final save is reported;
- in the second row, another workspace takes the worktree at any step and restores its head. The
  first may keep running, snapping and crashing.

A snap is a token, and a capture carries the tokens of every snap folded into it.

| Row | Snaps | Crashes | Refusals | Takeover | Distinct states | Time |
| :--- | ---: | :--- | ---: | :--- | ---: | ---: |
| one workspace | 6 | any number | 2 | no | 347,140 | 1.2 s |
| two workspaces | 3 (between them) | any number | 1 | once | 451,800 | 2.9 s |

Crashes are not counted. A crash only drops what is in memory, so the space is finite without a
limit and every number of crashes is explored. The full `blood test pkg/capture` takes about 5 s.

## Invariants

| CaptureQueue.tla | Here (`check`) | Note |
| :--- | :--- | :--- |
| `NoLoss` | `work lost` | Every staged token is on the chain or in a workspace's queue, either workspace. |
| `NoDoubleShip` | `shipped twice` | |
| `QueueContinuesChain` | `queue leaves the chain` | For the lease's holder. A stale writer's queue does not continue the chain, by design. |
| `AckedAreRegistered` | `acked before registered` | |
| `ClaimedNeverSuperseded` | `claimed capture superseded` | |
| `ForeignOnlyInFlight` | none | There are no foreign entries. A standby stages nothing before its claim, and entries carry no identity: the epoch is on the register. |
| `NoConflict` | `wrong parent` | The holder is never told wrong-parent. A stale writer is told `LeaseLost`. |
| `TypeOK` | Blood's types | |
| new | `stale epoch registered` | A workspace that lost the worktree never registers. |
| new | `sealed with work unsaved` | The final save is reported only with every staged token on the chain, and nothing changes after it. |

## Planted bugs

Each test turns one mechanism off and must be caught by the check named, alone, as a TLA+ row names
its invariant. "Found at" is the smallest bounds at which it is caught.

| CaptureQueue.tla mutant | Here | Caught by | Found at (snaps, crashes, refusals) |
| :--- | :--- | :--- | :--- |
| `resume-keeps-registered` | `resume_keeps_registered` | `queue leaves the chain` | 2, 1, 0 |
| `no-journal` | `repair_in_two_writes` | `queue leaves the chain` | 2, 1, 1 |
| `no-cas` (with `resume-keeps-registered`) | `no_cas` | `shipped twice` | 1, 1, 0 |
| `ack-before-register` | `ack_before_register` | `acked before registered` | 1, 0, 0 |
| `coalesce-in-flight` | `fold_in_flight` | `claimed capture superseded` | 2, 0, 0 |
| `keep-foreign`, `coalesce-foreign` | none | | No foreign entries exist to keep or fold. |
| `by-n` | none | | Its loss needed a foreign entry written over at the claimed `n`. Acks go by id (`Queue.ack`) anyway. |
| new | `register_ignores_epoch` | `stale epoch registered` | 1, 0, 0 (takeover) |
| new | `restore_before_take` | `queue leaves the chain` | 2, 0, 0 (takeover) |
| new | `drop_on_lease_lost` | `work lost` | 1, 0, 0 (takeover) |
| new | `seal_without_snap` | `sealed with work unsaved` | 1, 0, 0 |
| new | `seal_without_freeze` | `sealed with work unsaved` | 1, 0, 0 |
| new | `resume_from_oldest` | `queue leaves the chain` | 3, 1, 0 (takeover) |

`resume-keeps-registered`'s `NoLoss` trace in TLA+ needs four snaps and two crashes. It cannot
happen here: it relied on one queue file per `n`, which a snap wrote over, and this queue is one
file that snaps append to. Its chain and conflict traces remain, at smaller bounds.

## Why the bounds are enough

- **Crashes**: unbounded, so nothing to argue.
- **Snaps**: the deepest planted bug, `resume_from_oldest`, needs three. The takeover row runs three
  and a test shows it is missed at two. The one-workspace row runs six, twice that.
- **Refusals**: the deepest planted bug needs one. A rebuild leaves the queue as one fold of the
  refused capture and those after it, a shape a snap can also make. A second refusal starts from a
  state the first reaches with other snaps. The one-workspace row runs two.
- **Takeover**: one. `Chain.take` is one transaction, and the old workspace is fenced at its next
  register or restart. A second takeover is the same step from the new holder.

## What the model does not cover

- Power loss. A rename survives a process crash. The queue file must be fsynced before its rename,
  and the code must do that.
- What is inside a capture (the format), uploads and their idempotence (one step here), the sweep of
  objects no queued capture names, and byte quotas.
- The bulk chain. It is a second instance of the same queue with its own `n`, sharing the lease, so the
  model covers each chain alone. The final save naming both heads is the server's to check.
- More than two workspaces, and the stale writer's export as a branch.
