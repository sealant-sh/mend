# Step 6 of Phase 3, second half: what is kept, and for how long

Status: built, 30 December 2026. Ticket SLNT-1792. `docs/blood-capture.md` is the design; this file
is what this half of step 6 built against it, the choices it made where the design left one open,
where the design turned out wrong, and the scenarios of today's code it ports or leaves, written
before the code that covers them. The first half of step 6 (checkpoints, landing, diffs) is another
thread's; the two meet on one function and one table (below).

Before this step, saves piled up in the store for good, a session nobody stopped kept its
workspace for good, and a lost pack left a session with no way on. Now:

- **Retention** (`capture.retain`, `pkg/capture/src/retain.blood`): every `auto` capture for 24
  hours, then the newest of each UTC hour for 7 days; every `final`, each chain's head, and every
  capture something else reads, for the session's life. A `mark` is kept while its checkpoint
  needs it, and then ages as an `auto` does (changed when checkpoints joined, below).
- **Deleting what nothing needs**, behind a guard that registers and deletions meet on
  (`capture.PackState`, `pkg/store/src/retention.blood`), with a model that explores them.
- **Deleting a session** (`mend session delete`), its workspaces by the removal ledger.
- **The idle stop**: a day with nothing asked stops a session as a person's stop does.
- **Going on after a lost pack** (`mend recover`): an earlier capture that is whole, or everything
  but the files that need the lost pack, each named first. The choice is recorded.
- `gc.auto=0` for the workspace's git, and what the store costs, for the person and the operator.

```text
 register (API worker)              retention (a thread of its own, every 5 s)        store
 ─────────────────────              ──────────────────────────────────────────        ─────
 plan: a pack live? skip it         1 worktrees due: capture.retain under the
   doomed? wait; gone? put gen+1      worktree's lock; drop, spans, candidates
 check: reads each pack at the      2 candidates, under the project's guard
   generation its row says             (exclusive): no span names it? doomed
 commit, under the project's        3 the trash: DELETE gen g, four at once,  ──────►  …/<key>.g<g>
   guard (shared): every pack          bounded a look; refused → again later
   named live? spans : again        4 uploads planned a day ago, never registered
                                    5 sessions idle a day: a stop, as a person's
 restore: pin the capture for       6 deleted sessions whose workspaces are gone:
   the URLs' life                      what is left of them
```

## The rule, and the function the checkpoint thread shares

`retain(held, now, needed) -> Retained { keep, next }` is one pure function. `held` is every
capture of a session still kept; a chain's head is its highest `n` there. `needed` is what
something else reads: the restores under way (`capture_pins`) and the checkpoint thread's
`capture_needs (worktree_id, chain, n, why)`, which names every capture a checkpoint, landing or
diff base reads (migration 5, `docs/blood-capture-step6-landing.md`). Both are read under the
worktree's row lock, in the same transaction that decides and drops, and the checkpoint thread
writes its rows under that lock too after checking the capture is there, so a need that arrives
between a decision and its drop is never missed. `retention_tests.blood` shows a capture named only
in `capture_needs` surviving a pass, and going at the next one after its row goes.

Today's rule, kept as it is (`thinningPlan` in Mend's `capture-retention.ts`):

- An `auto` capture younger than 24 hours is kept. Exactly 24 hours old is thinned.
- From 24 hours, the newest `auto` capture of each fixed UTC hour (by `n`) is kept until 7 days old.
  The newest is chosen among all of the hour's captures, young or old, so a capture that is its
  hour's newest stays so as it ages: a capture's answer changes at most twice.
- Exactly 7 days old is dropped. `final` captures, each chain's head and what is needed are never
  dropped on their age. A `mark` is what a turn's end or a landing saved for a checkpoint: while
  its checkpoint is not made, `capture_needs` keeps it; once it is, the server's commit holds what
  it held, and it ages as an `auto` does, the newest of its hour among the `auto` and `mark`
  captures. Before checkpoints, marks were kept for the session's life; with one after every turn,
  that kept a capture an hour for ever. Today's `turn` and `suspend` kinds have no counterpart here.
