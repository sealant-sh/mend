# People, organizations and access

Status: in progress, Phase 4.1a, 30 December 2026. Ticket SLNT-1792. The plan is
`docs/blood-phase4.md`; the decisions it keeps are today's ADRs 0003, 0004 and 0023
(`origin/main:docs/adr`).

Several people, in organizations that do not trust each other, share one server. This document says
who may do what, how a request proves who it is, and what each test shows. It grows with each PR of
the piece.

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
| Read a project, start a session in it | a member who sees it | refused | yes |
| Share a project, or make it private | an owner who sees it | refused | yes |
| Take over a private project whose creator left | an owner | refused if they see it | yes |
| Read a session: detail, events, diff, checkpoints, landings, saves | a member who sees its project, or its owner | | yes |
| Send a turn, interrupt, land, export, discard, delete, recover | the session's owner | refused | yes |
| Stop a session | its owner, or an organization owner, who need not see it | refused | yes |
| Change a role | an owner | hidden | no |
| Remove a member | an owner, of someone else | refused to owners, hidden to members | not an owner |
| Leave | the member themselves | | yes |
| Issue a password reset link | an owner, for a plain member in no other organization who is not the operator | refused to owners, hidden to members | no |
| List, make and revoke keys; change the password; sign out; switch organization; approve a machine | the person themselves | | no |
| Connect, list and remove one's own agent logins | the person themselves | | yes |
| Answer what a session's agent asked | the session's owner | refused | yes |
| List machines | any member: the organization's, their own, and for an owner that a member's own exists | | yes |
| Pair a machine | its person, for their own; an owner, for the organization's | hidden | no |
| Rename, drain, limit, remove or forget a machine | its person, for their own; an owner, for the organization's | refused for the organization's, hidden for another's own | yes |
| Remove a machine from the organization | an owner, whosever it is; its own person | refused for the organization's, hidden for another's own | yes |
| The operator's actions | the operator | hidden | no |

A project is seen by its creator, and by every member when it is shared. Projects are private when
made unless their creator shares them.

What differs from today, and why:

- **An owner's reset link.** Today an owner may reset any member who is not an owner or the operator.
  A member here may own another organization, and whoever holds the link holds the account, so an
  owner here may reset only a member who is in no other organization. The operator may reset anyone.
- **A key and the operator.** As ADR 0023: a key never acts as the operator, never manages
  credentials, and never changes who owns an organization. The answer is 403, so the person knows to
  sign in.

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
