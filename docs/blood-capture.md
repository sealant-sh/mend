# Work survives the machine: the design of Phase 3

Status: proposed, 29 December 2026. Ticket SLNT-1792. It ports the rules of today's capture (sealantd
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
  holds up a one-line edit.
- The agent's session files in its home (`~/.codex`, `~/.claude` and the others today's tables name),
  so a resume continues the conversation.
- Names that are not UTF-8, exact modes, nanosecond mtimes, symlinks (never followed), hard links,
  empty directories, sparse files (holes come back as holes).

Not kept: logins and tokens (each workspace gets fresh ones), the agent's caches and machine state,
anything else outside the repository and the agent's home (`/tmp`, `~/.cache`, packages installed with
`apt`), running processes and memory, sockets and devices, owners (mapped at restore), extended
attributes and ACLs.

**How soon it is safe.** The guest snaps a change 2 s after the last write, and never more than 10 s
after the first (30 s and 120 s for the build directories). A change is safe once the server has
registered it on its chain, typically 3 to 12 s after the write. A machine that dies loses at most
the changes since then. Stopping a session makes a final save: the agent and every process stop, the
last changes are snapped, and the guest reports `saved` only once every capture is registered.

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
| 5. Acked: the guest removes it from its queue | | A lost ack: the restart finds its head queued and acks it first (SLNT-1009). |

The queue is one file, written whole and renamed over the old one, so a crash leaves the old queue or
the new one. A snap folds into the newest queued capture unless the shipper is on it or it is a mark
(a checkpoint or a final save). That keeps the queue short while uploads are slow, and there is no
second file to keep in step. The server's register is one compare-and-set on the chain: the next `n`
on the head, under the live lease epoch. A capture refused for missing objects is rebuilt from disk at
its own place, with every capture after it folded in, in the same single write.

### Through the node, not with presigned URLs

The plan said workspaces upload with presigned URLs. That no longer fits. A workspace reaches the
network only through its proxy, so direct uploads need a store rule in every policy, and a Restricted
host list that forgets it stops saving. The proxy would also decrypt and copy every byte of the
workspace's work. I recommend captures go over the guest channel to the node (vsock port 1025 in a
microVM, the guest socket through `docker exec` in Docker), and the node uploads with presigned URLs
the server mints for it.

- Bytes on the network: the same. The node runs on the workspace's machine, so the extra hop is a
  local copy. At an estimated 0.5 to 1 GB/s over vsock, a 2.5 GB final save adds 3 to 5 s against
  the minute or more it takes to upload. This is the first thing to measure in the build.
- Per object: under a millisecond added, against the 40 to 70 ms each PUT took on alpha.
- What goes: the capture token in the workspace, URL quotas and lifetimes, and the proxy rule.
  Neither the workspace nor the node holds bucket credentials.
- What it costs: saving needs the node. If the node is down, the guest keeps queueing on its disk
  and ships when the node returns. The final save's process sweep must spare the relay that carries
  it in Docker. Today a closed relay was read as a lost answer and the status read again (sealant
  e2e 6), and that stays.

Both runtimes then save the same way: the guest captures, the node relays and removes, the server
owns the chain and the ledger.

## One format

One version of everything, written and read by one codebase: no feature negotiation, no older
registrar. A manifest of any other version is refused before anything is written.

- **Chunks.** FastCDC, 256 KiB minimum, 1 MiB average, 4 MiB maximum, keyed by the SHA-256 of their
  bytes. A file of one chunk is read once.
- **Packs.** zstd-compressed chunks, then an index, its length and a magic number, at most 64 MiB,
  keyed by SHA-256. Directory objects travel in packs too.
- **Directory object.** Entries sorted by name bytes: name, kind, mode, mtime, size, chunks, link
  target, hard-link group, and `torn` or `unread` flags. Encoded as deterministic CBOR, so names are byte
  strings and nothing needs escaping.
