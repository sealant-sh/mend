# capture.disk

Reading a directory into the format of `capture.format`, writing one back, and a store in a
directory. The Linux calls are `src/disk.c`, behind `Sys`; nothing else here touches C.

## Reading (`capture`)

- Every name is opened relative to its directory's descriptor with `O_NOFOLLOW`, and a directory
  with `O_DIRECTORY|O_NOFOLLOW`, so no link is followed and a directory swapped for a symlink while
  it is read leads nowhere. No call takes a path longer than one name, so `PATH_MAX` does not apply.
  The walk keeps its own stack: a tree 4,096 deep does not take the thread's.
- A file: `lstat` from the listing, open, `fstat` (the same inode, or look again), read only its
  data (`SEEK_DATA`/`SEEK_HOLE`), `fstat` and `lstat` after. Equal before and after, it is taken; else
  read again, three times in all, then shipped marked torn and read again next time.
- The change key is size, mtime, ctime, inode, device and mode. A file whose ctime is within 2 s of
  the start of its read is marked racy and read again next time whatever its key says.
- A name it cannot read is never a deletion: an automatic capture carries what was last read of it
  (the content of a file, the tree of a directory), marked unread, with its mode now; one never read
  is marked absent and left out of a restore. A final capture fails `Unreadable`, naming each.
- Hard links are grouped by inode in one capture; the second name is not read again.
- A git directory (one holding `HEAD` and `objects`) is read in three parts: everything but
  `objects` first, then `objects` with `pack` last. Then the first part is listed and `lstat`ed again:
  if nothing there changed, the read is a snapshot of an instant, since git writes objects before
  anything names them, and a repack writes its new pack before it removes what it replaces. A loose
  object gone before it was read is in a pack listed after it; a pack gone before it was read makes
  the pack directory be listed again; a loose-object directory removed after it was opened is gone.
  A git directory that does not settle in three rounds is marked torn, with the last whole read of it
  beside it (`whole`), which a restore takes. Nothing in it is skipped by its name, lock files
  included: a lock that lasts a whole round is the repository's state.
- New objects are compressed in batches of 16 MiB, at most four at once (`Options.workers`, half
  the cores), and packed: chunks in data packs, directory objects and chunk lists in their own, each
  written once it holds 16 MiB. The manifest names every pack an object of the tree is in, and is
  written last. An automatic capture whose tree is its parent's writes no manifest
  (`skip_unchanged`).
- **Chains** (`select.blood`): `Options.select` says which names of the root are the capture's.
  `Source` is a repository without its build directories (a directory named `node_modules`, `dist`,
  `build`, `target`, `.turbo`, `.next`, `.output`, `.cache` or `coverage` outside a git directory);
  `Bulk` is those directories, under skeleton entries for the directories that lead to them; `Home`
  is the agents' sessions of a home without their logins. The tables are today's.
- **Hard links.** A group keeps the number its last capture gave it while that name is the same
  inode, a file alone now included (after a restore its other name, in pnpm's store, is gone), and
  is otherwise numbered from its inode. With `keep_shared` a capture lists
  its files of more than one name (`Snap.shared`); a capture of another chain of the root given them
  as `peers` names, for each of its files that is one of them, that path (`link`).
- **Memory.** The change index is kept one directory at a time, encoded, and only the directories
  on the walk's stack are decoded; the hard-link table keeps each first name's record encoded. On
  next.js with its pnpm install (258,000 entries) a first capture peaks at 344 MB and one with
  nothing changed at 228 MB, from 875 and 491.

## Writing back (`restore`)

- First, before anything is written: the manifest (its id, its version), every pack it names (its
  SHA-256 against its key, a piece at a time, and its index), and the whole tree, every directory
  object as often as it is named, against the bounds: entries, depth, hard-link groups that are one
  file, extents inside their file, and chunks that are in the packs at the size named.
- Then directories (made `0700`, or given `u+rwx` if an earlier run left one at `0000`) and files,
  each written to a fresh name made with `O_EXCL` and renamed into place, its mode and mtime set on
  the descriptor. Each chunk is checked against its key as it is written, and 4 KiB blocks of zeros
  are left as holes. Then symlinks, then hard links (to a fresh name, renamed over), then each
  directory's mode and mtime, deepest first, the root's last.
- Over an earlier restore cut short (`resume`): names the capture does not have are removed
  (directories with all in them, never through a link), and a file is kept only if its bytes hash to
  the capture's chunks and its holes read as zeros.
- Every name is one component, made relative to an open directory, so whatever the capture says
  nothing is written outside the root. An error names the path.
- `RestoreOptions.select`: a name that is not the chain's is neither written nor removed, and a
  directory the chain only passes through gets back the mode and mtime it had. `uid` and `gid`:
  everything written is given to them, owner before mode. A file with a `link` is linked to that
  name when it holds exactly the file's bytes (`Restored.linked` lists them: their change keys
  moved).
- It returns the change index of what it wrote, so the next capture reads nothing.

It does not fsync what it writes: a restore killed at any moment and run again ends right, and
power loss is not covered (as in the models).

## The store (`DiskStore`)

`packs/` and `manifests/`, an object per file named by its key, `0600` in `0700` directories. A put
writes a fresh temporary file, fsyncs it, renames it into place and fsyncs the directory; a key
already held keeps its first bytes. `Store` is the service the node's uploads will implement next.

## Tests

The scenarios are listed in `../format/README.md`. Trees are made with `sh` and compared with GNU
`tar` (names, kinds, modes, nanosecond mtimes, hard links, link targets, bytes, and in the sparse
test holes), `diff -r`, `rsync -n --checksum` and git. A test checks that the comparison sees each
kind of difference. Tagged `git`: real repositories in every state (`testdata/git-states.sh`) and a
tree changed all the time while it is captured (`testdata/churn-writers.sh`); they need git 2.45 or
newer and git-lfs. Tagged `slow`: 100,000 entries in one directory, and every bit flipped and every
cut in a stored capture.
