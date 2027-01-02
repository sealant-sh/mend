# Work survives the machine: the design of Phase 3

Status: accepted, 29 December 2026; steps 1 to 5 built (`docs/blood-capture-step3.md` is step 3,
`docs/blood-capture-step4.md` step 4, `docs/blood-capture-step5.md` step 5), and step 6's retention
(`docs/blood-capture-step6-retention.md`) and its checkpoints and landing
(`docs/blood-capture-step6-landing.md`).
Ticket SLNT-1792. It ports the rules of today's capture (sealantd
`259578ed`, 28,000 lines), its receiver, removal ledger and landing (sealant `22222060`, Mend
`bb38dddb`), and drops most of the mechanism. `pkg/capture` and `pkg/removal` hold its two state
machines and their models.

## What a person gets

Work is saved off the machine as it happens. If the machine dies, a workspace on another node picks
the session up from the last save and the agent resumes its conversation.

Kept, byte for byte:

- The whole repository directory, `.git` included, read as files: commits, every branch, tag, stash,
  reflog and note, the index, hooks and config, a merge, rebase, cherry-pick or bisect in progress,
  submodules' git directories, linked worktrees, local LFS objects, nested repositories.
- Uncommitted and untracked work, and ignored files too. `Cargo.lock`, `.env.local` and a SQLite file
  are work.
- Build and dependency directories (`node_modules`, `target`, `dist`, `.next` and the rest of
  today's list). They travel on a chain of their own, keyed by platform, so a slow 800 MB upload never
  holds up a one-line edit. They are known by name alone, outside a git directory, so a tracked
  `build/` or `dist/` directory travels on that chain too and is saved at its slower cadence.
- The agent's session files in its home (`~/.codex`, `~/.claude` and the others today's tables name),
  so a resume continues the conversation.
- Names that are not UTF-8, exact modes, nanosecond mtimes, symlinks (never followed), hard links,
  empty directories, sparse files (holes come back as holes).

Not kept: logins (each workspace gets fresh ones), the agent's caches, anything else outside the
repository and the agent's home (`/tmp`, `~/.cache`, `apt` packages), processes and memory, sockets
and devices, owners (mapped at restore), extended attributes and ACLs.

**How soon it is safe.** The guest snaps a change 2 s after the last write, and never more than 10 s
after the first (30 s and 120 s for the build directories). A change is safe once the server has
registered it on its chain, typically 3 to 12 s after the write. A machine that dies loses at most
the changes since then. Stopping a session makes a final save: the agent and every process stop, the
last changes are snapped, and the guest reports `saved` only once every capture is registered.
The processes are stopped with SIGSTOP, not ended, so a save that fails leaves the workspace as it
was: they go on when the person retries or keeps working, and end with the workspace.

**When it cannot be saved**, the workspace is kept and nothing removes it. A person sees
`not saved · <why> · workspace kept` with the reason (no answer from the workspace, a refused
capture, an upload that stalled), and can wait, retry now, or discard the unsaved work. A workspace
that lost its worktree to another (below) shows `not saved · another workspace took over` and offers
`Export as branch` or `Discard`.

## The path of a change

| Step | Who holds it | A crash here costs |
| :--- | :--- | :--- |
| 1. The file changes on the workspace's disk | the disk | A guest crash: nothing, the next snap reads it. The machine: up to 12 s of edits. |
| 2. Snapped: chunks, packs and manifest written, then the queue file renamed | the guest's data disk | The guest, node or server: nothing. The machine: everything since step 4. |
| 3. Shipped: each object sent over the guest channel to the node, which uploads it | the disk, and the store once uploaded | Nothing. Uploads are by content key and write-once, so a retry is harmless. |
| 4. Registered: the server appends the capture to the worktree's chain | Postgres and the store | Nothing, from here on the machine can go. |
| 5. Acked: the guest removes it from its queue | | A lost answer: the guest sends it again and hears `held`. |

