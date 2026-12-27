---
title: Configure session environments
description:
  Configure images, skills, variables, secrets, references, folders, linked projects, dotfiles, and
  Services for a project.
sidebar:
  order: 2
---

A project's setup controls how its future session workspaces launch. Open the project in Mend and
choose **Project settings**. A project's settings are six pages: **General**, **Workspace**,
**Services**, **Variables and secrets**, **Folders and references**, and **Only you**.

The setup joins machine resources and personal identity at session launch:

```mermaid
flowchart LR
  image[Workspace image]
  env[Variables and secrets]
  refs[References, folders and linked projects]
  identity[Accounts, Git author and dotfiles]
  recipes[Skills and service recipes]
  launch[New session workspace]

  image --> launch
  env --> launch
  refs --> launch
  identity --> launch
  recipes --> launch
```

Changes apply to new workspace launches, including the resume of an ended session that needs a fresh
workspace. Running workspaces keep the setup they started with.

## Who can change setup

The project's creator and the organization's owners manage its setup. Everyone else who can open the
project reads the same pages, under a line that names who can change them, for example "Ada Lovelace
can change these settings. You can read them."

## Visibility

Owners set **Visible to** on the project's **General** page. A `private` project is visible only to
its creator. A `shared` project is visible to every member of the organization, who can start
sessions in it and review its changes. Making a shared project private drains other members' warm
workspaces; their running sessions continue until they end. Read
[Organizations](/organizations/overview/) for roles and shared control.

## Where defaults come from