- `next` is when the answer can next change with nothing new registered: the worktree's
  `retain_at`, indexed, so a look reads only the worktrees due and never a table whole.

## The guard

Packs are shared between the captures, chains and sessions of a project. A register may take a pack
as already stored in two places: its plan skips the upload of a pack the server's row says is good,
and its check trusts that row instead of reading the pack again. Retention may meanwhile decide no
kept capture names it. Step 3 twice acknowledged a capture that did not restore because it trusted
a fact found for another one; this is the same danger, with a deletion in it.

**Who names a pack.** `capture_spans (worktree, chain, pack, first_n, last_n)`: pack `p` is named
by every capture of the chain from `first_n` to `last_n`, NULL while the head still names it. A
register writes only what changed from its parent: an edit closes a span or two and opens one or
two, however many packs the chain names, so a register costs a few rows and the table grows with
packs, not with captures times packs. A pack is named by a kept capture if a span holding a kept
`n` names it. Dropping captures deletes the spans touching what was dropped that hold no kept `n`,
reading only those.

**One guard per project.** A Postgres advisory lock (`hashtextextended(project, 6)`), taken in the
transaction:

- a register's commit takes it **shared**, reads every pack its manifest names under it, and
  commits only if all are `live`; then writes the spans. Registers of a project do not wait on
  each other.
- the doom takes it **exclusive**, for a batch of at most 1,000 candidates, reads which of them any
  span names under it, and dooms the rest.

Whichever takes the lock second sees what the first committed (each statement after the lock is
taken reads a fresh snapshot), so a register and a doom never both land on one pack. A register
whose pack was doomed since its check is answered `again`, not refused: the node asks again from
its plan. A `FOR SHARE` on every named pack row would do the same and write a lock into thousands of
rows on every edit; a `NOT EXISTS` inside the doom's `UPDATE` would not, since its subquery keeps the
statement's first snapshot when it waits.

**Tombstones are final, and generations make them so.** A pack's state is `capture.PackState`:
`Live { gen }`, `Doomed { gen }`, `Gone { gen }` (the store said so), `Lost { gen }` (a restore found
it missing and the store said so). A doomed pack is never live again, whatever a check reads: its
delete may be on its way to the store. Its name in the store carries its generation
(`<key>.g<gen>`, plain `<key>` for 0), so the next put of that key, once it is gone, is generation
`gen + 1`: a delete of `gen` that lands late, after the pack was put again, removes a name nothing
names. Today's code reached the same end with tombstones and new keys (`captures/<wt>/<epoch>/g<n>/`);
content keys cannot change here, so the generation is in the name. A plan for a doomed pack answers
503 `busy` and the node waits; for a gone one it signs a put of the next generation.

**Every delete twice, a day apart.** A put signed before a pack was doomed can land after its
delete (the URL lives 15 minutes, a frozen node can hold it). The trash sends each delete again a
day later (`store_trash.again`), which takes such a straggler; no capture can need it, since its
generation is gone.

**A manifest's name has no generation**, so its deletes need a rule of their own. A machine that
sleeps between a manifest's upload and its register comes back a day later and registers it, with a
delete of that name due then or a day after. So each delete of a manifest is marked on its way
first, under the project's guard, and only if no registered capture is that manifest. A register,
under the same guard, takes away a delete that was not sent; when one is on its way or was sent, the
check may have read the manifest before it landed, so the node is answered `again` and puts it anew
from its plan.

**Uploads whose register never came.** Every put the server signs is noted (`capture_uploads`); one
a day old that nothing registered goes to the trash as a doomed pack (`PackState.abandoned`), under
the guard, so a register that wants it after waits until it is gone and puts it anew.

**A restore under way.** `restore_plan` pins the capture it signs URLs for (`capture_pins`) for the
URLs' life and a minute, under the worktree's row lock, as retention's drop takes it: a pin and a
drop never both land. Once the URLs lapse the node asks again, and a capture dropped by then is
refused as `no_capture`: the restore says why and asks for the head.

**The order of locks** stays the session's row, the worktree's, the workspace's, then the project's
guard.

### The model

