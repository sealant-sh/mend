---
title: Git access
description:
  Choose how the Mend server authenticates clone, fetch, and push, and who your workspaces commit
  as.
sidebar:
  order: 8
---

Remote Git operations run on the Mend server. Session workspaces do not receive SSH keys or Git
credentials.

Your Git access is per user. **Git access** on **Settings → Agent logins and Git** sets the mode:
**Mend key** (`mend-key`, the default) or **Your computer's key** (`bridge`). `mend keys mode` does
the same from the terminal, and `mend adopt --auth` overrides it for one adoption. The web app has
no per-project mode; a project mode saved earlier still applies to that project.

## Your Mend key

Each Mend user has one ed25519 key, generated and held on the server and never copied into a
workspace or the database. Create it with **Create key** on Settings → Agent logins and Git, or from
the terminal:

```sh
mend keys init
mend keys show
```

Add the printed public key to your Git account's SSH keys. Every repository your account can reach
then works, including from detached sessions, the phone, and the hot pool. For access to one
repository only, add the key as that repository's deploy key instead, and grant it write access only
when sessions need to push.

```sh
mend adopt git@github.com:acme/api.git --auth mend-key
```

The key acts as you and nobody else on the same server: a session signs with its owner's key.

## SSH-agent bridge

Bridge mode keeps the signing key on your machine. The server's Git operations sign through the SSH
agent there, so a hardware key never leaves your desk.

```sh
mend adopt git@github.com:acme/api.git --auth bridge
```

When your mode is `bridge`, every attaching `mend` command and the dashboard share your machine's
agent for as long as they run. `mend keys share` does the same on a machine that is not running one;
`Ctrl+C` stops it. The server takes one signer per account at a time, and a newer share replaces the
older one.

Git transport bytes travel to the Mend server, while SSH signing requests travel back to the shared
agent. Hardware-key touch happens on the machine holding the key. While no signer is connected, Git
for bridge projects does not wait: the base is not fetched, and pushes fail with a message that says
so. **Settings → Agent logins and Git** says whether your computer is connected and since when,
under **Your computer**.

## No ambient mode

Until 0.36 a third mode, `ambient`, used whatever Git and SSH setup existed where the server ran. On
a server from `mend server setup` or the Kubernetes chart that is a container with no key, agent or
credential, so it reached only public HTTPS remotes, which both modes above reach the same way. It
is gone: upgrading moves each project that used it to its creator's own mode (`mend keys mode`), or
to `mend-key` when they never chose one. A client from before 0.36 that asks for `ambient` is
refused with:

```text
Mend no longer has an ambient git mode: a packaged server holds no git or ssh credential of its own. Use your Mend key (`--auth mend-key`; `mend keys` prints it to add on your git host) or your own key through `mend keys share` (`--auth bridge`).
```

## HTTPS remotes

Your Mend key and the bridge sign SSH. A bridge project with nobody sharing still adopts and fetches
a public HTTPS repository. A server from `mend server setup` or the Kubernetes chart has no HTTPS
credential, so adoption, `mend refresh` and the base fetch reach public HTTPS repositories only.
Adopt the SSH URL for a private repository: `git@github.com:acme/api.git` rather than
`https://github.com/acme/api.git`.

[Landing](/guides/land-a-change/) has a push-only exception for HTTPS github.com origins. When the
change's owner has a Mend key, Mend pushes to the equivalent SSH URL with that owner's key, even for
a bridge project. The origin saved and shown in Mend and the repository's Git config stay the same.
Add the key to your GitHub account's SSH keys; `mend keys` shows it. If GitHub refuses it, Mend
keeps GitHub's words and tells you to add the Mend key to GitHub or adopt the SSH URL. The account
must have write access. Connecting GitHub for pull requests does not register your SSH key.

A private repository adopted by its HTTPS URL on such a server fails with:

```text
Mend found no HTTPS credential for this remote, so over HTTPS it reaches public repositories only; this one is private, or the URL is wrong. Your Mend key signs ssh remotes only: adopt git@github.com:acme/api.git instead. (observed: fatal: could not read Username for 'https://github.com': terminal prompts disabled)
```

