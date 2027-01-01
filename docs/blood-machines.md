# Machines of your own

Status: built, 30 December 2026. Ticket SLNT-1792, Phase 4 piece 4.1b (`docs/blood-phase4.md`).
Before this, a node spoke plain HTTP to a server on its own machine, with a token made by hand
(`mend-server create-node`). Now a person pairs another machine, such as a laptop behind NAT, with
a server elsewhere, and runs sessions on it.

## What it does

### A node reaches its server over TLS

- `mend-node serve --server https://HOST[:PORT]` (or the server a paired machine remembers) opens
  its channel over TLS and makes every request over TLS: the leases, plans, registers, saves,
  restores, statuses and removals, and puts and reads of the server's own disk store. It uses the
  object store's client (`pkg/objstore`, through `pkg/ossl`, OpenSSL 3): names resolved with a
  deadline from `/etc/hosts` and the name servers of `/etc/resolv.conf`, each address tried in
  turn, TLS 1.2 or newer, the chain checked against the machine's roots, or against the CA in
  `MEND_NODE_SERVER_CA_FILE` when the server has one of its own, and the name (SAN). Nothing turns
  checking off. The certificate is checked before a byte of the request goes out, so a refused
  certificate gets nothing of the token.
- The channel is an HTTP upgrade (`objstore.Tunnel`): opened like any request, then read and
  written without blocking, sealed and opened by OpenSSL in memory, so the node's channel thread
  never waits on the network.
- Plain HTTP is allowed to this machine only: `localhost`, 127.0.0.0/8 and `[::1]`, checked after
  the name is resolved. Anything else is refused: `plain http goes only to a server on this
  machine, so the node's token never crosses a network unencrypted: use https://HOST`.
- Each refusal says what to do, as the store's do (`docs/blood-store-tls.md`), naming the server
  and `--server-ca-file`/`MEND_NODE_SERVER_CA_FILE`:

  | The server shows | The machine says |
  | :--- | :--- |
  | An expired certificate | `cannot reach the server over TLS: the certificate of HOST has expired: the server must renew it (or is this machine's clock wrong?)` |
  | One not yet valid | `... is not valid yet: is this machine's clock right?` |
  | One for another name | `... the certificate HOST shows is for another name: the URL must name the server as its certificate does` |
  | One from a CA not among the roots, or from a CA that replaced the one it trusts | `... is not signed by a CA among the roots in FILE: name its CA in --server-ca-file if it has one of its own` |
  | Its token unknown (removed, or replaced) | `the server does not know this machine's token: the machine was removed, or its token replaced; pair it again with mend node pair URL` |
  | Another node protocol | `the server refused this machine's version: this machine runs mend-node 0.0.9 (node protocol 10), older than the server's 0.1.0-blood (node protocol 11): upgrade mend-node on this machine to 0.1.0-blood. Its sessions wait meanwhile, and each goes on on another machine at its next prompt` |

  A refusal that will not change by itself waits longer before the next try: 15 s for an unknown
  token, 30 s for TLS, 60 s for a version, and says so once a minute rather than at each try.
- **IPv4 and IPv6.** A name's AAAA addresses are tried after its A ones, and `https://[2001:db8::1]`
  works. What the library cannot do: no Happy Eyeballs (an address that does not answer costs its
  3 s before the next is tried), no zone ids (`fe80::1%eth0`), no DNS over TCP, search domains or
  NSS modules (mDNS, `myhostname`), and the server itself listens on IPv4 (`--listen ADDR:PORT`),
  which Caddy in front of it does not need.
- **Proxies on the way** that close idle connections: the channel sends a beat every 3 s and
  takes 15 s of silence for a dead link; a request connection is kept 4 s at most and polled
  before it is used again. A proxy that closes connections idle for 30 s never closes the
  channel, and one that closes every connection every 5 s, busy or not, costs a reconnect each
  time and loses nothing (both tested).

### What the operator's proxy must pass through

Caddy in front of the server, ending TLS. It must pass through, and a plain `reverse_proxy` does:

