---
title: Workspace images
description: Choose a managed OS family or a custom OCI base for Mend session workspaces.
sidebar:
  order: 3
---

Every session runs inside a Sealant workspace built from its project's image definition. Each
project has its own, a copy of its organization's starting image taken when the project was created.
See [Instance, organization and project](#instance-organization-and-project).

A session records the image definition it launched with. Changing the setting affects later
workspace launches, not a workspace that is already running.

## Managed OS families

Managed images support four OS families:

- Arch Linux;
- Ubuntu;
- Fedora;
- Nix.

Each family builds for the host's architecture, `amd64` or `arm64`. On ARM64, Arch Linux is built
from Arch Linux ARM's signed root filesystem, because the Docker Hub `archlinux` image is x86_64
only. The first Arch build on an ARM64 host downloads that root filesystem (829 MB) from
`os.archlinuxarm.org`, outside any registry mirror, and keeps it for every later Arch build on the
host. A mirror that delivers less than 1 MB/s is left for another, and the build prints how far the
download has got.

For a managed family, choose:

- the OS family;
- a login shell: `bash`, `zsh`, or `fish`;
- portable package names;
- whether the workspace receives a Docker service;
- whether the agent gets a screen: a display it can see and click, for testing in a browser.

The default for a new install is Arch Linux with `zsh`, Docker enabled, the agent's screen on, and
these packages:

```text
pnpm
bun
python
uv
mise
github-cli
lazygit
bat
curl
unzip
jq
ripgrep
fd
fzf
starship
zsh-autosuggestions
zsh-syntax-highlighting
zsh-history-substring-search
direnv
```

The last five are what Mend's [default shell profile](/guides/dotfiles/#default-shell-profile) uses.

Managed workspace images start with a screen on x86_64 and ARM64, including Apple Silicon. Ubuntu on
ARM64 uses Chrome for Testing for the `chromium` command. A screen adds its own packages to the
image (TigerVNC, a desktop, Chromium and fonts), 400 to 700 MB once per image, and each running
session's screen holds about 100 MB of memory until the agent opens a browser. Turn it off in the
project's workspace settings, or with `mend projects image <project> --screen off`. On ARM64,
upgrading turns the screen on for family images that still use Mend's default packages and shell.
Custom images, edited package lists and shells, and existing x86_64 choices stay as they were.

A saved instance, organization or project environment keeps its own shell and packages, with one
exception: upgrading to the release that added `bun` and `unzip` adds both to every saved managed
family environment that lacks them. Custom base environments are not changed.

Mend checks each package name against the platform's package catalog when you save. Every id in the
default list installs on all four families, on both x86_64 and ARM64, from the family's own
repositories or from a pinned, checksum-verified release where the family has no package (`mise`,
`lazygit`, `uv`, `bun`). The `bun` release was built on x86_64 only; its ARM64 archive's checksum
matches bun's published one. Save is refused when a package cannot be resolved or is unsupported for
the selected family, and the refusal names each rejected entry. A saved definition stores each name
as the catalog id it resolved to, so an alias you typed may come back under its canonical id.

On the instance default, the operator also sees **Suggestions from this machine**. It checks a fixed
list of executable and config paths on the machine running Mend and offers matching packages. It
does not list your home directory or read config contents. Organization and project editors do not
offer the scan.

## Custom base images

Custom mode has three image inputs:

1. **Base image reference** such as `node:22-bookworm` or a private registry reference available to
   the platform.
2. **Extra packages**, one per line, passed to the package manager for that base.
3. **Setup commands**, one per line, run in the workspace before the harness starts, on the
   worktree's first launch only (see below).

The Docker service remains a separate switch.

### When setup commands run

Setup commands run when a worktree is laid down fresh: its first launch, from capture 0. A launch
that restores the worktree from a saved capture runs none of them. That covers a resume after a
Stop, a recovery, a relaunch, a new session in an existing worktree, and a standby claimed onto a
worktree that has saves. The saved capture already holds what setup produced on the first launch,
and whatever changed since. Running `npm ci` again would put a patched file in `node_modules` back
to the published bytes.

Such a session's line says so once, as it starts:

```text
running · setup skipped · restored from capture 12
```

The `mend` helper and git's transport still install on every launch. They write `/usr/local/bin` and
the system git config, never the worktree.

Captures hold the worktree, not the rest of the machine. Anything a setup command installs outside
the worktree, such as a global npm package or an `apt` package, is gone on a resume. Put those in
**Extra packages** or in the base image instead. If a lockfile changed since the first launch, run
the install yourself in the resumed session. With the deprecated co-located store
(`MEND_SESSION_STORE=colocated`), setup commands still run on every launch.

Custom mode does not expose the managed login-shell selector. It guarantees only the shell supplied
by the base. Mend also does not apply user dotfiles to custom images. Put required shell setup in
the image or its setup commands.

Custom mode skips the managed package recipes. The build copies two static binaries into your image,
`sealantd` (the workspace supervisor, PID 1) and `socat`, and installs the harness CLIs with the
base's own `npm`. Extra packages pass verbatim to the base's package manager (`apt`, `apk`, `dnf`,
or `pacman`, detected from the base).

The base-image contract follows from that: any Linux `amd64`/`arm64` image with a POSIX shell at
`/bin/sh`, Node.js and npm (the harness CLIs run on the base's Node.js), and git. The build checks
the contract and fails with a readable message when the base misses a piece.

## While the image builds

A launch whose image is not built yet builds it first. The session line says where it stands, as
Sealant reports it: `queued · waiting for a worker`, `building the workspace image · step 3/12`,
then `booting`. A first launch after an update can take many minutes. When a build stops making
progress or runs past its limit, the session says so, with the step it was on.

After the last build step there can be more to do before the workspace runs. On a MicroVM
(`host-vm`), Sealant turns the built image into the microVM's disk, which can take a few minutes the
first time. Once the last step has written nothing for about 15 seconds, the session says
`preparing the microVM disk` (on other runtimes, `finishing the workspace image`), then
`booting the microVM` once the microVM has started, and `installing dependencies` while Mend runs
the project's install.

Under the session's starting line, **Build and boot log** lists each step of its latest launch with
how long into the launch it came: the wait for a machine, each build step with its instruction, the
disk, the boot, the install, the agent starting and, if the start failed, why. It holds only what
Mend saw of this session's own workspace, and anyone who can see the session can open it.

Once the session has started, the log is in its **Details** tab, under the session's name in
**Sessions in this workspace**. It stays there while the session runs and after it stops. Starting
the session again replaces it with the new launch's log.

A session whose image build fails ends `failed`, with the build's reason, and its worktree is free
for the next launch: no workspace ran, so there is nothing to save. A session you stop while its
image builds reads `stopped`, and the build failing afterwards does not change that.

## Docker inside a workspace

The **Docker inside workspaces** switch, in the server, organization and project image editors
alike, requests a disposable daemon scoped to that workspace. Its isolation and privilege model
depend on the workspace runtime. Mend does not mount the host Docker socket. Compose files can run
inside the workspace against the provided daemon.

Changing the switch does not retrofit a workspace that is already running or retained. Joining or
resuming a session that reuses that workspace keeps the Docker capability it was created with. A
cold replacement uses the definition that resolves when the replacement is created.

On the AWS deployment, where sessions run in Lambda MicroVMs, the switch gives the MicroVM its own
daemon on every managed family (Sealant 0.36.1 and later).

On Boat, the session's VM is the workspace and the switch runs Docker in that VM, so `docker run`,
`docker build` and `docker compose` work as the session's user. Containers reach the Internet and
the project's linked resources, such as `@db`. Boat sessions pull images from Docker Hub directly,
not through the server's Docker mirror.

On every runtime, images, containers and Docker volumes last as long as the session's workspace.
Stopping the session removes them, including a database a compose file keeps in a volume. Keep data
you need in the repository, or seed it again when the session starts.

On a Kubernetes deployment the operator has to enable the daemon (`workspaces.docker.enabled` on the
Sealant chart); otherwise a launch with the switch on is refused at create and the session says so.
There, the daemon shares the workspace Pod, its image graph has a per-workspace disk budget, and
nested containers' own memory and CPU limits are not enforced (the workspace's limits still apply).

The image definition is not a Compose editor. It describes one workspace container plus optional
platform services.

## Instance, organization and project

Each level holds its own image, and nothing follows a level above:

1. a project's image, under **Image** on its **Workspace** settings page, is what its sessions
   launch with;
2. an organization's **starting image**, which its owners set on the organization's **Settings →
   Workspace image** page, is what each new project in it starts with a copy of;
3. the server's starting workspace image, which only the operator sees, on **Settings → Server**, is
   what each new organization starts with a copy of.

Changing an organization's starting image changes the projects created after it, not the ones that
exist. Members see the organization's starting image read-only. Each change to it is recorded in the
organization's audit log.

On upgrade, a project or organization that followed a level above keeps what it resolved to then, as
its own copy.

A project's image is part of its hot-workspace fingerprint, so changing it replaces ready workspaces
that no longer match.

## Where sessions run

Not every place sessions run can run every environment. Mend asks Sealant what the runtime of the
organization's new sessions supports, and the environment pickers follow that answer: a choice the
runtime cannot run is shown as unavailable, with Sealant's reason, and saving it is refused with the
same reason, from the web app, the CLI or the API. An organization on this server's Docker can run
every family and a custom base; one on Boat sees Boat's limits (see [Boat](/operate/boat/#limits)).

An environment saved before its organization moved to a runtime that cannot run it stays as it was.
Its picker says it cannot run there and what to pick instead; Mend never changes it for you.
Worktrees keep the runtime they were created on, so a project can have sessions in both places while
the pickers describe where its next new session runs.

When Mend cannot reach Sealant to ask, the pickers say the choices were not checked, and every
choice stays available. A session that then cannot start says why.

## Private images

A custom base may require registry access. The platform must be able to resolve and pull the image
before a workspace can start. Do not place registry credentials in setup commands, project
configuration, or the image reference.

The public docs do not yet define a supported registry-credential setup path. Treat a private-image
failure as a platform configuration issue and verify it outside Mend before depending on it for
sessions.

## How long the server keeps workspace images

Each image definition a session launches with builds its own workspace image, and each can take
several gigabytes. On the Docker install, the Sealant worker inside the Mend container removes the
images no workspace runs from, half a minute after Mend starts and then once an hour. It keeps:

- the newest image of each of the ten most recently built image definitions, so a session that
  launches with one of them again reuses its image instead of rebuilding it;
- every image built in the last week, whatever the count says.

On a small server that is often every image it has built. The operator sets both with
`mend server setup`; a rerun without them keeps what was saved, and so does `mend server upgrade`:

```sh
mend server setup --workspace-image-keep 3 --workspace-image-min-age 24
mend server setup --workspace-image-keep default    # back to sealant's ten
```

`--workspace-image-keep` is how many image definitions keep their newest image, from 0 to 1000.
`--workspace-image-min-age` is in hours, from 0 to 87600. `default` takes either back to sealant's
own value. A lower count frees disk sooner, and the cost is a slower next launch with a definition
whose image was removed: it builds again. `mend server status` prints the values in force:

```text
workspace images · the worker keeps the newest 3 with no workspace on them, and any built in the last 24 hours · set on this install
```

Setup restarts the Mend container to hand the worker the new values. An image a workspace runs from
is never removed, whatever the settings say.
