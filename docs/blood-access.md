# People, organizations and access

Status: built, Phase 4.1a, 30 December 2026. Ticket SLNT-1792. The plan is
`docs/blood-phase4.md`; the decisions it keeps are today's ADRs 0003, 0004 and 0023
(`origin/main:docs/adr`).

Several people, in organizations that do not trust each other, share one server. This document says
who may do what, how a request proves who it is, what ends when access ends, and what each test
shows, with its numbers.

## The rule

`pkg/access` holds one pure function, `decide(actor, action, target) -> Verdict`. Every route,
stream, job and command asks it before it has any effect.

- **Who asks** (`Actor`): a person, the one organization this sign-in or key acts in, their role
  there (`owner` or `member`), whether they are the server's operator, and whether the request was
  signed by an access key or a browser.
- **What is asked of** (`Target`): the facts the decision needs, read from the database. For a
  session: its organization, its project's creator and whether the project is shared, and the
  session's owner.
- **The answer** (`Verdict`): `Allow`; `Hidden`, which answers exactly as a missing thing does; or
  `Refused` (403), for something the person sees and may not do.

A route cannot skip the question. The store's writes take an `access.Grant`, which only
`access.check` makes, and they decide again with the facts they read under their own locks, in the
transaction that has the effect (`access.still`). A removal or a role change that commits between a
route's check and its write therefore wins.

### The table

`pkg/access/src/access_tests.blood` writes this table a second time as data and checks `decide`
against it for every combination of the facts (8,192 of them) and every action. A member is
someone in the same organization; anything in another organization is hidden from everyone.

| Action | Who may | Others in the organization who see it | By key |
| :--- | :--- | :--- | :--- |
| List projects, create a project, list sessions, read the organization | any member | | yes |
| Invite | an owner | hidden | no |
| List and revoke invitations, read the audit log, list departed members' private projects | an owner | hidden | yes |
| Rename the organization (`RenameOrg`) | an owner | hidden | yes |
| Read a project, start a session in it | a member who sees it | refused | yes |
| Share a project, or make it private | an owner who sees it | refused | yes |
| Read a project's network policy, and how far it has reached | anyone who sees the project | refused | yes |
| Change a project's network policy | an owner who sees it | refused | no |
| Read a project's variables, and its secrets' names (`ReadEnv`) | anyone who sees the project | refused | yes |
| Add, change and remove a project's variables and secrets (`ChangeEnv`) | its creator, or an owner, who sees it | refused | yes |
| Take over a private project whose creator left | an owner | refused if they see it | yes |
| Read a session: detail, events, diff, checkpoints, landings, saves | a member who sees its project, or its owner | | yes |
| Send a turn, interrupt, land, export, discard, delete, recover | the session's owner | refused | yes |
| Stop a session | its owner, or an organization owner, who need not see it | refused | yes |
| Change a role | an owner | hidden | no |
| Remove a member | an owner, of someone else who is not the operator in their only organization | refused to owners, hidden to members | not an owner |
| Leave | the member themselves | | yes |
| Issue a password reset link | an owner, for a plain member in no other organization who is not the operator | refused to owners, hidden to members | no |
| List, make and revoke keys; change the password; sign out; switch organization; approve a machine | the person themselves | | no |
| Connect, list and remove one's own agent logins and Git logins | the person themselves | | yes |
| Answer what a session's agent asked | the session's owner | refused | yes |
| List machines | any member: the organization's, their own, and for an owner that a member's own exists | | yes |
| Pair a machine | its person, for their own; an owner, for the organization's | hidden | no |
| Rename, drain, limit, remove or forget a machine | its person, for their own; an owner, for the organization's | refused for the organization's, hidden for another's own | yes |
| Remove a machine from the organization | an owner, whosever it is; its own person | refused for the organization's, hidden for another's own | yes |
| The operator's actions | the operator | hidden | no |

A project is seen by its creator, and by every member when it is shared. Projects are private when
made unless their creator shares them.

Who sees an organization's machines, and what of another member's own, is 4.1b's to fill in: the
table has its actions (`ListMachines`, `PairMachine`, `ManageMachine`, `EvictMachine`), and until a
machine table exists no machine is found, so none is shown.

### Where the question is asked

