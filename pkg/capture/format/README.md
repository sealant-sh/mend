# capture.format

The one capture format of `docs/blood-capture.md`: chunks, packs, directory objects and manifests,
with an encoder that has one encoding for each value and a decoder that refuses every other one.
It is pure (`caps: []`); compression is `czstd`, hashing is Blood's SHA-256 (measured below).
`capture.disk` reads a directory into it and writes one back; `apps/mend-capture` runs both by
hand.

## The format

All integers in CBOR are in their shortest form, every length is definite, and no tag, float or
simple value is allowed. A map has small unsigned keys in increasing order, and a field at its
default (zero, empty, absent) is left out: the decoder refuses one written at its default, an unknown
key, a key out of order, and bytes after the value.

- **Key**: 32 bytes. An object's is the SHA-256 of its kind as one byte (0 chunk, 1 directory, 2
  chunk list), then its uncompressed bytes. The kind keeps a file that holds a directory object's
  bytes apart from it: an empty directory is the one byte `0x80`. A pack's or a manifest's is the
  SHA-256 of all of it.
- **Chunk**: FastCDC 2020 with sealantd's parameters: 256 KiB minimum, 1 MiB average, 4 MiB
  maximum, normalization level 1, the gear table of destor (`GEAR[i]` is the first 8 bytes, big
  endian, of MD5 of 64 bytes of `i`). A file of 256 KiB or less is one chunk and read once.
- **Pack**: the zstd frames of its objects in key order, then the index, its length as 4 bytes big
  endian, then `MENDPK01`. The index is a CBOR array of `[key, kind, size, compressed]`; offsets
  follow from the order, so objects cannot overlap or leave gaps. Each frame is one zstd frame that
  declares its content size, with no dictionary, no checksum and a window of at most 4 MiB.
  At most 64 MiB in all and 1,048,576 objects.
- **Directory object**: a CBOR array of entries sorted by name bytes, at most 1,048,576 entries and
  64 MiB. An entry is a map: `0` name, `1` kind (0 file, 1 directory, 2 symlink), `2` mode
  (`st_mode & 07777`), `3` mtime seconds (signed), `4` nanoseconds, `5` size, `6` extents,
  `7` chunk-list key, `8` child directory, `9` link target, `10` hard-link group, `11` flags (1 torn,
  2 unread, 4 absent: unread and never read), `12` the last whole directory of a torn `.git`, `13`
  for a file, the path from the root of a name of the same file in another chain of that root
  (`link`, names joined by `/`, at most 16,384 bytes). A group keeps the number the last capture gave
  it while its name there is the same inode, and is otherwise numbered from its inode, so one capture
  to the next names the same groups.
  An extent is `[offset, length, key]`; a file with more than 16 goes to a chunk-list object, so a
  directory stays small when one of its files is huge.
- **Manifest**: a CBOR map: `0` version (1), `1` worktree, `2` chain, `3` n, `4` parent, `5` epoch,
  `6` kind (0 auto, 1 mark, 2 final), `7` root directory, `8` root mode, `9` and `10` root mtime,
  `11` packs (sorted keys), `12` the heads a final save sealed, `13` how many times the capture at
  this place was rebuilt after the server refused it, so a rebuild of an unchanged tree is another id,
  `14` for a final capture the number of the person's stop it was made for. At most 16 MiB and 100,000 packs.
  Its id is the SHA-256 of its bytes.

## Bounds

Every bound is checked before memory is taken for it.

| What | Bound |
| :--- | ---: |
| A manifest | 16 MiB |
| Packs a capture names | 100,000 |
| A pack | 64 MiB, 1,048,576 objects |
| A chunk, decompressed | 4 MiB |
| A directory object or chunk list, decompressed | 64 MiB |
| Entries in a directory object | 1,048,576 |
| A name | 255 bytes |
| A link target | 4,095 bytes |
| A file's `link` to another chain | 16,384 bytes |
| A path | 4,096 components |
| Objects a capture names, over all its packs | 8,388,608 |
| Entries a capture's tree expands to | 8,388,608 |

## Scenarios from sealantd

Ported from `crates/sealant-capture/tests` at sealantd `origin/main`. Each becomes a test here or in
`capture.disk` before the code it covers. Tests that compare trees do it with GNU `tar` (names,
kinds, modes, nanosecond times, hard links, link targets and bytes), `diff -r`, `rsync -n
--checksum` and git, never with this code.

### Ported now

Round trip and metadata (`restore_metadata`, `restore_round_trip`, `round_trip`):

- Modes 0600, 0750, 0444, 0640, 0604, 0400, 04755, 02755, 01777, 0711, 0701, 0000 on files and
  directories, set after the contents, so a directory at 0000 or 0555 still gets its children.
- Nanosecond mtimes on files, directories, symlinks and the root; times before 1970 and after 2262
  (signed seconds and nanoseconds, never i64 nanoseconds: sealantd once saturated them).
- Non-UTF-8 names (`caf\xe9` and `caf\xe8` side by side), names with newlines, 255-byte names,
  non-UTF-8 link targets, symlinks to nowhere and to outside the root.
- Hard links within a directory and across directories, three names on one inode, a hard-linked
  symlink, and a group that moved: a restore over the old tree leaves the new topology.
- Empty directories, a directory's own mtime set after its children and after every link.
- An unchanged tree captures to the same root key, and a change to only a mode, an mtime or an empty
  directory changes it.