- **Manifest.** Deterministic CBOR: worktree, chain, `n`, parent, epoch, kind (`auto`, `mark`,
  `final`), root, packs. A final save also names the head of every chain it sealed. Its id is the
  SHA-256 of its bytes. Objects go up first, the manifest last, then the register.

The edge cases it must hold, each a test ported from sealantd before the code:

- Names and link targets that are not UTF-8, and paths longer than `PATH_MAX`, read with `openat`.
- Sparse files: read with `SEEK_DATA`, and runs of zeros written back as holes. Huge files are
  streamed, and objects of 16 MiB or more go up in parts.
- A file that changes while it is read: `lstat` before and after, three attempts, then shipped marked
  torn and read again on the next snap. Size, mtime, ctime, inode, device and mode make the change key,
  with a 2 s racy window.
- A file it cannot read is never a deletion. An automatic snap carries the last content, and a final
  save fails `unreadable`.
- A repository in the middle of anything. `.git` is read as files: refs, `HEAD`, the index and
  operation state first, objects after, because git writes an object before anything names it. The
  guest never runs git, so filters, hooks, `assume-unchanged` and odd ref backends cannot touch a
  save. The workspace's git runs with `gc.auto=0` so a repack does not upload the repository again.
- Modes are `st_mode & 07777` exactly, and hard links within and across a root's chains are kept.

## Restore, leases and stale writers

A worktree has one lease. Taking it is one transaction: the epoch rises and the head to restore comes
back in the same statement, so no register under the old epoch lands between the two (Mend's
`capture-chains.ts`). The new workspace's guest restores that head before any user code runs. It
writes every file to a fresh `O_EXCL` name and renames it, applies modes, mtimes and links last, and
checks every object against its hash. Then the agent's session files go back and the agent resumes by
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
  not. It comes from the guest through the node, or from the store's own record of a final save.
- An ask is anything that may change the work: a resume, a recovery boot, a flush. The ledger opens it
  before it is sent. A status closes only the asks the guest had taken when it wrote that status, so a
  status written before an ask says nothing about the ask. An ask whose asker died is closed when the
  node says it never delivered it, and the node refuses it from then on.
- A remover authorizes on the version it read, and issues right before sending, again on that version
  with no ask open. Once issued, nothing is asked of the workspace until the node answers, whatever
  happens to the remover.
- A removal is never given up on a timer. A remover that stopped is replaced by one that asks the node
  what became of the request. The node removed it, refused it, or never had it and now refuses it for
  good. Today's 19.5-minute bound (SLNT-1010) goes with the timer.
- The label is computed from the row, never stored. Removed labels rank `gone` below `stopped` below
  `discarded`, and a removed row stays removed, so no late writer can weaken one (SLNT-968, 978, 1012).

What the owner can choose when the last save is not confirmed: wait (retries back off from 10 s to
5 min), retry now, discard (audited, and the workspace takes no asks after it), or, for a stale writer,
export its queue as a branch. Nothing is removed on age.

## Checkpoints and landing

A checkpoint is a `mark` capture. The server derives a commit from it on a hidden ref
(`refs/mend/checkpoints/<worktree>/<n>`). Its tree is what `git add -A` would stage, built on the
server's git cache from the capture's files with a scratch index, and its parent is the repository's
`HEAD` at the time. Landing works as Mend's ADR 0007 says. It takes a checkpoint once captures have
caught up (unknown is not caught up), commits the leftovers as the change's owner under
`refs/mend/landed/`, pushes fast-forward only to `refs/heads/mend/<name>`, never moves the session's
branch and never force-pushes. Multi-repo landing goes one repository after another, as today.

## Rules today's code learned, and where they go