- **Routes.** `apps/mend-server/src/gate.blood`'s `route_access` names what each route asks, with
  no default arm: a route added to `api.Route` does not compile until someone decides. The walk test
  (below) has a second table of its own, written apart, and a test checks the two agree.
- **The store.** Every function that acts for a person takes the `access.Grant` for its action and
  its subject, and does nothing with a grant for anything else. A write calls `store.hold` after
  taking its subject's lock: it reads the person's membership, their account and their key or
  sign-in again, locked for share, and decides again with the facts read now. A removal, a revoke, a
  sign-out or a role change that commits first wins; one that comes after waits for the write.
- **Streams.** An event stream remembers who opened it. Removing a person, revoking a key, signing
  out, a password change and switching organizations end their streams at once. Once a second the
  feeder checks every stream's credential and access again, which ends streams of a key that
  expired, a project made private, or a change made by another server process.
- **Jobs.** The lander asks again, as the person who asked for the landing, before each step: a
  person removed, or no longer the session's owner, lands nothing. The retention thread stops, with a
  final save, every open session whose owner lost access, so a server stopped between a removal and
  its stops makes them when it comes back.
- **Commands.** The CLI uses the API only. `mend-server set-password` and `mend server password`
  rest on access to the server's database, and say so. So does `mend-server first-link`: while
  nobody has a password, it makes this machine's person a reset link of their own (one use, a day,
  each ending the one before, only its SHA-256 kept), with a login from their name if they have
  none, which `mend server start` and `mend server status` print to a terminal, and only to one (with
  none, a log, a cron job, they name `mend server status` and make nothing), as
  `URL/reset?first=LOGIN#TOKEN`: "Choose your password", then signed in. Once a password is set it
  makes nothing. `GET /auth/first-run` is open and says only `waiting` or `ready`, for the sign-in
  page's "First time here?" line.

### Locks

The organization's row, then a member's row (through `hold`), then whatever else the change
touches; a session's row first when the change is a session's. A removal deletes the membership,
revokes the organization's keys and ends its sign-ins in one transaction that takes no session's
row, and stops the sessions after, each in its own: a prompt that holds its session's row waits for
no organization, and no two writers wait on each other.

What differs from today, and why:

- **An owner's reset link.** Today an owner may reset any member who is not an owner or the operator.
  A member here may own another organization, and whoever holds the link holds the account, so an
  owner here may reset only a member who is in no other organization. The operator may reset anyone.
- **A key and the operator.** As ADR 0023: a key never acts as the operator, never manages
  credentials, and never changes who owns an organization. The answer is 403, so the person knows to
  sign in. The CLI signs in with the password for just that command.
- **A refused reset link** reads the same for every reason (the person is an owner, the operator, or
  in another organization too), and names who can help: the operator.

## Accounts and sign-in

- **Passwords** are hashed with scrypt from OpenSSL (`pkg/ossl`: `EVP_PBE_scrypt`, with a memory
  bound), N = 2^17, r = 8, p = 1: OWASP's first choice, 128 MiB each. The plan named Argon2id; it
  needs OpenSSL 3.2, and Ubuntu 24.04, where most people will install, has 3.0. Each hash is kept as
  `$scrypt$ln=17,r=8,p=1$<salt>$<hash>`: a sign-in whose hash has other settings is hashed again,
  so the algorithm can change later without anyone noticing. A login that does not exist costs one
  hash too, against a hash no password has, so it takes as long as a wrong password.
