# What a session's start costs, and what to do about it (Phase 4.3a)

This page measures what a new session's start costs, step by step, in containers and in
microVMs, and says what is worth doing about each part. It comes before any code, for the
orchestrator and Mend's owner to read. The numbers are CI's (`ubuntu-24.04`, 4 CPUs, 16 GiB) from the
measuring runs of #2343, which was never merged. The spans they read are #2341's
(`docs/blood-telemetry.md`, "What a session's start costs, step by step").

## The numbers

Median / worst in ms, ten new sessions of each case, none dropped. The agent is the replay agent:
its first word leaves out a real agent's own start and the model's answer.

| step | Docker, small repo | Docker, 300 MiB history | microVM, small repo | microVM, 300 MiB history | microVM, root disk built again |
| :--- | ---: | ---: | ---: | ---: | ---: |
| server: queued to node told | 19 / 28 | 16 / 25 | 24 / 28 | 20 / 28 | 12 / 21 |
| `start.image` | 15 / 18 | 25 / 71 | 19 / **15784** | 38 / **10501** | **9883 / 10562** |
| `start.runtime` (container, boot) | 307 / 700 | 76 / 2920 | 233 / 291 | 6 / 376 | 3 / 223 |
| `start.guest` | 65 / 73 | 113 / 365 | 4 / 9 | 3 / 203 | 3 / 202 |
| `start.clone` | 34 / 40 | **40075 / 40547** | 55 / 69 | **32395 / 33396** | 36 / 46 |
| `start.agent` (process to ready) | 15 / 20 | 15 / 20 | 20 / 21 | 18 / 23 | 18 / 18 |
| `start.ready` (the whole start) | 468 / 854 | 41974 / 42846 | 351 / 16169 | 32809 / 42663 | 10485 / 10844 |
| client: prompt to first word | 550 / 960 | 42050 / 42953 | 442 / 16275 | 32892 / 42752 | 10548 / 10893 |

A small microVM's worst start, 15.8 s, is its machine's first start: the one that builds the root
disk. Each case's first start pays it. In the last column every start pays it, because the disk is
removed before each one.

A session moved to another machine, restored from its saves (ten runs each):

| | Docker | microVM |
| :--- | ---: | ---: |
| workspace asked for, to its agent ready | 954 to 1135 | 14109 to 15541 |
| of it, the restore itself | 471 to 517 | 543 to 577 |

The microVM's 14 s is node B building its root disk. A moved session pays the same first-start
cost as a new one.

The 300 MiB local-path clone, split (601 pieces of 512 KiB):

| part | Docker | microVM |
| :--- | ---: | ---: |
| waiting for git's bundle, on the host | 31054 / 32160 | 29825 / 33929 |
| its pieces put in the guest | 6352 / 6896 | 1899 / 2120 |
| git's clone of the bundle, in the guest (almost all `index-pack`) | 3201 / 3268 | 4250 / 4748 |

**The image's pull was not measured.** The pulls read 30 ms each because the layers stayed on the
machine. What was measured is the image: **367 MiB compressed in 4 layers, 872 MB unpacked**, and
built from its Dockerfile in about 21 s on CI's network (17.8 s of it apt and the pinned
downloads). From the size, **an estimate**: a pull takes about 30 s at 100 Mbit/s and 3 s at
1 Gbit/s, plus unpacking.

What this says:

1. **A warm start is half a second:** 0.47 s in a container and 0.35 s in a microVM, with the
   first word at 0.55 s and 0.44 s.
2. **Everyone's first session on a machine waits for the image:** the pull (not measured; tens of
   seconds on an ordinary link) and, for microVMs, 10 to 16 s building the root disk.
3. **A large repository waits for its clone.** For a repository on the machine's own disk, most
   of that is our own making: a bundle made again for every start. A forge's clone is not
   measured.

So the image comes first, the clone second. Standbys, last, are worth little.

## 1. Nobody waits for the workspace image

### Where the image comes from

Today `mend server start` fails when the image is not there (`apps/mend/src/server.blood:556`),
and says to `docker build` it from Mend's source, which a person who installs Mend does not have.
The install already pulls `postgres:18-alpine` from Docker Hub, so a machine with no way to a
registry cannot install Mend today either.