The queue is one file, written whole and renamed over the old one, so a crash leaves the old queue or
the new one. The guest's daemon is its only writer: a save worker plans its place from the queue it
read, and the daemon commits the plan only if the queue still puts it there. Only the oldest entry is
ever sent, and nothing is folded into it. A register is a
message that may land late, twice, or after its sender crashed or lost the worktree, and the oldest
entry can only ever land as what it is. A snap folds into the newest entry when that is not the
oldest and not a mark (a checkpoint or a final save), so the queue stays at two entries while uploads
are slow. A restart needs nothing from the server: the queue file keeps the last capture it acked, so
the next snap knows its place, and the guest keeps saving with the server out of reach. The register
is one compare-and-set on the chain: the next `n` on the head, under the live lease epoch. A capture
refused for missing objects is refused for good, and rebuilt from disk at its own place with every
capture after it folded in, in the same single write. The manifest counts its rebuilds (`rebuild`),
so a rebuild of an unchanged tree is another capture and not the refused one again. A late copy of
the refused register is refused again, so it never lands beside the rebuilt one.

### Through the node, not with presigned URLs

The plan said workspaces upload with presigned URLs. That no longer fits. A workspace reaches the
network only through its proxy, so direct uploads need a store rule in every policy, and a Restricted
host list that forgets it stops saving. The proxy would also decrypt and copy every byte of the
workspace's work. Captures go over the guest channel to the node, and the node uploads with
presigned URLs the server mints for it. Built: each workspace has two lanes, its build directories'
and the rest, each its own connection to the guest (vsock port 1024 in a microVM, the guest socket
through `docker exec` in Docker), so a large upload never holds up an edit; port 1025 is not needed.
The node asks the server over HTTP on its own listener under its node token (`/node/lease`,
`/node/plan`, `/node/register`, `/node/save`, and for a restore `/node/restore`, `/node/restored`,
`/node/stale`, `/node/export`), not on the node channel, so a register that takes a while never
holds up a turn. A restore reads the store with GET URLs the server signs for each object, and the
object's own key (step 4).

- Bytes on the network are the same: the node is on the workspace's machine, so the extra hop is a
  local copy. The estimate was 0.5 to 1 GB/s over vsock. Measured in step 3: 0.7 to 0.9 GB/s over
  vsock and 1.1 to 1.3 GB/s through `docker exec`, a small part of each ship
  (`docs/blood-capture-step3.md`).
- What goes: the capture token in the workspace, URL quotas and lifetimes, and the proxy rule.
  Neither the workspace nor the node holds bucket credentials.
- What it costs: saving needs the node. If it is down, the guest keeps queueing and ships when it
  returns. In Docker the final save's sweep must spare the relay, and a closed relay is a lost
  answer (sealant e2e 6).

## One format

One version of everything, written and read by one codebase: no feature negotiation, no older
registrar. A manifest of any other version is refused before anything is written.

- **Chunks.** FastCDC 2020, 256 KiB minimum, 1 MiB average, 4 MiB maximum, normalization level 1
  and the gear table of the fastcdc crate sealantd used (its cut points are a test). A file of
  one chunk is read once. An object's key is the SHA-256 of its kind as one byte, then its bytes, so
  a file holding a directory object's bytes is another object than the directory. SHA-256 is
  Blood's: it uses the SHA extensions, 2.7 GB/s, so C would not be faster. zstd is the vendored C
  library, at level 3.
- **Packs.** zstd-compressed chunks in key order, then an index of `[key, kind, size, compressed]`
  with no offsets (each object starts where the one before ended, so none overlap), its length and
  a magic number, at most 64 MiB, keyed by SHA-256. Directory objects and chunk lists travel in
  packs of their own.
- **Directory object.** Entries sorted by name bytes: name, kind, mode, mtime, size, chunks, link
  target, hard-link group, and `torn`, `unread` or `absent` flags (`absent`: unread and never read,
  so a restore leaves it out). A file of more than 16 chunks keeps them in a chunk list of its own,
  so a directory stays small when one of its files is large. A torn `.git` also names its last whole
  read. A directory carried from an earlier save (an unread one, or that whole `.git`) keeps the
  hard-link numbers of the save that read it, so a restore keeps them apart from this one's. Encoded
  as deterministic CBOR, so names are byte strings and nothing needs escaping: fields
  at their default are left out, and the decoder takes only that one encoding.