The workspace image does not resolve through levels: each project holds its own copy, taken from its
organization's starting image when the project was created, and each organization its own copy of
the instance's (see
[Workspace images](/guides/workspace-images/#instance-organization-and-project)). Each change to an
organization's starting image is recorded in its audit log.

The automation switches (description and tour, suggested fixes, automatic landing) are each person's
own, set in **Settings → Your automation**. They apply in every organization and project; no
project, organization or instance value sits under them. See [Automation](#automation).

## Workspace image

Choose a managed OS family or supply a custom OCI base image. Managed families let you select the
OS, login shell, portable package names, and Docker service. Custom images accept a base reference,
extra packages, setup commands, and the Docker service switch.

A project starts with a copy of its organization's starting image and keeps its own from then on.
Set it under **Image** on the project's **Workspace** page. Read
[Workspace images](/guides/workspace-images/) for the exact fields and defaults.

## Skills

The project's **Skills** tab holds skills that apply only to this project. Your own skills always
follow you into its sessions, and a project skill with the same name as one of yours replaces it.
Running sessions keep the skills they started with. Read [Skills](/guides/skills/) for the library
and `mend skills push`.

## Variables and secrets

The project's **Variables and secrets** page holds both. Plain values and secrets both become
environment variables in future workspace processes. They differ in storage and display:

- plain values are stored and displayed as plaintext;
- secret values are accepted on write and never returned by the API or CLI;
- names that look secret are routed to Secrets when importing a `.env` file;
- URL-shaped names may still contain passwords, so route them explicitly when needed.

On a Kubernetes install a project can additionally hold cluster bindings: names of cluster Secrets
and ConfigMaps the platform resolves into workspace environment at each fresh launch, plus an
optional workspace service account. Mend stores the names only and never learns the contents.

Read [Environment variables and secrets](/guides/environment-variables/) for the web and CLI paths,
including the cluster-binding rules and their current launch gate.

## Reference repositories

A reference is an upstream repository cloned into Mend's store for agents to read. References belong
to the organization: owners add, refresh, and remove them, and the clone uses the owner's own Git
access. Each project selects the references its sessions receive, at:

```text
/workspace/ref/<name>
```

In a captured workspace (the default store), a reference arrives as a copy of its tree at the
fetched revision, without Git history. It is read-only either way.

References do not become projects. They have no sessions or worktrees. They widen what the agent can
read without widening the reviewable change.

## Folders

A folder is a Mend-managed directory that belongs to the organization, for material that does not
belong in the project repository. Folders are created and filled on the organization's **Folders and
references** settings page. A project selects the folders its sessions receive, on its own **Folders
and references** page, at:

```text
/workspace/home/<name>
```

A selected folder is read-only unless you set its access to **Read and write**. In a captured
workspace (the default store) a folder arrives as a copy, so writes inside a session stay in that
session's workspace and never change the folder. Read [Folders](/organizations/folders/) for
creating and filling them.

On a single-tenancy install the operator also manages **Server folders** on that page, which maps a
path on the Mend server's own filesystem into sessions at the same location. A read-write host mount
writes to that path directly, outside the reviewed change. Captured workspaces do not receive host
mounts. Only the operator adds or removes one; others see the section, read-only, once the project
has one.

## Linked projects

A linked project is another adopted project in the same organization that this project's sessions
can work in, read-write. They are listed under **Linked projects** on the project's **General**
page. Sessions find one at:

```text
/workspace/repos/<name>
```

On a co-located server, Mend binds one of the linked project's worktrees at launch (the default
branch's unless you name one). In captured workspaces, Mend clones the linked project into each new
session instead, as if you had run `mend repo add` there, on a worktree of the session's own. The
session lists it under **Repositories**. See
[Repositories in a session](/guides/repositories-in-a-session/#linked-projects). Either way, commits
there are the linked project's own change and review on its side. A link is skipped when the
session's owner cannot see the linked project.

## Dotfiles

Dotfiles belong to each Mend user and follow them into every project's sessions; a project has no
switch for them. Managed OS-family images apply them. Custom images do not, because the base image
owns its environment. Read [Dotfiles](/guides/dotfiles/) for repository and local-sync options and
the default shell profile.

## Services

A Service is an explicitly declared development process associated with a session. Add recipes to
`.mend/mend.toml`, or start a command with `mend service run`. The project's **Services** page shows
the recipes read-only and says to edit the file. Mend records each attempt. `mend service run`
tunnels the declared port to your machine's loopback over an authenticated WebSocket when the CLI
points at a non-loopback server URL, unless you pass `--no-connect`, and never for UDP.
`mend attach`, `mend codex`, and the dashboard tunnel an attached session's `--http` and `--https`
Services the same way.

Services do not start or expose themselves automatically. HTTP and HTTPS are separate declarations;
other transports provide an endpoint to copy rather than a browser action. Read
[Development services](/guides/services/).

## Hot sessions

A project's hot-session count (**Ready workspaces** on its **Workspace** page) controls how many
standby workspaces Mend keeps ready for each person who started a session in the project in the last
seven days, for up to four people, most recent first. A standby has the project's base and the
shared dependency cache for its platform materialised, and a workspace built from the current setup
fingerprint; a new session claims one of its owner's standbys and its worktree is bound at claim.
Each ready workspace is a live container on the machine, so the count applies per person.

Changing the image, accounts, dotfiles, folders, or related launch inputs drains incompatible ready
workspaces and warms replacements. Status such as `2 ready · 1 warming` reports observation, not a
launch guarantee. A standby serves a fresh worktree; a session joining a worktree that already holds
captures starts cold until the executor can materialise a delta.

A standby starts before any worktree is known, in the layout its owner's new worktrees would run in.
Where they run per person, the standby starts as its owner: their own Linux user, their logins in
their own home, and its restore giving the worktree to them and the `mend` group, as a
[per-person workspace](/operate/per-person-workspaces/) of theirs would. Where they run with a
shared home (an image or runtime that cannot run per person, or `MEND_HARNESS_LAYOUT=shared`), it
starts with one shared home, as before. A standby serves only its owner's new session in a worktree
that has no layout yet and that they started, in the layout that session's launch is decided in.
Anything else starts cold: another person's session, a worktree someone else started, a worktree
that has already run per person, or the operator's `harnessLayout` asking for the other layout.

## Automatic install

Automatic install applies in capture mode, and it is on by default. On, Mend picks the install
command from the lockfile at the root of the base tree, for example `pnpm install --frozen-lockfile`
from `pnpm-lock.yaml` or `cargo fetch --locked` from `Cargo.lock`, and runs it before the agent
starts. An npm project with no lockfile gets `npm install --no-package-lock`, so the install never
adds a `package-lock.json` to the session's change. The switch is in the **Dependencies** section of
the project's **Workspace** page and covers every repository of the project. The project's
**Repositories** page shows the command each repository runs, detected on origin's default branch as
last fetched, the ref a launch bases on. To run another command instead, set it in **Edit
repository…** from the repository's **⋯** menu. Mend runs the command in two places, both under its
own control:

- in a workspace whose captured dependency tree was built for another platform (or that has none
  yet), before the harness starts; the log line names the platform observed and the command;
- in an install session Mend launches itself when the command changes or automatic install is turned
  on, whose result fills the project's shared cache for that platform. Only standby workspaces read
  that cache. A cold launch restores the session's saved state and, when that has no tree for its
  platform, runs the install command.

When the command is a plain `pnpm install`, Mend shortens pnpm's network waits for that install
only. pnpm gives up on a registry connection that has been silent for 15 s (its default is 60 s) and
waits 2 s before the first retry and at most 10 s between retries (defaults 10 s and 60 s). The
timeout counts silence, not total time, so a large tarball on a slow link still downloads. One
stalled download costs about 17 s instead of about 70 s. pnpm 10 and earlier apply the timeout only
until the registry starts answering. Mend also turns off pnpm's update check for that install. If
the shortened install fails and pnpm reported retries, for example because a registry or proxy
always takes longer than 15 s to answer, Mend runs the command once more exactly as written, with
pnpm's defaults.

Settings already in place take precedence: `fetch-timeout`, `fetch-retry-mintimeout` or
`fetch-retry-maxtimeout` passed in the command itself, set in the repository's `.npmrc` or
`pnpm-workspace.yaml`, in your user config (`~/.npmrc`, or the file `NPM_CONFIG_USERCONFIG` names)
or pnpm config, in the image's global `npmrc`, or in the environment. Mend runs Yarn, Bun and any
other command you set exactly as written.

On a server that runs the [npm mirror](/operate/npm-mirror/), a plain `pnpm install`, `npm ci` or
`npm install` goes through it, unless the package manager, asked before the install, reports a
registry other than registry.npmjs.org or a login for it, the command passes a flag that could
choose its own configuration (such as `--userconfig`), or the mirror does not answer. An install
through the mirror that fails, for any reason, runs once more as written, against the registry, and
is logged as `dependency install · retried without the npm mirror`. The server log line for the
install ends with the number of download retries pnpm reported, for example
`dependency install · completed · exit 0 · fetch retries 1`. A rerun with pnpm's defaults is logged
on its own line, `dependency install · retried with defaults`.

Off, Mend runs no install command for the project, in a session or in the install session; an agent
can install by hand. A dependency tree already in the session's saved state, or in the shared cache
a standby workspace starts from, is restored either way. Turning it off keeps the commands you set.
In co-located mode a worktree keeps its own dependencies and Mend runs no install, whatever the
switch says.

A session's own dependency tree is captured with its work, like any other bytes, and is never
promoted into the shared cache: what one agent installed belongs to that session.

## Git access

Git operations on the remote repository run on the Mend server. A project uses your Mend key (one
key per user, held on the server) or the SSH-agent bridge for a key that stays on your machine. The
workspace receives a Git transport shim, not the credential, and by default the shim signs only for
the project's own remote host. Each session commits as its owner's Git author. Read
[Git access](/guides/git-access/).

## Automation

A project has no automation switches in the web app. Each person sets their own on **Settings → Your
automation**, and they apply in every project:

- **Review**: **Change description and tour** and **Suggested fixes**. These jobs run after the
  relevant session event.
- **Landing**: **Automatic landing**, whether a session pushes its change and opens or updates its
  pull request after a completed turn that asked for a change. It sets where the composer starts;
  you can change it there for one session. Read [Land a change](/guides/land-a-change/).

A project switch saved earlier, from the old web app or the API, still overrides the person's value
on the server; the web app no longer shows or changes it. None of these change the workspace
environment.
