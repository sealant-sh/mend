# Git Access — SSH, custom servers, and the workspace shim

The design record for how Mend reaches git remotes: the decisions, the risks they leave, and the
rules behind them. The public guide (`apps/docs/src/content/docs/guides/git-access.md`) says how to
use it.

## Where git runs

- Mend's clone/fetch happen **on the Mend server** (`git clone --bare` into the store,
  `GIT_TERMINAL_PROMPT=0`), signed with the account's git access below.
- The capture store is the default session store (`packages/store/src/deployment.ts`, #235). A
  workspace materialises its worktree from the bucket onto its own disk and ships captures back.
  Nothing from the store is mounted into it, so local git inside the workspace works on its own
  repository copy with no credentials.
- Remote git from inside a workspace goes through the transport shim (decision 3). Since #302 the
  shim and the `mend` helper are written into captured workspaces at provisioning, and #305 added a
  packaged acceptance check that a `git push` from inside a session reaches the remote.
- The deprecated co-located store (`MEND_SESSION_STORE=colocated`, which logs a startup warning)
  still bind-mounts the bare `repo.git` path-identically and read-write into the workspace. The
  2026-08-13 notes that described this as the only shape are superseded.

## Decisions

1. **Two auth modes per project, host-side only; a per-user default.** There were three until 0.36
   removed ambient.
   - _Mend key_ (the default, per user since 2026-09-02): Mend generates an ed25519 keypair for each
     user on the server machine (`<keys root>/users/<userId>/id_ed25519`; the keys root is
     `MEND_KEYS_ROOT`, else `~/.config/mend/keys`; 0600; the private key never leaves the host,
     never enters a workspace). A server-wide key from before per-user keys is claimed by the first
     user who asks, so a public key already registered on a git host keeps working. The UI/CLI shows
     the public key with a copy button and the recommendation: add it to the user's git account SSH
     keys, so every repository they can reach works from detached sessions, the phone, and the hot
     pool alike; a deploy key on one repository is the scoped alternative. Git ops run with
     `GIT_SSH_COMMAND="ssh -i <key> -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"` and
     the credential is the session owner's (the shim resolves session → owner). An op with no owner
     uses the only key on a single-user install and refuses to guess between two; under the bridge
     it is refused outright, as no signer can be chosen.
   - _Ambient_ (removed in 0.36): the login user's git/ssh setup on the server host. On every
     packaged server that is an empty container, so it reached only public HTTPS remotes, which both
     remaining modes reach without a signer. Migration 0129 moved its projects to their creator's
     mode, else the Mend key; a request for it is refused with the two modes that remain. A server
     run from source still uses its user's git config (credential helper, `insteadOf`) for HTTPS in
     either mode.
   - _Bridge_: below.
   - The user-level choice (`user_git_access`, `GET/PUT /me/git-access`, Settings → Git access,
     `mend keys mode`) is between Mend key and bridge. It is asked once, as the second step of
     creating an account (`/welcome`, right after registration): the Mend key is the default and is
     generated before that page paints, so the visitor sees the public half to add to their git
     account, not a button. New projects adopt with the choice; a project's setup page overrides it.
     The key's comment is the account's email — a signed-in call passes it, and a key born under the
     older `mend@<host>` comment (or on the shim path, which knows only the owner's id) is relabeled
     in place with `ssh-keygen -c`; the key material and fingerprint do not change.

2. **YubiKey / hardware keys: the agent bridge (shipped).** A hardware key cannot be copied and
   demands a touch per signature, so it can never back daemon fetches. The universal interface in
   front of it is the ssh-agent socket; agent forwarding is a solved shape. `mend keys share` on the
   laptop — or, when the user's git access is bridge, any attaching `mend` command and the dashboard
   for as long as they run — reverse-forwards the local `SSH_AUTH_SOCK` to the Mend server over the
   private network (one outbound WebSocket, agent-protocol frames relayed verbatim inside; nothing
   secret ever transits — challenges and signatures only, serialized one at a time). While
   connected, the server exposes a real agent socket under `~/.config/mend/keys/_bridge/` and
   projects in the `bridge` mode sign through it — host-side ops and the workspace shim alike; the
   key blinks on the laptop, and the share CLI prints what each signature is for ("signature
   requested by mend (project shimtest → localhost)") with an honest waiting line and a 60s touch
   window. Disconnected → those ops fail fast with "no signer connected — run `mend keys share` on
   the machine that holds your key", while projects on a Mend key (a per-user key on the person's
   git account) keep working. The web card reports presence as an observation ("signer connected ·
   laptop"), never a judgment. Browser-based signing stays impossible by design (WebAuthn cannot
   produce SSH signatures), and nothing about an agent response is ever persisted.

3. **Remotes never enter the workspace; plain `git push` still works — the shim.** The container
   gets no key, no agent socket, no token. Instead Mend sets `core.sshCommand` in the workspace's
   system git config to a small shim (`/run/mend/bin/mend-git-ssh`) that carries git's transport
   bytes to the host: over the session socket (`/run/mend/mend.sock`) where one exists, otherwise
   over the authenticated network session endpoint (`MEND_SESSION_ENDPOINT`), which is the path in
   capture mode. The host opens the real authenticated connection and shuttles the pack protocol
   (jump-host pattern, `ProxyCommand` shape). Stock git, every subcommand, no aliasing — one env var
   reroutes the transport layer git itself designed to be replaceable.
   - The host resolves _which_ credential per request: session → project → owner. That is the
     owner's Mend key (per user since 2026-09-02) or the connected agent bridge — this is what makes
     multi-tenant identity possible at all (a baked-in container key decides too early and produces
     a copyable secret).
   - In a per-person workspace (`docs/adr/0016`, decision 4) the shim signs as the person whose
     process runs `git`, with their Mend key or their own bridge, so a joiner's push is the
     joiner's. Git over HTTPS to GitHub there uses `mend-git-credential`, a credential helper that
     answers with the GitHub login in that person's own home
     (`packages/sessions/src/git-credential.ts`).
   - The seam is also the policy point: log every remote op; optionally auto-allow `mend shell`
     pushes and require confirmation for agent-initiated ones. Whether the gate is on is product
     policy; the shim makes it possible.

## Honest scorecard (vs. key-in-container)

The security delta against the real baseline (agents run locally with ambient credentials) is modest
and precisely two things: a shim credential is **mortal** (misuse dies with the workspace; a leaked
key file works from anywhere until rotated) and the socket is a **seam** for audit/gating. Shim
costs: it is code we own; git-in-workspace requires the Mend server to be up; the socket capability
is per-session, not per-process.

## Known independent risk (not caused by either option)

This applies only to the deprecated co-located store. A captured workspace has no mount of the
project store. On the co-located store, the **read-write `repo.git` mount** means workspace code can
already write refs/objects in the shared project store directly — including refs other sessions hang
off. Confused-deputy shape: an agent rewrites a ref, the user later publishes it host-side.
Review-before-landing is the mitigation today. Candidate fix, own timeline: read-only common dir +
per-session writable admin/objects overlay.

## Checking the Mend key without a project

A project's Git access check (`POST /projects/:id/git/check`) runs `git ls-remote` and a push
dry-run against that project's origin. Before a person has a project there is no origin to try, so
`POST /keys/git/check` asks GitHub's SSH greeting instead: `ssh -T git@github.com` on the Mend
server, with the same ssh options as every host-side remote op and the account's Mend key as the
only identity. GitHub greets a key it knows with the account's login (a deploy key's greeting names
its repository) and refuses one it does not with `Permission denied (publickey)`. The answer is
`accepted`, `refused`, `unreachable` (no answer about the key) or `no-key`. It reads the key and
never creates one, and it checks the Mend key in either mode: the bridge is never asked to sign. It
says nothing about a particular repository; the project's own check does that.

## Which remotes Mend's git reaches

Mend clones and fetches on its own behalf for adoption, reference repositories, dotfiles and project
refreshes. `MEND_SOURCE_POLICY` decides where those may go. `operator` (the default) allows private
networks, refuses the cloud metadata service, and reaches this machine only for the operator.
`tenant` also refuses private, reserved and local addresses and `git://`, unless
`MEND_SOURCE_ALLOWED_HOSTS` names the host or its range; loopback and the metadata service can never
be allowed. A refusal names the rule, never the addresses a host resolved to. Under `tenant`, git
then dials exactly the address that was checked, so a name cannot answer differently a moment later:
HTTPS through `http.curloptResolve`, ssh through `HostName` with `HostKeyAlias`, so known hosts
still match the name. The dotfiles clone at each launch is checked and pinned the same way, using
the owner's current operator role.

Before transport, Mend asks Git for the effective destination under the operation's actual
repository and configuration, including `insteadOf`, `pushInsteadOf` and named push URLs. The
original operand still goes to Git, so a checked URL is never rewritten a second time. Signer
selection follows the checked destination. Tenant operations refuse several distinct destinations;
operators retain named multi-destination configuration, with every target checked. Explicit URL
pushes refuse matching rewrite rules for several bases: use a named remote or one matching base.

Clones bind their template as well. Mend no longer inherits Git's implicit compiled system template.
An explicit `GIT_TEMPLATE_DIR` or `init.templateDir` remains available when its entries are regular
files and directories, with no URL, include or remote settings; Mend copies it into an owned
snapshot for the clone. Template links and special files are refused. An explicit empty template is
supported. Clones also refuse inherited repository-location overrides, conditional includes and
preconfigured remote settings because those can select a different destination at the new
repository. These clone restrictions apply to operators too. Existing-repository reads and named
pushes keep their local, worktree and conditional configuration. Dotfiles owners retain their
configuration resets and empty HOME; preparation runs after those resets rather than restoring the
host's rewrite rules.

A workspace's git transport signs with its owner's key, so it only reaches the project's own remote:
the origin's host, and its port for ssh. A fetch may name any repository on that host (submodules,
private dependencies, the other repositories of a session). A push must name the project's own
repository, or the origin of another repository the session holds (ADR 0011). Paths compare with a
trailing `.git` and trailing slashes set aside; on GitHub, GitLab and Bitbucket a leading `/` and
ASCII case are set aside too, while on any other server both count, since `/srv/git/api.git` and
`srv/git/api.git` can be two repositories there. The path Git sends over SSH is compared as written,
never percent-decoded; an origin URL's path is decoded once. A path with a `..`, `.` or empty
segment, a backslash, or a `%` left after decoding reads more than one way: a project whose origin
reads so, or has no origin, pushes nowhere through the signer. Pushing a mirror or a fork elsewhere
from inside a workspace runs without Mend's signer. An operator who alone uses the machine may set
`MEND_GIT_TRANSPORT_BIND_ORIGIN=false`; `multi` tenancy refuses to start with it.