- the HTTP/1.1 upgrade on `/node/channel` (`Connection: Upgrade`, `Upgrade: mend-node`), and then
  the bytes both ways for as long as the channel lives: Caddy's `reverse_proxy` passes any
  upgrade, not only WebSocket, and keeps upgraded streams open with no idle timeout of its own;
- `/node/*` and `/pair/*` POSTs, some of which (`/node/register`) the server answers only after a
  check of minutes: Caddy's `reverse_proxy` has no response timeout by default, and none may be
  added below 30 minutes;
- `PUT /store/{token}` bodies of up to 128 MiB, streamed (no `request_body` limit below that), and
  `GET /store/{token}` answers of that size;
- event streams (`/sessions/{id}/events`) as they come: `flush_interval -1`;
- `X-Forwarded-For`, which Caddy sets: the server shows it as where a machine was last heard from,
  and bounds machines asking to pair from one address by it. The server listens on 127.0.0.1, so
  only a proxy on its machine can set it.

A working Caddyfile, as the tests run it (they add `bind 127.0.0.1`, a log and their own CA):

```caddyfile
mend.example.com {
	# Caddy gets and renews a certificate itself; or: tls /etc/mend/cert.pem /etc/mend/key.pem
	reverse_proxy 127.0.0.1:8470 {
		flush_interval -1
		# On a config reload Caddy closes upgraded streams; machines reconnect within seconds,
		# but a delay lets a reload pass unnoticed.
		stream_close_delay 5m
	}
}
```

The machine then runs `mend node pair https://mend.example.com`. A server whose certificate is
from a CA of its own gives that CA to each machine: `MEND_NODE_SERVER_CA_FILE=/path/ca.pem`.

### Pairing

A machine pairs through access's approvals (`docs/blood-access.md`, "Access keys and machines"),
of kind `machine`:

