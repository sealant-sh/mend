# A repository kept on a machine

A new start of a repository streams a pack of it into the workspace, indexed on the machine while
it comes in (`blood-starts.md`). For a repository on a forge, the clone through the proxy costs the
whole transfer again for every session: 4–12 s for 82 MiB from a real forge (estimate; 2.8–3.9 s
from the stand-in forge on the machine itself, of which about 60% is indexing). Keeping the
repository on the machine makes later starts cost about 1–1.3 s: `ls-remote`, the transfer of the
pack to the workspace, refs and checks, files.

A kept repository is a new thing on a machine: a project's code in plain files, which stays after
its sessions are gone. This page says where it is, who reads it, what it is given to, and what
removes it. Forges first, where the time is; a repository on the machine's own disk the same way.

## Built so far: the machine's own disk

The first version keeps a repository on the machine's own disk; a forge's is kept since the next
(below), in Docker workspaces first:
- What is kept is the pack a start of it made, with its index, for the set of refs that start
  read (`apps/mend-node/src/kept.blood`), not a bare repository: `kept.pack`, `kept.idx`, the set,
  when it was last used, and its SHA-1, written last, in `<state>/keep/<project>/<sha256 of the
  address>/`. A start's scratch is on the same disk, so keeping it is a rename that costs no room.
- A start whose refs are that same set streams the kept pack and its index into the workspace,
  hashed here as it is read and by the guest as it is written, and neither packs nor indexes it
  again. One whose set moved makes its pack as any start does, and keeps that one in place of the
  old one.
- Every rule below on what the machine may keep holds for it: the server's list, what drops a kept
  repository, the size limit and the margin, a damaged one dropped, one lock per pair with a
  second start going unkept.
