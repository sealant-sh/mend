# Phase 4.2b: Git logins, secrets, network policy and tools

Status: being built, 31 December 2026. Ticket SLNT-1792. `docs/blood-phase4.md` is the plan this
piece comes from. This file says how the piece is built, PR by PR, and grows with each one.

## The shape

- **A workspace never holds a Git token.** It clones a plain `https://` URL. Its proxy sets the
  `Authorization` header itself, and only on requests that fetch one of the project's own
  repositories. A push from the workspace is refused by the proxy.
- **Every push goes from the server**, only to `mend/*`, never forced. The token is in git's
  environment, never its arguments. The same holds for `mend land` and `mend export` to a URL.
- **Pull requests are the server's**, through GitHub's REST API. One is found by its repository,
  head and base before one is made, so a retry finds the same one. A merge names the head it
  expects.
- **A project's secrets** are either brokered (the workspace holds a placeholder, the proxy adds
  the value) or direct (in the agent's environment, where the agent reads them).
- **A project's network policy** is held by the server and sent to each proxy as a revision.
- **Tools for agents** go through an MCP server in the workspace. Finding a tool needs no right.
  Calling one asks `pkg/access` again, with a token bound to the organization, the session and
  the tools it may call. The token stays on the node.

## Today's Mend, and what holds

Read from `origin/main`: ADRs 0007 (landing), 0010 (secret files), 0028 (Mend's copy of a GitHub
login), `packages/domain/src/workbench/access-policy.ts` and the project secrets routes.

- **Kept:** a person's token sealed under the server's key (0028). A secret delivered direct or
  brokered, where only an organization's owner changes where a brokered value goes: where a value
  may go is the approval. A pull request opened or found for a branch. A merge only by a person's
  explicit act, on their own login (0007, amended 2026-11-07).
- **Changed:** today `gh` runs in a workspace to open a pull request, because sealant would not
  give Mend the token. Here the server holds the token and calls GitHub itself. Today a worktree
  pins the policy it started with, because sealant could not change a running workspace. Here the
  node can, so a policy change reaches running workspaces at once.

## The PRs

1. **1a, the proxy's Git binding.** Merged (#2308). Below.
2. **1b, Git logins, connected and checked.** This PR, below. Migration 12.
3. **1c, consent, lending and the clone.** Whose login reads a repository in a project its
   person did not make (below), the engine lending a binding to the workspace's proxy before the
   code goes in, the clone through it, and what a repository with LFS files says.
4. **Pushes with the login:** `mend land` and `mend export` to a URL.
5. **Pull requests on GitHub**, and the piece's end: a session on a private repository lands as a
   pull request, and a search of the workspace and the server finds no token.
6. **Network policy from the server.**
7. **A project's environment and secrets.**
8. **Tools for agents.** `checkpoints` and `diff` are free. `land` and `pull_request` ask the
   person first, through the request they already answer, unless the project turns the asking off.

Each later PR brings its own migration.

## 1b: Git logins, connected and checked

A person connects a GitHub or GitLab personal access token: `mend connect github` (or `gitlab`),
for github.com or gitlab.com, or `--host` a forge of one's own (`gitlab.example.com`, with
`:PORT` when not 443). `mend logins` lists them beside the agent logins, and `mend logins remove
github [--host H]` forgets one. Routes: `GET /git-logins`, `POST /git-logins`,
`POST /git-logins/{host}/remove`, which answers the logins that remain. Nothing lends a Git login
to a workspace yet: 1c does, and until then the CLI says the login is kept for private clones.

- **One for each host and person** (`git_logins`, migration 12): a new one replaces the old, at a
  new version from the logins' one sequence (`agent_login_versions`), so whatever a proxy is lent
  later, agent login or Git login, ranks above what it was lent before.
- **Checked before it is kept.** The server asks the forge whose the token is: GitHub's
  `GET /user` (`api.github.com`, or `https://<host>/api/v3` for GitHub Enterprise Server) with
  `Authorization: Bearer`, GitLab's `GET /api/v4/user` with `PRIVATE-TOKEN`. It keeps the account
  the forge names, the token's last four characters, its scopes (`X-OAuth-Scopes`, a GitHub classic
  token's) and its expiry (`github-authentication-token-expiration`). A 401, or a 403 that is not
  a rate limit, is the forge's no: refused, nothing kept. A rate limit is no word on the token:
  the primary one (`x-ratelimit-remaining: 0`) and GitHub's secondary one, a 403 with
  `Retry-After` that may come with requests left, read as "could not check". A 403 with
  `X-GitHub-SSO` is an organization that enforces single sign-on and has not approved the token:
  the token is fine, so it is said in its own words, with how to approve it on GitHub.
  `pkg/forge` builds the request and reads the answer, pure.
