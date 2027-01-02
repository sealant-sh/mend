# Step 6 of Phase 3, first half: checkpoints and landing

Status: built, 30 December 2026. Ticket SLNT-1792. `docs/blood-capture.md` is the design; this
file is what this half of step 6 built against it, the choices it made where the design left one
open, where the design turned out wrong, and the scenarios of today's code it ports or leaves,
written before the code that covers them.

## What it is

```text
 guest                    node                         server
 ─────                    ────                         ──────
 a turn ends ───────────► Save { mark } ─► the `repo`  register: a mark or final capture of
                          chain's capture n            `repo` gets a `checkpoints` row and a
                          log: Base, Checkpoint{n} ──► `capture_needs` row, in its transaction
                                                       checkpointer thread: capture.git reads
 a landing asks ◄──────── Mark { ask } ◄────────────── the capture as data ─► index-pack --strict
 Save { mark } ─────────► /node/marked { n } ────────► into <repos>/<project>.git, the commit on
                                                       refs/mend/checkpoints/<worktree>/<n>
                                                       diffs: git diff of two such commits
                                                       lander thread: commit the leftovers as the
                                                       owner, refs/mend/landed/..., fetch or push
                                                       fast-forward to mend/<name>
```

- **A turn's checkpoint saves the repository alone** (2 January 2027). The mark is the `repo`
  chain's save and waits only for a worker of that chain, never for a build directory's, whose
  first save may take minutes. Its answer is the `repo` chain's head, which is all a checkpoint
  reads (`pkg/store` makes a checkpoint of a `repo` capture alone, and a restore takes each chain's
  own newest). If it has not come 10 s after the turn ended (`CHECKPOINT_SAY_MS`), the node writes
  `Saving` in the turn's log (node protocol 28), and the session waits with the code
  `checkpointing` ("the agent has finished; its checkpoint is being saved"): its summary reads
  `waiting`, not `running`, the CLI says so, and the console's inbox says "Finished, saving its
  checkpoint". The turn's end takes the wait back. A worker that waits on the disk for 5 min, or
  is ended and not reaped, answers the checkpoints that wait for it ("the disk is not answering")
  and is left, so the turn settles with "no checkpoint" and why.

- **`pkg/gitdata`** (pure): a repository read as bytes, each parser bounded and refusing what git
  would refuse: object ids (SHA-1 and SHA-256), loose refs and `HEAD`, `packed-refs`, `.git` files,
  `shallow`, the config (no include is ever followed), the index (versions 2 to 4; a split or sparse
  index is refused), git's `wildmatch` ported line by line with a step budget, `.gitignore`,
  `.gitattributes` with macros, `convert.c`'s line endings and `ident`, the names git's fsck refuses
  (`.git` in its NTFS and HFS+ spellings, a `.gitmodules` symlink), ref names as
  `check-ref-format` takes them, loose objects, a streaming pack check, and the server's own trees,
  commits and packs.
- **`pkg/capture/git`** (pure): a checkpoint's commit from a capture, through three services: the
  capture's objects (`Objects`), the server's repository (`Repo`) and what earlier derives found
  (`Cache`).
- **`pkg/gitrepo`**: the server's git, run on repositories of the server's own only, with no system or
  global config, a home with nothing in it, no prompt, no hook, no fsmonitor, a deadline, input
  and output through files; `capture.git.Repo` over it; the push.
- **`apps/mend-server`**: `checkpoints.blood` (the checkpointer thread, the object reader over the
  store, the cache in Postgres, the diff and checkpoint routes) and `landing.blood` (the route, the
  plan, the lander thread). Migration 5.
- **The node and the guest**: a mark at each turn's end and when a landing asks; the commit the
  code started from, once. The node's diff after each turn is gone.
- **The CLI**: `mend checkpoints`, `mend diff [--turn N]`, `mend land [--as NAME]`.

## When a checkpoint is made, and why

- **At the end of every turn.** The node asks the guest for a mark save (`Save { mark }`) once
  Codex ends the turn and before it logs the turn's end, so the checkpoint holds everything the
  turn wrote. It logs `Checkpoint { n }`, the `repo` chain's capture, before `Ended`; the server
  keeps it on the turn (`turns.checkpoint_n`). A turn's diff is from the checkpoint before it to its
  own. A mark is read after it is asked (a save already reading is not joined), is never folded into
  the next snap, and is saved even when nothing changed, so that capture is the turn's and no
  other's.
- **When a landing asks for one.** A landing needs a capture made after it was asked: the server
  sends `Mark` to the node the session runs on, which saves a mark and says which capture it is.
- **Every final save.** A stopped session's final capture of `repo` is a checkpoint too: what a
  landing after the stop takes, with no workspace to ask.
- Not on a timer, and not for automatic captures: those are retention's.