- What it saves, measured on a CI runner (the `db` suite's `kept:` line, one run): a repository
  of 300 MiB of history, as `localclone_e2e_tests` makes it, came into the first session's
  workspace in 17,254 ms, packed and indexed as it streamed, its index 6 ms after. The second
  session of the same refs took the kept pack in 7,061 ms, its index 11 ms after: about 10 s less,
  all of it git's packing, and what is left is the stream into the guest (about 42 MiB/s there).

## Built: a forge's repository, for a Docker workspace

A start of a repository on a forge, when the server's list names it, takes it from what the
machine keeps, as the sections below say (`apps/mend-node/src/forge_fetch.blood`,
`forge_keep.blood`). **A first start costs what a start costs today, never more, and the next is
fast:**
- **The first start clones as it always has.** With nothing kept yet, the workspace clones the
  repository itself, through its proxy, and the start waits for nothing else. Once that clone is
  done, the node queues the fetch into what it keeps for the background (`kept_enqueue`), so the
  two never share the line. The price: the first pack goes over the network twice, once for the
  clone and once for the machine, once per repository and machine.
- **A later start spends 20 s on the forge at most** (`FORGE_START_MS`), the listing, the pair's
  lock and the fetch of what is new together. A lock another holds, the background's fetch, is not
  waited for. Past those 20 s, or on any refusal, it clones as today; when its time ran out, the
  background brings the rest for the next start. Measured on a CI runner against the stand-in
  forge (`keptforge_e2e_tests`, its `kept:` lines): before this change the first start at 80 MiB
  came in 13,541 ms against today's clone's 13,316, and the second in 1,484. At 300 MiB the old
  way gave the fetch up after 30 s of the forge's silence and then cloned: about 80 s against 49 s.
  The first start no longer fetches at all: what it costs now is measured below ("A first start
  costs what it cost before").
- **The background's fetch** runs on the keeper's task (`keep_images_loop`, every 2 s), one at a
  time on the machine, each the node's own child: the bridge and git, at the lowest CPU priority
  and the idle disk class (`nice -n 19`, `ionice -c 3`), within 30 minutes in all
  (`FORGE_FETCH_MS`), ended when it gets nothing for a minute. It is ended at once when the node
  stops (its stop writes `image.cancel`), when the workspace's proxy goes (the workspace removed:
  a session deleted, or the machine removing it), and when the server's list stops naming the pair
  (its owner lost access, the project went, its last session here deleted). A session's stop is
  not one of those: it makes its final save and leaves its workspace, and the workspace's proxy,
  as they are until the workspace is removed, so a fetch in the background goes on through it.
  Each is looked at every second (`fetch_ended`), through the listing and the fetch alike.
  What it cannot end half way is the pack of a later set (`pack-objects` of the listed ids from the
  kept repository, then `index-pack`), so it is not begun once anything says to end; a node stopped
  while one runs waits for it: seconds for most repositories, and at the 2 GiB limit about as long
  as git takes to pack that much (300 MiB of incompressible data takes 16.9 s on 32 cores here, so
  on the order of two minutes, longer on a slower machine). A first fetch's pack is never made
  again, so this wait is only ever for a set that moved. Its pids are in the node's record
  (`keep/.fetching`) while it runs; a node that died leaves it, and the next start of the node
  ends each process that is verifiably that one (its `/proc/<pid>/cmdline`, through a pidfd,
  `kept_fetch_clear`), never by a name or a parent's pid. A fetch that ran out of its own time is
  remembered for a day; one the node ended (its workspace gone, the node stopping) is not the
  forge's fault and is not remembered, and the next start queues it again. Before anything is
  kept the list must still name the pair (`kept_keep` looks again once the pack is in place), and
  what is kept is only what the forge listed for that person. A half-made one is never readable:
  a pack is renamed into place whole, its sums last.
- **The bridge.** The node's git reaches the workspace's proxy (its own socket, `proxy.sock`, and
  the CA in its egress directory: `Runtime.proxy_at`) through a bridge that is the node's own
  child for this one fetch: `mend-guest bridge --to <proxy.sock> --gate <host>:<port> --limit
  <bytes>`, the guest's forwarder in a gated mode (`apps/mend-guest/src/forward.blood`). It
  listens on `127.0.0.1` alone, on a port it says on its standard output, and reads a token of 24
  random bytes, made for this fetch, on its standard input. A connection is joined to the proxy
  only once its head is a `CONNECT` to the repository's own host and port with that token as
  `Proxy-Authorization` (Basic, compared in constant time), and the header is taken out first
  (`guestproto.bridge_admit`). One with no token is asked for it (a `407` Basic), and any other
  is closed with nothing said. A head has 8 KiB and 5 s; at most 8 connections at once. The bridge
  ends when its input does: the node closes it when git ends, and the kernel does when the node
  does. Git sends Basic at once (`http.proxyAuthMethod=basic`), and after a `407` too, as this
  machine's git 2.56 was tested to do both ways (`bridge_tests.blood`, the `guest-bin` suite).
- **The token** is in git's environment alone (`GIT_CONFIG_VALUE_n` of `http.proxy`, the node's
  user only), and in no record: git's words are scrubbed of it, and the bridge logs no head. A
  test's node writes each token it makes to a 0600 file (`MEND_NODE_TEST_BRIDGE_TOKENS`), and
  `keptforge_e2e_tests` searches every file of the rig for each, plain and as its Basic header.
- **Git from an empty environment** (`forge_env`): nothing of the node's (`NO_PROXY`,
  `GIT_SSL_NO_VERIFY`, `SSL_CERT_FILE`, `GIT_DIR`) is inherited, with every setting the next
  section says, and `gc.auto=0`, `maintenance.auto=false` and `transfer.bundleURI=false`.
- **The kept repository** is `repo.git` in the pair's directory. A pack kept for a newer set takes
  the pair's place with it, so a fetch brings only what is new. Once a pack of it is kept, its own
  packs become that pack's files, linked, and the loose objects it holds go (`kept_link_repo`).
  Its refs are set to the listed ones alone, so the next fetch tells the forge what it has. The
  kept pack is in place under its own name before any other pack goes, so a node killed between
  the two leaves every object there.
- **What a repository takes.** A repository whose pack is 100 MiB takes about 100 MiB here, not
  200: the kept pack and the kept repository's pack are the same file. What later fetches bring
  comes beside it until the next set's pack is kept. `kept_room` counts the pair's directory,
  each file once, in the limit and in the sweep.
