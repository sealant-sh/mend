# Phase 4: a cloud for more than one person

Status: plan, 30 December 2026. Ticket SLNT-1792. Phases 1 to 3 are done: one person can run Codex in
an isolated workspace on their own server, lose the machine, and lose no work. This phase makes that
usable by a team, on more than one machine, with more than one agent, from a browser.

Today's Mend settled most of these questions in its ADRs (`origin/main:docs/adr`). This plan says
which of them hold here, and what is left out. A thread that builds a piece reads the ADRs it names.

## What holds from today

| Decision | From | Here |
| :--- | :--- | :--- |
| The organization is the tenant. Roles are `owner` and `member`, for each organization. | 0003 | Kept |
| Joining is by invitation only: single-use links, hashed at rest, expiring, revocable. | 0003 | Kept |
| The operator runs the machine and cannot read an organization's content. | 0003 | Kept |
| A project is private to its creator or shared with the organization. | 0003 | Kept |
| Anything a person may not see answers as missing, before any effect. | 0003 | Kept. Already true of sessions. |
| A session runs as its owner, on the owner's logins. | 0003 | Kept |
| Removing a member stops and saves their sessions, and closes their streams. | 0003 | Kept, by Phase 3's stop |
| One HTTPS origin. A proxy the operator runs ends TLS. | 0004 | Kept: Caddy |
| An access key acts as its person, in one organization. | 0023 | Kept. `mend login` already uses one. |
| One refresher for each login. Every other copy cannot refresh. | 0008 | Kept |
| Claude runs on a setup token, or an API key. | 0005, 0018 | Kept |
| An API key can name a custom endpoint. | 0018 | Kept |
| A paired machine dials out. It needs no open port. | 0030 | Kept: the node already dials the server |
| A project has one or more repositories, and each has its own change. | 0032 | Kept |
| A standby is ready before anyone asks, and is bound when claimed. | 0001 | The idea is kept. The mount is not needed: a restore fills an empty workspace. |

## What is left out, at first

- **Shared control.** Only a session's owner sends it turns; an organization's owner may stop it.
  Everyone who sees the project reads the session. Letting others steer needs a Linux user, a home
  and a login for each person in one workspace (ADRs 0013, 0016), which touches every part of the
  guest. It is worth its own phase, once people ask for it.
- **Sign-up without an invitation**, email, teams inside an organization, and roles for one project.
- **A single and a multi mode.** One set of rules applies to every install. A new install has one
  organization, and the web console shows no organization chrome until there is a second.
- Boat, Executor, Slack, Doppler, Linear and Jira.

## The pieces

### 4.1 Three that can be built side by side, then two across them