- **Sealed at rest** with AES-256-GCM under a key of its own from the master key ("mend git logins
  1", apart from agent logins'), with the login's id, owner, forge and host as associated data.
  The token is a `std.Redacted` from the request body to the one header it goes out in; the API
  shows the account, the host and the last four, never the token.
- **The same rule as agent logins**: one's own, by key or by sign-in. The routes ask
  `ConnectLogin`, `ListLogins` and `RemoveLogin`, which `pkg/access` already decides for oneself
  alone.
- **One check at a time for each person, and two in all**, each bounded to 10 s, released by a
  `defer`. A check holds an API worker while the forge answers. The server has four, and password
  hashes may hold two of them, so at the worst, with two hashes and two checks running, no worker
  is left for anyone else until one ends (within 10 s). One more check is told to try again in a
  second (503, `Retry-After: 1`). A member who names a slow host again and again holds one worker,
  not both. A wait on another server should hold no API worker at all; that is for the work on
  readiness, not this PR.

### The server is not a way into its own network

A member names the forge, so the server connects to a host a member chose. `objstore`'s client
has an address guard for it (`Dial.public_only`): it resolves the name once, checks every address
in the answer with the proxy's own rules (`egress.Addresses.verdict`, nothing opened), and connects
only to one that passes. Refused: loopback, private, link-local, carrier-grade NAT (100.64/10,
where a tailnet lives), 0.0.0.0/8, metadata, NAT64 (`64:ff9b::/96`), IPv4 inside IPv6
(`::ffff:10.0.0.1`), unique-local IPv6 and the rest of the fixed list. A forge's place is a host
name, never an address literal. Redirects are never followed.

`--forge-host HOST` (again for each) is how the operator lets in a forge of their own network: it
names a host, never a range, and lifts the address rule for that host alone. `--forge-ca-file`
names the CAs such a forge is signed by.

What a member learns from a refusal must not map the operator's network, so an address refused,
a host where nothing answers, a TLS that does not verify, a redirect and an answer that is not a
forge's all read the same (502 `unchecked`: "the server could not check the token with HOST:
nothing there answered as GitHub does…"). What it was goes to the server's log, with
`error.kind` `forge.unchecked`.

What timing still says: a name refused by the guard answers at once, and one where nothing
listens can take up to the check's 10 s. So a member can tell, from how long the answer took,
whether a name resolves to an address inside the operator's network. They learn no more: nothing
there is connected to, so no port or service can be mapped, and the address itself is never said.
Padding every failure to the same time would hold an API worker for 10 s on each refusal, which
makes the workers easier to tie up than the name is worth hiding; it is not done.

The proxy has had the same guard since Phase 2 (`git_e2e_tests`, 1a). For the server's own pushes
(PR 4), git connects by itself: the guard will resolve and check the address, then pin git to it
with `http.curloptResolve`, proved on the oldest git supported and with no second lookup.

### Tests

- `pkg/forge` (5): places and their APIs, never an address; tokens; the check's request carries
  the token in the forge's header alone; every answer read (good, refused, rate limited, other
  statuses, bodies that are not an account, past the bound); GitHub's expiry in each form.
- `pkg/objstore` (1): twelve names of refused addresses and three literals, IPv4 and IPv6, are
  refused before anything connects; a name whose every address is refused tries none; the
  operator's host goes through, and only it. Seen failing with the guard planted off.
- `apps/mend-server`: the seal opens only as its own row, person, forge and host, and under its
  own key; every route the front serves has an id of its own (it failed first: 1b's routes were
  given 100 to 102, the node's and the captures', and the server refused to start).
- `gitlogins_e2e_tests` (2, `access`), on the real server against a stand-in forge
  (`testdata/forge.py`: GitHub's and GitLab's `/user` over TLS, made-up tokens):
  - Ada connects a GitHub and a GitLab login by key; each shows whose it is, its last four, and
    GitHub's scopes and expiry. A refused token is refused and leaves hers. A second token for a
    host replaces the first at a later version. Bob sees none of hers and removes none; her
    sign-in lists them; she removes one, once. Each token reached the forge only at `/user`, in
    its own header; none is in any table, answer or line of the server's log.
  - The forge by a name the operator did not give is never asked. A closed port, a page that is
    not an API and a redirect read as the refused address does. Address literals and paths are
    refused as places. GitHub's secondary rate limit reads as "could not check"; SSO is said in its
    own words. Slow checks run one for each person and two in all: Ada's and Bob's run, Ada's
    second and Carol's get 503, and the slots are given back. With the guard planted off, the
    refused name's check went through (201): the test failed at eight points.