`pkg/capture/src/guard_tests.blood` explores one pack and the three things that may need it: a
registered capture retention may drop (aged out, or its session deleted) unless the checkpoint
thread needs it or a restore reads it; a capture of another session being shipped, whose plan may
skip the pack; and a restore. Every step is its own: plan, put, check, commit, need, pin, fetch, the
URLs lapsing, drop, doom, send a delete, confirm it gone, and the node and the server crashing at
any step. Puts and deletes are messages on the wire that land at any later step, two of each.

| Check | Says |
| :--- | :--- |
| `registered capture lacks a pack` | Every registered capture's pack is live and its generation in the store. |
| `restore lost a pack it was reading` | A restore holding live URLs never finds its pack gone. |
| `needed capture dropped` | A capture the checkpoint thread named is never dropped. |

| Planted bug | Caught by |
| :--- | :--- |
| `no_generations`: every generation has one name | `registered capture lacks a pack` (and not with one delete on the wire: the late one is needed) |
| `trust_check`: the commit trusts what the check found | `registered capture lacks a pack` |
| `doom_snapshot`: the doom reads the names in one step and writes in a later one | `registered capture lacks a pack` |
| `revive_doomed`: a check that reads a doomed pack whole brings it back | `registered capture lacks a pack` |
| `need_outside_lock`: the drop decides outside the worktree's lock | `needed capture dropped` |
| `pin_ignored`: the drop ignores a restore under way | `restore lost a pack it was reading` |

On Postgres, `registers of two sessions and two retention passes at once…` races two sessions'
registers against two retention passes on packs both share, with time between each check and its
commit; with the guard's read under the lock taken out, it fails (147 spans naming a pack that is
not live in one run), with it it passes.

## A pack that is mostly dead is kept

A pack holds the chunks of one capture's new files. Once captures are dropped, some of its chunks
may be named by no kept capture while others are. It stays whole. Repacking would have to rewrite
every kept manifest that names it, and a manifest's id is the hash of its bytes: every capture after
it on the chain would change id, and its parent with it. Measured over the end-to-end history
below (fifteen captures of edits that add, change and remove files, three of them dropped): of
991,768 bytes of chunks in live packs, 554 were reached by no kept capture, under 0.1%. A pack holds
only one capture's new chunks, so most stay whole or go whole; the worst case is a pack of which one
chunk is still named, and it is at most 64 MiB. Repacking is left for later; the walk that measured
it (`dead_bytes` in `retention_e2e_tests.blood`) is what would decide it.

## Deleting a session, and a project