**a. People, organizations and access.** `pkg/access`: one pure function answers who may do what to
which thing, and every route asks it. Accounts with a password (scrypt, from OpenSSL: Ubuntu 24.04's has no Argon2id) and a browser
sign-in cookie; invitations; roles; private and shared projects; access keys with names, expiry and
revocation; the operator's commands; an audit log. `mend login` opens the browser to approve a
machine, and still takes a key. *Ends with:* two organizations on one server, two people in each. A
test walks every route as each of the four and one stranger, and shows that a refusal has no effect.

**b. Machines.** Built: `docs/blood-machines.md`. A node reaches a server on another machine: TLS
through `pkg/ossl` (the object store's client; `tls.openssl` is not used), with certificates
checked. `mend node pair` prints a code that the person approves. A machine belongs to
an organization, which its owners add, or to one person, and then only that person's sessions run on
it. Placement follows that, with a limit for each machine. `mend nodes` lists them with what each
runs; draining and removing one go through Phase 3's stop and removal. *Ends with:* a laptop behind
NAT runs a session for a server on another machine, sleeps, and the session goes on elsewhere.

**c. Agents and their logins.** An agent interface with Codex and Claude Code behind it, tested
against recorded transcripts. A person's logins are sealed at rest with OpenSSL; one refresher owns
each, and a workspace gets a copy that cannot refresh, replaced while it runs. API keys and custom
endpoints. Requests the agent makes of the person (approve, answer) reach the CLI. *Ends with:*
`mend claude "…"` works like `mend codex "…"`, resumes on another machine with its conversation, and
a login refreshed in the middle of a turn interrupts nothing.

**d. What an operator can see** (`docs/blood-telemetry.md`). Two PRs. The first built
`pkg/telemetry`: every program's records on `std.Log` with the same fields, as text on a terminal
and JSON lines otherwise, filtered by `BLOOD_LOG`; `allow.blood`, the one place that decides which
fields and codes may leave, by their shape; and how a program ended (a trap, a signal, out of
memory). It also built `telemetry.export`: logs, spans and metrics over OTLP/HTTP when
`OTEL_EXPORTER_OTLP_ENDPOINT` is set, and errors to Sentry as envelopes when `SENTRY_DSN` is, so
that Sentry groups them. Both go over `pkg/ossl`, through one queue of 2,048 that drops and counts
what does not fit. It moved `mend-guest`, `mend-egress`, `mend-runner` and `mend-capture` to
`std.Log`, and added `blood-lint.json`. The guest grew 90 KB and starts as fast. A dead, slow,
silent or frozen collector or Sentry changed no turn's latency, measured against stand-ins, the
OpenTelemetry Collector and `promtool` in CI's `telemetry` job. The second, once a, b and c are
merged, moves the server and the node, and carries one trace from the CLI to the guest and back
(through the API, the turn and job rows, `nodeproto`, `guestproto` and what starts a runner or a
proxy). It adds their metrics, `/metrics`, `/healthz` and `/readyz`, and `std.Redacted` for every
secret they hold. *Ends with:* a prompt is followed from the CLI to the guest in one trace, and a
collector or Sentry that is dead, slow or frozen changes no turn.

**e. Gates, then correctness of the public API.** Two PRs. The first is gates in CI
(`docs/blood-gates.md`): a lint baseline that fails on a new `silent_try_discard`, `unused_needs` or
`unused_fails`; what each suite ran, read from `blood --json test` against a committed list; one job,
`Check`, that needs every other; pure packages checked for C and host services; models that name the
invariant each planted bug breaks; and waits for a condition, with a reason for each long sleep. The
second, once a, b and c are merged, takes each fault below and shows it failing first:

- A request asked again does nothing twice. A prompt, an interrupt, a stop, a new session and a
  landing carry an operation id from the client, kept with a fingerprint of the request, in the
  transaction that did it. The same id and request gives the first answer again, "nothing to do"
  included, so a repeated interrupt never ends the next turn. The same id with another request is
  refused. The CLI makes one for each command and keeps it for its own retries. With a model.
  Done: `docs/blood-api.md`, "Operation ids". A person's stop also settles the prompts queued
  before it, which otherwise started the session again once its turn ended.
- A stop is one transaction (`store.stop_in`, done): the final save asked and the open turn stopped
  together, for a person (`stop_session`), a drain and an owner without access alike, each with
  its reason. As two, a prompt sent between them was the turn the stop ended.
- `GetSession` reads the session, its turns and the cursor to follow from in one snapshot. Done
  (`store.session_snapshot`): read apart, a turn queued between the reads was shown with events
  after the cursor.
- Events have types: each kind its own shape in `pkg/api`. A client that meets a kind it does not
  know goes on; one it knows and cannot read stops, without moving its cursor first. Saves,
  checkpoints, landings and workspaces changing are events, written in the transaction that changed
  them. A read is bounded in bytes as well as rows. Types, reading them and the bound: done (`docs/blood-api.md`,
  "Events"). The new events and the waiting words, written again only when they change (migration
  11): done.
- Every route asks `pkg/access`, checked by a test that lists the routes, if a has not done it.
- Each `silent_try_discard` in the server and the node is fixed where it hides a lost fact, and the
  rest are marked with their reason. One is the node's `noop_ask`, which says "the server hears it is
  gone" when the write that makes it true failed.
- The guest's spawn report, read in a blocking read, measured with a slow directory and many spawns,
  and given a deadline if it stalls the guest's loop.
- `verify.Sut` where a model's rules are written again in SQL: `pkg/store`'s removal and retention
  against `LedgerModel` and `GuardModel`, on Postgres.
- `AGENTS.md` as an index of what to read for which area.

*Ends with:* each fault above has a test that failed before its fix, and CI fails on a new discard,
a long sleep without a reason, a test that did not run, or a job that did not succeed.

### Then Blood 0.0.28

A PR of its own once 4.1 is merged, before 4.2: `blood guide upgrading`, `blood rewrite --to 0.0.28`,
`blood pkg update`, the version and both sums in `tooling/install-blood.sh`, and every suite run on
it with nothing skipped. `blood-web` and `switchblade` are already on it.

### 4.2 Then three more

**a. Web console.** The API document is generated from `pkg/api`, and the console's client from that.
Sign in, projects, sessions, the conversation with its requests, the change, checkpoints and landing,
machines, people, settings and the operator's logs. It uses the Sheet kit of `packages/ui` and the
redesign agreed for today's web app. Terminals over WebSocket come with it. The session list is read
from summaries, apart from a session's content. Content and diffs load when they are wanted. Each
terminal viewer has a bounded buffer, and one that fell behind gets a fresh picture of the screen
instead of what it missed. *Ends with:* a person who
has never seen the CLI is invited, connects a login, runs a session and lands it.

**b. Git logins, secrets and policy.** A person's GitHub or GitLab token, sealed, and added to Git
requests by the proxy, so it never enters a workspace. Private clones, `mend land` and `mend export`
to a URL, and pull requests on GitHub. A pull request is found or made by its repository, head and
base, so a retry finds the same one, and a merge names the head it expects. A project's environment
and secrets. Its network policy, from the server instead of a node's flags. Tools given to agents:
finding a tool is apart from being allowed to call it, and each call asks `pkg/access` with a
revocable token bound to the organization, the session and what it may do. *Ends with:* a session on a private GitHub repository lands as
a pull request, and a search of the workspace finds no token.

**c. Projects with several repositories.** ADR 0032's rules on the capture chains of Phase 3: one
workspace with a directory for each repository, and a checkpoint, a diff and a landing for each.

### 4.3 Then

**a. Standbys.** A few empty workspaces kept ready for each project, so a session starts at once.
**b. macOS.** A Mac as a node, with Virtualization.framework behind `Vmm`.
**c. SSH and editors.** `mend ssh <session>`, for VS Code, Zed and JetBrains.

### 4.4 Ready for other people

What must be true before anyone outside the team is let in: an independent review of isolation and
access; budgets for each person and organization; a jail for `mend-egress`; `mend server start` that
survives a reboot (`--boot`, from 4.1b, as a user's own service: at boot when the user lingers);
backup and restore of the database with the master key; an upgrade path; and
deleting a project, an account and an organization.

Cut-over stays the owner's call. The earliest sensible time is after 4.2, when Blood Mend does what
he uses today's Mend for each day.

## Rules for every piece

- Phase 3's lessons are in the briefs: freeze machines as well as killing them; list the states in
  between; say whose fact each number is; never take an error for an answer; no shared thread waits
  on one workspace; bound memory, disk and time.
- Every kind of job says how it recovers: safe to repeat, ask the destination, ask the machine that
  had it, or end with its process. A lease that ran out never proves the work did not happen. A
  timer that fires keeps what it will send, and an id the receiver knows it by, before it sends.
- Each PR passes `Check` (`docs/blood-gates.md`): no new discard without a reason, no long sleep
  without one, every test on its suite's list run and passed.
- Migrations are numbered here, so that threads do not meet: 7 is access, 8 machines, 9 agents and
  logins, 10 operation ids (4.1e), 11 the waiting words and their events (4.1e), 12 Git logins
  (4.2b), 13 whose Git login reads a repository (4.2b). Each later one takes the next number when
  its PR is rebased to merge, so the list never has a gap.
- `people` is the account and `projects.organization_id` the tenant, both access's. A machine has an
  `organization_id` and, when it is one person's, an `owner_id`. A login has an `owner_id`. Until
  access lands, the other two threads use the one person there is, and join in the PR that merges
  second.

## Questions for Mend's owner

Work goes on with the recommendation until he says otherwise.

1. Shared control later, not in this phase? I recommend later.
2. Accounts with a password first, and sign-in with GitHub or a company's own later? I recommend that.
   It works on a server with no internet name.
3. One person's machine runs only that person's sessions? I recommend yes. Whoever has the machine
   can read what runs on it.
4. Several repositories in this phase, after the first web console? I recommend that order.
