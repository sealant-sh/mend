# mend-guest

The daemon inside a workspace. It starts processes, keeps their output, and streams it to the
host over one socket: a Unix socket in a Docker container, or vsock port 1024 as PID 1 of a
microVM.

```sh
mend-guest serve --socket /run/guest.sock --state /var/lib/mend-guest [--journal-bytes N] \
    [--proxy-socket /run/mend/net/proxy.sock [--ca /.mend-ca.pem]]
mend-guest forward --listen 127.0.0.1:3128 --to /run/mend/net/proxy.sock
mend-guest vm                         # PID 1 of a microVM: the kernel runs `/init vm`
mend-guest selftest [--socket PATH]   # drives a guest over its socket, its own or a running one
mend-guest probe --socket PATH        # 0 answered, 3 refused, 1 unreachable
mend-guest probe --vsock CID:PORT     # the same from inside a microVM
mend-guest connect --socket PATH      # joins stdin and stdout to the socket, byte for byte
mend-guest connect --vsock PATH [--port N]  # the same through Cloud Hypervisor's vsock socket
```

`connect` is how a host reaches a guest in a container: `docker exec -i -u 0` runs it beside the
guest as root, and the host speaks the protocol over its pipes. The socket itself is never opened
to the container's other users.

## What holds

- **Journal first.** Output is written to a per-process journal under `--state`, then sent. A
  client attaches from the sequence after the last one it saw and gets the rest, with no gap and
  no repeat. The journal keeps two segment files, `--journal-bytes` in all (8 MiB by default).
  When a reader asks for output that was dropped, the `Attached` reply counts it and a `Gap`
  event comes first. Output that could not be stored also reads as a `Gap`.
- **Processes outlive clients.** Up to 64 clients can attach to any process.
- **Exit last.** `Exited` comes after the last output: once every stream reached end of file, or
  2 s after the process was reaped if something it left behind still holds a pipe. The guest is
  a subreaper, and PID 1 in a VM, and it is the only thing that waits for children. Its own get
  their status and every other child is reaped as an orphan.
- **Groups.** Each process starts in its own session. `Signal` goes to the group. `Stop` sends
  TERM, waits for the grace period, then sends KILL.
- **Slow clients.** Output is queued for a client only while it has less than 256 KiB unsent,
  and its requests are not read past 1 MiB unsent. A client that falls behind reads on from the
  journal. Neither the process nor other clients wait for it.
- **Peers.** The socket is 0600 from the moment it exists. A peer whose uid is neither the
  guest's nor root is closed on accept.
- **Files.** `WriteFile` writes up to 512 KiB as a given user, in a child that has become that
  user, so that user's own permissions decide what it reaches. A replace writes a new file beside
  the path and renames it over, so a link planted there is replaced, never followed. An append
  refuses a link. Missing parents are made 0700. Paths must be absolute with no `.` or `..`
  parts, and modes may not set the set-user-ID, set-group-ID or sticky bits. It is how a login
  goes in without ever being in an argument or the environment.

## Saves

Steps 2 and 3 of `docs/blood-capture.md`: the workspace saves itself into a store on the guest's
own disk, queues each save to ship, gives the node the oldest when it asks, and a new workspace
comes back from a save.

- **The queue** (`queue.blood`): `chains/<chain>/queue`, one file written whole and renamed, by
  `capture.Queue`'s rules. Its newest entry is the chain's head. The daemon is its only writer: a
  save worker plans where its capture goes from the queue as it read it, and the daemon commits
  the plan only if the queue still puts it there; a save that folded into the newest entry while
  the oldest shipped is dropped and saved again. With nothing shipping, saves fold into the newest
  entry, so the queue stays at two.
- **Shipping** (`ship.blood`): `Next { bulk, wait_ms }` answers the oldest capture of the build
  chains or of the others (`Queued`), at once or once there is one, or `Idle`; `Shipped` takes the
  server's answer. `Taken` and `Held` take it off the queue; `Missing` and `Damaged` (an object of
  this store that is not its key's, which is dropped) make the chain rebuild it from the disk at its
  place, every later capture folded in, before anything else of it ships; `LeaseLost` stops the
  chain shipping and keeps its queue.
- **The sweep**: once nothing runs, every manifest and pack no queue names is removed from the
  store: never a queued capture's, its parent's, or the last the server holds, nor a pack one of
  them names. `Saves` says each chain's queue, the place the server last took, and whether it is
  fenced or waits for a rebuild.
