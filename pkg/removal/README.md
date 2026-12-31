# removal

When a workspace may be removed, as pure functions over one ledger row (`src/ledger.blood`,
`caps: []`), plus what the node keeps of each removal request. The server runs each function in one
transaction under the row's lock. `docs/blood-capture.md` is the design. `src/ledger_tests.blood`
explores the functions with `verify`, the way sealant's
`docs/formal/capture-removal/CaptureRemovalLedger.tla` explores today's ledger.

The promise: a workspace is removed only on its final save, confirmed, current, with nothing asked
of it since, or on its owner's discard. `pkg/store/src/removal.blood` holds the row to Postgres,
and `docs/blood-capture-step5.md` says how the server, the node and the guest use it.

## What changed from today's ledger

- The node is the only remover, and it answers for every request: it removed the workspace, refused
  the request, or never had it and refuses it from now on (`NodeRemoval.settle`). No removal is given
  up on a timer, so `removalFenceMs` and the SLNT-1010 assumption are gone, and the question may reach
  the node before the request it asks about.
- Observations become asks: a resume, a recovery boot, a flush. Asks are numbered up without a limit,
  and at most four are open at once (`OPEN_ASKS`). The node delivers them in rising order and refuses
  one at or below the highest it delivered. A status names the highest ask its guest had taken
  (`Status.taken`) and closes the asks up to it. For an ask whose asker died, the server sends a no-op
  with the same number. That replaces fence lifetimes.
- Statuses carry the guest's own count (`Status.seq`). One at or below the newest recorded is old and
  changes nothing, so a status may arrive late, twice or out of order. The store's record of a final
  save is the status that save carried. That replaces evidence ordering by boot origin.
- A recovery boot is an ask, not a second remover, so there is no recovery claim.
- The label is computed from the row (`label`), never stored by a writer.
- The decision is one function (`decide`), and the model checks it too: removal needs `saved` with no
  ask open, or a discard, or the node's word that nothing is there.

## What the model explores

Removers (job runners for the same workspace) look at the node, read, decide, authorize, issue, send
and wait. Each may die after authorizing, after issuing, with its request out, or waiting for the
node's answer to a settle; its hold may lapse at any moment. A remover that finds a lapsed issued
removal asks the node about it, and the answer comes back as a step of its own. Asks open, are sent,
skipped, and delivered, late or not. The guest works when an ask reaches it, saves and reports, and
the server records any status it wrote at any time, again. The owner may discard, and the workspace
may vanish by itself. The node acts on requests or refuses them, at any later step.

| Row | Removers | Asks | Tokens | Statuses | Discards, vanishings | Distinct states | Time |
| :--- | ---: | ---: | ---: | ---: | :--- | ---: | ---: |
| two removers | 2 | 1 | 3 | 3 | one each | 6,751,076 | 20 to 30 s |
| two asks | 1 | 2 | 2 | 3 | one each | 7,340,992 | 20 to 30 s |

Both rows also have the fence of a discarded workspace's asks (step 5): the server's request, the
node's fence and its answer, each a step of its own, so the answer may come late or never.

Times are on a 32-thread desktop, alone and with the rest of the suite. Versions compare only for
equality and each new one is above all before it, so the model renumbers them by their order after
each step, and clears fields nothing will read again (`canonical`). This is a quotient by a
bisimulation: it hides no behaviour.

## Every message, and how the model treats it

| Step | Can it be late, lost or repeated? | Here |
| :--- | :--- | :--- |
| A removal request | Yes | Pending until the node acts or refuses, at any later step, after its remover died. A repeat acts once: the node's record is per token. |
| The node's answer to a remover | Yes | The remover may stop waiting (`Unknown`) whatever the node did. |
| The settle question and its answer | Yes, and before the request | The node refuses a token it never had, for good. The answer is a step of its own, and the remover may die before it. |
| An ask | Yes, and out of order | Sent or not, delivered at any later step, refused at or below the node's highest. The server's no-op is a second copy. |
| A status | Yes, and out of order | Any status the guest wrote may be recorded at any time, any number of times. |
| The remover's hold | Two clocks | It lapses at any step, and the remover goes on believing it holds it. Every write checks the row. |
| The node's look at the runtime | Late | "Gone" is final, so a late one is still true. "Present" may be stale, and the remover decides again on what it reads. |

What is still assumed of the channel: messages are not forged (they come from the workspace, node or
server they name), the node keeps its records of tokens and of its highest ask on disk, and the guest
keeps its status count on disk. Nothing is assumed of order, loss or repetition.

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
| new | `asked past a fence`: the guest never takes an ask a fence closed on the row |

## Planted bugs