- **Manifest.** Deterministic CBOR: worktree, chain, `n`, parent, epoch, kind (`auto`, `mark`,
  `final`), root, packs. A final save also names the head of every chain it sealed. Its id is the
  SHA-256 of its bytes. Objects go up first, the manifest last, then the register.

The edge cases, each a test ported from sealantd before the code:

- Names and link targets that are not UTF-8, and paths longer than `PATH_MAX`, read with `openat`.
- Sparse files: read with `SEEK_DATA`, and runs of zeros written back as holes. Huge files are
  streamed, and objects of 16 MiB or more go up in parts.
- A file that changes while it is read: `lstat` before and after, three attempts, then shipped marked
  torn and read again on the next snap; a final save fails `changing` instead, naming it, since every
  process was stopped and something still writes. Size, mtime, ctime, inode, device and mode make the
  change key, with a 2 s racy window: a file whose ctime is within 2 s of the start of its read is
  read again next time. A restore leaves an index of what it wrote, so the capture after it reads
  only the first part of each `.git`, which every capture reads to see it settled.
- A file it cannot read is never a deletion. An automatic snap carries the last content, and a final
  save fails `unreadable`.
- A repository in the middle of anything. `.git` is read as files: refs, `HEAD`, the index and
  operation state first, then loose objects, then packs, because git writes an object before anything
  names it. The guest never runs git, so filters, hooks, `assume-unchanged` and odd ref backends cannot
  touch a save. The workspace's git runs with `gc.auto=0` so a repack does not upload the repository
  again.
- A repack while it reads. A repack writes its new pack before it removes the loose objects and old
  packs it replaces, so a loose object gone before it was read is in a pack listed after it, and a
  listed pack that is gone means the packs are listed again. A loose-object directory git removed
  after it was opened is gone too. A round settles when the first part (all but `objects`) lists and
  `lstat`s the same after the objects were read: every file of it was then unchanged at one instant.
  Nothing is skipped by name, lock files included. A `.git` that does not settle in three
  rounds is shipped marked torn, never as a final save. If the machine dies while that is the last
  save, a person gets every file of it, and the `.git` of the last whole save: commits made in those
  seconds are lost, their files are not.
- Modes are `st_mode & 07777` exactly, and hard links within and across a root's chains are kept. A
  hard-link group keeps the number it had in the last capture, while its name there is the same
  inode, and is otherwise numbered from its inode, so a new link leaves every other directory object
  as it was, also after a restore (numbered in the order met, one new link early in a pnpm
  `node_modules` stored 31,847 directory objects, 12.5 MB, again; now one, of 6 KB). Across chains, the build chain's entry for a file that
  also has a name in the repository chain names that path (`link`); a restore of the build chain,
  after the repository's, links to it when the file there holds exactly the entry's bytes, and
  writes the bytes itself otherwise.

### What crosses from the guest is hostile

The guest runs the agent's code, so the node and the server treat everything from it as an attack.
A manifest is at most 16 MiB, a directory object at most 1 million entries and, like a chunk list,
64 MiB once decompressed, a name 255 bytes, a link target 4,095, a path 4,096 components deep, a
chunk 4 MiB once decompressed, a pack 64 MiB and 1 million objects, and a capture names at most
100,000 packs, 8 million objects in them, and a tree of 8 million entries, counting a directory each
time it is named (one directory named a thousand times in each of four levels is refused, not
expanded). Decompression stops at the declared size. A capture that breaks a bound or fails to
parse is refused whole; it is never read as empty. Keys are content hashes under the project, so a
workspace learns only whether its own project holds an object, never another's. The node hashes every
object it relays and refuses one that does not match its key, and the server checks again at
register.

### Secrets in a save