A worktree's Access policy caps the signer (ADR 0025, amendment of 2026-11-24): `gitTransport`
`read-only` signs fetches and archives and no push, `disabled` signs nothing. Until Access policies
are stored every worktree is `read-write`.

## Credentials in repository URLs

Since 0.36 (found in the review of mend#611), Mend never stores, returns or logs a repository URL
with a credential in it. A URL is a credential carrier when it has a password (any scheme) or a user
over any scheme but ssh: over HTTP(S) the user is where tokens go (`https://oauth2:TOKEN@…`,
`https://ghp_…@github.com/…`), over ssh it is the login (`ssh://git@host/…`, `git@host:path`) and
stays. One parser in `@mend/domain` (`repository-url.ts`) decides everywhere. It reads an authority
as RFC 3986 does: from `scheme://` to the next `/`, `?` or `#`, with everything before the last `@`
as userinfo, whatever characters it holds (quotes, angle brackets, spaces, unicode, `%`-escapes); no
character class decides what a credential may contain (review of mend#640). Detection also asks a
URL parser, and either finding one is enough. `redactRepositoryUrl` handles one URL (a stored
origin, a git remote, an argument); `redactUrlCredentials` handles free text by the same rule,
whitespace inside userinfo included (review 3 of mend#611), and the CLI's `redactCredentials`
delegates to it, so the CLI and the server never disagree. Output that must keep its shape (the
CLI's `--json`) is redacted one string at a time.

- **Refused where it enters.** `repositoryCloneUrlIssue` refuses such a URL with guidance that names
  the supported ways (`mend keys`, `--auth bridge`). The adopt route checks it before anything else
  and answers `StoreFailure` with that sentence and never the URL; the payload's `source` is a plain
  string so that a client from before the rule reads the reason, not a bare 400. It also backs every
  client's local check (CLI, dashboard, web, phone, VS Code) and `SourcePolicy.check`, which every
  adopt, refresh and reference clone passes. Dotfiles keep their own message
  (`dotfilesRepositoryUrlCredentialIssue`), on the same rule.
- **Never returned.** `ProjectsRepo` and `ReferencesRepo` strip it on write and on every read, so no
  response, no Slack inference prompt and no workspace clone (ADR 0011) can carry one an older
  server stored.
- **Never logged.** `GitError` is built with its args and stderr redacted (a failed clone's message
  carries the whole command line), `ReferenceCloneError.source` likewise, and the server's console
  strips URL credentials from every log line (`RedactingConsoleLayer`).
- **Existing data.** Migration 0126 strips project and reference origins and both dotfiles columns.
  Mend does not rewrite a store's git config (review 4 of mend#640: four rounds of rewriting it in
  place kept finding ways to lose or reorder a remote). A store or reference clone whose config has
  a remote URL with a login or token in it, a `url.<base>.insteadOf` whose base holds one, or any
  `include`/`includeIf` (Mend never writes one, and a conditional one can turn on in a worktree
  after a check passed) is refused instead (`refuseRemoteCredentials` in `@mend/store`): every
  fetch, push, probe, reference refresh, worktree open or reset, and every co-located workspace
  mount of a project store, a selected reference or a linked project (launch, resume, a launch into
  an existing worktree, a standby; review 5 of mend#640), and adding the project to a session as a
  repository. What a person reads names the kind of thing found, a key only when it cannot hold a
  URL (`remote.origin.url`, `include.path`; otherwise "an includeIf condition", "a url rewrite
  (insteadOf)", "a remote's url"), that an operator must remove it, and the supported way instead:
  adopting the project again from its SSH URL with a Mend key or the bridge. No URL, path or command
  crosses an HTTP response, where the error scrubber would mangle it. The server log carries each
  finding's file and the exact command, built from clean parts only:
  `git --git-dir=<store> remote set-url [--push] <name> <clean url>` for a plain-named remote with
  one value, `config --unset-all include.path`, or `config --edit` for the rest. Stripping the token
  would break that project's fetch anyway, so nothing is lost: the store and its worktrees stay as
  they are. The scan is read only (`git config -z --local --includes --show-origin`, so a value with
  a newline is one value), and `RemoteCredentialCheckLayer` logs each refused repository and a count
  at every worker start.
- **Known limits.** The gate reads the store's own config. Global and system git config and
  `GIT_CONFIG_*` in the server's environment are the operator's configuration of their own server,
  not input from a person, and are outside it. Neither does it judge `http.<url>.extraHeader` or
  `credential.helper` in a store's config: those predate this rule and are not URL credentials, and
  no policy covers them yet.

Why refuse rather than keep the token sealed beside the URL: Mend holds no HTTPS credential of an
account's, and a token in a project's URL is the adopter's credential spent by everyone who works in
the project, including fetches and landings by other members. That is the cross-person spend the
per-person rules forbid. The supported ways are each person's own: their Mend key or their bridge. A
per-account HTTPS token, if Mend ever holds one, would be sealed like other credentials and would
not live in the URL either. A project whose store still holds the token is refused after the upgrade
until it is adopted again from its SSH URL, or the operator strips it. The owner's box had none (0
of 6 projects, 0 references; no store with a credential, a token in an insteadOf base or an
include).

## Accounts and organizations

Since organizations (`docs/adr/0003-organizations-and-tenancy.md`), every signer belongs to one
account. `mend keys share` serves the bridge of the account it signed in as, at its own socket under
`_bridge/`; a session signs with its owner's Mend key or its owner's bridge, and never falls back to
another account's. A hot workspace is warmed as the owner it serves. A session with no owner has no
bridge signer, and uses a Mend key only on a server that holds exactly one (decision 1). Reference
repositories belong to an organization and are fetched with the git access of the owner who adds or
refreshes them, never the host's ambient identity.

The dotfiles repository is cloned at every launch as the session's owner, and when it is saved as
the account saving it. An SSH URL signs with that account's git access (its Mend key, or its bridge
when that is its choice). An HTTPS or `git://` URL clones with no credential: Mend holds no HTTPS
token of the account's (a connected GitHub account's token lives in Sealant, which never returns
it). Neither reads the host's git or ssh setup: no system or global git config, no askpass, no
agent, no ssh config (`-F /dev/null`), none of ssh's default key files (`-o IdentityFile=none`; ssh
finds `~/.ssh/id_*` through the passwd entry, not HOME, and would offer them on the bridge), and an
empty HOME, so no `.netrc`. Only the operator of a `single` tenancy install clones with the host's
own setup, the same rule as the host's `gh` login below (`packages/sessions/src/dotfiles.ts`,
`DotfilesCloner`).

