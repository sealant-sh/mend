# removal

When a workspace may be removed, as pure functions over one ledger row (`src/ledger.blood`,
`caps: []`), plus what the node keeps of each removal request. The server runs each function in one
transaction under the row's lock. `docs/blood-capture.md` is the design. `src/ledger_tests.blood`
explores the functions with `verify`, the way sealant's
`docs/formal/capture-removal/CaptureRemovalLedger.tla` explores today's ledger.

The promise: a workspace is removed only on its final save, confirmed, current, with nothing asked
of it since, or on its owner's discard.

## What changed from today's ledger

- The node is the only remover, and it answers for every request: it removed the workspace, refused
  the request, or never had it and refuses it from now on (`NodeRemoval.settle`). No removal is given
  up on a timer, so `removalFenceMs` and the SLNT-1010 assumption are gone.
- Observations become asks: a resume, a recovery boot, a flush. A status closes only the asks the
  guest had taken when it wrote it (`Status.covers`). An ask whose asker died is closed on the node's
  word that it never delivered it. That replaces fence TTLs and the evidence-ordering antichain.
- A recovery boot is an ask, not a second remover, so there is no recovery claim.
- The label is computed from the row (`label`), never stored by a writer.
- The decision is one function (`decide`), and the model checks it too: removal needs `saved` with no
  ask open, or a discard, or the node's word that nothing is there.

## What the model explores

Two removers race on the row: two job runners for the same workspace. Each looks at the node, reads,
decides, authorizes, issues, sends and waits. Either may die after authorizing, after issuing or with
its request out, and its hold may lapse at any moment. A remover that finds a lapsed issued removal
settles it with the node. Two asks open, are sent, delivered or abandoned. The guest works when an ask
reaches it, saves and reports. The owner may discard, the store may record a final save of its own,
and the workspace may vanish by itself. The node acts on requests or refuses them.

| Row | Removers | Asks | Tokens | Statuses | Discards, store records, vanishings | Distinct states | Time |
| :--- | ---: | ---: | ---: | ---: | :--- | ---: | ---: |
| code | 2 | 2 | 3 | 3 | one each | 9,872,465 | 45 s |

Versions compare only for equality and each new one is above all before it, so the model renumbers
them by their order after each step, and clears fields nothing will read again (`canonical`). This is
a quotient by a bisimulation: it hides no behaviour. Without it the row before vanishing was added
had 80 million states; with it, 4 million.

## Invariants

| CaptureRemovalLedger.tla | Here (`check`) |
| :--- | :--- |
| `SentOnCurrentEvidence` | `sent on stale evidence` |
| `NothingAskedBeforeRemoval` | `asked before removal` |
| `RemovalStaysIssued` | `removed while not issued` |
| `DeletedMeansGone` | `removed but present` |
| `DeletedIsFinal` | `removal undone` |
| `NothingAskedOfDeleted` | `asked of a removed workspace` |
| `RecoveryExclusive` | `authorized while asked`: a recovery is an ask, and nothing is authorized while one is open |
| `LabelNeverWeakened` | `label weakened` |
| `TerminalLabelMeansRemoved` | `removed label on a present workspace` |
| `TypeOK` | Blood's types |
| new | `unsaved work removed`: the node never removes a workspace with work no save confirmed, unless its owner discarded it and nothing was asked of it after |

## Planted bugs

Each test turns one guard off and must be caught by the check named, alone. "Found at" is the
smallest bound at which it is caught.

| TLA+ case | Here | Caught by | Found at (tokens, statuses) |
| :--- | :--- | :--- | :--- |
| `broken-issue-skips-evidence` | `issue_skips_evidence` | `sent on stale evidence` | 1, 1 |
| `broken-reissue-on-stale-decision` | `authorize_on_stale_read`: there is no reissue, so the stale decision is the one authorized | `sent on stale evidence` | 1, 0 |
| `broken-observe-while-issued` | `ask_while_issued` | `asked before removal` | 1, 1 |
| `broken-release-over-unknown` | `reissue_over_unknown`: a takeover sends a second request while the first is unknown | `removed while not issued` | 2, 0 |
| `broken-release-before-bound` | `release_without_node`: released without the node's answer | `removed while not issued` | 1, 0 |
| `assumption-send-outlives-bound` | `node_acts_after_refusing`: the new assumption, that the node keeps its word | `removed while not issued` | 1, 0 |
| `broken-complete-on-unknown` | `complete_on_unknown` | `removed but present` | 1, 0 |
| `broken-authorize-over-deleted` | `authorize_over_removed` | `removal undone` | 1, 0 |
| `broken-observe-deleted` | `ask_removed` | `asked of a removed workspace` | 1, 0 |
| `broken-authorize-over-recovery` | `authorize_over_ask` | `authorized while asked` | 1, 0 |
| `broken-label-unranked` | `gone_overwrites`: a pass that finds the workspace gone rewrites why it was removed | `label weakened` | 1, 0 |
| `broken-save-unranked` | `label_prefers_status`: the label read from the last status over a removal | `label weakened` | 1, 0 |
| `broken-missing-without-gone-runtime` | `gone_without_node_word` | `removed label on a present workspace` | 1, 0 |
| `finding-label-weakened` | `keep_writes_label`: a keep decision stores `kept` | `label weakened` | 1, 0 |
| new | `remove_unsaved` | `unsaved work removed` | 1, 0 |
| new | `record_closes_uncovered`: a status closes asks it came before | `unsaved work removed` | 1, 1 |
| new | `ask_after_discard` | `unsaved work removed` | 1, 1 |

`finding-label-weakened` is a finding today (SLNT-1012) and fixed here by construction: no writer
stores a label. The passing TLA+ cases (`ledger`, `ledger-recovery`, `label-fixes` and their deep
variants) are all the one `code` row, which has the label, the recovery ask and the discard together.

## Why the bounds are enough

- **Removers and asks**: two of each, as TLA+'s `ledger` case. A second remover is the one that
  settles what the first issued. A third, there as here, multiplies the space past what CI can run.
- **Tokens**: the deepest planted bug needs two. The row runs three, and a test shows that bug is
  missed at one token and found at two.
- **Statuses**: the deepest planted bugs need one. The row runs three, and a test shows
  `record_closes_uncovered` missed with none and found with one.
- **Crashes**: a remover may die after authorizing, after issuing or with its request out, and a
  death ends it, so each of the two dies at most once, at any of those steps. Asks may be abandoned at
  any time. Every crash the row can have is explored.
- **Discard, store record, vanishing**: one each. Each is final or idempotent: a second discard does
  nothing, and a second store record is the same kind of step as the guest's statuses.

## What the model does not cover

- Power loss, and Postgres losing a committed transaction.
- The status's truth: the capture model checks that `saved` is reported only with every capture
  registered and the agent stopped. This model takes that as given.
- How long things take: hold renewals, backoffs and when a remover gives up waiting are
  nondeterministic here.
- A node that never comes back. Its removal stays issued, which is safe. What the owner then does is
  product, not this ledger.
- Export of a stale writer's queue as a branch.