A save keeps `.env` files on purpose, and `.git/config` or a remote URL may hold a token the person
put there. Mend's own logins never reach either: the proxy adds them outside the workspace. The store
encrypts every object at rest with the project's key, sealed through OpenSSL, and objects are read
only through the server under the project's access rules. The node seals each object to the
project's public key as it uploads it, so S3 holds only ciphertext and the node holds nothing that
opens it; the project's private key is sealed under the server's master key. Why there, and the
options, are in `docs/blood-capture-step3.md`. The project's settings say that saves
include ignored files such as `.env`, and let the owner exclude paths.

## Restore, leases and stale writers

A worktree has one lease. Taking it is one transaction: the epoch rises and the head to restore comes
back in the same statement, so no register under the old epoch lands between the two (Mend's
`capture-chains.ts`). A new workspace fetches what it restores before it takes the lease, so a
restore that cannot be done takes nothing from the old one, and then fetches the heads that moved
meanwhile (step 4). The new workspace's guest restores that head before any user code runs. It
checks the manifest, every pack against its key and the whole tree against the bounds before it
writes anything, then writes every file to a fresh `O_EXCL` name and renames it, leaving 4 KiB blocks
of zeros as holes, applies links, then directory modes and mtimes deepest first, and checks every
object against its hash as it writes it. A pack's own hash is needed as well as each object's: a
flipped bit zstd ignores decodes to the same bytes. Then the agent's session files go back and the agent resumes by
its provider's session id. Setup commands never run over a restored capture.

The server refuses a register from any epoch but the live one with `lease-lost`. That workspace stops
shipping, pauses its agent and keeps its queue and disk. Its unregistered work exists nowhere else,
so it is never dropped, and the removal ledger keeps the workspace until the owner exports or
discards it. A lapsed lease is not an ended holder: nothing takes over until the node says the holder
ended or is unreachable past the lease's 30 s.

A standby takes no captures until a session claims it, and it captures under the session's lease
from then on. That removes today's placeholder identity and the SLNT-1059 class of bug with it.

## When a workspace may be removed

`pkg/removal` is the rule: a workspace is removed only on evidence that is current, with nothing asked
of it since, or on its owner's discard.

- Evidence is a status: `saved` (frozen, every capture registered, the final save on the chain) or
  not. It comes from the guest through the node, or from the store's record of a final save, which is
  the status that save carried. A status may arrive late, twice, or after a newer one. Each carries
  the guest's own count of its statuses, kept on its disk, and one at or below the newest recorded
  changes nothing.
- An ask is anything that may change the work: a turn (and the thaw and resume it brings), a stop, an
  export. There are no recovery boots (step 4). The ledger numbers asks up without a limit, opens
  each before it is sent, and keeps at most four open at once. The node delivers asks in rising order
  and refuses one below the highest it delivered; the guest takes each before anything acts on it, and
  refuses one at or below the highest it took. A status names the highest ask its guest had taken, and
  closes the asks up to it: each reached the guest before that status, or never will. For an ask whose
  purpose passed (its turn settled, its stop replaced, its export answered), the server sends a no-op
  with its number, and whichever copy arrives first is the one the guest takes.
- A remover authorizes on the version it read, and issues right before the node may fetch it, again on
  that version with no ask open. Once issued, nothing is asked of the workspace until the node answers,
  whatever happens to the remover.
- A removal is never given up on a timer. The node fetches what is issued (step 5 found this simpler
  than sending it and asking after it: the request is the row, so it is never lost, and the settle
  question is not needed). The node removed it, refused it, or has nothing of it and never will, and
  keeps its answer before it gives it. Today's 19.5-minute bound (SLNT-1010) goes with the timer.
- A discarded workspace's asks are closed by its node's fence: it delivers none at or below the row's
  last ask from then on (`Row.fence`, step 5). Without it a workspace whose guest never answers again
  could not be discarded.
- The label is computed from the row, never stored. Removed labels rank `gone` below `stopped` below
  `discarded`, and a removed row stays removed, so no late writer can weaken one (SLNT-968, 978, 1012).

What the owner can choose when the last save is not confirmed: wait (shipping retries back off from
1 s to a minute, step 3), retry now (a stop asked again), discard (the owner's alone, confirmed on what
they were shown, audited, and the workspace takes no asks after it), or, for a stale writer, export its
work as a branch. Nothing unsaved is removed on age. A saved workspace goes ten minutes after its
evidence last moved, or at once when another workspace took its worktree (step 5).