`POST /sessions/{id}/delete` and `mend session delete <session>`, the owner's alone; anyone else
reads no such session. Without a code it changes nothing and says what is lost: its conversation and
turns, its saves and how much of the store they hold and free (what no other session of the project
names), every workspace it has with what discarding each loses (`mend discard`'s words), and that
branches already landed or exported to the project's repository are the person's and stay. On a
terminal it asks the person to type `delete`; without one it prints the words and a code, and
`--confirm CODE` deletes. The code is of the session's record and its workspaces' rows, so an
old one deletes nothing. Its saves are not in it: a workspace that is written to saves every few
seconds, and what a delete loses is the same. A session with a turn running is not deleted: stop it first.

In one transaction: the session is marked deleted, with who, when and what they were told; its
queued turns settle; every workspace that is not removed is discarded on the removal ledger, so its
node removes it as it removes any (after its fence), never around it; and its worktree is due. Then
retention keeps nothing of it: its captures go, and the packs only it named. Once every workspace is
removed and no capture is left, what is left goes: turns, the record, workspaces' rows, the worktree
and what names it, the checkpoint thread's `capture_needs` and `checkpoints` rows when the tables
are there. The session's own row stays, holding who deleted it, when, and what they were told.
`GET /sessions` no longer lists it; asking to delete it again says how far its deletion has got. A
workspace on a machine that never comes back keeps the deletion waiting until the owner forgets
that machine (`mend-server forget-node`).

Deleting a project is not built: it is every one of its sessions deleted this way, then its key and
rows. Nothing in the CLI or API asks for it yet; it is left for later with the web console.

## The idle stop

A session with nothing queued or running, no turn queued or settled for a day
(`MEND_SERVER_IDLE_STOP_SECS`, 86,400; 0 turns it off, and it is off on a server that keeps no saves), and a workspace that is neither removed nor
discarded, is stopped as a person's stop is: a stop numbered on its row, a final save, and its record
says `session.idle_stop` with the words. Then its workspace goes by step 5's rule. `mend saves` says
when: `stops on its own at 2026-12-31 14:05 UTC, 24 h after its last turn, if nothing more is asked
of it … A process you started in it, a dev server too, does not keep it up: it stops with the
session.`

- The time counts from `sessions.active_at`, which a prompt and a settled turn move. It is wall
  time: a server that was off for a day stops on start what passed its time. A person who starts the
  server to use a session sends a prompt, which goes on from its saves.
- Decided again with the session's row locked, as a prompt takes it: a prompt that comes as the
  stop begins is either seen and nothing stops, or queued after the stop and run from its save.
- A machine that is away when the time comes gets the stop when it is back: the engine tells
  connected nodes the stops under way, as for a person's.
- A final save that fails keeps the workspace (`not saved · … · workspace kept`). The idle stop asks
  again an hour later, doubling to a day, not every second; today's code gave the claim back and
  tried again a minute later.

## Going on after a lost pack

A restore that finds the store without a pack fails and says so (step 4); the node's word that a
pack is missing marks it `lost` only once the server's own HEAD of it says so, so a node's word
alone marks nothing. `GET /sessions/{id}/saves` then lists, for each chain whose head names a pack
that is not live, the earlier captures of the chain that name none (`whole`, as far as the server
knows), and `mend saves` prints how to go on:

```text
not restored · the store no longer has 1 of the packs of repo capture 9 (3fa1c2…) · nothing runs until it is
  repo capture 9 lacks 1 packs the store lost. To go on:
    mend recover <session> repo --earlier 4   (capture 4, auto, 12 min ago, needs no lost pack)
    mend recover <session> repo --without   (every file but those that need a lost pack, each named first)
```

`POST /sessions/{id}/recover` and `mend recover`, the owner's alone, with a code as the others:

- `earlier N`: capture N's tree becomes the chain's next capture. What came after N stays on the
  chain, and the next workspace restores N.
- `without`: the head's tree with every entry that needs a lost object left out, each named first:
  a file whose chunk or chunk list is in a lost pack, a directory whose own object is. The server
  walks the tree from the store (each directory object read from a live pack, through the project's
  key, checked against its key) and writes the changed directories into a pack of its own.

Either way the server takes the worktree's lease (so the workspace that held it, if its machine
comes back, is fenced and kept as any stale writer), writes the manifest continuing the chain,
seals both to the project's key as a node does, puts them, and registers the capture through the
same check as any other: the check proves it restores before it is acknowledged. The choice is kept
on the session's row (`restore_choice`) and its record (`restore.chosen`), with who, when and what
it lost. No agent runs on half a tree without that word.

## What it costs

`GET /projects/{id}/store` and `mend project store <project>`: bytes, captures, packs, and what is
being deleted. `mend saves` says a session's: what its saves hold, and what only it holds, which
deleting it frees. For the operator, `mend-server` logs each look that changed something, and the
trash's state (`store.trash_state`: waiting, failing, and why) is read the same way.

## Scenarios from today's code

From Mend's `capture-retention.ts`, `capture-chains.ts`, `capture-upload-authority.ts`,
`project-retention.ts`, `protocol-idle.ts`, `terminal-idle.ts`, the jobs that run them, and their
tests (`capture-store`, `project-retention`, `protocol-idle-stop`, `capture-retention`,
`capture-retention-race`, `capture-retention-handoff`, `protocol-idle`, `terminal-idle-stop`, the API
and CLI project-retention tests): about 110. Each is ported as a test, a rule the model checks, or
listed as not applying.

Ported:

- `keeps checkpoint | suspend | final and an old head; keeps every auto|turn for 24 h, one per hour
  to 7 d, none after` (with 100 shuffled orderings, no head, and both boundaries): `retain_tests`
  (boundaries, the hour's newest as it ages, marks, finals, heads and needs, `next`, 100 shuffles,
  and 200 random histories against the rule written out slowly).