| | A. The build context ships with the install, built on the machine | B. An image we publish, pulled by digest |
| :--- | :--- | :--- |
| What ships | the Dockerfile and its pinned SHA-256s, a few KB | a digest in each release, `ghcr.io/sealant-sh/mend-base@sha256:…`, one index for amd64 and arm64 |
| Time on the machine | about 21 s on a good link, plus apt's mirror; longer on a slow one | a pull of 367 MiB compressed |
| Same bits everywhere | no: `apt-get` takes the day's packages, so two machines differ | yes |
| Who checks it | the Dockerfile checks Codex, the code-mode host and Claude by SHA-256; apt trusts Debian's keys | Docker checks every layer by its digest; the digest is in the release; a signature (cosign, GitHub's OIDC) can say we made it |
| No way to a registry | still needs Debian's mirrors, GitHub and Claude's release store | `docker load` from an archive shipped beside the release, or an operator's own mirror |
| An operator's own image (`--image`) | the same, unchanged | the same, unchanged |
| Both architectures | the Dockerfile has both (`TARGETARCH`) | one index with both |

**My proposal: B**, with A kept as `mend server image build`, for an operator who would rather
build. Publishing needs Mend's owner's yes: where, under which name, who signs, and whether we may hand
it out at all (below, "For Mend's owner"). The image holds Codex's binaries and Claude Code's. Built on
a person's machine, each comes from its maker. Published, we distribute them. Codex is open
source; Claude Code's terms may not allow it. If they don't, B is a base of Debian, git, curl and
Codex, and each machine adds Claude Code from its maker, checked by its SHA-256 as the Dockerfile
does today: not one download for everyone. **Until then: A.**
The context ships with the install and is built in the background, as below. Nothing changes but
where the 21 s are spent.

An operator's `--image` is theirs. One that is not here is asked of its registry before anything starts: a registry with no such image, or no access to it, and one that cannot be reached, each fail the start in one message, since nothing could prepare it. One the registry has is pulled by the node in the background, as the base is built. Mend checks only what it needs (git, a POSIX shell, the user
`agent`) when it prepares one, and fails the preparation in words that say which is missing.

### Prepared in the background, once per machine

- **The node prepares its image as soon as it starts,** and whenever its image changes:
  - the pull (B), or the build (A);
  - for `--runtime vm`, the root disk made from it (`/dev/vdb`, `make_image`) and the boot disk
    (`/dev/vda`, `boot_disk`).

  This is one preparer task in the node, not a session's. A session that asks meanwhile waits for
  that same preparation, so a machine makes each image once, however many ask.
- **The image is named by what it is made from:** a hash of its build context in its tag
  (`mend-base:ctx-<sha256 prefix>`). An upgraded Dockerfile is a new image by itself, and the old
  one is never taken for it. "Is it ready?" is one look for that tag, with nothing fetched. So a
  machine offline from its registry or its mirrors, but holding the image, is ready.
- **It survives an end at any moment** (power, a full disk, a node that restarts):
  - The disks are already made in a temporary file under a lock and renamed into place.
  - A pull is Docker's, layer by layer. A build gets a temporary tag that is moved once it is
    whole.
  - A node that starts again sweeps what a preparation left (`.tar`, `.ext4` and `.tree-*` files
    with no lock held) and prepares again. A half-made disk is never at its final name, so it is
    never used.