| Rule | From | In the new design |
| :--- | :--- | :--- |
| Ack a queued capture the server holds as head before any snap | SLNT-1009 | `Queue.resume`, model `resume_keeps_registered` |
| A lost ack (same `n`, same id) is success | ADR2 retry rule | `Chain.register` answers `Held` |
| Register is one CAS on `n`, parent and live epoch | ADR2, `capture-chains.ts` | `Chain.register`, model `no_cas`, `register_ignores_epoch` |
| Taking the lease bumps the epoch and reads the head together | `capture-chains.ts:155` | `Chain.take`, model `restore_before_take` |
| Never fold into the capture in flight | CaptureQueue `coalesce-in-flight` | `Queue.snap`, model `fold_in_flight` |
| Ack and release by capture id, not by `n` | SLNT-1059 `by-n` | `Queue.ack`. No foreign entry remains that could take an `n` |
| A restage is one journalled step | sealantd #102 | One queue file, one rename. Model `repair_in_two_writes` |
| A repair rebuilds at the refused `n` and parent, folding later captures | `CaptureEngine::repair` | `Queue.rebuild` |
| A refused key is never PUT again | key generations | The rebuild writes new manifest and pack keys. A generation counter goes in the keys |
| Small captures do not wait behind bulk | #98, hoist | Separate bulk chain. No hoist |
| Foreign standby entries are dropped and never folded | SLNT-1059 | No longer applies: a standby captures nothing before its claim |
| `lease-lost` pauses, it is not a conflict | sealantd #101 | `Answer.LeaseLost`, the queue kept, model `drop_on_lease_lost` |
| A stale node preserves its disk, offers export or discard | SLNT-1589 | Kept, and the ledger holds the workspace |
| A lapse is not an end; wait for the platform's word | Mend #403 | Kept: the node's word before a takeover |
| Only a recorded complete final save is saved; `pending == 0` is not | Mend #403/#405, sealant review 8/17 | `Status.saved`, model `seal_without_snap` |
| Stop writers before the final snap; census, then seal a still disk | sealantd #102/#106, decision 15 | Freeze before the final save, model `seal_without_freeze` |
| The sweep spares the control relay; a closed relay is a lost answer | sealantd #109, sealant e2e 6 | Kept for the Docker relay |
| Unreadable is never a deletion | #103 | Kept |
| ctime in the change key, 2 s racy window, watcher-dirtied paths re-read | #103 | Kept |
| Restore to `O_EXCL` fresh names; never sweep `.git/index` | reviews 16/17, #76 | Kept |
| Ref names, file names and targets are bytes | #109 review 8, decision 31 | CBOR byte strings |
| Git pack fidelity: tips, reflogs, pseudo-refs, symrefs, reftable, filters, hooks | sealantd reviews 3 to 11 | No longer applies: `.git` is files, the guest never runs git |
| Refuse SHA-256, shallow and grafted repositories | Mend #654 | No longer applies: they are files too |
| Torn loose objects after a kill | SLNT-1333 | Read as files; a torn file is retried, then flagged torn |
| Platform libc is the workspace's | #105 | Kept in the bulk chain's key |
| Another platform's bulk is kept | #101 | Kept: one bulk chain per platform |
| A byte-quota refusal holds the capture with every byte | #79, #99 | Kept. Final saves are never metered |
| Register acknowledges only what restores; walk new sections | Mend decision 30 | Kept on the server |
| Register and retention meet on a guard; tombstones are final | Mend decisions 30 to 32 | Kept in `pkg/store` |
| Never lay an older section under a newer head | Mend decisions 39 to 40 | Kept: restore refuses, never falls back |
| Setup and install never run over a restored capture | Mend decisions 42 to 43 | Kept |
| A launch waits for an ending holder instead of failing | Mend alpha 09-30 | Kept |
| Evidence ordered by boot origin; unsaved answers kept as an antichain | sealant ceo, review 9 #4 | Asks plus `covers`, and the ordered node channel. Model `record_closes_uncovered` |
| Fence every observation before sending | sealant review 6 #5 | `Row.open`, model `authorize_over_ask` |
| Authorization is a CAS on the version it read | sealant review 6 #3 | `Row.authorize`, model `authorize_on_stale_read` |
| Every request needs current evidence | sealant review 10 #4 | `Row.issue`, model `issue_skips_evidence` |
| An issued removal stays exclusive whatever its hold | sealant review 8 #7 | `Row.open`, model `ask_while_issued` |
| Only a definitive refusal releases | sealant review 9 #5 | `Row.release` on the node's answer, model `release_without_node` |
| Release waits for every unknown request | review 11 #3 | One request at a time; model `reissue_over_unknown` |
| Released only after `removalFenceMs` | SLNT-1010 | No timer: the node's answer. Model `node_acts_after_refusing` |
| Deleted means gone, and is final | ledger invariants | `Row.complete`, models `complete_on_unknown`, `authorize_over_removed` |
| Missing only on the runtime's word | `decideExecutorDeletion` | `decide`, model `gone_without_node_word` |
| Terminal labels are ranked; progress never relabels | SLNT-968, 978, 1012 | `label` from the row; models `gone_overwrites`, `label_prefers_status`, `keep_writes_label` |
| One preservation rule for every deletion path | sealant review 2 | `decide` |
| Retention and the terminal write commit together | sealant review 4 #5 | One row, one transaction |
| An exited workspace keeps its disk whatever its exit code | sealant review 2 #2 | Kept: only `decide` frees it |
| An identical attestation is not new evidence | sealant #496 | Kept in the store's status writer |
| The in-memory and Postgres ledgers drift | SLNT-996 | One pure `Row`, used by both |
| Never move the session's branch; fast-forward only | ADR 0007 | Kept |
| Land only once captures caught up; unknown is not caught up | Mend #396 | Kept |
| The change owner is stored | Mend 0166 | Kept |