Calls to the GitHub API from the Mend server (repository discovery, pull request lists) have no
per-account credential yet. On a single-organization install the operator may use the host's `gh`
login; everyone else sees "no identity" with the reason.

Landing (`docs/adr/0007-landing.md`) does not use that path. The push signs with the change owner's
git access, like any host-side operation. Since 2026-11-08, an HTTPS `github.com` origin on the
default HTTPS port uses its equivalent SSH URL for the landing push when that owner already has a
Mend key. That push uses the owner's Mend key even for a bridge project. The stored and displayed
origin and Git config stay unchanged; other operations and origins retain their credential
selection. GitHub's key or write-access refusal is kept with instructions to add the Mend key to
GitHub (`mend keys` shows it), or adopt the SSH URL with the desired git access. The pull request
step runs `gh` inside a workspace: the session's own when it is live, otherwise a short-lived one
for the owner with the GitHub credential and nothing else. The owner's connected GitHub token exists
only on the platform and in that workspace; it never reaches Mend's process or database
(`packages/landing/src/pull-requests.ts`).

## Git author

The commits an agent makes in a workspace name an author. That is an account setting, **Git
author**: a name and an email in Settings (the web) or `mend git-author "Name" you@example.com` (the
CLI), `GET`/`PUT`/`DELETE /api/me/git-author`. Until the account saves one, it is the name and email
the account registered with; `DELETE` returns it there.

Before the harness starts, in every workspace the session's owner launches (co-located or captured,
cold or a claimed standby), Mend writes it as system git config: `git config --system user.name` and
`user.email`, the values passed as arguments, never through a shell. System level is deliberate: a
`~/.gitconfig` from the owner's dotfiles and the repository's own `.git/config` still decide over
it. `GIT_AUTHOR_*` environment variables would override both, so Mend does not set them. A workspace
that already runs (a sibling session joining a captured worktree's lease holder) keeps the author it
was launched with. A write that fails is logged and the session still launches, like the transport
install beside it.