- `apps/mend` args: `connect github|gitlab [--host]` and `logins remove`.

### Not covered by 1b

A real GitHub or GitLab: whether GitHub's fine-grained tokens answer `/user` with the same
headers, GitLab's scopes and expiry (`/personal_access_tokens/self`, not asked), and GitHub
Enterprise Server's paths. A login refused later by its forge is marked only once 1c lends it.

## 1a: the proxy's Git binding

`pkg/egress/src/git.blood`. A policy may hold Git bindings (`git`), each a host, a port, the paths
of the repositories it may fetch, and the whole `Authorization` value. The proxy:

- **Adds the login to two requests alone**, matched exactly, method and target:
  `GET <repository>/info/refs?service=git-upload-pack` and `POST <repository>/git-upload-pack`.
  Nothing else to the host carries it: another repository, the same one spelled another way
  (case, `..`, `//`, `%61`, a trailing slash, another query), LFS and every other path of the
  forge. Those go as the workspace sent them. A private repository then answers 401 or 404.
- **Replaces** any `Authorization` the workspace sent on those two requests, and leaves it alone
  elsewhere.
- **Refuses a push**, with 403 `git_push_refused`, to any repository of a bound host, on any of
  its ports (so `git push http://…` is told to land, not sent a forge's redirect):
  `git-receive-pack` anywhere in the target, in any case, escaped once or twice. A push goes from
  the server. Refusing what only looks like one costs a workspace nothing it may do.
- **Under Restricted access**, opens the bound host for those fetches alone (403
  `not_a_git_fetch` for anything else), unless a rule or a brokered secret opens it too.
- **Rides the lease**, like a brokered secret: a connection with a Git binding is lease-bound, and
  closed when the binding goes, by revocation or by a policy without it.
- **Scrubs echoes:** a response head that carries the header's value, its base64, or the password
  inside a Basic value has it replaced by `mend-git-login` before the workspace reads it. Bodies
  are not scrubbed, as for brokered secrets.
- **Never adds it over plain HTTP.** A push over plain HTTP to a bound host is refused too.

Checked when a policy loads: the CA is given; the host is a name, not an address or a wildcard;
one binding to a host and port; 1 to 256 repositories, each a canonical path with no query, no
trailing slash and nothing git adds to it; the value is one header line. A refusal never quotes
the value.

### Addresses

The proxy connects to the address its own resolver gave, and refuses loopback, private,
link-local, carrier-grade NAT, metadata and the other fixed ranges on that address, whatever the
name (`egress.Addresses.verdict`). So a Git binding to a name of a private address never connects,
and a name that turns to the metadata address is refused once its last answer's time to live has
passed. The server's side of the guard is 1b's, above.

### Tests

- `pkg/egress/src/git_tests.blood` (8): every request above and 38 near misses get no login;
  eleven forms of a push are refused; Restricted access; every check on a binding; refusals that
  never quote the login; a binding revoked, tombstoned or left out of the next policy closes what
  it opened; what a response may not echo back. Seen failing with three planted faults: a prefix
  match in place of the exact target, the push check left out, and a connection's tags that miss
  the binding.
- `apps/mend-egress/src/git_e2e_tests.blood` (2, `egress`): the real git 2.56 through the built
  proxy to a forge of the stand-in internet (`testdata/internet.py`, `git http-backend`, private
  repositories behind Basic with a made-up token, pushes switched on, and the login echoed back in
  every answer). The private repository clones and fetches with the login on each request. A
  push fails at the proxy, nothing of it reaches the forge, and its refs are as they were. Another
  private repository does not clone, and a public one does, with no login. Eleven raw hostile
  requests go with no login or are refused. The workspace's own header is replaced on a fetch and
  kept elsewhere. The echo reads `mend-git-login`. The proxy's log holds no login. Under
  Restricted access, only fetches pass; a name turned to the metadata address is refused and
  reaches nothing, then fetches again once turned back; a binding to a private address never
  connects; a policy without the binding sends the next fetch with no login. Seen failing with a
  planted proxy that let a refused push through.

### Not covered by 1a

Nothing gives a proxy a Git binding yet: 1c does. LFS stays out: a repository with LFS files will
say so on the session (1c). Git over SSH is not brokered; a workspace reaches a forge over HTTPS
only.