- **It stays out of running sessions' way, where we can say so:**
  - One preparation at a time.
  - **A `docker build` or a pull is the Docker daemon's work, not ours,** so `nice` on our process
    does not reach it. What bounds it is the daemon: BuildKit runs its steps in the daemon's
    cgroup, with no per-build CPU or I/O limit, and a pull is limited only by
    `max-concurrent-downloads`. So for those two, nothing of ours bounds them.
  - **Measured (#2352, CI, 4 CPUs):** a fixed piece of a process's work took 911 ms before a build
    and 1,309 ms during a no-cache build of the workspace image (medians of five; the worst
    1,126 and 1,820). A running session goes about 1.4 times slower for the minute a build lasts,
    once per machine. **Decided: that is fine as it is.** No cgroup, no `--cgroup-parent`, and no
    low `cpu.weight` for ours either.
  - What is ours, the root disk's `mke2fs`, runs under `nice -n 19` and, where it is,
    `ionice -c3`.
  - Before it begins it checks for free disk of twice the image and its root disk, and fails in
    words rather than fill the disk.
- **The machine says how it stands,** in its status messages and on its row (`api.Machine`): a
  new `image` field of `preparing` (and what it is doing, with bytes so far), `ready` (the image's
  digest) or `failed` (why, and when it tries again). `GET /machines`, `mend nodes` and `mend server status` show it,
  and 4.2a does the page.
- **A session started early waits, saying so, and the server holds it back** (1b, #2365). Each
  node says how its image stands (`nodeproto.Image`: `ready`, `preparing`, `failed` with why), and
  the server keeps it on the machine's row (migration 22). The engine places a new session only on
  a machine whose image is ready, or that has not said yet (its node then waits for the image
  itself, 1a). When the only machines that could take it are preparing, the session waits with
  `api.Waiting.ImagePreparing`; when they failed, with `ImageFailed` and the machine's words
  (`waiting_on` `machine` for both). It goes on by itself, at once, when one says ready. A
  session with another machine to go to goes there, and never waits on a failed one. A session
  already on a machine stays there whatever its image does: only a new workspace needs one.
- **A failed preparation tries again,** further and further apart, and `mend nodes` says how to
  start it now.
- **The install ends without waiting:** "Mend is ready at …. The workspace image is being
  prepared (about a minute); a session started before then waits for it." `--wait` waits, for
  scripts.
- **Upgrades prepare first:**
  - A release that names a new image has each node prepare it while the old one stays.
  - A session whose workspace is here keeps it, and what it was made with: its image, its user and
    its repository, from its record, however the node's image or settings changed. Its next new
    workspace, after a stop or a move, takes the new image. Nothing is looked for, pulled or built
    to open it. Only `mend-node run` by hand refuses a workspace that differs from what it asks.
  - New workspaces take the new image only once it is ready.
  - The old one goes when no workspace's record names it.
- **Retention knows them** (PR 2, `apps/mend-node/src/keep.blood`). A node keeps its current
  image and every image a workspace's record names, with the root disk each microVM was built over
  (by its recorded key). Of its own, and only its own (a base tag `mend-base:ctx-*`, a root disk it
  built), anything else goes a day after it was last named (`images-named.json` keeps when, across
  restarts), once this start's image is ready; the runtime checks again that no workspace of its
  own names it before it goes (`Runtime.forget_image`). A look forgets anything only when it read
  every workspace's record: one record it cannot read (or a list of them it cannot read) and it
  forgets nothing, and says so, since that record may name an image a workspace needs. The
  microVM runtime's own check refuses the same way. Only what this node itself named once is ever
  forgotten: a base tag belongs to the whole Docker, and another node's current image is one this
  node never named. What a making left half way is swept under its lock, and a build directory only
  once it is older than a build may take.
  Not yet: an operator's tag that moved (`--image team/base:latest`, pulled again) leaves the old
  root disk of a microVM, whose reference the node still names. The runtime weighs a record by its
  image's id, so it would let it go, but the node names images by reference and never asks: a leak,
  not a loss, filed. What a making left half way is swept under
  the making's own lock (`sweep_leftovers`). `mend-base:dev`, `mend-base:ci` and an operator's
  image are never touched. Each one forgotten is a record, with its root disk's size; a gauge in
  `/metrics` is not built yet (the node has no metrics endpoint).

### Tests, in CI (they start and stop nodes)

- A node started on a machine without the image (a registry of the job's own for B, the build
  for A):
  - the machine reads `preparing`, then `ready`;
  - a prompt sent at once waits with `image_preparing`, then completes by itself;
  - the spans give the pull's real time, the number this page lacks.
- The node stopped during the pull, during `docker export`, and during `mke2fs`, in turn. Each
  time a node started again prepares from the start, no half-made disk is ever opened, and the
  session completes.
- A preparation that cannot finish (a disk filled by the test, in its own tmpfs) reads `failed`
  with the words, and a session waits with `image_failed`.
- An upgrade: the new image prepared beside the old one, a running session untouched, a new one on
  the new image, and the old image and disks gone once no record names them.

## 2. The clone

### A repository on the machine's own disk: our own waste

30 of the 40 s was `git bundle create --all`, remade at every start. The measuring repository was
the worst case: loose objects of random bytes, compressed and delta-searched each time. A
repository of the common shape, packed, makes its bundle in a fifth of a second. What its people
wait for is the bundle going in and git's clone of it.

**What a new workspace does now** (`apps/mend-node/src/code.blood`). Nothing is kept between
starts, so nothing can go stale: a new workspace is cloned from the repository as it is at that
start, every branch and tag and the newest commits. A workspace that is here keeps its own clone,
and one that moved comes from its saves, never from the path.

- **The bundle costs what its repository costs.**
  - What git has packed goes in as it is in its pack, deltas and all.
  - A loose file of 8 MiB or more goes in with no delta search (`core.bigFileThreshold=8m`). That
    search cost seconds for each such file, and almost never finds a delta.
  - A smaller loose file is searched as before. `pack.window=0` was weighed and refused: the
    workspace keeps the pack it gets, and with no deltas a lockfile's loose versions made it many
    times larger (1.6 MiB became 29 MiB for 40 versions of a 2 MiB file), and every save of it.
- **One stream in.**
  - One process of the guest's writes its input to the bundle's file, and git's output goes to it
    as git makes it, in pieces of 512 KiB.
  - The guest takes no more while 1 MiB of its input is unwritten, and the node waits for room. So
    however slow the guest, the node holds one piece and git waits on its pipe.
  - It replaces 601 requests that each forked the guest's writer.
- **Only a whole bundle is cloned.** The file is closed, and the clone starts, only once git has
  exited 0. Otherwise the guest's process is stopped, what came in is removed, and the turn says
  git's own words and how much had come in.
- **A full disk is said as one.** When the bundle or the clone does not fit, the words name the
  workspace's disk, not git. The bundle is removed as soon as it is cloned, and a start removes
  any bundle an earlier start cut short left in `/tmp` (a node that died mid-stream), with the
  clone it clears.
- **What came in before comes in the same way:**
  - a file in Git LFS stays its pointer;
  - a submodule is its link and its `.gitmodules` entry, with nothing of it cloned;
  - a shallow repository on the machine still cannot be cloned: its bundle names commits it does
    not hold. Before, each session failed with git's "remote did not send all necessary
    objects". Now the node asks git first (`rev-parse --is-shallow-repository`) and says: "This
    repository has only part of its history (a shallow clone). Run git fetch --unshallow in it,
    then try again." A pack sent straight into `index-pack` with its `shallow` file beside it
    could carry a shallow history whole, if that way is built (below).
- **The threshold stays with the host's git.** It is given with `-c` on the bundle's command
  alone, so the workspace's repository has none, and the clone repacks nothing.

The node says each pack's size and its time (`start.clone.pack`, below), how long its index came
after it (`start.clone.index`), and the refs, checks and files (`start.clone.checkout`).
`clone_measure_tests.blood` (tag `measure`) measures both shapes by hand:
`tooling/clone-shape.py` makes the common one.

### Measured

On CI's runners, five new sessions of each shape one after another on one node, the old way and
the new in the same run (a draft never merged, #2374). Each is the median of the five, in ms, from
the prompt sent to the turn settled with the replay agent, whose own part is a few ms. The
microVM's first start of each shape also built its root disk, about 11 s, in the old way and the
new alike; the median leaves it out.

**The common shape:** 3000 commits, 84 MiB packed, an 82 MiB bundle.

| | old | new |
| :--- | ---: | ---: |
| Docker: prompt to settled | 7263 | 6846 |
| of it, the bundle going in | 2703 | 2344 |
| of it, git's clone in the guest | 2675 | 2649 |
| microVM: prompt to settled | 6023 | 5735 |
| of it, the bundle going in | 1093 | 971 |
| of it, git's clone in the guest | 3179 | 3226 |

**What a person gains:** a repository of the usual kind on their own machine starts its first turn
0.3 to 0.4 s sooner, about a twentieth of the wait. One with big files git has not packed yet starts in half the
time, 22 s in place of 44 in Docker, 19 in place of 45 in a microVM.

**The random shape:** 300 MiB of random bytes, loose, in 30 commits, a 300 MiB bundle.

| | old | new |
| :--- | ---: | ---: |
| Docker: prompt to settled | 44362 | 22163 |
| of it, the bundle going in | 37080 | 14986 |
| of it, git's clone in the guest | 3258 | 3152 |
| microVM: prompt to settled | 44749 | 18917 |
| of it, the bundle going in | 36852 | 10958 |
| of it, git's clone in the guest | 3751 | 3695 |

- **The guest's disk:** the bundle is the size it was, 82 MiB for the common shape and 300 MiB for
  the random one. The threshold changes how long git looks for deltas, not what it writes.
- **`pack-objects` straight into `index-pack`, measured and not built:** it spares the clone (0.3
  to 0.5 s left of git's part). But the pack takes longer to go in, as `index-pack` works while it
  arrives. For the common shape it came to 6077 ms in Docker (0.8 s less than the new way) and 5989
  in a microVM (0.25 s more). For the random one, 20834 (1.3 s less) and 19364 (0.4 s more). That is
  1.3 s at most, and in microVMs it is slower, so it is not built. It would be worth building for a shallow repository, whose history it could carry
  whole.
- **The node's memory:** the first run read the node's peak (VmHWM) at 104 to 106 MiB for the
  common shape and 319 to 323 MiB for the random one in the new way, against 20 to 28 MiB in the
  old. That was the whole bundle, in a node that should hold one piece of it. It did not happen
  again:
  - the same stream through the real guest and its relay, on a machine of ours, went from 5 to 8
    MiB;
  - a run with the node's own records every 100 ms of the stream and at each step after read 15 to
    19 MiB, flat through all 300 MiB;
  - two more runs of the first run's own order and count (the common shape, then the random one,
    five starts each, sampled from outside every 200 ms) peaked at 22 to 27 MiB, in Docker and
    microVMs alike.

  - a run of the first run's own code, before the rebase onto #2367 (its commit 31e81fcaa on
    ba07e832d), in the same order and count, peaked at 26 and 23 MiB in Docker and 27 and 22 MiB
    in microVMs, the highest sample 24 and 28 MiB.

  **Not reproduced, in three runs on two bases.** The first run's reading stands unexplained: no
  code it ran makes it happen again. The e2e keeps the bound on every run in CI: the node's peak
  may grow by less than 64 MiB over a clone of 300 MiB. It is seen to fail with a node that holds
  the whole bundle (313 MiB).

### The pack indexed on the node's machine, not in the workspace

Of git's clone of the bundle, about 80% was `index-pack` in the workspace: 740 ms of 925 ms here
on 4 cores, and on 2 vCPUs a microVM's slower still. The workspace no longer indexes anything.
The node (`pack.blood`, `code.blood`):

1. reads the repository's branches and tags, HEAD's branch and commit (`refs_args`,
   `branch_args`, `head_args`, `read_refs`), and its object format (`format_args`): both
   repositories below are made in it, so a SHA-256 repository goes in as its bundle did before;
2. has git pack what they reach (`pack-objects --revs`, the same threshold as the bundle had).
   It streams the pack into the workspace a piece at a time, as the bundle went. Each piece also
   goes to a `git index-pack --stdin`, on a task of its own at most `INDEX_BEHIND` pieces (16 MiB)
   behind, in a bare repository of the node's own in its state directory (`scratch_dir`, 0700),
   never this machine's temp dir. It indexes the pack with all the machine's cores while it
   streams. A node that died mid-start leaves a project's code there: `mend-node serve` removes
   whatever is there under its lock, before it serves anything (`clear_scratch`). A full disk of
   this machine is said to be this machine's, not the workspace's, and leaves nothing;
3. hashes what it sends. The guest hashes what it writes (`HASHED_WRITE`: `tee` into `sha1sum`),
   and the pack is kept only when the two agree. The same goes for the index, which follows
   (1.1 MiB for 82 MiB of pack);
4. has the guest put the pack and its index in `.git/objects/pack` under the pack's name, set the
   refs as `git clone` would (`ref_updates`: each branch as `origin/…`, HEAD's branch its own,
   tracking it, `origin/HEAD`, tags), and check that every ref's objects are there
   (`fsck --connectivity-only`, 80 ms here). Then `reset --hard` writes out the files
   (`PLACE_SCRIPT`);
5. removes its directory. Anything that fails removes the workspace's repository, so a pack cut
   short, or changed on its way, is never cloned, and the next start brings it in whole.

The workspace ends with an ordinary repository, one pack and its index, no alternates: its saves
and restores are as before. Nothing of the pack is kept on the machine yet: each start packs and
indexes again. Keeping it is the next step, with its own page first.

### A forge's repository: not measured

A clone from GitHub or GitLab is git over the workspace's proxy, through neither the bundle nor
the pieces. It was not measured: the stand-in forge (`gitlend_e2e`'s) needs a test of its own,
with its network, hosts file, CA in the workspace, egress allow and lent login. That is the next
measurement, the same 300 MiB over TLS through the proxy, showing our own part of it.

**What a kept copy on the machine would take,** weighed now, built only if that measurement says
the clone is most of the start:

- **The copy:** one bare mirror per project and repository URL per machine. A workspace clones
  from it locally, then fetches from the forge through its proxy for what is newer. Its upkeep is
  a fetch before each clone and a pack now and then, both in the background and `nice`. Its disk
  is the repository's size per project per machine. Retention removes it when no session of its
  project has started on the machine for some days.
- **Safety between people:**
  - A mirror holds what someone's Git login could read. One person's private repository must
    never reach another's session through it.
  - So a workspace may use a mirror only after its session owner's own login has read that
    repository on the forge for this start: an `ls-remote` through the proxy with the owner's
    lent login.
  - The mirror is per project, so it never crosses projects. A session whose owner's login is
    refused clones from the forge alone, and its turn says so.
  - A mirror is never written by a workspace: only the node's own fetch writes it.

## 3. Standbys

A standby is a workspace made ahead, with nothing of anyone in it: no login, no Git consent, no
network policy, no repository. A session takes it once its owner is known. What it can save is
what happens before any of those are needed:
- the container or microVM's start: 0.08 to 0.3 s;
- the guest coming up: up to 0.1 s.

**At 0.35 to 0.5 s for a whole warm start, standbys are not worth having now.** They would add a
pool to size, keep, refresh when the image or policy moves on, take once and remove whole, for at
most a third of a second. The waits people see are the image (once per machine) and the clone (per
repository), and a standby helps with neither unless it holds a repository, which a standby
shared between people must not.

They are worth asking about again when either is true:
- a real agent's own start, which the replay agent leaves out, turns out to be seconds and can be
  done before a session is known;
- a microVM's boot grows.

## 4. The PRs, in order

1. **The image, prepared in the background (A).**
   - The node's preparer: once per machine, safe across a crash, bounded, with spans.
   - The machine's `image` state in `api.Machine`, `GET /machines`, `mend nodes` and `mend server status`.
   - `api.Waiting.ImagePreparing` and `ImageFailed`, and placement only on a ready machine.
   - `mend server start` no longer fails without the image.
   - CI: the tests above, but the upgrade.
2. **Upgrades and retention of images and disks.** CI: the upgrade test, and nothing left.
3. **A local repository's clone: the bundle's cost cut, and one stream in.**
   Measured on both shapes before and after.
4. **The forge's clone, measured** through the stand-in forge over TLS and the proxy.
5. **A kept mirror,** only if 4 says the clone is most of the start.
6. **B, the published image,** on Mend's owner's yes.

## 5. For Mend's owner

- **May we hand out Claude Code inside our image?** Published, the image would carry its binary,
  so we would be the ones distributing it. If its terms don't allow that, the published image is
  the base alone (Debian, git, curl, Codex), and each machine adds Claude Code from its maker,
  checked by its SHA-256. Until we know: nothing published.
- **May we publish the workspace image?**
  - Proposed: `ghcr.io/sealant-sh/mend-base`, one index for amd64 and arm64, signed by GitHub's
    OIDC through cosign, its digest written into each release.
  - Until you say: A, the build context shipped and built on each machine in the background.
- **microVMs on arm64: decided, x86_64 for now.** The guest kernel is configured for x86_64 only
  (`kernel/linux-6.12-microvm.x86_64.config`), and pairing says so plainly. Containers work on
  both.