A public one adopts. GitHub sometimes refuses reads without a credential for a while, part-way
through a read: Git asks for a username and then says `expected flush after ref listing`. Mend then
reads once more over HTTP/1.1, which GitHub has answered when it refused the same read over HTTP/2.
If GitHub refuses that read too, adopting a public repository fails with:

```text
GitHub answered the start of this read, then refused the rest because Mend sent no credential. The repository is public. GitHub sometimes refuses reads without a credential for a while. Try again in a few minutes, or adopt git@github.com:octocat/Hello-World.git, which your Mend key signs. (observed: fatal: could not read Username for 'https://github.com': terminal prompts disabled; fatal: expected flush after ref listing)
```

References read the same way and say the same. So does the dotfiles repository, which names its SSH
URL to save instead.

Landing a public repository adopted by HTTPS still needs an HTTPS credential without an owner's Mend
key, or on another HTTPS host. Without one it fails at the push with
`Mend found no HTTPS credential for this remote: a public repository clones over HTTPS without one, but a push needs one.`
followed by the SSH URL to adopt.

Mend names the SSH URL for GitHub, GitLab, Bitbucket and Codeberg on their default HTTPS port, whose
SSH path matches the HTTPS one; for other hosts, copy the SSH URL your host shows.

A server you run from source as your own user runs Git with that user's Git config, so a credential
helper configured there (`gh auth setup-git`, the macOS keychain) answers HTTPS remotes in either
mode, for clone and push alike, and a `url.<base>.insteadOf` rewrite applies too. Mend decides who
signs by the URL Git actually dials: an HTTPS URL that a rewrite sends over SSH (`insteadOf`, or
`pushInsteadOf` for a landing's push) signs with your Mend key or your bridge like any SSH remote.
Mend's own SSH never answers with the server process's agent, default keys or SSH config: where Mend
resolved no signer, SSH refuses.

When Mend signs (your Mend key, your bridge, or a session's Git through the workspace transport), it
ignores the server user's `~/.ssh/config`, so an `IdentityFile` or `IdentityAgent` there cannot
stand beside or replace Mend's choice. A server run from source that reached a Git host through a
`Host` alias or a `ProxyJump` in that file must use the host's real name in the project's URL, and a
host reachable only through a jump host is not reachable from Mend's Git.

## Git inside a workspace

Mend points the workspace's system Git config at a transport shim (`core.sshCommand`). Plain
commands still work:

```sh
git fetch
git push
```

The shim carries the SSH transport over the session socket. The Mend server resolves the project's
current authentication mode, signs as the session's owner, and opens the remote connection. In a
[per-person workspace](/operate/per-person-workspaces/) it signs as the person whose process runs
`git`, with their Mend key or their own bridge, so a joiner's push is the joiner's. Git over HTTPS
to GitHub there uses Mend's credential helper, which answers with the GitHub login in that person's
own home. No SSH credential enters the container. The socket carries Git's own remote commands only
(`git-upload-pack`, `git-receive-pack`, `git-upload-archive`).

The shim signs only for the project's own origin host. A fetch or push to another host is refused
with
`this session's Git access is bound to <origin host>; pushes and fetches to <host> run without Mend's signer`.
A fetch may name any repository on the origin's host, so submodules and private dependencies there
still fetch. A push must name the project's own repository, or another repository the session holds;
a push to any other repository on the same host is refused with
`Mend's Git signer pushes only to this project's own repository (<path>)`, and a project with no
origin pushes nowhere through the signer. An operator on a machine they alone use can set
`MEND_GIT_TRANSPORT_BIND_ORIGIN=false` to let the shim sign for any host and repository, for mirrors
and forks.

In a captured workspace (the default store) the repository is built from captures and has no remote
of its own. Mend names the project's `origin` for the workspace, with any login or token in an HTTPS
URL removed before it gets there; an SSH login name stays.

Mend records the remote operation and its outcome. Changing the project's auth mode applies to the
next Git operation without rebuilding the workspace.

## Git author

Commits the agent makes in your workspaces name your Git author. Until you set one, it is the name
and email you registered with. Change it under **Git** on **Settings → Agent logins and Git**
(**Author name** and **Author email**), or from the terminal:

```sh
mend git-author "Anna Example" anna@example.com
mend git-author --clear
```

`mend git-author` with no arguments prints the current author and where it comes from. `--clear`
returns to your account's name and email.

Mend writes the author into each workspace as system Git config before the agent starts. A `user`
section in your [dotfiles](/guides/dotfiles/) `.gitconfig` or in a repository's own config still
decides. Sessions launched after a change commit as the new author.

In a per-person workspace each person commits as themselves: Mend writes your author into your own
home (`~/.mend/git-author`, included at the top of `~/.config/git/config`) when your user is given
its identity, so a changed author applies from your next start there.

## Where Mend's own Git may reach

Adoption, reference repositories, and dotfiles clone from a URL someone typed, with the server's
network position. `MEND_SOURCE_POLICY` decides which addresses those clones may reach:

- `operator` (the default) fits one team's own machine, and a server whose organizations belong to
  one business: private networks are allowed, the cloud metadata service never is, and loopback or
  link-local addresses only for the operator;
- `tenant` refuses private, reserved, and local addresses, and unauthenticated `git://`, unless
  `MEND_SOURCE_ALLOWED_HOSTS` (a comma-separated list) names the host.
  `mend server setup --exposure public` sets it, since a public server needs it. Loopback and the
  metadata service can never be allowed.

Read [Server environment](/reference/server-environment/) for every server variable.

## No credentials in repository URLs

Mend refuses a repository URL that carries a login or token, such as
`https://oauth2:TOKEN@gitlab.com/acme/api.git` or `https://ghp_…@github.com/acme/api.git`, wherever
one is typed: adoption, reference repositories and dotfiles, in the CLI, the web, the phone, VS Code
and the API. Mend shows a project's URL to everyone who can see the project, which on a shared
project is the whole organization, so a token in it would be theirs to read. `mend adopt` from a
checkout whose `origin` carries one is refused the same way.

```text
This URL carries a login or token before the "@". Mend shows a repository URL to everyone who can
see the repository, so it never stores one. Use the SSH URL (git@host:owner/repo.git) with your Mend
key (`mend keys` shows it), or your own key through the agent bridge (`--auth bridge`).
```

An SSH login name is not a credential and stays: `git@github.com:acme/api.git` and
`ssh://git@example.com/acme/api.git` are accepted as typed. Use the SSH URL with your Mend key or
the bridge; on a server you run from source as your own user, that user's Git credential helper
answers an HTTPS URL without a token in it (see [HTTPS remotes](#https-remotes)).

Mend also removes a credential from any repository URL it returns or logs, and from the Git errors
it reports. For projects adopted before 0.36, see
[Known issues](/reference/known-issues/#projects-adopted-with-a-token-in-their-url).

## GitHub connected accounts are separate

`mend connect github` supplies a GitHub token to `gh` and compatible API clients inside workspaces.
It does not choose how the server clones, fetches, or pushes the repository.

[Landing a change](/guides/land-a-change/) uses both: the push goes over the project's Git access,
and the pull request is opened or updated as your connected GitHub account.

Use [provider accounts](/guides/provider-accounts/) for GitHub API access. Use a Git auth mode for
repository transport.

## Common failures

**Permission denied** means the selected identity cannot access the remote. Add your Mend public key
to your Git account, or verify that the shared agent holds an authorized key.

**Mend found no HTTPS credential for this remote** means the URL is `https://` and the server's Git
has no credential for it: the repository is private (or the URL is wrong), or the operation was a
push. Adopt its SSH URL; see [HTTPS remotes](#https-remotes).

**Host key verification failed** means the remote's host key changed since the Mend server first saw
it: every mode accepts a first-contact key and refuses a changed one. Verify the new key out of
band, then fix the `known_hosts` entry where the server's Git runs. Do not disable host-key checking
in a workspace.

**No signer connected** means bridge mode has no machine sharing its agent. Run any attaching `mend`
command, or `mend keys share`, on the machine holding the key.

**Git access is bound to** another host means the workspace tried to reach a remote other than the
project's origin. See [Git inside a workspace](#git-inside-a-workspace).