- `guard (0076): a register and a condemnation of the same chain never both land, whichever holds
  the row first`, `a register naming another chain's objects bumps that chain's guard`: the
  project's guard, the model, and the Postgres race.
- `deletion claims (0080): a condemned key never comes back`, `a pass that finished first never
  lets a register revive what an overlapping pass is still deleting`, `a delete that lands after its
  pass's claim lapsed reaches no registered capture`: doomed is final (`revive_doomed`), generations
  (`no_generations`), the second delete a day later.
- `a final capture that registers while the pass runs keeps its packs`, `a register whose packs the
  pass condemns after it looked is refused … and lands under a new generation`: the Postgres test `a
  doom that comes between a register's check and its commit …`, answered `again` and put anew as the
  next generation.
- `records packs idempotently by digest`: `add_pack` keeps one row, and a gone pack comes back only
  as its next generation.
- `names every object a row's sections reference`, `names … other_bulk`, `keeps another platform's
  dependency tree … while a live head carries it`: every chain's spans, the build chains of every
  platform included, name what their captures name; a head is kept on every chain.
- `thins captures, retires unreferenced packs after the grace, and sweeps a fenced epoch prefix`:
  retention drops, dooms and deletes; a second pass changes nothing (Postgres test). There is no
  grace: the guard needs none.
- `reclaims a handoff's delta pack: an orphan whose row never came goes after the grace`, `aborts
  orphaned multipart uploads`: uploads planned a day ago that nothing registered (`sweep_uploads`).
- `keeps the delta pack past the grace when the crash came after …`: a pack a register's check found
  good is live, whatever the crash; only the doom makes it otherwise.
- `memory: a pass whose deletion claim lapsed deletes nothing more and leaves its tombstones
  undeleted`: a doomed pack stays doomed until the store says it is gone, after any number of
  restarts (`retention killed at every step …`).
- Project retention's `removes a project with more sessions than a statement takes parameters`, `…
  fences every table that holds a project's content`: a deleted session takes no prompt, ask or
  turn, and its rows go together once its workspaces are removed.