## Checkpoints and landing

The server never runs git on a captured `.git` or worktree. Its config, hooks, filters, attributes and
alternates are the workspace's to write, and would run on the server. The server reads refs, `HEAD`
and the index out of a capture as data, with bounded parsers. It takes objects into a repository of
its own: packs through `git index-pack --strict --fsck-objects`, loose objects by hash after it
inflates and checks them. Its git runs with no system or global config and no hooks.

A checkpoint is a `mark` capture. The server derives a commit from it on a hidden ref
(`refs/mend/checkpoints/<worktree>/<n>`). Its tree is what `git add -A` would stage. No checkout is
involved. (Changed when it was built: rather than `git hash-object` for each file and `git mktree`
for each directory, which is a process each, the server computes every blob, tree and commit itself
and gives them to `git index-pack --strict` as a pack of its own; see
`docs/blood-capture-step6-landing.md`.) It refuses a name that is empty, `.`, `..`, holds `/` or
NUL, or is `.git` in any of the spellings git's fsck refuses. Which untracked files `git add -A` skips
comes from a pure gitignore matcher, reading the capture's `.gitignore` files and
`.git/info/exclude` as data. The commit's parent is the repository's `HEAD` at the time. Landing works as Mend's ADR 0007 says. It takes a checkpoint once captures have
caught up (unknown is not caught up), commits the leftovers as the change's owner under
`refs/mend/landed/`, pushes fast-forward only to `refs/heads/mend/<name>`, never moves the session's
branch and never force-pushes. Multi-repo landing goes one repository after another, as today.

## Rules today's code learned, and where they go

