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

1. **1a, the proxy's Git binding.** This PR. Below.
2. **1b, Git logins and private clones.** Connecting, sealing, the consent of a person whose login
   would read a repository in a project they did not make, lending, and the clone through the
   proxy. Its migration is 13.
3. **Pushes with the login:** `mend land` and `mend export` to a URL.
4. **Pull requests on GitHub**, and the piece's end: a session on a private repository lands as a
   pull request, and a search of the workspace and the server finds no token.
5. **Network policy from the server.**
6. **A project's environment and secrets.**
7. **Tools for agents.** `checkpoints` and `diff` are free. `land` and `pull_request` ask the
   person first, through the request they already answer, unless the project turns the asking off.

Each later PR brings its own migration.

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
- **Refuses a push**, with 403 `git_push_refused`, to any repository of a bound host:
  `git-receive-pack` anywhere in the target, in any case, escaped once or twice. A push goes from
  the server. Refusing what only looks like one costs a workspace nothing it may do.
- **Under Restricted access**, opens the bound host for those fetches alone (403
  `not_a_git_fetch` for anything else), unless a rule or a brokered secret opens it too.
- **Rides the lease**, like a brokered secret: a connection with a Git binding is lease-bound, and
  closed when the binding goes, by revocation or by a policy without it.
- **Scrubs echoes:** a response head that carries the header's value, its base64, or the password
  inside a Basic value has it replaced by `mend-git-login` before the workspace reads it. Bodies
  are not scrubbed, as for brokered secrets.
- **Never adds it over plain HTTP.** A push over plain HTTP to a bound host and port is refused
  too.

Checked when a policy loads: the CA is given; the host is a name, not an address or a wildcard;
one binding to a host and port; 1 to 256 repositories, each a canonical path with no query, no
trailing slash and nothing git adds to it; the value is one header line. A refusal never quotes
the value.

### Addresses

The proxy connects to the address its own resolver gave, and refuses loopback, private,
link-local, carrier-grade NAT, metadata and the other fixed ranges on that address, whatever the
name (`egress.Addresses.verdict`). So a Git binding to a name of a private address never connects,
and a name that turns to the metadata address is refused once its last answer's time to live has
passed. The server side of this guard (its own calls to a forge, and its pushes) comes with 1b and
the pushes.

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

Nothing gives a proxy a Git binding yet: 1b does. LFS stays out: a repository with LFS files will
say so on the session (1b). Git over SSH is not brokered; a workspace reaches a forge over HTTPS
only.