- **A final save asked again**: one that worked answers the same heads; one that failed runs again,
  its processes still stopped. While frozen, the only save that runs is a rebuild the node asked
  for; a rebuild that folds a final save is a final save itself.

- **What is kept** (`Keep`, kept across a restart of the guest): three chains. `repo` is the
  repository without its build directories; `bulk-<platform>` (`linux-x86_64-gnu`, the libc of the
  workspace's own userland) is its build directories, any directory named `node_modules`, `dist`,
  `build`, `target`, `.turbo`, `.next`, `.output`, `.cache` or `coverage` outside a git directory,
  under the directories that lead to them; `home` is the agents' sessions in the user's home:
  `.codex`, `.claude`, `.pi/agent`, `.local/share/opencode`, `.gemini/antigravity-cli` and
  `-acp`. The tables are today's (`capture.disk/src/select.blood`). Logins are never saved:
  `.codex/auth.json` and `.credentials.json`, `.claude/.credentials.json` and `.device-keys.json`,
  OpenCode's and Pi's `auth.json`, `mcp-auth.json` and `oauth.json`, Antigravity's
  `antigravity-oauth-token`, each with every `<name>.<anything>` beside it, and the machine's own
  state (Codex's `packages`, `logs_*` and `*-shm`, Claude's `file-history` and `shell-snapshots`,
  and the rest of the table). A restore neither writes nor removes them, so a new workspace keeps
  its fresh logins. A file of the repository with a second name in a build directory is kept as
  one file: the build chain's entry names the repository's path (`link`), and a restore links to
  it when it holds those bytes.
- **When** (`saver.blood`): 2 s after the last change seen and at most 10 s after the first; 30 s
  and 120 s for build directories. With nothing seen, a walk every 5 min (30 min for build directories): it is for what inotify cannot see, and costs a stat of every file, so an idle workspace costs a few CPU-seconds an hour. A failed save is
  tried again after 2 s, doubling to a minute. One worker at a time for the repository and the
  home and one for build directories, so a long first save of `node_modules` never holds up an
  edit. A save whose tree is the last one's writes nothing.
- **Noticing** (`watch.blood`): one inotify instance for each chain, a watch on each of its
  directories, added through `/proc/self/fd` of a directory opened with `O_NOFOLLOW`. Measured on
  next.js with its pnpm install (258,000 entries, 54,000 directories): 0.32 s and about 5 MB of
  kernel memory to watch everything, nothing while idle; a stat walk of it is 0.28 s each time. A
  chain whose watches run out is walked at its longest interval; lost events make it due and its
  watches start again; a write inotify cannot see (through mmap, or through a name outside the
  chain, such as pnpm's store) is found by the next walk. A missed event delays a save, never
  loses a change: every save reads the chain against its index. The limit on watches is the
  kernel's for each user: a microVM's guest raises its own to 1,048,576 at boot (next.js needs
  54,000; the default for 2 GiB is less); in Docker it is the machine's, shared by the root of every
  container, so a node should set `fs.inotify.max_user_watches` high. A chain that could not watch
  all of itself tries again every 10 minutes. A directory deeper than 256 levels is not watched,
  as adding its watch from the root down would cost the loop the square of its depth.
- **Workers.** `mend-guest save` and `mend-guest restore` run as children of the daemon through
  `/proc/self/exe`, so a save never holds up its loop. An automatic save runs at the lowest CPU
  and I/O priority with `oom_score_adj` 500, so the kernel ends it, not the agent or the guest,
  when memory runs out. Each run is named, and the daemon takes a result only of the run it
  started: a disk it cannot write fails the save (exit 75), never reads as the last one's.
- **The final save** (`Save { final_save: true }`) stops every process of the workspace with
  SIGSTOP, round after round until one finds nothing running, sparing only the guest's own helpers
  and the relays its clients come through, then saves every chain as `final` from a still disk.
  It answers `Saved` with each head, or `NotSaved` with why (`Unreadable`, `Unsettled`,
  `Changing`: a file that changed each time it was read, `ProcessesRemain`, `Disk`) and up to 20
  paths. The processes stay stopped until `Thaw` or `Shutdown`; asked again meanwhile, it answers
  the same. It runs only as the first process of its container or microVM: anywhere else every
  process it can see is not the workspace's.
- **Restore** (`Restore`) comes before anything runs: it is refused once a process has started,
  and `Start` and `WriteFile` are refused until it is done, also after a restart of the guest,
  which goes on with a restore cut short by itself. It writes the repository, then its build
  directories, then the home, over whatever an earlier run left, gives everything to the user
  (owner before mode, so a set-user-ID bit stays), and leaves each chain's index and head, so the
  first save after it reads only the first part of each `.git` (read every time, to see it
  settled) and stores nothing.
- **Where** (`saves.blood`): `<state>/capture`, 0700 and root's. `store/` is a
  `capture.disk.DiskStore`; `keep` and `restore` are what is kept and a restore not done;
  `chains/<chain>/` holds `queue`, `index`, `shared` (the repository's files with more than one
  name), `result`, and `head`, which a restore leaves for the first queue to start from. Each file is
  written to a fresh name, fsynced, renamed over the old and its directory fsynced. An index or
  head that cannot be read is said in the log and the chain is read whole again. In a container
  the state is `/var/lib/mend-guest`; in a microVM it is in the overlay on the data disk.
- **As root.** The guest reads every file whatever its mode: Docker gives the container
  `DAC_OVERRIDE`, `CHOWN` and `FOWNER` for it, which a process the guest starts
  as another user does not keep. A microVM's guest sets `fs.protected_hardlinks` and
  `protected_symlinks`, as a distribution's init does, so the agent cannot link a file it may not
  write (`/etc/shadow`) into a save.
- **Objects** (`ReadObject`, `PutObject`) move a save between two guests' stores, a part at a time;
  a put is kept only when it is its key's. `mend-node run --from OTHER` starts a workspace from
  another's saves with them.

### Measured

next.js at `canary` with its pnpm install, 258,434 entries, 2.0 GB of files, on this 32-core
machine (one save of the whole tree as one chain, `mend-capture`):

| | Before | Now |
| :--- | ---: | ---: |
| First save, peak memory | 875 MB | 344 MB |
| A save with nothing changed, peak memory | 491 MB | 228 MB |

What it went to: two full copies of the change index (now one directory's records decoded at a
time), 32 compression threads each keeping a zstd context and a 4 MiB frame (now at most four at
once, contexts shared), and two pack builders of 64 MiB (now written at 16 MiB). The rest grows
with the number of objects: the catalog of the last save's packs and the hard-link table, which a
pnpm tree fills with every file.

In a workspace, the same tree with pnpm's store beside it in the home (the store is no chain's),
through `mend-node` on this machine: Docker, and a microVM of 2 GiB. The chains are `repo` (36,452
files, 213 MB), `bulk` (130,133 files, 1.73 GB, 145,000 of them with a second name in the store) and
`home`. Times are the workers' own; a `Save` through `mend-node` adds about 0.3 s.

| | Docker | microVM |
| :--- | ---: | ---: |
| First save: `repo` | 1.4 s, 86 MB | 2.4 s, 88 MB |
| First save: `bulk` (one compression worker) | 7.9 s, 208 MB | 12.0 s, 208 MB |
| A save of all three with nothing changed | 1.6 s, 154 MB | 1.8 s, 154 MB |
| A save with one file changed (reads 32 files: the file and `.git`'s first part) | 1.6 s | 1.65 s |
| The final save after that, every process stopped | 1.6 s | 1.75 s |
| Copying the 602 MB of the save to a new workspace, and restoring it | 14.9 s, of which the restore 10.2 s at 126 MB | 23.8 s, the restore 17.6 s at 126 MB |
| The first save after the restore | reads `.git`'s first part, stores nothing | the same |
| An idle hour, every chain watched (CPU of the guest and its workers) | 6.4 s | 3.2 s |
| An idle hour with the watches run out (walked every 10 s and 120 s) | | 275 s |
| The daemon itself, every directory watched | 15 MB | |

A build beside the first save of `bulk`: `git repack -adf --window=200` of next.js on four pinned
CPUs takes 4.5 s alone and 4.9 to 5.3 s while the save runs on the same four, a save that reads and
hashes 1.7 GB. With one compression worker instead of two it was no better, so the cost is the
reading, not the compression. Saves after the first read only what changed.

A new hard link early in the pnpm tree: step 1 numbered groups in the order met and stored 31,847
directory objects (12.5 MB) again; a group now keeps its number, and the save stores one (6 KB).

### Scenarios from sealantd (step 2)

From `crates/sealant-capture/tests` and `crates/sealantd/tests` at sealantd `259578ed`. Each is a
test here, in `capture.disk` or in `mend-node`, or is listed as not applying.

Ported:

- `cadence` (`a_change_registers_within_the_quiet_period`, `continuous_writes_register_at_the_max_interval`,
  `bulk_changes_alone_produce_one_coalesced_bulk_capture`, `a_due_small_snap_is_not_delayed_by_a_bulk_build`):
  writers that never stop are saved at most every 10 s and each save restores; build directories
  have their own worker; `overflow_and_a_missing_budget_fall_back_to_polling`: watches that run out
  or lose events make the chain walked (`watch.blood`).
- `people_tables`: the sessions kept and every login and machine-state path of the tables left out,
  and a new workspace's own login and dotfiles kept (`chain_tests`, and the guest and node tests).
- `platform`: the build chain is keyed by `linux-<arch>-<libc>`, musl from `/lib/ld-musl-*.so.1`.
- `review12` across classes, `final_seal` `a_final_flush_records_the_bulk_names_of_a_tracked_inode`,
  `recovery_shared_links`: a file of the repository with a name in `node_modules` comes back as
  one inode (`chain_tests`, node tests).
- `raw_bytes_and_aliases` aliases: a write through a name outside the chain is found by the walk.
- `final_seal`, `flush_modes` (`a_final_flush_over_unreadable_work_is_incomplete_for_that_reason`,
  `a_failed_final_bulk_snap_is_not_a_complete_flush`), `raw_bytes_and_aliases`
  (`a_final_flush_seals_only_after_a_census_that_finds_no_process`,
  `a_census_that_keeps_finding_processes_leaves_the_flush_incomplete`): every process stopped first,
  rounds until none runs, `NotSaved` with why and the paths.
- `resume_incremental`: after a restore the next save reads only `.git`'s first part and stores
  nothing.
- `no_loss` (`a_restart_on_the_same_disk_resumes_the_queue_and_keeps_the_edits`,
  `edits_staged_after_a_lost_ack_survive_a_second_restart`): the guest killed at every moment of a
  save, started again, has lost nothing saved, and its next save is exact.
- `capture_before_user_code`: nothing runs before a restore ends, also over a restart.
- `fresh_boot_removals`: a restore over a tree removes only the chain's own names.
- `owner_map` (`a_root_made_capture_comes_back_writable_by_every_person` in part): what a restore
  writes is the workspace user's, modes as saved.
- `node_modules_measure`, `restore_measure`: the measurements above and in the PR.

Later steps:

- Step 3: `small_ahead_of_bulk` uploads, `flush_modes` deadlines, suspend and `pending_bytes`,
  `quota_refusals`, `store_outage`, `register_refusals`, the lease (`a_lost_lease_pauses_shipping`),
  `final_seal`'s seal on the chain, `capture_overdue` (no git runs now; a save past its bound is
  step 3's report).
- Step 4: `owner_map` for several people (`people/<id>`), `restore_measure_owners`, a restore under
  a new epoch and the stale writer.

No longer applies:

- `capture_reap_gate`: the guest runs no git; its workers are its own children and it alone reaps.
- `flush_modes` `a_final_flush_preempts_a_scheduled_bulk_build`, `cadence` `paused` builds: a
  final save kills the automatic workers and saves every chain itself; nothing is paused or resumed.
- `tracked_ignored`, `nested_repos`'s gitlink handling, the `.git/info/exclude` rule
  (`review12_fidelity` exclude tests): `.git` is files and nothing is decided by git.
- The default ACL and setgid group sharing of `owner_map`: one user owns a workspace's files here.
- The watch fence (`settle`): a save reads the whole chain against its index whatever was seen.

## In a container: the way out

A container has no network of its own. With `--proxy-socket`, `serve`:

- **Starts the forwarder**, `mend-guest forward`, a process of its own, and starts it again a
  quarter of a second after it ends. It listens on `127.0.0.1:3128` and joins each connection
  to a new one on the workspace proxy's socket, byte for byte, both ways, with a half-close
  passed on. It never reads what passes, so a program that dials the socket itself gets the
  same policy. Each direction holds at most 64 KiB; a side whose buffer is full is not read.
  It takes at most 1024 connections, as the proxy does (it raises its own open-file limit for
  that when the container allows), and closes more at once. A flood of connections here
  shares nothing with the control channel but the machine.
- **Points every process at it**, unless the process sets its own: `http_proxy`,
  `https_proxy`, `all_proxy` and their capitals to `http://127.0.0.1:3128`, `no_proxy` and
  `NO_PROXY` to `localhost,127.0.0.1,::1`, and `NODE_USE_ENV_PROXY=1` for Node's `fetch` and
  `https` (Node 22.21 and 24 or later). Also in `/etc/profile.d/mend-proxy.sh` for login
  shells. curl, git, pip and Python's `urllib`, npm, apt, cargo, Go programs and Codex read
  them. **A program that ignores them reaches nothing**: SSH, ping, plain UDP, or a tool told
  to use no proxy. In a microVM the host's rules send such a program to the proxy instead.
- **Trusts the workspace CA** in `--ca`, as in a microVM (below). A CA it cannot read or write
  stops the guest: the container ends and its launch fails.

## As PID 1 of a microVM

The node's boot disk holds this program as `/init` and nothing else. `vm`:

1. **Settings.** Connects to the host (CID 2) on vsock port 1026, the boot channel, for its
   hostname, the wall clock and the stop grace (`guestproto.Boot`), within 30 s. They hold no
   secret, and the kernel command line holds none either.
2. **Layout** (`vm.blood`, `layout()`): the image `/dev/vdb` read-only on `/mnt/image`, the data
   disk `/dev/vdc` on `/mnt/data`, an overlay with its upper layer on the data disk, `/proc`,
   `/sys`, `/dev`, `/dev/pts`, `/dev/shm`, `/run`, `/tmp` and cgroup2 in it, the data disk moved
   to `/run/mend/data` (0700), and `pivot_root` into the overlay. It never formats or repairs a
   disk: ext4 replays its own journal, and a disk that cannot be mounted stops the boot.
3. **Network.** When the host gives one (`guestproto.Net`), `eth0` gets its address and a default
   route through the host end, `/etc/resolv.conf` names the host end, and IPv6 is off. The
   workspace CA is added once to each roots bundle the image has (Debian's, RHEL's, Alpine's),
   kept as `/etc/mend/ca.pem` and in `/usr/local/share/ca-certificates` (so a rebuild of the
   roots keeps it), and every process gets `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`,
   `REQUESTS_CA_BUNDLE` and `PIP_CERT` unless it sets them (also in `/etc/profile.d`). The image's
   own roots stay. The guest never gets the CA's key or a secret. A network that cannot be
   brought up stops the boot. The guest sets no proxy variable: every connection goes to the
   workspace's proxy because the host's rules send it there.
4. **Serves** on vsock port 1024, taking connections from CID 2 alone: a process in the machine,
   root included, is refused whatever address it uses. The power button (`KEY_POWER` on any
   `/dev/input/event*`) stops it as SIGTERM does, with the host's grace. `lo` is up.
5. **Stops** every process left (TERM, then KILL), syncs the data disk, remounts `/` and the data
   disk read-only, reports `Down { synced, read_only }` on the boot channel and the console, and
   powers off.

A guest that cannot boot says why on the console and on the boot channel (`Failed`), and powers
off. The vsock, mount and power calls are in `sys.c` too: musl has no `<linux/vm_sockets.h>`, so
the vsock address is written out there.

## Layout

| File | What |
| :--- | :--- |
| `src/daemon.blood` | The event loop: one thread, epoll, every descriptor non-blocking. |
| `src/vm.blood` | PID 1 of a microVM: the boot channel, the layout, the power-off. |
| `src/journal.blood` | The journal index and what a reader gets next. Pure. |
| `src/journal_tests.blood` | Its tests and the `verify` model of readers that disconnect anywhere. |
| `src/users.blood` | `/etc/passwd` and `/etc/group` lookup. Pure. |
| `src/net.blood` | The network of a guest in a microVM, the trust of the workspace CA, and a container's proxy variables. |
| `src/forward.blood` | The forwarder of a container: `127.0.0.1:3128` to the proxy's socket. |
| `src/sys.c`, `src/sys.blood` | The Linux calls: fork and exec, PTYs, signals, epoll, sockets. |
| `src/client.blood`, `src/selftest.blood` | A blocking client and the end-to-end check. |
| `src/saves.blood` | What is saved, where on the guest's disk, and the save and restore workers. |
| `src/saver.blood` | The daemon's side: cadence, workers, the freeze of a final save, the requests. |
| `src/queue.blood`, `src/queue_tests.blood` | Each chain's queue on disk, and plans committed only where the queue still puts them. |
| `src/ship.blood` | The node's `Next` and `Shipped`, and the sweep of what nothing needs. |
| `src/watch.blood` | One inotify instance for each chain. |
| `src/saves_tests.blood` | The built guest (`MEND_GUEST_BIN`, tag `guest-bin`) in namespaces of its own: kills, writers, disk faults, hostile users. |
| `check-containers.sh` | The static build's selftest in Alpine and Debian, as a child and as PID 1. |

The messages are in `pkg/guestproto` and the frames in `pkg/wire`.