1. On the machine: `mend node pair https://SERVER [--name NAME]` (which execs `mend-node pair` in its place: the pid that started is mend-node's own, its signals and its exit). It
   makes its token (`mendnode_` and 32 random bytes) and keeps it in
   `$MEND_NODE_STATE/token.pending`, 0600, then asks `POST /auth/approvals` with its name, its
   platform and version, the token's SHA-256 and the hash of a secret it asks after with. It
   shows the code and the approval page's URL:

   ```text
   To pair laptop with https://mend.example.com, a person signed in there approves this code:

       R27K-MN5P

   at https://mend.example.com/approve?code=R27K-MN5P
   (or with `mend nodes approve R27K-MN5P`, which opens that page). It works once, for 10 minutes.
   ```
2. A person opens the page (`mend nodes approve CODE` opens it in their browser) and signs in with
   their password: an access key cannot pair a machine (`access.Action.PairMachine` needs a
   sign-in), since a paired machine gets that person's code and logins from then on and would
   outlive a stolen key. The page shows the machine's name, platform, version, where it asked
   from and how long ago, and what approving means:

   > Approving lets this machine run sessions. Whoever has the machine, and anyone who can sign in
   > to it as the user that runs mend-node, can read everything that runs there: the code of each
   > session, its conversation, and the logins the session uses. Approve only a machine you trust,
   > and only if it shows the same code.

   It pairs the machine as the person's own ("it runs only your sessions"), or, for an owner of
   the organization, as the organization's ("it runs the sessions of everyone in the
   organization"), under a name they may change.
3. Approving makes the node at once, with the token hash the machine sent, in the organization
   the person's sign-in acts in (`store.decide_machine_approval`, audited as `machine.paired`).
   The machine reads `approved` when it next asks, renames its token file to `token`, and writes
   `server.json`. The token never crosses the network, and the server never holds it.

Codes and their limits:

- Access's codes: 8 of 28 letters and digits (no vowels, nothing that reads as another), shown
  `XXXX-XXXX`, 10 minutes, single use; only the SHA-256 of the poll secret and of the token is kept.
- A code a signed-in person gives that names nothing is a guess (`pairing_misses`): a person gets
  10 in 10 minutes and everyone together 60; past either, every code is refused for them, the
  right one too, until the window passes. A right code that is used or expired is not a guess.
  At most 1,000 machines and terminals wait at once (access's bound), so in any 10 minutes at most
  60 guesses meet at most 1,000 codes of 28⁸ ≈ 3.8 × 10¹¹: the chance that any guess hits is at
  most 60 × 1,000 / 3.8 × 10¹¹ ≈ 1.6 × 10⁻⁷. Not signed in, the page decides nothing.
- Machines and terminals asking to be approved from one address, and asking after it, are bounded
  before Postgres is asked (`ratelimit`: 2 a second, 30 at once, per address).
- Two approvals of one code at once: one pairs, the other finds nothing waiting (the row is
  locked); the machine is the approver's.
- The machine `mend server start` runs on needs no code: it is recorded there, as before, as the
  install's first organization's.

The token is replaced without losing the machine: `mend node rotate-token` makes a new token,
keeps it in `token.next`, asks `POST /node/token` with the old one, renames it over `token`, and
shows it with `POST /node/token/confirm`. Until the new one is shown both open; once it is shown
anywhere (the channel opened with it, or any request of the machine's) the old one opens nothing,
whatever became of the command: one stopped after it kept the new token (the link dropped, the
laptop slept) leaves no old token working, for whoever rotates because the old one leaked. A
machine stopped at any step keeps a token that opens. The channel open with the old
token stays: it is the machine's, not the token's. Every request reads the token file again, so
a turn running while it is replaced loses nothing (tested).

### Whose machine it is

A machine belongs to an organization (`nodes.organization_id`) and runs that organization's
sessions, or to one person in it (`nodes.owner_id`) and runs only that person's. Who sees and does
what with machines is `access.decide`'s (`docs/blood-access.md`): a member sees the
organization's machines and their own; an owner also sees that a member's own machine is there
(its name, whose, when it was last heard, and nothing more) and may remove it from the
organization; only its person renames, drains, limits or forgets it; an organization's machine is
its owners' to manage. `store.target_of` gives `decide` a machine's organization and owner. `session.fit` is
pure and says whether a machine may take a session, and if not the first reason, in this order:
another organization's; another person's; another platform (sessions run on `linux/`); drained;
full (its own slots or the person's limit); short of free memory or disk under the person's
limits; or it has not said what it has free while a limit asks (not knowing is not room).
`session.place` takes each machine's fit with what it took before (connected, away, ended):

- only a machine that fits takes a session anew;
- a session stays where it is while what stops a new one there is only room;
- on a machine that is drained or not the session's, a session leaves (`Place.Leaving`): its
  workspace there is saved, stopped and removed, then it moves at its next prompt;
- one person's session is never placed on, nor kept on, another person's machine, whatever is
  full, away, drained or ended: every combination of two machines, and of three, in
  `machine_tests.blood`, with a planted placer that takes any connected machine when none fits,
  which the table catches.

A session says before it starts, and while it waits, which machines could take it and why none
can: `mend session machines SESSION`, and the waiting event's words:

```text
no machine can run it now (laptop: it is drained; box: it runs 4 sessions, its limit); 1 other machine is another person's or organization's
```

Machines the session's owner may not see are counted, never named. The person's own machines are
named, with their numbers, to that person alone, by whoever asks: a colleague who reads a shared
session reads "one of its owner's own machines: it is drained" (the reason in plain words, no
name, no free memory or limit), and so does the waiting event, which every reader of the session
reads. Tested as a table and over HTTP as a colleague.

### What a machine can see

A machine holds the code, the conversation and the logins of the sessions it runs, and nothing
else. Every node route answers for the sessions placed on the asking machine, or held by its
workspace: lease, restore and the store's URLs name nothing of another session (they were so
already); `/node/save` and `/node/restored` now refuse a machine that never ran the session
(before, any machine could write a session's "not saved" words or report packs lost); and the
channel gives a machine only its own sessions' turns. `machines_people_tests.blood` asks every
node route about another person's session with a machine of Bob's and gets nothing of it. The
pairing words say plainly that whoever has the machine can read what runs there, the login of
each session it runs among it. Logins come from the server (4.1c, `docs/blood-agents.md`): each
session's owner's, lent only to the machine the session runs on, while it runs there. When the
session leaves a machine (drained by its person, removed, its owner gone from the organization,
or moved while the machine was away) the engine takes the login back over the machine's channel
before anything else of it: a Codex subscription's copy is blanked and any other login leaves the
workspace's proxy (`ensure_login`, `withdraw_login`). A drain's stop goes after that withdrawal on
the channel, so the workspace is emptied of the login before its final save: whether the machine
is drained is read from the stop's own row (`open_saves`), since the engine's list of machines is
reloaded only once a second, and at once after a drain, an undrain or a removal (`stop_on`). A
workspace already saved is never opened again for a login, so a stop sent first would leave it
in. A drained machine is lent none. A machine
that never connects again is never told, and keeps what it held, as it keeps its unsaved work:
the pairing words say so. Tested with a machine drained while it holds a login, one removed while
connected, and a laptop woken within the hour after its owner left.

### Living with machines

- **A machine's workspace image** (`docs/blood-starts.md`): each node says how its image stands,
  `ready`, `preparing` or `failed` (with why), and the server keeps it on the machine's row. A
  machine whose image is being prepared or failed takes no new session (`session.Fit.ImagePreparing`,
  `ImageFailed`, after whose machine it is and drained), and a session with nowhere else to go says
  why it waits (`image_preparing`, `image_failed`). A session already there stays. `mend nodes`
  says it for each machine, with how to try a failed one now (restart its node); `mend server
  status` has an `image` row for this machine's own.

- `mend nodes [--json]`: each machine the person may see, with what it is, whose (the
  organization's or a person's, by name), its state (`connected`, `away`, `drained`, `removing`,
  `never`), when and from where the server last heard it, its version and platform, how many
  sessions it runs of how many, and what it last said it has free and how long ago it said it.
  Every fact the machine said of itself says when; the server's say when it saw them. A machine
  refused for its version says why.
- `mend nodes rename|drain|undrain|limit|remove|forget MACHINE`, by id, the start of it, or name.
  `limit --sessions N --memory 4G --disk 20G` sets the person's limits; a session already there
  stays.
- **Drain**: the machine takes nothing new; each session still live there is saved and stopped
  as any person's stop does (a turn with the agent stops; a prompt that waits is kept), its
  workspace is removed at once (no grace on a drained machine), and the session goes on on
  another machine at its next prompt, restored from its saves with its conversation. Tested end
  to end with a laptop in a network of its own.
- **Remove** (`mend nodes remove`, `POST /machines/{id}/remove`, `EvictMachine`): drained, its
  workspaces removed, then its token revoked and its channel closed (the engine drops a channel
  whose token is no longer live within a second). A machine that does not finish within an hour
  (asleep, gone) is cut off anyway, and what it did not save stays on it, as on a stale writer.
  Tested with an awake machine, one asleep when removed, and a member's machine removed by an owner.
- **Its owner leaves the organization** (removed, or left; a disabled account alone changes
  nothing): the removal's own transaction starts the machine's hour (`nodes.owner_left_at`), so it
  is counted from when the membership ended, whether or not the engine is running then. From the
  engine's next look (each second) the machine takes no new work and its sessions are saved and
  stopped as on a drained machine; it keeps its channel for the hour (`OWNER_LEAVE_SECS`) to finish
  the final saves and removals it was asked for. Then the engine revokes its token
  (`cut_off_left`, audited as `machine.cut_off`) and closes its open channel in the same look: one
  clock, the engine's, which a test shortens with `MEND_SERVER_TEST_LEAVE_SECS`. What it did not save
  stays on it. A member again before the hour passes keeps it; after, coming back changes nothing.
  A membership ended some other way is noticed by the engine's look (`note_owners_left`). Tested
  end to end with two laptops asleep when their owner is removed, one woken within the hour and
  one two days later by its own clock.
- **Forget**: for a machine that will not come back (Phase 3's `forget-node`), with what is lost
  and a code to confirm. Its token is revoked under the grant's locks (`ManageMachine`) and audited
  as `machine.forgotten`, with how many workspaces it lost, before they are written off. Renames,
  drains and limits are audited too (`machine.renamed`, `machine.drained`, `machine.limited`).
- Machines tell the server, every 30 s, the memory they have available (`MemAvailable`) and the
  disk free where their state is (`statvfs`), and at each hello their platform, their slots and
  their version. The server writes when it last heard each machine every 10 s.
- **A laptop that sleeps and wakes**: asleep, it closes nothing. The server takes 15 s of silence
  for absence; its sessions wait the lease's 30 s and then go on elsewhere at their next prompt,
  their turns that may have reached it settled as interrupted, never sent again. Awake, by an
  hour on its own clock, it reconnects, is told its sessions moved, and pauses their workspaces as
  stale writers (tested with SIGSTOP, `docker pause` and libfaketime moving its clock).
- **A changed network** (a new address, a NAT that forgot it): the next connection resolves the
  name again (tested with the server's address changing under it while the old one went silent).
- **A wrong clock**: TLS says `is this machine's clock right?` for a certificate not valid yet,
  and adds it to the words for an expired one. Nothing else on the machine depends on its clock
  agreeing with the server's: leases and presigned URLs are the server's.

### Running as a service

- `mend node install [--unit NAME] [-- serve flags]` writes
  `~/.config/systemd/user/mend-node.service` (0600), with the `MEND_*` variables and `PATH` it
  was given, `Restart=always`, `KillMode=process` (stopping the service leaves workspaces running
  and their work kept; the next start takes them up), and enables and starts it with
  `systemctl --user`. No root.
- `mend server start --boot` does the same for the whole install (`mend-server.service`:
  `ExecStart=mend server start`, `ExecStop=mend server stop`, `Restart=on-failure` while Docker
  is still starting at boot).
- **Lingering.** A user's services start at boot only if the user lingers; without it they start
  at the user's first login and stop at the last logout. Both commands read `loginctl show-user
  --property=Linger` and say which, and how to change it: `loginctl enable-linger` (polkit allows
  a user to set their own lingering when logged in; elsewhere it asks for a password). Not
  knowing is said as not knowing. `mend node uninstall` stops and removes the unit and keeps the
  workspaces.

### Versions

- The node protocol's version is in the upgrade's headers (`Mend-Node-Protocol`,
  `Mend-Node-Version`), so a server answers a machine of another version with 426 and words
  before either has to read the other's messages (table above). The server's version comes back
  in `Mend-Server-Version` and in the welcome, and `mend nodes` shows each machine's version
  beside the server's, and why one cannot connect.
- The server speaks exactly one node protocol. An upgrade goes server first: while a machine
  runs an older mend-node, it gets no new turn and the server is told nothing new from it; its
  running turns finish there into its own log, which it keeps, and its sessions with a new prompt
  go on on another machine after the lease, from their saves. Each machine is then upgraded
  (`mend-node` replaced and the service restarted): it reconnects, sends what its log holds, and
  is told which of its sessions moved. A machine upgraded before its server is told to upgrade
  the server, and waits the same way.

## Scenarios ported, and those that do not apply

From sealant's paired nodes (`packages/workspaces/src/nodes/**`, `apps/api/src/routes/nodes/**`,
`packages/db/src/repositories/compute-nodes/**`) and Mend's (`apps/cli/src/node/**`,
`apps/api/src/routes/nodes.test.ts`), and ADRs 0004 and 0030:

| Today's scenario | Here |
| :--- | :--- |
| Pairs once; the token authenticates; replay refused | Ported: a code approves once and a poll secret claims once (`machines_tests`, `machines_people_tests`) |
| Codes expire after the TTL | Ported (store test) |
| Single use under concurrent exchange races | Ported: two approvals at once, 20 rounds in the store, 5 through the CLI |
| Expired code creates no node | Ported |
| Bad or revoked tokens fail closed; revoke while connected closes the socket | Ported: a machine removed while connected is refused and says so |
| Revoke during connect | Ported in effect: the engine drops any channel whose token is not live within a second |
| Owner-scoped and org-scoped visibility; personal nodes single-owner | Ported: `visible_machines`, `managed_machine`, and the placement table |
| Owner-wide revoke invalidates unused codes; a race of consume against revoke-all | Changed: a removed member's machines are refused where tokens are read, after an hour to finish their saves; their codes are approvals, which a removed member cannot decide |
| Floods get 429 before Postgres; exchange limited even with the general limit off | Ported: a per-address rate limit on `/auth/approvals` before Postgres, and the guess limit in Postgres |
| Bodies over 4 KiB refused | Ported: pairing routes take 4 KiB |
| A newer connection replaces the older one; the older backs off then exits | Kept from Phase 1 (replaced channels close); a machine never exits on it |
| Heartbeats persist capabilities; early heartbeats kept | Ported as the hello's platform, slots and version, and the room every 30 s |
| Dead peers, stalled backpressure and hung sends terminated | Ported: 15 s of silence; 64 MiB unread closes the channel on both sides |
| Frame bounds; unknown version or kind refused | Kept from Phase 1, and versions refused in words before any frame |
| Node config 0600 inside 0700; symlinks refused | Ported: `linux.write_private` (0600 by open's own mode, `O_NOFOLLOW`, rename), `read_token` refuses a file others can read |
| Pair saves the config and prints no secrets | Ported |
| `--scope` required non-interactive | Changed: the approval page asks, and a machine is the approver's own unless an owner chooses the organization |
| A node that reconnects after revocation tears down its local workspaces | Changed: it keeps them. A forgotten or cut-off machine's work may be the only copy (Phase 3: nothing is deleted until saved or discarded by its owner) |
| Stops on 4001; exits on persistent 1012 | Changed: it keeps trying, slowly, saying why, so `mend node pair --again` or an upgrade brings it back without a restart |
| Lease expires 30 s after the last heartbeat; continue elsewhere; the old one stops and keeps its edits | Kept from Phase 3, tested here asleep |
| Docker vs host-vm capabilities; `requireVmIsolation` | Not here: every node runs the runtime it is started with; asking for one is Phase 4.2's policy |
| Image proxy, resource tunnels, local attach tickets, preservation exports | Do not apply: images are built on each node; no tunnels; export is Phase 3's |
| Mend's code minted by the browser and typed on the machine | Reversed, as the brief asks: the machine shows the code and a signed-in person approves it, so the machine never needs a secret typed in |
| Placement preferences | Not here: placement weighs fit and load; a person choosing a machine is later |

## Tests

Tagged `machines` (and `db`): the real server behind a real Caddy with a CA made for the test,
machines paired with `mend-node pair` and approved with the built CLI, reaching the server by the
name `mend.test` only. CI's `machines` job runs them and fails on a skip.

- `machines_e2e_tests.blood`: a laptop in a user, network and mount namespace of its own
  (`tooling/netns-run.sh`; its only way out is slirp4netns, and the server's own port is
  unreachable from it) pairs through Caddy, runs a turn with its saves registered, lands it as a
  branch, and, drained, its workspace is removed and its next prompt restores on a second machine
  with its conversation.
- `machines_faults_tests.blood`:
  - a certificate expired, for another name, from an unknown CA, and from a CA that replaced the
    one the machine trusts: each refused in words by `serve` and by `pair`, and Caddy's access
    log shows no request at all; given the new CA, it connects;
  - the connection frozen (`tooling/fault-proxy.py` holds the bytes, closes nothing) one way, the
    other, and both, for 25 s while a reply streams and the turn's end saves and marks: the turn
    completes whole, reaches Codex once, the machine reconnects, and every checkpoint is made;
  - a proxy closing connections idle for 30 s: no reconnect in 70 s; one closing every connection
    every 5 s while a reply streams: the turn completes once;
  - the server's address changing while the old one goes silent: the machine finds it again;
  - a laptop asleep (SIGSTOP and `docker pause`) past the lease, woken an hour later by its own
    clock (libfaketime): its session went on elsewhere once with its conversation, and it is
    given nothing of it after.
- `machines_people_tests.blood`:
  - a code works once and by no access key, two people approving one code at once make one
    machine, guesses at full speed on the approval page stop at the limit and the right code with
    them, another person is not held by them, and a flood of machines from one address is refused;
  - a token replaced while a turn runs: the turn completes whole and once, the old token opens
    nothing, the next turn runs; a machine removed while connected is saved, emptied and refused;
    one asleep when removed is cut off after the leave time and keeps its work;
  - one person's session never runs on another member's machine nor another organization's, which
    get nothing of it from any node route, even with the organization's machine away past the
    lease; an owner sees a member's machine is there and nothing of it, cannot drain it, and
    removes it;
  - a member's own two laptops asleep when an owner removes them from the organization (the lab's
    leave time is 60 s, standing for the hour): the one woken within it connects, makes its
    session's last save and is cut off when the time is up, not before; the one woken after it,
    its clock two days on, is refused, never connects, and keeps what it did not save;
  - a machine of another version is told before any message which side to upgrade.
- Pure: `pkg/session/src/machine_tests.blood` (the placement table and its planted bug, the
  order of `fit`'s reasons); `pkg/api` (codes); `apps/mend-node/src/pair.blood` (units, lingering
  words); `apps/mend/src/machines.blood` (sizes, the list's words).
- `db`: `pkg/store/src/machines_tests.blood`: pairing once and by no key, guesses, two approvals at
  once (20 rounds); who sees which machine and how much (the organization's, one's own, another
  member's as an owner sees it and as a member does not, another organization's), who manages and
  removes which; tokens replaced twice before shown; a machine whose owner left drained, cut off
  after the hour, and kept if they come back first.
- `pkg/linux`: a private file is 0600 whatever the umask, replaces what was there, and does not
  follow a link planted where its temporary file goes.

Seen failing first: the drain test sent a new prompt to the drained machine (the engine kept any
connected node without weighing it) until placement weighed every machine that is not the
install's; the race test counted a lost race as a guess and locked the person out after 10
rounds; the whole-session test waited 15 s after pairing on a 401 until a claim reloaded the
tokens at once; the version test answered an HTTP/2 request's missing upgrade, which real nodes
never send; and the asleep test showed that a prompt sent before the server noticed the
silence settles interrupted (as designed: never sent twice).

## Measured

On this 32-core machine, with the scripted Codex; CI's runners are about 2.7 times slower.

**Placement and the engine** (`machine_tests`, `engine_measure_tests`, tag `measure`):

- `session.fit` and `session.place` for 1,000 sessions over 100 machines, a quarter of them one
  person's each: 1.6 ms in all, alone; 12.7 ms with the engine's own machine facts.
- The engine's tick against Postgres, with 100 machines connected and 1,000 sessions of ten
  people each waiting with a prompt: every prompt is given in 63 ticks, 13.6 s (16 a tick, by
  `ready_turns`), a tick taking 213 ms on average and 299 ms at worst. Each placement costs about
  13 ms of queries (the session's need, its stale and ended workspaces, the ask on its workspace's
  row, the turn's two steps). With all 1,000 turns given, a tick takes 1 ms on average, 2 ms at
  worst. Reloading tokens and machines, which the engine does each second: 0.5 ms.
- So a thousand prompts arriving at once wait up to 14 s to be given, and the engine reads no
  channel for up to 0.3 s at a time meanwhile: well inside the 15 s of silence a channel is
  allowed. Batching the placement's queries is the next step if that is ever too slow.

**A laptop's link** (`machines_measure_tests`, tag `measure`): a laptop in a network namespace of
its own, through slirp4netns and Caddy, with no shaping and with 80 ms added to each round trip and
1% of what it sends lost (`tc netem` on its side). Ping to the server: 0.035 ms and 80.03 ms.

| | No delay or loss | 80 ms, 1% loss |
| :--- | ---: | ---: |
| A new session, to the first word of its reply (a new workspace, the agent ready, the turn) | 548 ms | 797 ms |
| The same, to the end of its reply | 1,119 ms | 1,343 ms |
| A second turn, to its first word | 160 ms | 220 ms |
| The same, to its end | 709 ms | 990 ms |
| A save of 2 GiB of random bytes, written in | 12.9 s | 13.1 s |
| The same, in the server's store | 30 s after the write began, a capture naming it registered at 32 s | 282 KiB/s over ten minutes (169 MiB); about 210 KiB/s over 80 minutes in an earlier run, so 2 GiB in about 2.8 h |

A turn's latency grows by about a round trip per exchange it waits on: the prompt to the node,
the agent's first reply back. A large save is bound by TCP over a lossy link: at 1% loss and 80 ms,
one connection carries a few hundred KB/s (Mathis: MSS × 1.22 / (RTT × √p) ≈ 220 KB/s for an MSS
of 1,460), and the node ships one pack at a time per lane. The lossy row's rate is what the link
carried over 80 minutes of that save, stopped there; the test itself measures ten minutes of it
under loss and checks the rate is at least half of that bound, and that the save without loss is
in the store and registered. Shipping packs over several connections at once would raise it, and
is not done here.

Measuring this found a fault, fixed here: the server's HTTP layer gave a whole request 60 s from
its head to arrive, so over such a link every put of a pack of 16 MiB or more was answered 408,
and the save never completed. The server now gives a request 15 minutes in all and gives up on
one that sends nothing for 30 s (`run.blood`: `REQUEST_MS`, `READ_GAP_MS`). An idle connection to
the server may now wait 15 minutes too; the server listens on 127.0.0.1 behind Caddy, which
holds the outside's connections.

## Packages

- `ratelimit` (Blood's): taken, for machines asking to pair from one address (`Hub.pair_allowed`:
  2 a second, 30 at once, 4,096 addresses kept, a new one refused when they are full), so a
  flood is refused before Postgres is asked. Passed over for the guesses: they are counted in
  Postgres, in the same transaction as the lookup, so every worker sees the same count and a
  restart forgets none.
- `schedule` (Blood's): passed over for reconnecting. The channel's waits are set by what the
  server said (a refusal names how long to wait, a welcome resets it) between reads of its slots,
  in a loop that must keep reading them; `schedule`'s runners drive one call to its end.
- `std.Redacted`: every node token, pairing code and poll secret is held in it from where it is
  read to where it is used (a header, a hash, the answer that shows a code).
- Blood's own `tls` is not used: TLS is OpenSSL's, through `pkg/ossl`.

## Where this differs from the plan and from today

- The plan named `tls.openssl`; the node uses `pkg/ossl` through the object store's client,
  which already resolved names with a deadline, checked certificates and kept connections. The
  plan is changed.
- The plan's 4.4 asked for `mend server start` that survives a reboot: `--boot` does, as a user's
  own service, at boot when the user lingers. The plan is changed.
- Today's Mend has the browser mint the code and the machine type it in; here the machine shows
  the code and a person approves it (the brief's way), so nothing secret is ever typed on the
  machine and the person sees the machine's own name, platform and address before approving.
- A machine removed or forgotten keeps its workspaces when it comes back (today's tears them
  down): its work may be the only copy.
- Joined with access (4.1a) here: pairing is access's approvals of kind `machine` and the
  approval page, not a table of its own (an earlier draft had one, and its own `/pair` routes);
  approving needs a sign-in; machine routes ask `access.decide` (`ListMachines`, `PairMachine`,
  `ManageMachine`, `EvictMachine`); the approval page counts a signed-in person's codes that name
  nothing, and `/auth/approvals` is rate-limited per address, for `mend login` too.

## What is not covered

- macOS machines, standbys, moving a running session on purpose, and SSH: later, as the brief says.
- A machine asleep past its cut-off is never told to give back the login it was lent; what it
  read of it stays read.
- A register is answered only once its capture is checked, which may take minutes, so the node
  waits up to 30 minutes for it: over a link frozen in the middle of one, that save waits that
  long before it is asked again (turns and other saves go on).
- HTTP/2, Happy Eyeballs, IPv6 zone ids, DNS over TCP and NSS modules (above).
- Certificate revocation lists and OCSP: a certificate is refused for its CA, name and dates, not
  for being revoked. Replacing the CA, as tested, is how an operator revokes.
- Clock skew is not measured against the server's: nothing here needs the two to agree, and a
  certificate's dates are the only check that depends on the machine's clock.
- The microVM suites (`vm`, `resume-vm`, `removal-vm`) were not run locally for this change; the
  channel and requests they use are the same code as Docker's, which every suite here ran.