## Not carried over

The git-aware capture (packs of the closure, three trees, the fidelity passes), feature negotiation,
three registrars, the hoist and restage journal, standby placeholders, presigned URLs in the workspace
and their quotas, the evidence-ordering antichain, the old-writer trigger, the drain and recovery
claims, and the removal timer. What a person pays for it:

- Each committed change is uploaded twice, as the file and as git's object. For an agent's usual
  edits that is a few KB. A large binary commit doubles.
- The server computes trees for checkpoints and diffs, so it keeps a working copy per active worktree
  in its git cache, without the build directories.
- After a restore without a Stop, the build directories can be from a slightly different moment than
  the source files. After a Stop they match exactly, because the final save seals both chains.
- A removal whose node never comes back stays `removing` until the owner forgets that node.

## The order to build it

1. **The format.** Chunker, packs, directory objects, manifests, and a round trip through a local store,
   with every edge case above as a test. Nothing runs in a workspace yet.
2. **Snap and restore in the guest.** `mend-guest` snaps a directory and restores it into another,
   with the sealantd scenarios ported as a list first, against an in-process store.
3. **Ship and register.** The queue (`pkg/capture`), the node relay, the server's chain and lease in
   `pkg/store`, and objects on disk or S3. Killing the guest, the node and the server at every step
   in Docker loses nothing. A person sees `saved` after a Stop.
4. **Resume on another node.** Lease take, restore, the agent's session files, the stale writer's
   pause and `Export as branch`. In both runtimes.
5. **Removal.** `pkg/removal` in the server, the node's answers, labels in the API and CLI, discard.
   Workspaces go away once saved, and only then.
6. **Checkpoints and landing**, then retention.

## Questions for Yiannis

1. Is `.git` saved as plain files acceptable, given each committed change uploads twice? I recommend
   yes. It removes the guest's need for git and every git-fidelity rule, and SHA-256 and shallow
   repositories start to work.
2. Should a stale writer's work be offered as a branch, or only kept and discarded? I recommend the
   branch, as today: it is the only copy of that work.
3. Keep today's retention (every `auto` capture for 24 h, then one an hour for 7 days, marks and
   finals for the session's life)? I recommend keeping it.