- **The first fetch's pack is the start's pack.** A fetch by id into an empty kept repository
  brings the objects those ids reach and nothing else, and git keeps them as one pack, indexed as
  it came (`fetch.unpackLimit=1`). The start sends that pack as it is (`forge_fresh_pack`: its
  SHA-1 read as a stream, checked both sides as a kept pack's is), and keeps it; it is not packed
  again. A plain test fetches by id into an empty repository and compares the pack's objects with
  `rev-list --objects` of the ids: the same, and nothing of an unlisted branch. A later fetch, into
  a repository that holds more, is packed from the listed ids as before.
- **Its limit.** The bridge counts the bytes back from the proxy and ends every connection past
  what one pack may be (`kept_max`). The node then drops the pair: too big to keep. It is
  remembered (`<key>.big` beside the pair's lock, whatever its refs, with how far it came): no
  start fetches it again for a day, or until what this machine may keep grows past that. A pack
  fetched whole but too big to keep is remembered the same way. Its starts clone as before, and
  pay for one transfer, not two.
- **How long it may take.** A start's 20 s; in the background a listing has 60 s, and a fetch 30
  minutes in all, ending sooner when it gets nothing at all for a minute (1 byte a second over
  60 s: `http.lowSpeedLimit`, `http.lowSpeedTime`). A forge still making its pack says little or
  nothing meanwhile: the stand-in forge says nothing until the pack is whole, which at 300 MiB of
  random data takes git 16.9 s on 32 cores here and about 45 s on a CI runner, and a forge silent
  for 45 s is still fetched (`keptforge_e2e_tests`). Only a
  ref that moved between the listing and the fetch (the forge's "not our ref") is listed and
  fetched again, once; any other failure goes straight on to the clone. A fetch that ran out of
  time is remembered beside the pair's lock (`<key>.slow`): for a day no start waits for it again,
  and each clones as before. Git's two streams are read all the while it runs, each kept within
  64 KiB (its head and its tail), so a refusal of thousands of objects is said as the refusal it
  is, never waited out as a fetch that did not end. The ids go to git on its
  standard input (`fetch --stdin`): a repository of tens of thousands of refs never passes the
  system's limit on a command line. What the bridge said of a fetch that came to nothing (a
  refusal, a proxy that did not answer) is a record, scrubbed.
- **What a person sees meanwhile.** The session says `starting`, as it does through today's
  clone, for as long: a later start's listing is within its 20 s, and the background's fetch is
  after the start. Its steps are the node's records (`kept.queued`, `kept.fetching`,
  `kept.fetched`, `kept.fetched_later`, `start.code`, with how long each took and which way the
  code came).
- **A refusal git makes** of an object (`transfer.fsckObjects`) is remembered with its set of refs
  (`refused` in the pair's directory), said once, and that set is never fetched again. A new set
  is tried.
- **For each person.** The forge lists the refs for the session's own person first, through their
  own workspace's proxy, with the login it holds for them or none. One the forge refuses (no login
  of their own, a login removed, a repository made private since) gets nothing of what is kept,
  and their start clones as it did before, failing in the forge's own words.
- **A microVM's proxy** listens on a socket of its own for the node's fetch too (`explicit_unix`,
  `runtime.vm.bridge_socket`), under the same policy as the guest's way in. Its directory is a
  sibling of the workspace's socket directory, of the same length (its name is the socket name's
  with its last digit `p`, which no socket name, all hex, has), made 0700 before each start of the
  proxy (`bridge_dir_ready`: a link or a file there is refused). What keeps it the node's user's
  alone:
  - the directory's mode, and the node's user as its owner;
  - the monitor's jail: it holds the monitor's program, its devices, its disks, its kernel and the
    directories of its own sockets, and nothing else of the host. The socket directory is one of
    those, so the bridge's socket is never in it;
  - a guest has no way to the host's files but its disks.

  The socket goes when its proxy stops (`egress.node.stop`), and its directory with the workspace.
  One a dead proxy left is replaced by the next proxy at its start. The `vm` suite checks the
  directory's mode and owner, that the monitor's root holds its own socket and not this one, the
  proxy's policy on it (a listed host let through, another answered 403), and the bridge on it (the
  fetch's host let through, another closed, and the bridge ending with its input).

  The `kept-vm` suite (`keptvm_e2e_tests`, a step of CI's `vm` job) runs the starts end to end on
  real microVMs, against the stand-in forge:
  - a first start clones, and the background keeps the repository through this socket;
  - the second start takes the kept pack: the forge is asked for the refs and for no pack, and the
    guest's repository is at the forge's main, whole by `git fsck`, and clean;
  - a start whose listing hangs spends its 20 s and then clones;
  - a repository on the machine's own disk is kept by its first start and taken by the second.

### A first start costs what it cost before: measured 1 January 2027

The evidence for "never more than today" is a first start with keeping on against the same start
with the node restarted `--no-keep`, on the same runner, the forge warm, each pair run in both
orders (`keptforge_measure_e2e_tests`, tagged `db` and `measure`, which no CI job runs: it ran
once on a cut-down workflow of its own, a draft never merged). Its check is the margin, 1.3 times
plus 5 s; the largest gap it found was 730 ms, 2.4%.

| Repository | Keeping, then `--no-keep` | `--no-keep`, then keeping |
|---|---|---|
| 80 MiB | 6,058 ms, 6,007 ms | 6,036 ms, 5,993 ms |
| 300 MiB, first round | 30,937 ms, 30,068 ms | 30,888 ms, 30,867 ms |
| 300 MiB, second round | 30,627 ms, 29,897 ms | 29,661 ms, 30,417 ms |

At 300 MiB a bare `git clone` into `/workspace` just after each start took 29.1 to 30.0 s, and
the start's own clone 29.7 to 30.9 s. Git's own phases (`GIT_TRACE2_PERF`, through the node's test
hook `MEND_NODE_TEST_CLONE_TRACE`, which it says at start) came to about 0.2 s: the rest is the
transfer from the stand-in forge.

**Not explained.** In `keptforge_e2e_tests` the first start at 300 MiB took longer than a bare clone
in the same workspace in every run whose times are recorded: 56.6, 65.1 and 70.8 s against 34.7,
52.7 and 48.3 s (CI, 1 January 2027, the clone timed just after each start); on a runner by itself,
above, the two are the same. Something in that test's surroundings slows its start, and we do not
know what. So that test holds the first start to its order only (it cloned, waited on nothing of
the background, and its fetch was queued and began after its clone), and prints both times without
a check on them.

What the surroundings were, measured 2 January 2027 (a draft never merged, #2493): the same test
alone on a runner, three times, against once inside the whole `db` suite as CI ran it. Alone, the
first start at 300 MiB was 0.9 to 4.4 s behind a bare clone (30.6 against 29.7 s, 38.2 against
33.8, 36.1 against 34.4), with the runner's CPU pressure at 3 or under. Inside the suite it was 7.8 s
behind (46.1 against 38.3 s), with 23 containers and 4 servers of other tests beside it and the
CPU pressure at 60. Disk and memory were never short (80 GB free, 11 GB available), and the
background fetch of 300 MiB took 28 to 35 s in every run, half git's limit of 60 s with nothing
received. Three runs of the suite failed the test in those two days, each at 300 MiB, its start 40
to 50 s behind and its fetch out of time. So the test runs in a CI job of its own, `kept-forge`,
with nothing else on its runner: a failure there is ours to explain. One that fails says, last,
the host's load and memory at that moment, git's own words for the fetch as the node kept them, and
what the node did between the start's clone and then.

## What is kept, and where

- One bare repository per project and repository address, in
  `<state>/keep/<project>/<sha256 of the address>/`, 0700, the node's own user. Beside it: the pack
  made for the last set of refs served, with its index, and that set.
- **Plain files at rest.** A workspace's saves are sealed to the project's key before they leave
  the machine; a kept repository is not sealed. It is the same code a workspace on the machine
  holds in plain files while it runs, but it stays longer. Whoever runs a machine can turn keeping
  off for it, `mend-node serve --no-keep` (`mend node install -- --no-keep`). They can drop
  everything kept at once with `mend-node forget-kept`, which a serving node also obeys at once.
- Never mounted, never listed, never sent anywhere except as the bytes a start streams into a
  workspace.
- Fed only by the node itself: from the machine's own disk, or from the forge (below). Never from
  a workspace, which the agent controls: its objects would reach the next session, perhaps someone
  else's.
- **From the machine's own disk there is no transport.** The node runs `pack-objects --revs` in
  that repository, with the object ids it just read as tips, and pipes the pack into `index-pack
  --stdin --fix-thin` in the kept repository. This is the way #2423's start already packs it, so no
  git `fetch` runs, and the https-only rule below doesn't stand in its way.

**What is asked for and packed, everywhere:** HEAD, `refs/heads/*` and `refs/tags/*` only, whatever
else a forge or the repository lists. `refs/pull/*`, `refs/merge-requests/*`, notes, stashes and
anything else are never fetched, kept, packed or sent.

## What a session is given

Never the kept repository whole. For each start the node packs from it only what the refs listed
now reach (`pack-objects --revs` with those tips). On the machine's own disk those are the refs
read then; for a forge, the refs the forge just listed for this session's person.
- If that set is the one the kept pack was made for, the kept pack and its index are the answer.
- Otherwise a new pack is made for the new set, on the node with its cores, and kept in place of
  the old one.
- An object reachable only from a ref no longer listed (rewritten away, a branch deleted), or only
  from a ref outside HEAD, `refs/heads/*` and `refs/tags/*` (a pull request's head), is never in
  what a session gets, because the pack is made from those listed ids alone. Nothing is pruned on a start's path.
- **Pruning is in the background, within a day** (`git gc --prune=now` on the node's copy, at the
  node's next sweep). It is needed for the disk's sake and so that what someone rewrote away
  doesn't stay on the machine, not for what sessions are given.

## A forge: the forge answers first

1. For each start, the node has the forge list the refs, with that session's person's login,
   through that workspace's proxy (`ls-remote`, about 45 ms here). No answer, or a refusal, means
   nothing kept is used: the start clones as today, and fails as today, in the forge's words.
2. Of what it listed, only HEAD, `refs/heads/*` and `refs/tags/*` count. GitHub's `ls-remote` lists
   `refs/pull/*` too; those are never fetched or sent. Test: the stand-in forge lists a
   `refs/pull/1/head` whose commit no branch reaches, and that object must not be in the workspace
   or the kept repository.
3. Objects the listed ids reach that the kept repository lacks are fetched from the forge into it
   by the node, through that workspace's proxy, with that login. **The fetch names the object ids
   the forge just listed, not the ref names** (`git fetch <url> <id>…`, as protocol v2 allows a
   wanted id), so what is packed is exactly what was listed for this person. If a ref moved after
   the listing and the forge refuses an id, the node lists again once; a second refusal means the
   start goes on unkept, as today. The login is never in the node's hands: the proxy adds it, as it
   does for the workspace.
4. Forges give access by repository, not by branch, so anyone the forge lets list the refs may
   fetch what they reach.

### The node's git that reads what a forge sends

The node's git now reads bytes a forge chose. It runs as the server's own git does
(`pkg/gitrepo`):
- its own config only: `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, a `HOME` of its own,
  `GIT_TERMINAL_PROMPT=0`;
- no hooks (`core.hooksPath=/dev/null`), no submodules (`submodule.recurse=false`,
  `fetch.recurseSubmodules=false`), no LFS filters;
- https alone (`protocol.allow=never`, `protocol.https.allow=always`), and no credential helper
  (`credential.helper=` empty): the proxy adds the login, git never holds one;
- **TLS:** the fetch goes through that workspace's proxy, which terminates TLS for a repository it
  holds a login for with the certificate it makes from the workspace's own CA (the `ca.pem` in its
  egress directory, the one the guest is given), and passes a connection it holds no login for
  through, so the forge's own certificate comes back (a public repository, a person with no Git
  login). The node's git trusts both, and nothing else: one file made for each fetch, 0600 in the
  node's own home, of that CA and the roots the proxy checks a forge's certificate against (its
  `roots`, the machine's store unless `MEND_NODE_EGRESS_ROOTS` names another), given as
  `http.sslCAInfo` and removed after. No system config is read. `http.sslVerify` is never turned
  off: a certificate neither vouches for fails the fetch, and the start goes on unkept. Before
  this, with the workspace's CA alone, a fetch the proxy passed through always failed its TLS: a
  public repository used by someone with no Git login was never kept, and a refusal read as the
  machine's TLS, not the forge's 401 (`keptforge_e2e_tests` now checks the 401 itself);
- `transfer.fsckObjects=true`: a malformed object is refused before it is kept;
- redirects never followed to another host (`http.followRedirects=false`). The proxy adds the login
  only for the named repository's own host, so a redirect elsewhere could never carry it anyway;
- the forge's address checked as the workspace's is: the proxy's named repository, and the same
  address guard (`Dial.public_only`);
- a size limit (below), enforced as it comes in: the node's bridge counts the bytes back from the
  proxy, and ends a fetch that passes the limit.

## Too big to keep

A repository whose pack passes the machine's limit is not kept:
- 2 GiB for one pack, or less if the disk holds less than five times that free;
- all that is kept together stays within a fifth of what the disk holds for it (what is free and
  what is kept): room for a new pack is made by dropping the least recently used first;
- beyond it, the start goes on unkept, as now, and says once, as a record for the machine's
  operator, that this project's repository is too big to keep here;
- a fetch into a kept repository that would pass the limit is ended, and the repository dropped.

## The list a node may keep for: protocol version 21 (the number 24)

- The server sends the list of (project, address) pairs as the answer to the node's hello, before
  each turn, and again when it changes, at most 1,024 pairs and 1 MiB of them, so one frame holds it. A pair is there while its project exists and a session of it on this
  machine has an owner with access.
- A node of this version applies it before it serves anything from that hello: no `Run` is taken until every
  kept repository not on the list is removed.
- A node that hears no list (a server older than this version, or a hello answered without one) serves
  nothing from anything kept, and keeps nothing new.

What removes a kept repository:
- the project deleted;
- its address changed (the address is part of the key);
- the owner losing access, unless another session still on the list uses it;
- a day unused (as `keep.blood` forgets images);
- the machine removed: a refused token drops everything kept, as the node says it is refused;
- `mend node uninstall`, which removes it with the rest of the node's state;
- `mend-node forget-kept`, or `--no-keep` at the node's next start.

A machine that is off at the time drops it at its next hello, before anything is served.

## A full disk, a damaged one, two starts at once

- **A full disk:** keeping is the first thing dropped. A 2 GiB margin of free space is checked
  before a pack is kept; the sweep drops the least recently used while free space is under it. The
  start goes on unkept.
- **A damaged one:** before use, the pack's trailer must be the one its index names, and both its
  sum and its index's own sum must be written; as it goes in, the SHA-1 of each, here and in the
  guest, must be the one it was kept with, and the workspace's `fsck --connectivity-only` must pass.
  A failure of the kept pack's own drops it, clears what came in of it, and the start packs its
  repository again, never failing for it. Any other failure (the workspace's disk full, its guest
  gone) is the start's: the pack, good, stays. Each drop is a record.
- **Two starts at once:** one lock per pair, its directories made 0700 before it is taken. What is
  made is renamed into place whole, its sums written last, and a reader opens only final names
  whose sum is there, so none reads a half-made one. A second start that finds the lock taken
  doesn't wait: it goes unkept. Dropping takes no lock: it renames a pair away whole, and a stream
  already reading keeps its open file until it closes. A start that keeps a pack looks at the list
  again once it is in place, and drops it at once when the list stopped naming it meanwhile.
- **A node killed half way:** what a rename left (`.drop-*`, `.new-*`) is removed when the node
  starts to serve, before any start; the sweep removes the ones no start is making.

## Later: keeping before the first message

The first session of a repository on a machine still waits the full time. The machine is idle
while the person types their first message, and the node could fetch then: when a session is
opened and placed on a machine, before its first message. That needs:
- a workspace's proxy for the fetch, with the session's person's login: the workspace is made when
  the session is opened, so its proxy exists then;
- the forge's answer for that person first, as for any start;
- for the machine's own disk, nothing more than doing the start's packing early.

Not at the project's adding: no machine is chosen yet, and no session's person. It would use the
login of the person whose session it is, never the project's owner's for someone else's session.
Not built yet.

## Not in the first version

- Increments sent to the workspace as a second pack: a moved set means a new pack for that set,
  made from the kept repository on the node. The transfer from the forge is already only the new
  objects.
- Keeping before the first message (above).
- The pack from the workspace's own clone, checked against the ids the forge listed, in place of
  the background's second transfer of the first pack.