- Purge's `requires the exact … confirmation`, `a failed purge … a second purge finishes`, `purges
  only the removal the person confirmed, not one made since`: a session's deletion is confirmed on a
  code of what was shown, refused (`changed`) once the session moved, and every later step is safe to
  repeat.
- Protocol idle: `stops an idle protocol agent once across two workers and later sweeps`, `refuses a
  session with a turn in flight …`, `a turn and a stop claim racing: never both`, `refuses a turn once
  the stop is claimed, and a queued turn keeps the claim away`, `words the summary with the
  configured minutes, and waits until they have passed`, `stops nothing at 0 minutes`, `records the
  stop in the control log as idle-stop`, `is due once the minutes have passed`: `idle_due`,
  `idle_stop` and their Postgres and end-to-end tests.
- `gives the claim back when the stop fails`: an idle stop whose save fails keeps the workspace and
  is asked again an hour later, doubling, not every minute (changed, below).

No longer apply:

- `turn` and `suspend` capture kinds: the format has `auto`, `mark` and `final` only.
- Fenced-epoch prefix sweeps, `.idx` files, format-1 tree prefixes, section roots that are no
  object: one format, content keys under the project, and spans name exactly what a capture names.
- The 30-minute retirement grace: the guard is a lock, not a time.
- Project removal, restore, removed-project listings and scratch slots (0167): a project is not
  removed or restored here; deleting a project is not built (above).
- Context snapshots, MCP apps, Local identity, recipes, review comments, tickets, Services, previews,
  standbys and Slack status: none of them exists here.
- Terminal idle stop (Boat only) and holds by shells, screens, Services, background tasks and pending
  requests: there is no terminal or Service in a session here; a turn queued or running is the only
  hold, and a person's own processes do not hold it, which `mend saves` says.
- `holds while its executor still ships captures`: a stop's final save ships everything first, as a
  person's stop does.
- Deleting a session that keeps its worktree (`DELETE /api/sessions/:id` kept the change): here a
  session is its worktree, and deleting it deletes both.

## What the tests show

`pkg/capture`: `retain_tests` and `guard_tests` (the model, its six planted bugs). `pkg/store`
(`db`): spans and the guard on Postgres; retention's rule with needs and pins; a doom between a
check and its commit; the race of two sessions' registers and two retention passes; uploads never
registered; a refused delete; the idle stop with a prompt racing it; a session's deletion and purge;
200 rounds of random histories of four sessions sharing 40 packs, each pass checked against what
every kept capture was registered with (the seed printed).

`apps/mend-server/src/retention_e2e_tests.blood` and `recover_e2e_tests.blood` (tag `retention`):
the real server, node and guest in Docker, the scripted Codex.

- **Every kept capture restores whole** after retention runs again and again: a session of fifteen
  captures (files added, changed and removed, commits now and then), its history moved back by a
  random number of hours and minutes for each place (the seed printed), retention running while the
  next edits save; after each look every kept capture is restored from the store and compared with
  the workspace as it was when it was made, by `find` and `sha256sum`; nothing a kept capture names
  is missing from the store. A second session of the project shares packs with it and restores
  whole; another project's store loses nothing and nothing of it reaches the trash. The workspace's
  git has `gc.auto=0` and `maintenance.auto=false`.
- **Retention killed at every step and frozen**: the server killed right after a look dropped
  captures, again after it doomed packs, and frozen (`SIGSTOP`, 3 s) then killed while it deleted,
  against a store that refuses four deletes, is slow for two and answers four for objects already
  gone (each restart plays them again). Edits go on and register between the kills. Once it settles:
  every kept capture restores whole, nothing a capture names is missing, refused deletes were tried
  again, and every second delete waits its day.
- **The idle stop**: a dev server running in the workspace, `mend saves` as a person types it says
  when the session stops and that a dev server does not keep it up; the clock moved 25 hours: the
  session stops and saves, its record says so once, its workspace is removed by the removal rule and
  the dev server with it; the next prompt goes on with the conversation and the work. A prompt as the
  stop begins runs. The server killed, the clock moved 30 hours, the server started: the session
  stops. The machine away when the time comes: the stop is asked once in 15 s, and saves when the
  machine is back.
- **An idle stop whose final save fails** (the store refusing every put): `not saved`, the
  workspace kept with its unsaved work, and the stop not asked again in the next 10 s.
- **Deleting a session by the CLI**, without a terminal: it says what is lost (its conversation, its
  saves and what they free, that branches stay) and a code, and deletes nothing; a turn moves the
  session, so the old code deletes nothing; the new one deletes. The workspace is removed by its
  node through the ledger (nothing of it left on the machine: containers, volumes, processes, files),
  its rows go (turns, record, workspaces, worktree, node logs) but the one that says who deleted it,
  what it alone named leaves the store, and the other session of the project restores whole.

`recover_e2e_tests.blood` (tag `recover`), on two nodes: the store loses a chunk pack the head made
(`new.bin`), one an older capture made that the head still names (`old.bin`), or one of the home
chain's; node A's machine dies; on node B the restore fails, says the store lost a pack, and Codex
never starts; `mend saves` says how to go on; `mend recover` without a terminal names what is lost
(for the head: `new.bin`, and not `old.bin`) and a code; with it the choice is made, recorded on the
session's row and its record. Then node B restores: everything but `new.bin`; exactly the capture
before `old.bin`; or the repository whole with the conversation from the earlier capture of the home
chain (its history without the later turn).

A pack is the project's, by its bytes, so two chains can name one: a pack of a single small chunk
whose bytes are in both the conversation and a file of the repository has one key. Once marks came
at every turn's end, the history above made such a pack every run, and the pack the home case lost
was it. Each of those three cases now loses a pack only its own chain names, and a fourth loses the
shared one: `mend saves` lists both chains, the next prompt does not run with only the
conversation chosen for (Codex never starts), and once the repository is chosen for too it runs on
node B.

## Measured

On this 32-core machine (`apps/mend-server/src/retention_measure_tests.blood`, tags `db` and
`measure`): a project of four sessions with 250 captures each, a capture every 58 minutes over ten
days, each opening ten packs that the next thirty name (10,000 packs, 10,000 spans, 100,000 object
places, 1,000 manifests, every object in the store). The server's own retention look runs in the
test as its thread runs it, until nothing is due, while a fifth session registers a capture naming
fifty live packs every 20 ms, each timed. On S3 (the Versity stand-in) every round trip of the
deletes goes through `tooling/tcp-delay.py`, 40 ms, and its connections are counted there.

| | Disk store | S3, 40 ms a round trip |
| :--- | ---: | ---: |
| Captures dropped, of 1,000 | 320 | 320 |
| Packs doomed, of 10,000 | 800 | 800 |
| Objects deleted (800 packs, 320 manifests) | 1,120 | 1,120 |
| Time, from the first look to nothing due | 2.0 s over 3 looks | 24.7 s over 3 looks |
| Requests to the store | 1,120 deletes | 1,120 connections (the stand-in closes each) |
| Peak memory of the process while retention ran | 13 MiB | 14 MiB |
| Registers of another session meanwhile: median, p95, max | 5, 8, 54 ms (75) | 3, 8, 90 ms (972) |
| A look with nothing due | 1 ms, no row of the history's tables read by a whole-table scan | 0 ms, the same |

What limits each: on S3 it is the deletes, four at once at 40 ms each (1,120 / 4 × 40 ms ≈ 11 s of
round trips, and each delete opens its connection: the stand-in closes every one, so a TLS store
that keeps them would be faster). On disk it is the transactions. Registers of another session wait
for the doom's exclusive guard only while a batch of at most 1,000 candidates is decided: the
longest register measured was 90 ms. Peak memory does not grow with the history: a look holds a
worktree's captures and one page of the trash. A look with work reads the spans and captures of the
worktrees due, which Postgres read here by whole scans of these small tables (9,250 rows of spans,
7,052 of captures); it uses the indexes the migration adds (`capture_spans_place`,
`capture_spans_pack`, `capture_objects_pack`, `worktrees_retain`, `store_trash_due`) once a table
is larger than a few pages. The deletes are bounded: 512 a look, four at once, and a minute at most,
so a slow or silent store holds up the idle stops and purges of a look for a minute at most.

A deleted session's purge takes every row that names it but its own, the tombstone: its turns and
record, its workspaces', worktree's and landings' rows, its pull requests, what its agent asked
(answered or not, before the turns they name), each person's mark on it and any operation id
(`purge_session`, `purge_tests.blood`). One that cannot be purged is said, with its error, and
passed over: `purge_due` takes the oldest first, so a failure that ended the look would have held
every later purge, and the rest of the look, for good (`retention_purge_tests.blood`).

S3's multi-object delete (1,000 keys a request) would make the 1,120 requests two. It needs a
Content-MD5 header, which `pkg/ossl` does not compute yet; not built.

## Where the design turned out wrong

- The design said retention's guard was `pkg/store`'s and tombstones were final; it did not say how
  a content-keyed store can put a deleted key again. Generations in the name are that, and the
  design now says so.
- The design said retention keeps "marks and finals for the session's life" and nothing of what a
  restore reads: a restore of an earlier capture could lose it at the 7-day line. Pins keep it for
  the URLs' life.

## What is not covered yet

- Deleting a project; the web console's delete, idle words and recover; quotas; archiving a session;
  moving a project's store.
- S3's multi-object delete (above): each object is one DELETE.
- A restore reading while retention drops what it reads is the model's (`pin_ignored`) and the
  database tests' (a pin keeps a capture until it lapses, a pin of a dropped capture is refused), not
  an end-to-end race.
- The measurement times another session's registers while retention runs, not its turns end to
  end; a turn waits on retention only through a register's guard.
- The end-to-end suites ran in Docker only; the microVM runtime shares the guest and the node's
  paths but was not run with these tests.
- `capture_needs` is read when the table is there; the test that a capture named only there
  survives uses a table made by the test (the checkpoint thread's migration 5 is not merged yet).
- Captures registered before migration 6 have no spans: retention drops their rows and manifests
  but dooms no pack of their projects while any is left (installs start fresh at cut-over).
- A pack a restore found missing that a workspace puts back becomes live at its next register, not
  before.