Each test turns one guard off and must be caught by the check named, alone. "Found at" is the
smallest bound at which it is caught, in the row named.

| TLA+ case | Here | Row | Caught by | Found at (tokens, statuses) |
| :--- | :--- | :--- | :--- | :--- |
| `broken-issue-skips-evidence` | `issue_skips_evidence`, with `open_keeps_authorization`: alone it lets nothing through, since anything that moves the evidence voids an authorization not yet sent (`Row.bump`) | removers | `sent on stale evidence` | 1, 1 |
| `broken-reissue-on-stale-decision` | `authorize_on_stale_read`: there is no reissue, so the stale decision is the one authorized | removers | `sent on stale evidence` | 1, 1 |
| `broken-observe-while-issued` | `ask_while_issued` | removers | `asked before removal` | 1, 1 |
| `broken-release-over-unknown` | `reissue_over_unknown`: a takeover sends a second request while the first is unknown | removers | `removed while not issued` | 2, 0 |
| `broken-release-before-bound` | `release_without_node` | removers | `removed while not issued` | 1, 0 |
| `assumption-send-outlives-bound` | `node_acts_after_refusing`: the node must keep its word | removers | `removed while not issued` | 1, 0 |
| `broken-complete-on-unknown` | `complete_on_unknown` | removers | `removed but present` | 1, 0 |
| `broken-authorize-over-deleted` | `authorize_over_removed` | removers | `removal undone` | 1, 0 |
| `broken-observe-deleted` | `ask_removed` | removers | `asked of a removed workspace` | 1, 0 |
| `broken-authorize-over-recovery` | `authorize_over_ask` | removers | `authorized while asked` | 1, 0 |
| `broken-label-unranked` | `gone_overwrites`: a pass that finds the workspace gone rewrites why it was removed | removers | `label weakened` | 1, 0 |
| `broken-save-unranked` | `label_prefers_status` | removers | `label weakened` | 1, 1 |
| `broken-missing-without-gone-runtime` | `gone_without_node_word` | removers | `removed label on a present workspace` | 1, 0 |
| `finding-label-weakened` | `keep_writes_label`: a keep decision stores `kept` | removers | `label weakened` | 1, 0 |
| new | `remove_unsaved` | removers | `unsaved work removed` | 1, 0 |
| new | `record_closes_uncovered`: a status closes asks above the one it took | asks | `unsaved work removed` | 1, 1 |
| new | `ask_after_discard` | asks | `unsaved work removed` | 1, 1 |
| new | `takes_old_status`: a status older than the newest recorded is taken | asks | `unsaved work removed` | 1, 2 |
| new | `node_delivers_late`: an ask at or below the node's highest reaches the guest | asks | `unsaved work removed` | 1, 1 |
| new | `fence_undiscarded`: a fence closes the asks of a workspace nobody discarded | asks | `unsaved work removed` | 1, 1 |
| new | `fence_without_node`: the asks close on the server's fence request, before the node fenced | asks | `asked past a fence` | 1, 0 |

`finding-label-weakened` is a finding today (SLNT-1012), fixed here by construction: no writer stores
a label. The passing TLA+ cases (`ledger`, `ledger-recovery`, `label-fixes` and their deep variants)
are the two rows.

## Why the bounds are enough

- **Tokens**: the deepest planted bug needs two. The removers row runs three, and a test shows that
  bug missed at one token and found at two.
- **Statuses**: the deepest planted bug, `takes_old_status`, needs two. Both rows run three, and a
  test shows it missed with one and found with two.
- **Removers and asks**: two of each, as TLA+'s `ledger` case, in separate rows. A second remover is
  the one that settles what the first issued.
- **Crashes**: a death ends a remover, so each dies at most once, at any step it can die at. Asks may
  be skipped at any time. Every crash the rows can have is explored.
- **Discard, vanishing**: one each. Both are final.

## What no row covers together

Two removers racing while two asks are open. The asks' dangers (statuses and asks out of order) and
the removers' (requests, settling, labels) meet only through the row's version and open asks, which
each row explores in full with the other side at one.

## What the model does not cover

- Power loss, and Postgres losing a committed transaction.
- The status's truth: the capture model checks that `saved` is reported only with every capture
  registered and the agent stopped. This model takes that as given.
- Liveness: a workspace whose guest never answers again keeps an ask open and is kept, which is safe.
  How the owner gets it removed then is product.
- A node that never comes back. Its removal stays issued, which is safe, until the server's owner
  forgets the node (`mend-server forget-node`), which removes its workspaces as gone on the owner's
  word instead of the node's: outside the model, said plainly before it is done.
- Export of a stale writer's queue as a branch.