- **At most two hashes run at once**, on the server's API workers: 256 MiB at most. With the 4
  diffs, 2 forge checks, 6 captures' checks and 4 of the store's other slow calls that may also
  run on them (`storeslow.blood`), 18 of its 22 workers at most are slow, and 4 are always free for
  everyone else, however long a store that stalls takes. The disk store's own puts and gets are
  bounded by the node's upload and the machine's disk, not by slots. A sign-in that finds both slots busy is answered 503 with
  `Retry-After: 1` at once, and holds no worker while it waits. The CLI tries again. Measured
  again for the next point (OpenSSL, through Python's `hashlib`, on a 32-thread desktop): one hash
  is 176 ms and peaks at 127 MiB; with 2, 4 and 8 at once each takes 179 to 222 ms. More slots would
  buy little speed for much more memory, so two stay: about 11 sign-ins a second, 256 MiB.
- **A hash that cannot be worked out is never a wrong password.** Each needs its 128 MiB; on a
  small machine, or a busy one, OpenSSL's allocation can fail. `check_password` says `Unable`, and
  a sign-in answers 503 `short_of_memory` ("the server is short of memory to check your password:
  try again in a moment") with `Retry-After: 5`, never counted as a failed try, and the same for a
  login that does not exist, so it tells no one which logins are there. An error record says so
  (`error.kind` `short_of_memory`, `error.place` `server.auth.*`) and names no login. A password
  changed, an invitation accepted or a reset used whose new hash cannot be made answers the same;
  `mend-server set-password` says the machine is short of memory for it. For tests,
  `MEND_SERVER_TEST_HASH_FAILS=N` has the next N hashes fail so.
- **A browser's sign-in** is 32 random bytes in a cookie; only their SHA-256 is kept. The cookie is
  `HttpOnly`, `SameSite=Lax`, `Path=/` and host-only; over https it is `Secure` and named
  `__Host-mend_session`, over http `mend_session` (a browser refuses a `__Host-` cookie that is not
  `Secure`). It lasts 7 days from its last use and 30 at most, and ends at sign-out, at a password
  change (every other sign-in of the account), at a reset (all of them), and when its person is
  removed from the organization it acts in or disabled.
- **Each sign-in or key acts in one organization.** A sign-in starts where the account's last one
  acted, or where it joined first; `POST /auth/switch` moves it, and ends its streams. A key acts in
  the organization it was made in, always.
- **The first account** of a new install is made by `mend-server create-person` (which `mend
  server start` runs): it is the operator and the owner of an organization of its own. Everyone
  after joins by invitation.

### Where a request may come from

`--origin` (or `MEND_ORIGIN`) says where browsers reach the server; without it, the address it
listens on (and `localhost` for loopback). Nothing is taken from `Host` or a proxy's headers. A
request that carries the sign-in cookie is refused, before anything is read, when it writes without
an `Origin` of the server's, or when the browser says it came from a sibling or another site
(`Sec-Fetch-Site`) and it is not a top-level `GET` navigation (ADR 0004). This holds beside a key
too. A sign-in, a reset and accepting an invitation, which need no cookie, are refused from a page of
another site as well, so no site can sign a visitor in as someone else.

### Slowing repeated failures

The server's HTTP layer gives a handler no peer address, and behind Caddy every peer would be
Caddy, so failures are not counted by address. They are counted in the database
(`sign_in_failures`):

- for a login, from every browser that never signed in as it;
- for one browser, once it signed in as that login: on success the server gives it a device cookie,
  a nonce and its HMAC under a secret of the server's (`server_secrets`), which no one else can
  make.

The first five failures cost nothing. After them, each must wait twice as long as the last, up to
15 minutes; a count with no failure for a day starts again. An attempt that has to wait is refused
at once with 429 and spends nothing, so knocking does not push the wait further out, and runs no
hash. A success clears the count.

What a guesser can still do: keep a login's count for new browsers full, so its person, signing in
from a browser they never used, waits up to 15 minutes between tries for as long as the guessing
goes on. A browser they used before is never slowed by it, and a reset link (from an owner or the
operator) signs them in on a new browser and gives it its own count. The guesser gets at most five
tries, then one every 15 minutes, for each login.

`ratelimit`'s `KeyedLimiter` was read and passed over: it lives in one process's memory, and when its
`max_keys` cap is full it refuses new keys, so a flood of made-up logins would either refuse
everyone's sign-in or slow no one's. The database's counts survive a restart and cannot be crowded
out.

## Organizations

- **Invitations** are single-use links, `<origin>/join#<token>`: 32 random bytes, only their
  SHA-256 kept, 7 days by default and 30 at most, revocable. Accepting locks the invitation's row,
  so of two at once one joins and the other finds it spent. A new account gives a name, a login and
  a password, and may ask for a key for its machine in the same request (`mend join`); someone
  signed in joins as themselves, and an invitation as owner promotes a member.
- **Roles** change under the organization's row lock: of two owners demoting each other at once,
  the second is refused, and the last owner stays.
- **Leaving and removal.** The last owner cannot leave or be removed, and no one leaves their only
  organization: an owner removes them. A removal, in one transaction: the membership goes, the
  person's keys for the organization are revoked (joining again revives none), and their sign-ins
  acting in it end; from their last organization, all of them end. The account is then in no
  organization and opens nothing, but it is not disabled: they come back by accepting a new
  invitation with their login and password. The operator is not removed from their only
  organization, since no one could then run the server. Then, at once: their
  streams end, and their sessions are saved and stopped by the one stop (`stop_in`: the final
  save and the turn's stop), never discarded; prompts of theirs still queued settle as interrupted. Being
  removed and having one's work saved are two facts: `GET /org/departed` (`mend departed`) says, for
  the owners, each session of people who left and whether it is saved yet, with the machines still
  holding a workspace of it.
- **Their private projects** stay, unseen. An owner finds them by id (`mend departed` lists them)
  and takes one over (`mend project take-over`), which the audit log records.
- **Reset links**: one-time, 24 hours, only the newest works; using one ends every sign-in of the
  account. It works only while its maker could still give it, and not after the password changes. See the table for who may give one.

## Projects

Each belongs to one organization. Its creator chooses private (the default) or shared when making
it; after that an owner who sees it may change it. A project stays shared while someone other than
its creator has a session in it, since making it private would hide their own work from them.
Its name is changed by its creator, or by an owner who sees it, by key too (`mend project rename`,
`POST /projects/{id}/name`): it changes what lists and pages show, and nothing else.
A repository's address is changed by the project's creator, or by an owner who sees it, signed in
(`mend project address`, `POST /projects/{id}/address`), and only to one that shares its history
(docs/blood-projects.md). A project is deleted with every session in it by its creator, while every
session in it is theirs, or by an owner who sees it, signed in (`mend project delete`,
`/projects/{id}/deletion`), shown first with a code (docs/blood-projects.md). Everyone who sees a project reads its sessions, their changes and records; only a session's owner
sends turns, stops it, lands, exports, discards or deletes it; an organization's owner may also stop
any session of the organization, and is told only that it stops.

## Access keys and machines

A key has a name, an organization and an expiry (1 to 365 days, or never); it is shown once and
only its SHA-256 is kept. `mend keys` lists them; `mend keys add` and `mend keys revoke` sign in with
the password. A revoked or expired key's open streams end within a second.

`mend login <url>` opens the browser at `<url>/approve?code=XXXX-XXXX`. The CLI makes the key itself
and sends only its SHA-256, the hash of a secret it asks after the approval with, and the machine's
name. The page, plain HTML with no script, asks the person to sign in if they have to, says which
machine asks and what approving gives it, and asks them to check the code. Approving makes the key
theirs in the organization their sign-in acts in; the key never crosses the page. A code waits 10
minutes, and at most 1,000 wait at once. The page carries a `kind`, so 4.1b's pairing of a machine
uses it too, with its own words: whoever has the machine reads the code and logins of what runs
there. `mend login --key-stdin`, or standard input that is not a terminal, still takes a key.

## The operator

`mend operator` (always with the password: never by key) lists organizations with their counts,
and accounts; makes an organization with its first owner's invitation; invites another owner; sets
how many sessions an organization may have open at once (exact under a race: counted under the
organization's row lock); issues a reset link for any account, recorded in each of its
organizations' logs; and disables an account, whose streams end and sessions are saved and stopped.
Disabling revokes the account's keys and open reset links in their rows, never only holding them
by `disabled_at`; its memberships and roles stay. Enabling it again (`mend operator enable`, `POST
/operator/people/{id}/enable`) gives back its login and password, its organizations and its
sessions (stopped, going on at their next prompt), and its agent and Git logins, which are lent
to nothing while it is disabled; its old sign-ins, keys and reset links stay ended. It revokes what
a disable before this change left live, so it holds whichever version disabled the account. The
operator's own account is neither disabled nor enabled.
None of these reads what an organization holds.

## The audit log

`audit_events`: every change of access, with who, when, what and of what, in the organization's log
(`GET /org/audit`, `mend audit`) for its owners, and the operator's own acts with no organization.
`GET /org/audit` reads it oldest first after a row (`after`, as `mend audit` does), or newest first
before one (`before`, 0 for the newest, as the console pages it), 200 rows at a time. Each row
carries its actor's login and its subject's name read now (`subject_name`, by `AuditAction.subject`):
a person as "Name (login)" even after they leave, a machine or key by its name, a project only when
the reader sees it, and for a session whose it was.
Its rows hold names and ids, never a password, a cookie, a key or a link's secret. An action is an
`api.AuditAction`, which `store.audit` takes, so one no one listed does not compile; the API
document lists every code (`x-mend-audit`), and `pkg/store`'s `audit_tests.blood` checks that each
listed action is written somewhere. Rows keep the code they were written with. Actions:
`organization.created`, `organization.limit_set`, `organization.renamed` (the old name and the new), `invitation.created`, `invitation.revoked`,
`invitation.accepted`, `member.added`, `member.role_changed`, `member.removed`, `member.left`,
`member.password_reset_issued`, `recovery.password_reset_issued`, `account.password_changed`,
`account.disabled`, `account.enabled`, `access_key.created`, `access_key.revoked`, `project.visibility_changed`,
`project.renamed` (no name, old or new), `project.repository_changed` (which repository, and whether
its host changed: never an address), `project.deleted` (how many sessions went with it, and how many workspaces' unsaved work: no
name), `project.taken_over`, `project.network_changed` (its
mode, how many hosts and the revisions, never a host), `project.env_changed` (a variable or a secret added, changed or removed: its name, its lane,
the revision it went from and to, never a value), `git_login.consented` (a person's answer about
their own Git login for a project: its project, the answer and how many repositories, never a URL),
`session.stopped_no_access`, and a machine's `machine.paired`, `machine.renamed`, `machine.drained`,
`machine.undrained`, `machine.limited`, `machine.forgotten`, `machine.removed` and
`machine.cut_off`.

## Secrets in memory

Every password, cookie, key, reset link and invitation token is held in `std.Redacted` from where it
is read (a request's body, a cookie, a file, a terminal) to where it is used (hashed, compared, or
written once to the one answer that shows it), so no `Show`, `dbg` or JSON of a value carrying one
prints it. The API's drafts hold theirs redacted; the CLI writes its request bodies from structs of
its own (`*Wire`) at the one place each secret leaves it.

## What the tests show

`pkg/access/src/access_tests.blood` (6 tests): `decide` against the table, for every combination of
the facts (8,192) and every action; actions asked of the wrong kind of target are hidden; the
operator reads no organization's content. With a bug planted (anyone who sees a session may steer
it), 3 fail; with another (a key may remove an owner), 1 fails.

`pkg/store/src/orgs_tests.blood` (4, `db`): grants taken before a removal, a revoke or a password
change do nothing after (with `hold` made to always agree, 2 of them fail); the last owner stays and
no one leaves their only organization, with no audit row; an organization's limit holds with eight
sessions started at once. `store_tests.blood`: an install from before organizations gets one; eight
people made at once make one operator.

The `access` suite, on the real server (8 tests, CI job `access`), looped three times on 4 CPUs
(`taskset -c 0-3`) besides:

- **The walk**: every route, as Ada (the operator, owner of A), Carol (member of A), Bob (owner of
  B), Dan (member of B) and Eve (a stranger, alone in C), each by key and by browser sign-in, against
  every session, project and person; and with no login at all. 1,008 refusals answer exactly as a
  missing thing does, 141 are refused with 403, 157 get 401 with no login, and 91 reads are allowed.
  A snapshot of the database (every table's rows, and the columns any effect would move) is the
  same before and after all the refusals: no row, event, turn or message to a node. With a route
  planted to ask the wrong action, both the walk and its table test fail.
- **Tokens out of place**: an invitation's token, a reset link's, a sign-in cookie's value, a node
  token and a key with a digit changed, each as a bearer and as the cookie; a key as the cookie; a
  person's key and sign-in on the node's routes and channel: all 401. Cookie writes from another
  origin, with none, beside a key, through forwarded headers, and a sibling site's subrequest: 403,
  and no project made; a top-level navigation from another site reads. A sign-in from another site
  is refused and sets no cookie.
- **Links used once**: a second acceptance of an invitation is told it is spent and makes no
  account; a reset link's second use sets nothing, and the first ended every sign-in.
- **Ends**: a key that expires while its stream is open ends it within the recheck (about 0.3 s
  after it expired, here); a password changed in one sign-in ends another at once, and its stream.
- **Races**: one invitation accepted eight times at once, three rounds: one account each time. Two
  owners demoting each other at once, ten rounds: exactly one demotion takes, one owner is left.
  A person removed while four clients send her prompts on two sessions and two streams read them:
  each prompt is taken before the removal or refused after it, the streams end within 70 ms, no turn
  of hers goes on unstopped, her sessions are stopping with a final save and nothing is discarded;
  her private project stays unseen until Ada takes it over, recorded with the removal and the stops.
  The race test failed first: her queued prompts stayed queued, and now settle as interrupted.
- **Time**: Bob reads Ada's session and a missing one, 400 times each, interleaved: medians of 2,037
  and 2,035 µs here.
- **Load**: ten thousand wrong passwords for one login from eight clients at once, and a hundred
  correct sign-ins at once (numbers below).
- **Secrets**: after sign-ins, invitations, a reset and a key, no table read as text, no error and no
  line of the server's log holds any password, cookie, key or token used.

### Numbers

On this machine, with the server's four API workers (the pool's default then; it has 22 since
the store's budgets); the second column has the server, the tests
and their clients all on 4 CPUs (`taskset -c 0-3`), three runs. CI's CPUs are slower again.

| What | 16 CPUs | 4 CPUs |
| :--- | :--- | :--- |
| One scrypt hash, N = 2^17 | 153 ms alone, 177 ms each with four at once | |
| 10,000 wrong passwords, eight clients | 2.8 s: 8 hashed and wrong, 8,539 slowed (429), 1,453 told busy (503) | 2.9 s: 8 hashed, 8,454 to 8,534 slowed, 1,458 to 1,538 busy |
| Another person's reads meanwhile | median 2.08 ms, slowest 4.1 ms (before: 2.12, 2.27) | median 2.04 ms, slowest 6.1 to 10.4 ms |
| The server's memory | 14.8 MB before, 15.9 MB after | 14.7 MB before, 15.7 to 16.6 MB after |
| 100 correct sign-ins at once | all in after 8.7 s, 5,678 tries, at most 133 for one | all in after 8.8 to 9.2 s, at most 167 tries for one |
| Another person's reads meanwhile | median 2.08 ms, slowest 8.1 ms | median 2.05 ms, slowest 21 to 36 ms |
| The server's memory | at most 278 MB: two hashes' 256 MiB above the 14.8 MB it started at | at most 279 MB |
| A refusal against a missing thing | medians 2,037 and 2,035 µs | medians 2,044 and 2,042; 2,028 and 2,027; 2,040 and 2,041 µs |
| An expired key's stream ends | 0.28 s after it expired | 0.17 to 0.9 s |
| A removed person's streams end | within 69 ms of the removal's start | within 64 to 75 ms |

The hundred sign-ins take nine seconds because two hash at a time, by design: each hash is 128 MiB
and about 160 ms here. The others are told to try again in a second, and hold no worker meanwhile.

## Left for later, and not covered

- **The web console** (4.2a), shared control, email, sign-up without an invitation, sign-in with
  GitHub or a company, budgets, people making organizations, renaming them, and deleting a project,
  an account or an organization (4.4).
- **Per-address budgets**: none, for the reason above.
- **A machine's channel**, and requests with a node's token, ending when its organization or its
  owner loses access: 4.1b's, on this table (`EvictMachine`, and a machine whose owner is gone).
- **Landing a removed person's session**: the lander refuses each step for them (`may_still_land`);
  the test shows the person can no longer be acted for (`actor_in` is gone), not a landing stopped
  between its push's start and end, which is one git push.
- The tests ran on Docker workspaces' paths only where Phase 3's suites already run them; the
  `access` suite runs with no node, so "no message to a node" is shown by no turn, ask or workspace
  row changing.


## Scenarios

Today's tests that this piece ports, from `origin/main`. Each line names the test here once it
exists.

### Kept

The route matrix (`apps/api/src/routes/project-access.test.ts`), on a world of two organizations:

- Every route names its action, or is listed as needing no person; a route with neither fails a test.
- Project reads: a stranger, the other organization, and a member on a private project they did not
  make all get 404 with no effect; the creator and members of a shared project are admitted.
- Steering, landing, discarding, deleting, recovering: 404 to those who do not see the session, 403
  to a member who sees it, admitted for its owner.
- Stop: as steering, and admitted for an organization owner.
- The operator's routes: 404 to everyone else, before anything moves.
- Owner routes from a member: 404 before any write.
- Lists show only what the caller sees: shared projects and the caller's own private ones, and
  sessions only of visible projects.

Sign-in, cookies and origin (`packages/auth/src/auth.test.ts`, `public-network-policy.test.ts`):

- The cookie is `__Host-`, `Secure`, `Path=/`, host-only, `HttpOnly` and `SameSite=Lax` over https;
  over http it has no prefix and no `Secure`.
- Spoofed `Host` or forwarded headers grant no origin trust.
- A cookie-bearing write without `Origin`, or with an `Origin` not allowed, is refused.
- A cookie-bearing request from a sibling site is refused unless it is a top-level `GET` navigation.
- A bearer write with no `Origin` passes.
- The first account on an empty install is the operator; everyone after needs an invitation.
- A disabled account is refused on every path.
- A reset link sets the password once and ends every sign-in.

Budgets (`request-budgets.test.ts`): sign-in attempts have a window of their own, and a refused
attempt spends nothing, so knocking does not push the wait further out.

Invitations (`packages/db/test/organizations.test.ts`, `organization.test.ts`):

- Two accounts racing for one invitation: exactly one joins.
- Revoked and expired invitations are refused.
- A member of another organization joins this one too, with the same account.
- An owner invitation promotes a member.
- The token is shown once; the expiry is 1 to 30 days, 7 by default.
- A signed-in person accepting joins, and that sign-in switches; no second account is made.

Roles and owners:

- Demoting or removing the last owner is refused, with no audit row; roles change only in the
  caller's organization.
- An owner's key changes no ownership.
- Two first accounts racing: one operator.

Switching: each sign-in acts in one organization; after a switch, the other's things are 404; a key
never switches; switching to an organization one is not in is 404 and changes nothing.

Projects: a private project is invisible to another member; made private, it stops reaching those
who no longer see it; take-over finds a departed member's private project by id, and refuses while
its creator is a member.

Sessions and streams: only the owner steers, an organization owner may stop; a removed person's
streams end; a stream sees only what its sign-in sees; a sign-out or a password change ends that
sign-in's streams.

Access keys (`access-keys-postgres.test.ts`): a key works as its person in its organization only;
refused once revoked, expired, disabled, or its person left; a wrong secret never signs in; a key
cannot make or manage credentials; a key acts in the organization it was made in.

Removal (`member-removal*.test.ts`): removal from one organization leaves another working; from the
last, the account is disabled and its sign-ins end; leaving is refused for the only organization and
for the last owner; the person's sessions are saved and stopped; the organization's keys are
revoked, so joining again revives none.

The operator (`operator.test.ts`): creates an organization and an owner's invitation; lists
organizations with counts; issues a reset for any account, recorded in each of its organizations'
logs; reads nothing an organization holds; an operator's key is refused on the operator's routes.

### Left out, and why

- Shared control, steering grants and turns paid by the steerer: shared control is left for a later
  phase.
- `MEND_TENANCY`, the multi-mode gate and `/operator/gate`: one set of rules applies to every install.
- Email-bound invitations: there is no email.
- Upgrade tickets for terminals, screens and embeds: there are no terminals yet (4.2a).
- Folders, references, skills, Slack, Linear, Jira, Executor, Boat keys, hot pools, SSH keys, paired
  devices: not in Blood Mend yet. Machines are 4.1b's and logins 4.1c's.
- Per-address request budgets and `MEND_TRUSTED_PROXIES`: the server's HTTP layer does not give a
  handler the peer's address, and behind Caddy every peer is Caddy. Sign-in slowing is counted per
  login and per browser instead (below).
- People creating organizations (`MEND_ORGANIZATION_CREATION`): only the operator does, at first.
- Project names unique in an organization, rename, removal and purge: projects have no rename or
  removal yet.