| Rule | From | In the new design |
| :--- | :--- | :--- |
| A capture registered before a crash is never folded into after it | SLNT-1009 | Never fold into the oldest, the only one sent. Model `fold_oldest_after_restart` |
| A refused capture never lands later | key generations, tombstones | `Answer.Missing` is final. Model `forget_refusal` |
| A lost ack (same `n`, same id) is success | ADR2 retry rule | `Chain.register` answers `Held` |
| Register is one CAS on `n`, parent and live epoch | ADR2, `capture-chains.ts` | `Chain.register`, model `no_cas`, `register_ignores_epoch` |
| Taking the lease bumps the epoch and reads the head together | `capture-chains.ts:155` | `Chain.take`, model `restore_before_take` |
| Never fold into the capture in flight | CaptureQueue `coalesce-in-flight` | `Queue.snap`, model `fold_in_flight` |
| Ack by capture id, not by `n` | SLNT-1059 `by-n` | `Queue.ack` |
| A restage is one journalled step | sealantd #102 | One queue file, one rename. Model `repair_in_two_writes` |
| A repair rebuilds at the refused `n` and parent, folding later captures | `CaptureEngine::repair` | `Queue.rebuild` |
| Small captures do not wait behind bulk | #98, hoist | Separate bulk chain. No hoist |
| Foreign standby entries are dropped and never folded | SLNT-1059 | No longer applies: a standby captures nothing before its claim |
| `lease-lost` pauses, it is not a conflict | sealantd #101 | `Answer.LeaseLost`, the queue kept, model `drop_on_lease_lost` |
| A stale node preserves its disk, offers export or discard | SLNT-1589 | Kept, and the ledger holds the workspace |
| A lapse is not an end; wait for the platform's word | Mend #403 | Kept: the node's word before a takeover |
| Only a recorded complete final save is saved; `pending == 0` is not | Mend #403/#405, sealant review 8/17 | `Status.saved`, model `seal_without_snap` |
| Stop writers before the final snap; census, then seal a still disk | sealantd #102/#106, decision 15 | Freeze before the final save, model `seal_without_freeze` |
| The sweep spares the control relay; a closed relay is a lost answer | sealantd #109, sealant e2e 6 | Kept for the Docker relay |
| Unreadable is never a deletion; ctime in the change key, 2 s racy window | #103 | Kept |
| Restore to `O_EXCL` fresh names; never sweep `.git/index` | reviews 16/17, #76 | Kept |
| Ref names, file names and targets are bytes | #109 review 8, decision 31 | CBOR byte strings |
| Git pack fidelity: tips, reflogs, pseudo-refs, symrefs, reftable, filters, hooks | sealantd reviews 3 to 11 | No longer applies: `.git` is files, the guest never runs git |
| Refuse SHA-256, shallow and grafted repositories | Mend #654 | No longer applies: they are files too |
| Torn loose objects after a kill | SLNT-1333 | Read as files; a torn file is retried, then flagged torn |
| Platform libc is the workspace's | #105 | Kept in the bulk chain's key |
| Another platform's bulk is kept | #101 | Kept: one bulk chain per platform |
| A byte-quota refusal holds the capture with every byte | #79, #99 | Kept. Final saves are never metered |
| Register acknowledges only what restores; walk new sections | Mend decision 30 | Kept on the server |
| Register and retention meet on a guard; tombstones are final | Mend decisions 30 to 32 | Kept: one advisory lock per project, shared by a register's commit and exclusive for the doom; a doomed pack is never live again, and its next put is the next generation, under another name (`capture.PackState`, model `guard_tests`) |
| A deletion that lands late reaches no registered capture | Mend 0080 deletion claims | Generations in the name, and every delete sent again a day later. Model `no_generations` |
| Never lay an older section under a newer head; no setup over a restore | Mend decisions 39 to 43 | Kept |
| A launch waits for an ending holder instead of failing | Mend alpha 09-30 | Kept |
| Evidence ordered by boot origin; unsaved answers kept as an antichain | sealant ceo, review 9 #4 | The guest's status count and the highest ask taken. Models `takes_old_status`, `record_closes_uncovered`, `node_delivers_late` |
| Fence every observation before sending | sealant review 6 #5 | `Row.open`, model `authorize_over_ask` |
| Authorization is a CAS on the version it read | sealant review 6 #3 | `Row.authorize`, model `authorize_on_stale_read` |
| Every request needs current evidence | sealant review 10 #4 | `Row.issue`, model `issue_skips_evidence` |
| An issued removal stays exclusive whatever its hold | sealant review 8 #7 | `Row.open`, model `ask_while_issued` |
| Only a definitive refusal releases | sealant review 9 #5 | `Row.release` on the node's answer, model `release_without_node` |
| A discard covers what was there, never what is asked after | SLNT-978, #613 | `Row.fence` on the node's word; models `fence_undiscarded`, `fence_without_node` |
| The owner alone discards, on what they were shown | sealant `stop-discard`, Mend `discard-unsaved` | `store.discard` with the code of the row's version |
| Session, worktree, workspace: always locked in that order | new (step 3's register took the worktree first) | `pkg/store`, and a race of every writer |
| Release waits for every unknown request | review 11 #3 | One request at a time; model `reissue_over_unknown` |
| Released only after `removalFenceMs` | SLNT-1010 | No timer: the node's answer. Model `node_acts_after_refusing` |
| Deleted means gone, and is final | ledger invariants | `Row.complete`, models `complete_on_unknown`, `authorize_over_removed` |
| Missing only on the runtime's word | `decideExecutorDeletion` | `decide`, model `gone_without_node_word` |
| Terminal labels are ranked; progress never relabels | SLNT-968, 978, 1012 | `label` from the row; models `gone_overwrites`, `label_prefers_status`, `keep_writes_label` |
| One preservation rule for every deletion path | sealant review 2 | `decide` |
| Retention and the terminal write commit together | sealant review 4 #5 | One row, one transaction |
| An exited workspace keeps its disk whatever its exit code | sealant review 2 #2 | Kept: only `decide` frees it |
| An identical attestation is not new evidence | sealant #496 | A status already recorded is old |
| The in-memory and Postgres ledgers drift | SLNT-996 | One pure `Row`, used by both |
| Never move the session's branch; fast-forward only; land once caught up | ADR 0007, Mend #396 | Kept |
| The change owner is stored | Mend 0166 | Kept |
| No user code of a capture runs on the server | new | The server reads `.git` as data |

## Not carried over

The git-aware capture (packs of the closure, three trees, the fidelity passes), feature negotiation,
three registrars, the hoist and restage journal, the head read at a restart, standby placeholders,
presigned URLs in the workspace and their quotas, the evidence-ordering antichain, observation fence
lifetimes, the old-writer trigger, the drain and recovery claims, and the removal timer. What a person pays for it:

- Each committed change is uploaded twice, as the file and as git's object. For an agent's usual
  edits that is a few KB. A large binary commit doubles.
- The server computes trees for checkpoints and diffs from a capture's files, so checkpoints cost
  server CPU and reads from the store that the guest's git did before.
- After a restore without a Stop, the build directories can be from a slightly different moment than
  the source files. After a Stop they match exactly, because the final save seals both chains.
- A removal whose node never comes back stays `removing` until the owner forgets that node.

## The order to build it

1. **The format.** Chunker, packs, directory objects, manifests, and a round trip through a local store,
   with every edge case above as a test. Nothing runs in a workspace yet. Built: `pkg/capture/format`,
   `pkg/capture/disk`, `pkg/czstd` and `apps/mend-capture`.
2. **Snap and restore in the guest.** `mend-guest` saves the workspace's three chains into a store on
   its own disk, on the cadence above, makes the final save from a frozen workspace, and restores a
   save before anything runs, with the sealantd scenarios ported as a list first
   (`apps/mend-guest/README.md`). Built. A save worker that reads, writes and computes nothing for
   60 s is taken for stuck and ended by the guest, its parent, by its pid (`STALL_MS`: by
   progress, from the worker's `/proc/<pid>/io` and CPU time, never by how long it has run, so a
   long first save that keeps moving is left alone; a worker any of whose threads waits for the
   disk, state `D` as in a flush, is moving too; and still time is counted by looks, each adding at
   most twice the looks' interval, so a workspace paused and resumed never ends one at once). A
   save asked for (a checkpoint, a final save)
   is asked again after the first such end and fails in words after the second: the turn whose
   checkpoint it was settles with "no checkpoint" and why, not after the node's 3 × 600 s. An
   automatic save goes on with its usual backoff.
3. **Ship and register.** The queue (`pkg/capture`), the node relay, the server's chain and lease in
   `pkg/store`, and objects on disk or S3. Killing the guest, the node and the server at every step
   in Docker loses nothing. A person sees `saved` after a Stop. Built: `docs/blood-capture-step3.md`.
4. **Resume on another node.** Lease take, restore, the agent's session files, the stale writer's
   pause and `Export as branch`. In both runtimes. Built: `docs/blood-capture-step4.md`.
5. **Removal.** `pkg/removal` in the server, the node's answers, labels in the API and CLI, discard.
   Workspaces go away once saved, and only then. Built: `docs/blood-capture-step5.md`.
6. **Checkpoints and landing**, then retention. Retention, the idle stop, deleting a session and
   going on after a lost pack: built, `docs/blood-capture-step6-retention.md`. Checkpoints, diffs
   and landing: built, `docs/blood-capture-step6-landing.md`.

## Questions for Mend's owner

1. Is `.git` saved as plain files acceptable, given each committed change uploads twice? I recommend
   yes. It removes the guest's need for git and every git-fidelity rule, and SHA-256 and shallow
   repositories start to work.
2. Should a stale writer's work be offered as a branch, or only kept and discarded? I recommend the
   branch, as today: it is the only copy of that work.
3. Keep today's retention (every `auto` capture for 24 h, then one an hour for 7 days, marks and
   finals for the session's life)? I recommend keeping it. Built as that (step 6), but for marks:
   with a mark at every turn's end, keeping each for the session's life kept a capture per turn for
   ever. A mark is kept until its checkpoint is made (the server's commit then holds what it held)
   and then ages as an `auto` does; finals and heads stay for the session's life.

The orchestrator puts these to Mend's owner. Until they answer, the design assumes each recommendation.