- Generated trees (names of any bytes but `/` and NUL, sizes 0, 1, each chunk boundary and several
  chunks, every mode): restore equals source, and the capture did not change the source.
- Files of 0 bytes, 1 byte, 256 KiB ± 1, 4 MiB ± 1, several GB, a 70 MiB file over two packs, and
  a sparse file of 1 TB that comes back with its holes.
- A directory of 100,000 entries.

Long paths (`long_paths`): 18 levels of 243-byte names, a path over 4,200 bytes with a file, its
hard link, a symlink and an empty directory at the bottom, all read and written with `openat`.

Reading (`read_fidelity`, `torn_objects`, `round_trip` (c)):

- No file is skipped for its name: `Cargo.lock`, `*.pid`, `state.db-shm`, a `.pack` with no `.idx`,
  `.git/lfs/objects`, `index.lock`, `.git/personal.lock`.
- A file rewritten in place with its mtime put back is still seen to change, by its ctime.
- A file at mode 0000 and a directory at 0000: an automatic capture carries the last content it
  read with the current mode, a final capture fails `unreadable` and names both, and one never read
  is left out of the restore and captured once it can be read. Unreadable is never a deletion.
- A file written all the time while it is read: lstat before and after, three attempts, then
  shipped marked torn, and read again next time.
- A stale lock file in `.git` comes back as it was: git's own files are read like any other.

Restoring over a tree (`restore_metadata` drift, `review15_delta_links`, `fresh_boot_removals`,
`review7`, `review17`):

- Over a restore cut short at every step, the result is exact, and a restore over a finished one
  writes nothing.
- Over a tree that drifted (extra and missing files, a hard link split or joined, a file swapped for
  a directory, a symlink where a directory was, `HEAD` as a symlink): exact, never writing through a
  link.
- User files named like the restore's temporary names survive; temporary names are made with
  `O_EXCL` and never reused.
- An error names the path it failed on (`restore_errors`, a parent at 0555).

Hostile captures (new, from the design): a manifest of another version, a bit flipped or a byte cut
anywhere in a manifest, a pack or an object, a name of `..`, `a/b`, empty or 256 bytes, entries out
of order or repeated, a hard-link group whose members differ, a zstd frame that expands past its
declared size, a directory that names itself, and a tree that expands without end. Each is refused
before anything is written, or at the object it damaged, naming it, and nothing is written outside
the root.

Repositories, read as files (`git_fidelity`, `ref_fidelity`, `review5` to `review11`, `e2e8_formats`,
`nested_repos`, `tracked_ignored`): in the middle of a merge, a rebase, a cherry-pick and a bisect;
with a stash, submodules, a linked worktree, LFS objects, reftable refs, SHA-256 objects, shallow
and grafted; symbolic refs and ref names that are not UTF-8; filters and hooks that must never run;
a nested repository and a bare one with a relative alternate. After a restore, `git status`,
`for-each-ref`, `stash list`, `worktree list` and `fsck` say what they said before.

Change detection (`round_trip` (b), `delta`, `staged_objects`, `dir_packs`, `resume_incremental`):

- An edit of one line in a large tree reads one file, and stores its chunks, the directory objects on
  its path to the root, one pack and the manifest.
- An append to a 9.5 MB file adds one or two chunks.
- Directory objects travel in their own packs: a tree of thousands of directories is a handful of
  packs, and a restore reads them a pack at a time.
- After a restore, the next capture stores nothing new.
- A device number that changed (a new mount) forces a read and never drops a link
  (`recovery_shared_links`).

Measurements (`node_modules_measure`, `restore_measure`, `examples/bench.rs`): a large repository
with `node_modules`, first capture, nothing changed, one file changed, and a restore.

### Later steps

- Step 2, done: cadence and file watching, the guest's own index on its data disk, the bulk chain's
  split of build directories and the boundary between two chains (`cadence`, `raw_bytes_and_aliases`
  aliases, `review12` across classes, `platform`, `people_tables`). The list is in
  `apps/mend-guest/README.md`.
- Step 3: the queue on disk, shipping, uploads in parts, the node relay, quotas, outages, the
  final save's census and its refusals (`no_loss`, `flush_modes`, `quota_refusals`,
  `small_ahead_of_bulk`, `store_outage`, `ship_multipart`, `local_dial`, `bound_put`,
  `register_refusals`, `final_seal`).
- Step 4: owners mapped at restore and ACLs (`owner_map`, `restore_measure_owners`), restoring at a
  resume, a stale writer's export.

### No longer applies

- The git-aware capture and every fidelity pass of it (symref recursion, reflog-only objects,
  pseudo-refs, `rev-list` closures, three trees, `git_trees=false`, todo abbreviations, `ref_format`
  gaps): `.git` is files and the guest never runs git.
- Refusing SHA-256, shallow, grafted and reftable repositories: they are files too.
- Feature and section format negotiation, three registrars, key generations, the restage journal,
  standby placeholders and re-plans (`replan_in_flight`, `restage_crash`), presigned URLs in the
  workspace (`channel_tls`, `http_sink` minting), the helper pipes (`helper_pipes`): the mechanisms
  are gone.
- The transient-name skip list and the `.sealantd/` directory in the worktree (`daemon_dir`,
  `review17`): nothing is skipped by name, and the store lives outside what is read.
- Failing a save for git storage outside the workspace (`--separate-git-dir`, an absolute
  alternate): it is read as the files it is, and comes back where it was.