Each `mark` and `final` capture of `repo` gets its `checkpoints` row and its `capture_needs` row in
the register's own transaction, under the worktree's lock, on the one path that commits: after the
project's guard has found its manifest and every pack it names live (a register sent back `again`
writes neither), so there is no moment when such a capture is registered and has no row, and no
row for a capture that was not. The checkpointer, three threads that never derive two checkpoints
of one project at once (`Hub.derive_begin`), makes the commit, points
`refs/mend/checkpoints/<worktree>/<n>` at it with a compare-and-set, and then lets the need go: a
large first checkpoint, or a store that hangs, holds up only its own project. Each pack is read at
the generation its row says is live (`capture.PackState`), so a pack put again under a new name is
read there.

A derive that fails for a reason that may pass is tried again after 2 s, doubling to 5 minutes.
Only two things refuse a checkpoint for good, with why: what this code's own parsers find in the
capture (below), and what `index-pack --strict --fsck-objects` says of the objects themselves (a
bad object, a missing link). Everything else git or the machine says (no space, no memory, no
permission, a deadline, a file git could not make) is tried again, and the need keeps the capture
until it passes.

## How the tree is found

The design said the server would write each file's blob with `git hash-object` and each directory
with `git mktree`. That is 50,000 processes for a repository of 50,000 files, and a workspace's `.gitattributes`
would still be read by git there. Changed: the server computes every blob, tree and commit itself
(`gitdata`), writes them as a pack of its own, and gives that pack to `git index-pack --strict`,
which checks every object and every link again. The workspace's own objects (packs, oldest first,
and loose objects) go in the same way, each pack first through `gitdata.PackCheck`: every object
inflated to exactly its declared size and no further, at most 100 MiB an object, every delta's
result within that, an offset delta's base an earlier object of the pack, at most 4,096 deltas deep,
and the trailer the hash of the rest. Only then does git see it.

The tree is what `git add -A` stages in the workspace, against its own index:

- A tracked file whose mode, nanosecond mtime and size are the index's, written before the index was
  (git's racy check), is the index's blob. git also compares ctime, inode, device and owner, which a
  capture does not keep: a file whose bytes changed while its size and mtime were put back is taken
  as unchanged, where git would read it.
- `assume-unchanged` and `skip-worktree` entries are the index's, even when the file changed or is
  gone, as `git add -A` leaves them.
- Every other file is read, converted as `convert_to_git` would (`text`, `eol`, `crlf`, `text=auto`
  with its look at the index's blob, `core.autocrlf`, `core.eol`, `ident`), and hashed.
- **Filters.** A clean filter (`filter=<driver>` whose `clean` or `process` the config defines, Git
  LFS's among them) is a command of the workspace's, and a working-tree encoding needs iconv: the
  server runs neither. A file that needs one and is stat-clean is the index's blob (for LFS, its
  pointer, as git would have it). One that changed is taken as its bytes are in the work tree, and
  the checkpoint names it (`foreign`): a diff shows it as it is, and a landing refuses until the
  session commits it, where its own git runs the filter. The tests' ground truth agrees: real git
  run on the same files with a filter that only `cat`s gives the same tree.
- Untracked files are added unless a `.gitignore`, `info/exclude` or an excluded parent directory
  says otherwise; tracked files are kept whatever the ignore files say. A person's global excludes
  file is outside the capture and is not read: a file only it ignores is in the checkpoint.
- A directory with a `.git` of its own (a directory, or a file naming one inside the repository)
  is a gitlink at its `HEAD`; one with no commit refuses the checkpoint, as `git add -A` refuses it.
  A submodule whose `.git` points outside the repository keeps the index's gitlink.
- Symlinks are blobs of their targets, never followed. Executable bits as `core.filemode` says.
  Empty directories are nothing.
- Names git's fsck refuses refuse the checkpoint, naming the path. A file of more than 100 MiB
  refuses it too (GitHub refuses one past 100 MB): ignore it or remove it.
- An unborn `HEAD` makes a commit with no parent. SHA-256 repositories go into a repository of
  their own on the server (`<project>-sha256.git`). A shallow clone's go into a repository of its
  session's own (`<project>-s-<session>.git`), and stay there for the session's life: its `shallow`
  list, written there before its objects so its missing parents are expected, would otherwise cut
  the history of every session of the project at commits a workspace chose. The derive cache is the
  project's repository's, so a session's own derives without it.
- What the server does not take: a `.git` that is a symlink or a file pointing elsewhere, refs in
  a reftable, `core.ignorecase`, a bare repository, a `HEAD` git could not read, and a `HEAD` whose
  history is not all in the repository's objects (alternates are never followed, nor a partial
  clone's promisor).

**What a second checkpoint reads.** Each directory's tree is kept in `checkpoint_cache` under a key
that names everything it depends on: its directory object (which names everything below it), its
path, the ignore and attribute files above it, the config that decides conversions, and the index
entries under it (path, mode, id, stage, flags, mtime, size, and whether each is racy). A directory
whose key is known is not read. One under which the index has a gitlink, or that holds a
repository whose `.git` is a file, is not kept: its tree depends on what is outside it. A pack or
loose-object directory of the workspace's repository already in the server's is not read again,
known by its bytes. So a checkpoint after a one-file change reads the root, `.git` with its index
and changed objects, and the directories on the changed file's path.

## Diffs

`GET /sessions/{id}/diff` is `git diff --binary --full-index --no-ext-diff --no-textconv` in the
server's repository, from the commit the session started from (the node says it once, `Base`,
which the server takes only as 40 or 64 hexadecimal digits and keeps the first of, so after a move
or a `mend recover` it is still the first workspace's) to the newest checkpoint made. A checkpoint
not made yet is said (`mend diff` prints which), never waited for in silence. With `?turn=N`, from
the checkpoint before turn N to its own. At most 16 MiB of diff is given: git's output goes
through `head -c`, so git is stopped as it passes the bound and never takes more of the disk; past
it the person reads how large it is and to land it. A diff runs on an API worker, so at most four
at once, each for a minute at most; past either the answer says so (`busy`, `too_slow`). The commit the session started from is
kept on `refs/mend/base/<session>` so `gc` never takes it. The diff the node held whole in memory
after every turn, and `sessions.change`, are gone.

## Landing

`POST /sessions/{id}/land` (`mend land <session> [--as NAME]`): for the session's owner alone;
anyone else reads no such session, as for every other session route. A landing is a row that moves
`marking`, `deriving`, `committing`, `pushing`, then `pushed`, `nothing`, `refused` or `failed`,
each step safe to do again:

1. **Caught up.** A turn that runs refuses it (`a turn of the session is running: land once it
   ends`). A stopped session whose final save landed takes that save. Otherwise the server asks
   the session's node for a mark and waits for its word; a machine that is not connected for a
   minute, or a workspace that does not answer in two, fails it with why (`the session's machine
   is not connected, and its workspace there may hold work its last save does not: nothing
   landed`, and what to do). A session no workspace holds any more (removed once saved, its unsaved
   work discarded, or its machine written off), as after `mend recover` or once the workspace is
   gone, lands its last save as it is, whatever its kind: nothing anywhere is newer. Unknown is
   never caught up. A person's landing counts as asking something of the session: it moves the
   idle stop's clock. Marks and checkpoints do not.
2. **The checkpoint** of that capture is made, or its refusal says why.
3. **The plan** (ADR 0007's `planLanding`, with H the checkpoint's `HEAD`, T its tree, L what the
   last landing to that branch pushed): the agent's own commit when its tree is T; else T committed
   on H, on L, or on both, so every push fast-forwards from L and the agent's commits are never
   rewritten. Nothing new, or no change at all, ends it as `nothing`. Mend's commit is the owner's
   (their name, and `<person id>@users.mend.invalid`, since a person in Mend has no email yet), dated
   when the landing was asked, so it is the same commit when made again; it is kept on
   `refs/mend/landed/<session>/<n>`, by compare-and-set.
4. **The push**, to `refs/heads/mend/<name>` only, never the session's branch, never the project's
   default branch, never `+`: a repository that is a path on the server's machine fetches the
   commit from the server's repository itself (`git fetch`, hooks off, objects checked), which moves
   a branch forward only. That fetch runs with the server process's own umask, not the `077` of
   the server's repositories, so a repository a group shares stays readable to it. A branch with commits the landing lacks refuses it, saying to land under
   another name. A repository reached by URL is pushed to with the Git login of the person
   landing, over HTTPS only (Phase 4.2b, `docs/blood-git-logins.md`, "PR 3").

One landing of a session at a time (a unique index); a second gets `another landing of the session
is under way`. A server killed after the push and before its record runs the push again, finds the
branch at the commit, and records it.

## Scenarios from today's code

From Mend `bb38dddb`: ADR 0007, `apps/api/src/landing-*`, `automatic-landing*`, `owner-landing*`,
`workspace-landing*`, `routes/landing*`, `packages/landing`, `packages/store/test/landing.test.ts`,
`packages/db` checkpoints and landings, `packages/sessions` turn checkpoints, and the CLI's landing
tests. Each is ported here as a test, or listed as not applying, with why.

Ported:

- Who lands. `refuses a teammate even under shared control, before anything moves`, `refuses an
  organization owner on a member's session`, `lands only for the change's owner, never for a
  teammate who joined the worktree`, `takes the change's owner from the worktree's first session`,
  `lands only for the owner, and records nothing otherwise`, `does not start for a change with no
  owner`, `prints the server's refusal when the caller does not own the session`: the change's
  owner is the worktree's first session's owner, written once; anyone else reads no such session
  (as for discard), before anything moves.
- Caught up. `waits for the executor's captures and lands nothing while they are behind`,
  `neither lands nor calls the change empty while the captures never catch up` (its manual half):
  unknown is not caught up; a landing takes a capture made after it was asked, or the final save of
  a stopped workspace, and nothing older.
- What is committed. `writes nothing when the agent committed everything`, `commits only the
  leftovers on the agent's commits, as the owner, leaving the worktree be`, `commits the whole
  change on the base when the agent committed nothing`, `builds on the last landing while the agent
  never commits, and says when nothing is new`, `joins the last landing and the agent's commit after
  the agent commits, and fast-forwards`, `goes on from the agent's head when it builds on the last
  landing`, `pushes the agent's head when it already has the tree, else commits the tree on it`,
  `is nothing new when the agent added nothing past the last landing and the tree is its`, `commits
  on the last landing when only the worktree moved, so the push fast-forwards`, `joins the last
  landing and the agent's head when the agent committed beside it`, `records no commit when the
  agent's commits already hold the checkpoint`, `builds each landing on what the last one pushed`,
  `neither builds on nor reuses the branch of a landing that pushed nothing`, `judges nothing new
  against the branch being pushed`, `says nothing is new since the last landing, and records
  nothing`: `landing.plan`, pure, with H the checkpoint's `HEAD`, T its tree and L what the last
  landing to that branch pushed.
- Where it goes. `keeps the landed head under Mend's own namespace`, `keeps the latest landed head
  under Mend's own namespace, never the agent's branch`, `pushes fast-forward, creates the branch,
  then updates it`, `refuses to push over commits origin has and Mend lacks, and never forces`,
  `stops when origin's branch has a teammate's commit, and leaves origin as it was`, `refuses a
  branch name git would not accept`, `refuses to push to the default branch or the pull request's
  base` (the project's default branch and the session's own), `surfaces a protected-branch refusal
  in the remote's own words`, `leaves a remote it cannot reach as a git failure, not a refusal`,
  `reads push --porcelain ref lines and the remote's own lines`: `refs/mend/landed/<session>/<k>`
  and `refs/heads/mend/<name>`, no `+`, no force.
- Two at once and half done. `a competing landed-ref CAS retains the winner and refuses the losing
  real commit`, `a failed index write leaves its immutable pack orphaned and publishes no landing
  pointer`, `a landing commit the store could not keep reports a readable commit error`,
  `create: concurrent writers of one ordinal — exactly one row, the rest are answered with it`, `a
  taken ordinal is the typed conflict carrying the standing row`: one landing of a session at a time
  (a row in Postgres), each step safe to repeat, and the ref updates compare-and-set.
- Records and words. `lands for the owner with their options, and audits it`, `audits a refused
  landing too`, `answers 409 ... for nothing new`, `answers 409 when the session has no change to
  land, and audits nothing`, `records each landing with the facts its outcome has, newest first`,
  `stops at a failed checkpoint and records it without one`, `stops at a failed commit and records
  the checkpoint it took`, `records a refused push in the remote's words`, `records a push that
  could not run as failed, with nothing pushed`, `records credentials that could not be resolved as
  a failed push` (the one refusal for a URL), the CLI's `takes the session and every flag by name`,
  `refuses a missing session, a second one, an unknown flag and a flag with no value`, `takes an id
  prefix first`, `says when a word is ambiguous or matches nothing`, `states each outcome`, `prints
  the commit Mend wrote ... and every observed fact`, `marks a refusal and a failure as not reached`,
  `exits 1 on a refused push and says it in the remote's words`, `asks origin nothing for a branch
  the owner names`, and `packages/domain`'s fact lines (`never renders a verdict`, `refuses a shape it
  cannot read`): `GET /sessions/{id}/landings`, `mend land` and its words.
- Checkpoints. `names the turn it ended, and is confirmed when nothing came after`, `says so when the
  next turn was sent before it was taken`, `is confirmed when the next turn waits unsent`,
  `reads only the exact checkpoint/worktree capture association and loses it when retention deletes
  the capture`: a checkpoint at each turn's end, named for its turn, and `capture_needs` while it is
  derived.

No longer apply:

- Pull requests, review tours, `gh`, adopted pull requests and forks (`landing-tours`, the PR halves of
  `routes/landing`, `packages/landing`, `packages/domain`): left for later.
- Automatic landing (`automatic-landing*`, intents, Slack, per-project switches): left for later.
- Multi-repo landing (`owner-landing*`, `landing across`): projects with one repository only.
- `mend pull` and `Landing.bundle`: not in this step; the landed branch is in the project's
  repository, where `git fetch` takes it.
- The in-workspace `mend land` (`workspace-landing*`, `workspace-land`), shared control and
  teammates' sessions in another's worktree: a Blood session has one person; there is no shared
  control yet.
- HTTPS-to-SSH rewrites, Mend keys and bridges (`landing-push`): brokered Git logins, Phase 4.
- `changeStandingOf` and removal on "landed on origin" (`landing-state`): a workspace goes once its
  work is saved (step 5), whatever was landed.
- Checkpoint restore (`checkpoint-restore`) and a checkpoint's Stop provenance: not in this step.
- The agent's own pushes (`session_git_ops`): Blood records no git transport of the workspace.

Decided differently from today: a checkpoint's tree is what `git add -A` stages against the
workspace's own index, so a tracked file that matches a `.gitignore` is in it (today's empty
temporary index left it out), and its parent is the workspace's `HEAD`, as the design says, not the
previous checkpoint. A landing killed after its push and before its record no longer blocks the next
one: the push is asked again, finds the branch already there, and the record is written.

## The server's repositories, and retention

One bare repository for each project and object format, and one for each shallow session, under
`--repos DIR`, else `MEND_SERVER_REPOS`, else `<store>/git` for a store on disk, else, with
`--store s3`, `repos` beside `--store-key-file`, which is the server's own as these are; the server
says where at start. A server that keeps saves always makes checkpoints: one that cannot make the
directory refuses to start and names `--repos`. A server with no store makes none, and `mend diff`,
`mend checkpoints` and `mend land` say so and what to set. Its git is `MEND_SERVER_GIT` or the
first on its `PATH`, and the server says at start which git it found, or that it found none. Each
run of it has its own deadline (`timeout -s KILL`, ten minutes, a minute for a diff) and its
output bound.

- **Not sealed.** The store holds only ciphertext (step 3), but these repositories hold the
  projects' code as git does, on the server's disk, never in the bucket: what a diff or a landing
  is made from. They are the server's user's alone (its git runs under `umask 077`, the
  repositories `--shared=0600`, the directory 0700), and are backed up, or lost, with the server's
  machine. A lost one loses its past checkpoints' commits (and diffs against them); the next
  checkpoint of each session takes the workspace's objects in again from the saves (a cache that
  remembers what was lost is found out by `index-pack`'s link check and forgotten). Landings
  already pushed are in the projects' repositories.
- **What is in it.** Every object of every workspace's repository of the project, once: a pack or
  loose-object directory already taken in is known by its bytes and not read again, and objects
  the repository has are never written twice. Then the checkpoints' blobs, trees and commits, and
  the landings' commits.
- **Refs.** `refs/mend/checkpoints/<worktree>/<n>`, `refs/mend/landed/<session>/<k>` and
  `refs/mend/base/<session>`, nothing else. `HEAD` names a branch that never exists.
- **Its size.** The workspace's repository once, plus what checkpoints add: the files of each
  checkpoint that git had not seen, and a tree for each changed directory. The 50,000-file
  repository below took its packs once; a one-file change added six objects.
- **`gc`.** The checkpointer's sweep, every ten minutes, runs `git gc --auto` with git's own
  thresholds (6,700 loose objects, 50 packs) and `gc.pruneExpire` at two weeks, so an object a
  derive is writing is never pruned under it.
- **When a session's captures go.** A checkpoint needs no capture once its commit is made: its
  `capture_needs` row goes in the same transaction that records the commit, and retention
  (`docs/blood-capture-step6-retention.md`) keeps every capture that has a row. A `mark` then ages
  as an `auto` capture does; finals and heads stay for the session's life. A capture a turn named
  and retention already took is a checkpoint refused at once, with why.
- **When a session is deleted.** A landing under way makes it busy, as a running turn does; the
  words shown before the delete say that landed branches stay. Once deleted, it is never
  checkpointed or landed again, and the sweep counts it as gone: its refs, and its own repository
  if it was shallow, go at the next sweep. The purge, once its workspaces are removed, deletes its
  checkpoints, needs and landings with the rest. Whichever comes first, and with the server killed
  between them, nothing is left: a sweep after a purge finds refs whose rows are gone, and a purge
  after a sweep finds no ref to leave. `gc` then takes their objects after the two weeks. The
  derive cache is the project's, by content, and stays.

## What the tests show

`pkg/gitdata` (`git_tests.blood`, tag `git`, and untagged): object ids against `git hash-object` in
SHA-1 and SHA-256 repositories; trees against `git mktree`; the index of versions 2, 3 and 4 and of a
SHA-256 repository against `git ls-files -s`, with `assume-unchanged`, `skip-worktree`,
intent-to-add and conflict stages, and every byte changed in turn refused or read; packs git writes
fed in random pieces, and cut, flipped or lying ones refused; the server's packs taken by `git
index-pack --strict`; loose objects; configs against `git config --list`; ignore patterns against
`git check-ignore`, at random; ref names against `git check-ref-format`, at random; the names fsck
refuses; `convert.c`'s line endings and `ident`; and a fuzz test of every parser (`blood test
pkg/gitdata -k fuzz --fuzz 60s`, which the `capture` job runs).

`pkg/gitrepo` (tag `git`):

- **Every repository state the capture suite makes** (`git-states.sh`: a merge, a rebase, a
  cherry-pick and a bisect in progress, stashes, a submodule, a linked worktree, LFS, SHA-256,
  shallow and grafted clones, nested repositories): the checkpoint's tree is what `git add -A &&
  git write-tree` stages with a copy of its `.git` on the same files, and its parent is `HEAD`; the
  repository with a `filter=shout` that must run, and hooks that must run, ran neither; reftables,
  a `.git` file that points outside, and a nested repository with no commit are refused, as
  expected and saying why; `git fsck --strict` finds the server's repositories whole.
- **Random repositories**: files, directories, symlinks, modes, odd names (spaces, a leading `-`,
  a trailing space, `#`, UTF-8 and bytes that are not), `.gitignore` and `.gitattributes` at several
  depths, `core.autocrlf` and `core.filemode`, commits, changes after them, deletions, tracked
  files that are ignored, `assume-unchanged`, `skip-worktree`, intent to add, an embedded
  repository, SHA-256 and unborn repositories. 40 seeds of 4 repositories each were run here (`blood
  test pkg/gitrepo -k random --seeds 0:40`); a failure prints its seed and the script that made the
  repository. It found that a symlink's blob was named and never written, and that loose objects
  were packed one fan-out directory at a time, so a tree could name a blob of a later pack.
- **The checkpoint after a one-file change** reads the root, `.git` and the two directories on the
  file's path, and not the other 63.
- **Hostile captures**: a `.git` with hooks, `core.fsmonitor`, `core.hooksPath`, clean and process
  filters, `diff.external`, `core.sshCommand`, an include and alternates: nothing ran (no marker
  file was made) and nothing outside was read, and the checkpoint is refused because `HEAD`'s
  commit is only in the alternate. A symlinked `.git`, a `.git` file pointing outside, a `HEAD` of
  `ref: refs/heads/../../../../../etc/passwd`, a `HEAD` that is a symlink to `/etc/passwd`, a
  branch ref that is a symlink, and a `HEAD` that is not a ref are each refused or read as git
  would, in words. A submodule whose `.git` points nine directories up keeps the index's gitlink.
  Packs that say 5 bytes and hold 120 MB of zeros, say 120 MB, hold a delta whose result is 2 GB,
  or name three objects and hold one, are each refused before git sees them, in well under a
  second, and the server's repository stays whole. `.GIT`, `git~1`, `.g\u200cit`, a symlinked
  `.gitmodules` and a 110 MiB file refuse the checkpoint, naming the path. A loose object that lies
  is left out and said; a tree a thousand directories deep derives as git's; a `.gitignore`
  pattern of twenty-two `*` matches at once, as git's wildmatch gives up early on it too.
- **The push**: into a repository on the machine, fast-forward only, a branch that moved never
  forced, only `mend/` branches, `main` never moved; to a URL, refused without a login in the words
  above, and with one, pushed to a `git daemon` of the test's own, fast-forward only. What it writes
  into the project's repository is readable as the server's umask (022 here) says, and nothing of
  the server's own repository is readable to anyone else (`run_tests.blood`).
- **How git runs** (`run_tests.blood`): a program that says `y` for ever is stopped at a 1 MiB
  bound within a second, leaving no file; one that sleeps is ended at its one-second deadline and
  is gone; `index-pack`'s words of no space, no memory, no permission, an early end or a deadline
  are tried again, and only a bad or missing object refuses.

`pkg/store` (`checkpoints_tests.blood`, tag `db`): a mark or final save of `repo` gets its rows in the
register, an automatic one and another chain's mark none; the need goes when the checkpoint is made
or refused, not when it fails for now; another person reads none of it; a capture gone before its
checkpoint refuses it. One landing of a session at a time; a mark heard only from the session's
node; each step taken once, so two lookers move it once; a person's landing moves the idle clock,
and the mark, the checkpoint and the steps after it do not. With retention
(`retention_tests.blood`): a mark the guard sends back `again` writes no checkpoint and no need,
and the same mark committed writes both; a capture named only in `capture_needs` survives a pass at
eight days old and goes at the next one after its row goes, as does a mark once its checkpoint is
made; a landing under way makes a session busy for deletion, in words; a deleted session is not
landed; its purge leaves no landing, checkpoint or need. `capture.retain`'s own tests
(`retain_tests.blood`) show a mark nothing needs thinned at 24 hours and dropped at 7 days as an
`auto` capture is, and one that is needed kept whatever its age.

`apps/mend-server` (`landing_tests.blood`): ADR 0007's plan in every case, and the names a landing
takes. `landing_e2e_tests.blood` (tags `db`, `landing`): the real server with a store, a real node,
Docker workspaces and the scripted Codex.

- **A checkpoint at each turn's end is git's tree there, its diffs outlive the workspace, and `mend
  land` lands it as the owner.** The agent commits, edits after, adds, ignores, tracks an ignored
  file, makes a symlink, an executable and a non-UTF-8 name. The second turn's checkpoint is the tree
  real git stages in the workspace with a copy of its index, on its `HEAD`, naming `main`. The
  session's diff holds all of it but the ignored file; each turn's diff holds that turn's. Another
  person reads no checkpoint or diff and lands nothing (404). `mend checkpoints` and `mend land`,
  run as a person types them: a name Mend refuses is refused in words; the landing lands on the
  agent's commit, as Ada; real git clones `mend/feat-x` with the work; `git fsck --strict` finds the
  project's repository whole; `main` never moved; landing again says nothing new. Then the session
  is stopped and its workspace removed: the diff is byte for byte the one before, a landing takes the
  final save and finds nothing new, and the server's repository is whole.
- **Landings asked twice at once, killed at each step, onto a branch that moved, while a turn runs,
  just after the work changed, and while the machine is frozen.** The second at once is refused; the
  first lands to `mend/s-<8>` with Mend's commit. The server killed after the landed ref and before
  the push, and after the push and before its record, each started again: each lands once, the
  branch at its commit, one landed ref each. A teammate's commit on the branch: the landing is
  refused, saying to use `--as`, and the branch stays at the teammate's commit. A landing while a turn
  runs is refused. Work written a moment before a landing, inside the guest's quiet time, is in what
  lands. The node frozen with SIGSTOP: the landing fails, saying the machine is not connected; thawed,
  the next lands. `main` never moved, and both repositories are whole.
- **A shallow session, a pack of a new generation, and deletion**
  (`landing_delete_e2e_tests.blood`, tags `db`, `landing`). A second session of the project makes
  its repository a shallow clone at the commit both started from: its checkpoints and landing go to
  a repository of its own with the `shallow` file, the project's has none, and the first session's
  checkpoint still has its whole history (its commit count is the workspace's and one). Every pack
  of the project is then renamed to generation 1 and its row says so: the next checkpoint, which
  names them, is made and lands. A landing under way (its machine frozen) makes the session busy
  for deletion, and the words say landed branches stay. Deleted with its machine still frozen, so
  that nothing can be purged, the server is killed and started sweeping often: the session's refs
  go before its purge; thawed, its workspace goes, it is purged, and no landing, turn, worktree,
  checkpoint or need of it is left, while its landed branch stays. Then the shallow session is
  deleted and purged before the first sweep, and the server killed before one runs: its repository
  is still there; started again, the sweep removes it.
- **After a move to another machine** (`resume_tests.blood`, tag `resume`): node B's turn makes a
  checkpoint that is git's tree there; the session's base is still the commit it started from on
  node A, so its diff holds both nodes' turns; a landing lands with node B's work in it, and `main`
  never moved.
- **After `mend recover`** (`recover_e2e_tests.blood`, tag `recover`): once the owner goes on
  without the files of a lost pack, or from an earlier capture, node B's next turn makes a
  checkpoint that is git's tree there; the session's base is still node A's first commit, and the
  diff against it holds what node B has and not what was lost.

Each fault guarded against failed first, here: the server could not run git with no `PATH` (`git:
not found`, behind `/usr/bin/git` on Ubuntu); a landing's mark waited until Codex went idle, so
marks came after the 20 s the test gave them; a named landing became the next one's default branch;
`git fetch --quiet` hid its `rejected (non-fast-forward)`, so a moved branch read as a git failure;
a register of a mark wrote no checkpoint row; the loose objects of a 50,000-file repository were
read one store request each (50,789 of them). After the review and the join with retention, each of
these failed against the code before it: git's output was kept whole and only then measured (the
1 MiB run went on to its 60 s deadline); a full disk or no memory refused the checkpoint for good;
a landing in a group's repository wrote objects only the server could read; a landing under way did
not make a session busy for deletion, a deleted session could be landed, and its purge left its
landings; a person's landing left the idle clock where it was; and the purge wrote columns
migration 5 drops.

## Measured

On this 32-core machine, the real server, a node and a Docker workspace
(`landing_measure_tests.blood`, tag `measure`). On S3, `tooling/tcp-delay.py` adds 40 ms to every
round trip to the S3 stand-in (Versity, over TLS), and counts the connections. "Turn end to commit"
runs from the turn settling to the checkpoint being made, the mark's save and ship and register in
it; "derive" is the server's own time for the commit.

| | Small repository (10 files) | 50,000 files, first checkpoint | After a one-file change | 50,000 new small files | 50,000 new directories |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **Disk store**: turn end to commit | 760 ms | 2,523 ms | 254 ms | 2,776 ms | 6,055 ms |
| derive | 121 ms | 589 ms | 104 ms | 1,551 ms | 4,671 ms |
| store reads | 32 ranges | 2 whole packs, 28 ranges | 30 ranges | 3 whole packs, 37 ranges | 7 whole packs, 32 ranges |
| directories read, and from the cache | 1, 0 | 502, 0 | 3, 499 | 502, 1 | 50,252, 2 |
| files hashed, and stat-clean | 6, 0 | 1, 50,005 | 2, 104 | 50,001, 5 | 50,001, 5 |
| objects written | 3 | 3 | 6 | 50,504 | 100,254 |
| server peak memory | 15 MiB | 135 MiB | 141 MiB | 252 MiB | 338 MiB |
| **S3, 40 ms round trips**: turn end to commit | 10,088 ms | 14,375 ms | 9,584 ms | 14,375 ms | 17,906 ms |
| derive, and of it the store's reads | 6,758 ms, 7,871 ms | 9,247 ms, 7,659 ms | 6,772 ms, 7,889 ms | 10,349 ms, 10,010 ms | 12,519 ms, 9,274 ms |
| connections to the store through the delay | 97 | 95 | 89 | 114 | 106 |
| server peak memory | 19 MiB | 143 MiB | 143 MiB | 238 MiB | 341 MiB |

(The store's time can exceed the derive's: it is counted from when each read was asked. The last
two columns follow the third in one session, so the 50,000 new directories also take in the
101,012 loose objects the test's own `git add -A` of the previous columns left in the workspace.)

What limits each: on disk, the 50,000 files are 502 directory objects (two packs read whole) and
the workspace's 50,504 loose objects read as data, checked by their ids and packed; every tracked
file is stat-clean, so no file is read. A first version read each loose object with a request of its
own: 50,789 reads and 12 s on disk, which over 40 ms would have been half an hour; read in batches of
4,096 the store answers from two whole packs. On S3 every checkpoint is about 30 reads one after
another, each a new TLS connection to the stand-in (it closes every connection), about 240 ms each:
the reads, not the derive, are the 7 s. Reading a level's directories in one ask is done; reading
the root's `.git` (config, `HEAD`, index, `objects`) side by side, and keeping connections to a store
that keeps them, are what would cut it further.

The review asked for the last two columns, and they were slow: 132 s for the 50,000 new files and
266 s for the 50,000 directories. Not the derive (40,000 new files derive in 0.8 s against a store
on disk with no database), but the server around it: the derive cache wrote one row a statement
(now 4,096), each object's frame was cut from a pack held in the shared reader (now each pack is
taken once an ask), and the lookup of where objects are had come to read every object of the packs
named, once retention indexed `capture_objects` by pack (now by the primary key, a key at a time).

The second checkpoint reads the directories on the changed file's path and not the tree: 3
directories read, 499 from the cache, the index read again (it changes with every `git add`), and
no file but the changed one hashed.

## What is not covered yet

- Real git in a copy of the workspace is the ground truth, with the same files and index. Where git
  compares ctime, inode, device or owner, a capture cannot: a file changed with its size and mtime
  put back is taken as unchanged. `core.safecrlf=true` (git dies on an irreversible conversion) is
  not followed: the conversion is made. `core.ignorecase`, reftables, split and sparse indexes are
  refused, not read.
- A landing to a repository reached by URL goes over HTTPS with a Git login (Phase 4.2b); git's
  own push is tested against a `git daemon` of the test's own, and the whole of it end to end in
  `gitpush_e2e_tests`.
- The server killed in the middle of a derive is covered by what makes a derive safe to repeat
  (packs given to `index-pack` whole or not at all, refs by compare-and-set, the row written last),
  not by a test that kills there.
- Measured on Docker only, and on S3 through a stand-in that keeps no connections.
- A session whose workspace becomes shallow after its first checkpoint moves to a repository of
  its own from then on; its earlier checkpoints stay in the project's, so a diff across the move
  says the commit it started from is not in its repository, and a landing after the move commits
  its tree on the agent's `HEAD` rather than on what the last landing to that branch pushed. The
  other way, a shallow session made whole again, stays in its own.
- The server killed in the middle of a sweep: each ref goes by compare-and-set and a session's own
  repository whole, so a sweep run again finishes it; not killed there by a test.
- `mend diff` of more than 16 MiB says so and gives none of it; there is no paging.
- Landing is not yet a turn's step (automatic landing), opens no pull request, and covers one
  repository per project. The web console has none of it.
- Retention itself is the other half of step 6: until it runs, every capture stays.
