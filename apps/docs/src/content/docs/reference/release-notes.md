---
title: Release notes
description: What each Mend release changes, starting with 0.36.
sidebar:
  order: 3
---

Each entry says what a release changes and what it leaves as it was. Known limits stay in
[Known issues](/reference/known-issues/). Run `mend version` to see what you have.

## 0.37

Released on 11 December 2026 as `0.37.0`. The bundled Sealant is the stable 0.40.2, with sealantd
0.21.0. Upgrading a server needs Docker Engine 25 or newer, since each workspace now runs on a
network of its own. The full list of changes is in the
[changelog](https://github.com/sealant-sh/mend/blob/main/apps/cli/CHANGELOG.md).

### Workspaces and their networks

- **A network per workspace.** Docker workspaces no longer join `mend_default`, the network that
  Postgres, Garage and Mend share. Each one runs on a network of its own, carved from
  `MEND_WORKSPACE_EGRESS_SUBNETS` (`10.233.0.0/16` by default), behind Sealant's private-range
  guard. It reaches Mend and Garage through two Unix sockets, `capture.sock` and `session.sock`,
  which Mend serves again for every running workspace after a restart or upgrade. Open private
  destinations a workspace still needs with `MEND_OPERATOR_ALLOWED_PRIVATE_EGRESS`. See
  [Server environment](/reference/server-environment/).
- **A VM per workspace on Linux.** A server whose KVM passes setup's checks can offer `host-vm`:
  each workspace runs in a virtual machine of its own, with its own kernel and disks. On a fresh
  Linux install with `/dev/kvm`, `mend server setup` runs the vm-runner self-test and checks that
  Docker can make an isolated-gateway network. When both pass it offers `host-vm` and Docker, with
  new organizations on `host-vm`, writes `compose.host-vm.yaml`, and warns when the VM data volume
  shares a filesystem with Postgres or Garage. An Apple Silicon Mac server can offer it too. See
  [Run each workspace in a VM](/operate/host-vm/).

### Access policies and Brokered secrets

- **Access policies.** **Settings → Access policies** lists Standard, which is built in, and the
  policies Organization Owners add: Restricted egress, a Git transport limit, Executor tools,
  private destinations within the server's ceiling, a VM requirement, and whether Brokered secrets
  may be used. Each project holds a copy of one (Standard until someone assigns another), offered
  **Update from template** when the policy has a newer revision. Each worktree pins the rules it
  started with, and **Apply updated policy** moves it to the project's current rules. A launch whose
  runtime cannot hold to its policy is refused.
- **Revocations.** An Organization Owner revokes a host, a project secret or everything a policy
  granted. A revocation lasts, and reaches running workspaces at once.
- **Brokered secrets.** A project secret can be Brokered: the workspace sees only a `mend_sec_…`
  placeholder, and its egress proxy puts the value into one header, only on HTTPS requests to the
  hosts you name. Choose it when you add the secret, or later with **Delivery…**. See
  [Access policies](/organizations/access-policies/) and
  [Direct and Brokered secrets](/guides/environment-variables/#direct-and-brokered-secrets).

### Local compute

- **Run your sessions on your own computer.** `mend node pair` and `mend node up` pair a laptop or
  workstation with the server, and your own sessions can run on its Docker. **Settings → Compute**
  lists your computers and sets where new sessions start. Terminals, Services and Remote-SSH connect
  on that computer directly, and project resources reach it over an encrypted tunnel.
- **Move a session.** `mend move` and **Move to computer…** or **Move to server…** save a final
  capture and resume the same conversation on the other machine.
- **Continue when the computer goes offline.** `mend takeover` and **Continue on server…** resume an
  offline computer's session on the server from its last saved capture. When the computer wakes up,
  Mend keeps edits it made after that capture apart, for the owner to **Export as branch** or
  **Discard…**. See [Run sessions on your own computer](/operate/local-compute/).

### Agents and other tools

- **bb, Paseo and Zed.** `mend acp` lets a tool that speaks the Agent Client Protocol drive a Mend
  session, with plugins for bb and Paseo. The session's files follow into the tool's folder. See
  [bb, Paseo and Zed](/integrations/acp/).
- **Antigravity.** `mend antigravity` (or `mend agy`) runs Google's Antigravity in a terminal, and
  the web composer and the phone run it as a conversation. `mend connect antigravity` connects its
  login.
- **API keys.** Claude and Codex can run on an API key, beside or instead of a subscription
  (`mend connect claude --api-key`), and a key can send its requests to a compatible endpoint
  (`--endpoint`).

### Server setup

- **Arrow-key setup.** `mend server setup` on a terminal shows its choices as a list you move
  through with the arrow keys, with a Yes / No toggle and boxed notes. Scripts, flags, a terminal
  that is not a TTY and `TERM=dumb` keep the typed questions.
- **Previews on a tailnet.** `--preview-tailnet` serves live previews at
  `https://mend-preview.<tailnet>.ts.net:<port>`, with no edge and no domain. `--preview-domain`
  serves them on a domain of your own behind the edge.
- **Several organizations.** A fresh install writes `MEND_TENANCY=multi`, and only the operator
  creates organizations unless `MEND_ORGANIZATION_CREATION` says otherwise. An install that never
  declared tenancy stays `single`.
- **Boat without a server key.** Each organization's owner connects its own Boat key, in **Settings
  → Boat** or with `mend boat connect`. See [Run sessions on Boat](/operate/boat/).

### Clients

- **The web app is the new one**, at the same address. The sidebar is the inbox, and a session is a
  set of tabs and tiles.
- **The terminal dashboard follows your terminal's theme.** It sends no fixed colours: text and
  backgrounds use the terminal's own, and every hue is one of its sixteen palette colours.
- **Replies stream word by word** in the web app, the desktop app, the phone and the T3 Code
  gateway.

## 0.36

Released on 24 October 2026 as `0.36.0`.

Upgrading a server from 0.35.1: read [Upgrade to 0.36](/operate/upgrade-to-0-36/) first. Two things
need doing before the upgrade: copy out any old upgrade backup you want kept, since the upgrade now
prunes them, and rotate any token that was in an adopted repository URL. The bundled Sealant is
0.39. The VS Code extension is published with this release, as **Mend by Sealant**
(`sealant-sh.mend`) 0.36.1 on the Visual Studio Marketplace and Open VSX; any 0.36.x extension works
with a 0.36 server. The desktop app and the native phone app are not published.

### Server setup and operation

- **Guided setup.** `mend server setup` on a terminal with no flags asks its questions one at a time
  and says what it observed. Each flag now changes only what it names. `--declare` adds to the saved
  exposure statements, `--undeclare` takes one back, and `--origin none` clears the extra origins.
- **Edge and posture.** `--edge <host>` runs a Caddy TLS edge in front of Mend; `--exposure` and
  `--tenancy` declare the posture. `mend server status` reports the edge and both gates.
- **Mirrors.** An npm mirror and a Docker Hub mirror run beside Mend, on by default, in two more
  containers. See [npm mirror](/operate/npm-mirror/) and [Docker mirror](/operate/docker-mirror/).
- **Workspace SSH.** `--ssh-bind <ip>` publishes workspace SSH on its own address, a `workspace-ssh`
  item of the public exposure gate. In a per-person workspace Remote-SSH runs as the launcher, not
  root. `mend ssh keys` lists your workspace SSH keys and removes one.
- **T3 Code gateway**, opt-in with `--t3-gateway`. T3 Code works as a Mend client for its core
  workflow: threads, messages and images, the queue, approvals, diffs, files, the terminal, and
  settle and snooze. More of T3 Code is coming in 0.36 patch releases, before 0.37. See
  [t3code](/integrations/t3code/). Two worktree reads it uses are in the API for every client:
  `GET /api/worktrees/:id/contents` (a file, or a search) and
  `GET /api/worktrees/:id/diff?from=&to=` (a slice between checkpoints).
- **Upgrade backups** are pruned to the newest two (`--keep-backups`).
- **Ubuntu 23.10 and later.** When the host refuses user namespaces, guided setup asks to allow them
  before its first question, and `--allow-userns` allows them from a script. Setup writes
  `/etc/sysctl.d/60-mend-rootless-docker.conf` with a marker, so `mend uninstall --all` removes it
  and puts the kernel's setting back. `mend doctor` reports it on a `workspaces` line, and a launch
  on such a host fails at once with the command, before any image is built. See
  [Every session fails to launch on Ubuntu](/operate/troubleshooting/#every-session-fails-to-launch-on-ubuntu).
- **Two Docker engines on one machine.** Setup checks that Mend's web and SSH ports are free before
  it pulls anything and names what holds one. `--context` and `--docker-socket` choose the engine,
  and setup waits for health from the server it started, by its instance id.
- **Private means private.** Under "my private network or Tailscale" setup offers only private, ULA
  and carrier-grade NAT addresses. A fresh install refuses `--bind` on a public address, and
  `--edge`, until the first account exists.
- **Previews from before the next channel.** `mend server upgrade --from-preview` moves a server on
  a `0.36.0-preview.K` build to a next build of the same version, once, after checking the
  migrations both databases applied.
- **Uninstall.** `mend uninstall` stops live sessions and removes their workspaces, volumes and
  networks before the server, writes what Docker refused to `uninstall-left.json` so a second run
  finishes, and removes only the `~/.ssh/config` blocks of the servers it removes. `--all` also
  offers the images Mend pulled and Docker's build cache.
- **Helm.** The chart runs the npm and Docker mirrors as optional components (`mirrors.npm.enabled`,
  `mirrors.docker.enabled`).
- **Docker restarts.** A workspace stops within 60 s when Docker stops, inside systemd's 90 s, so
  restarting or upgrading Docker with a live session no longer leaves Docker down for up to an hour.
  `mend doctor`'s `docker` line names any session that would outlast it.

### Sessions

- **Hand off local work.** `mend handoff ["prompt"]`, run inside a checkout, copies its branch into
  a new session: the commits ahead of the merge base with the default branch, and the staged,
  unstaged and untracked files. Nothing is pushed to origin, and the checkout is not written to.
  Gitignored files, `.env*` files, files over the server's file limit and files with a git `filter`
  attribute stay behind, and the CLI names each one. With a prompt the agent starts on it. Without
  one, Mend holds the workspace with a shell and no agent. Review shows the change from the merge
  base. The dashboard, `mend sessions` and the web say `handed off from <machine>` on the worktree
  and its sessions. It needs the capture store and a 0.36 server. See
  [Hand off local work](/guides/hand-off-local-work/).
- **pi and opencode** run as sessions beside Claude Code and Codex (`mend pi`, `mend opencode`), on
  your ChatGPT subscription through the Codex login. `mend connect pi` sends your pi setup. See
  [Your pi setup](/guides/pi/).
- **One model picker.** The server owns each harness's model list (`GET /api/harnesses/models`,
  `mend models`), and every session records the model and effort it started with. opencode lists the
  Codex models as it names them, with none preselected.
- **Two people in one worktree.** A second person joins a live session's worktree as the owner does.
  Before, the join waited about 30 minutes and failed with `worktree leased`.
- **Only the owner types in a terminal.** Attaching to a session someone else owns streams its
  terminal without sending your keys, shared control or not. `mend shell` and `mend service run` in
  someone else's session are refused.
- **Pull requests in the conversation.** A pull request the agent opens is recorded when its turn
  ends, and automatic landing updates it rather than opening a second. Rows on the web's Now page,
  the project's worktree tree and the phone end with `#412 · open`.
- **Claude workflows on the phone.** A workflow started in a conversation session shows its phases
  and agents on the phone while it runs, and the turn Claude starts to report it is recorded. A
  session whose workflow still runs is not idle-stopped.
- **Agent memory** for Claude Code and Codex is kept per person per project and carried into each
  session you start. `mend memory import` brings what your machine has. See
  [Agent memory](/guides/agent-memory/).
- **Secret files**: files such as `~/.aws/credentials` kept encrypted in Mend and written into every
  session you own (`mend secrets`). See [Secret files](/guides/secret-files/).
- **Automatic install**: a switch per project that runs the install command the lockfile names.
- **Several repositories in one session** with `mend repo add`. See
  [Several repositories in one session](/guides/repositories-in-a-session/).
- **Claude Code plugins** your settings and the repository's enable are installed before Claude
  starts, with no prompt. See [Claude Code plugins](/guides/skills/#claude-code-plugins).
- **Faster.** On the team's box a new session takes about 27 s (was about 90 s) and a Stop 15 to 19
  s. A Stop on Garage no longer waits 10 minutes for its upload links to expire. Picking a session
  up on the phone, or taking it back in a terminal, stays in the workspace it runs in. A pnpm
  install Mend runs gives up on a stalled download after 15 s, and goes through the server's npm
  mirror when the project sets no registry of its own.
- **Launch and stop words.** While a workspace gets ready the session line says where it stands
  (`queued · waiting for a worker`, `building the workspace image · step 3/12`, `booting`). A failed
  image build ends the session `failed` with its reason. A workspace the host's Docker stopped reads
  `ended · the host's Docker stopped it`, never `completed`. **Discard unsaved and stop…** works,
  and is offered once a save has stalled.
- **Review during a Stop.** Opening a review or marking a checkpoint while a session stops uses the
  Stop's final save and says so (`from the Stop's final save · capture 12 · 10:16`). A landing then
  waits for the Stop, up to 45 s.
- **Approvals kept.** A conversation started with approvals on (`ask`) keeps them on resume, on a
  follow-up after a stop, and on a Slack reply that relaunches it.
- **Images.** Workspaces carry `bun` and `unzip` (each project's image rebuilds once, about +80 MB)
  and pin their harness versions. Claude Code no longer updates itself in a workspace. `PAGER` is
  `cat`, since the images carry no `less`.
- **Native Arch on arm64.** On Apple silicon and ARM servers, Arch workspaces build for `aarch64`
  instead of running `x86_64` under emulation. Reinstall native dependencies in existing worktrees
  (`node_modules`, `.venv`, `target/`); the first Arch build on a host downloads the Arch Linux ARM
  rootfs (829 MB) from `os.archlinuxarm.org`, outside the mirrors, once per host.
- **Shallow repositories are refused** at adoption and at a session's start.

### CLI, dashboard and phone

- `mend run` works in scripts: it prints the command's output and exits with its code. `mend logs`
  and `mend wait` are new. `mend service run --wait` waits through a slow start. `mend run -- bash`
  with no script is refused before anything is created; `mend run -- bash -c '…'` runs bash itself.
- `mend pull` fast-forwards a second pull. `mend worktrees rm` removes a worktree, `--force` one
  whose change was never landed.
- `mend pull` takes a remote as the project's origin only on the same port, and with the same path
  case except on github.com. A clone whose only matching remote differs in either is refused with
  its remotes listed; `--force` still skips the check.
- `mend resume <id>`, `mend stop <id>` and `mend rejoin <id>` act on the session they are given.
  `mend resume --project <name>` finds the session in that project, from any directory.
- A session whose agent cannot move between terminal and conversation now reads
  `This session's agent cannot switch to that mode.` in the terminal, on the phone, in VS Code and
  on the web. The web used to say the session could not continue in that harness.
  `mend projects --json` and `mend service list --json` print JSON. `mend ssh <session>` prints the
  `ssh` command for that session's workspace.
- A foreground `mend claude` or `mend codex` stops its session when its terminal closes.
- `mend login` over SSH, or with no display, prints the link and code and opens no browser
  (`--open`, `--no-open`). Sign-in no longer fails when the server's clock disagrees with yours;
  `mend doctor` says when it is more than two minutes off, and on a Mac when it sleeps on its own.
- The CLI needs Node.js 22.13 or newer. The dashboard still needs Node 26.
- The dashboard's panes are numbered (`[1]`, `[2]`, `[3]`, `[0]`), and `?` lists every key. A
  session you start from it attaches once it runs if you are still waiting on it
  (`MEND_AUTO_ATTACH=off` leaves it to `a`). The snake counts down before it moves and takes the
  keyboard; Esc hands it back.
- The phone shows the change's pull request, asks before it stops a session, and picks models from
  the server's list.

### Credentials

- Secret files, the pi profile, memory, skills and pasted images reach a workspace through a
  single-use pickup ticket, not through Sealant's exec arguments. The bundled Sealant stores no
  process arguments and purges the ones it stored. If you ran a 0.36 prerelease, see
  [what to rotate](/operate/upgrade-to-0-36/#if-the-server-ran-a-036-prerelease).
- No saved harness state keeps a login or token another person's session could pick up. The list is
  in [How Mend handles your logins](/concepts/provider-logins/).
- **Cloud metadata.** Workspaces on Docker cannot reach `169.254.169.254` or `fd00:ec2::254`, so a
  session on a cloud VM cannot read the instance's credentials. Workspaces already running at the
  upgrade keep the address until they stop. See
  [Upgrade to 0.36](/operate/upgrade-to-0-36/#cloud-metadata-is-blocked-from-workspaces) and
  [Known issues](/reference/known-issues/#cloud-metadata-what-the-block-leaves-open).

### Per-person workspaces, on by default

Each person who runs anything in a workspace gets their own Linux user and home, and everything they
run runs as them. `MEND_HARNESS_LAYOUT` is `person` unless set; an operator sets
`MEND_HARNESS_LAYOUT=shared` to keep new worktrees on one shared home (on the Docker install,
through a Compose override; `mend server setup` has no flag for it). A worktree that has run per
person always runs per person, whatever the setting. A loopback server on the capture store (the
default `mend server setup`) runs per person too. Where a workspace cannot run per person (a nix
image, no `sudo`, a Kubernetes workspace runtime, a Docker host with no-new-privileges), a new
worktree runs with one shared home and the session says why. Hot sessions keep standbys in the
layout new worktrees run in: a per-person standby starts as its owner, with their logins in their
own home, and serves their next session in a new worktree. See
[Per-person workspaces](/operate/per-person-workspaces/).

Everyone in a per-person workspace has passwordless sudo, which runs as root: anyone working there,
and their agents, can read and change each other's files, logins included.

- **Identity and layout.** A login name, uid and home per account, the same in every workspace. The
  layout is decided before a workspace is created, from the worktree's record, what the platform
  reports for the image, and the setting. A worktree that has run per person refuses an image that
  cannot, with the reason. Codex no longer starts a new conversation when a resume cannot find its
  thread, in either layout: the turn fails with
  `Codex could not find this conversation's thread. Nothing was sent.`
- **Git and Mend identity.** Each person's `git push` signs as them, with their Mend key or their
  own bridge. Git over HTTPS to GitHub reads their own GitHub login through Mend's credential
  helper; no `GITHUB_TOKEN` is in the environment. Their Git author goes into their own home.
- **Logins.** Each person's provider logins are written into their own home and kept fresh there,
  joins included. A start whose provider is not connected is refused
  (`Connect Claude to start a session here.`). Nobody's login is used for anyone else.
- **Deliveries.** Dotfiles (scripts included), the default shell profile, skills, the pi profile,
  memory and secret files go into each person's home, as that person. A joiner's `install.sh` runs
  beside their agent unless **Start my agents after install.sh** is on.
- **Pasted images.** An image is written by the process of the person who pasted it, as them, into
  `/workspace/harness-home/people/<account id>/paste/` (0700; the image 0600). Root writes nothing
  of theirs. A first paste makes only that person's user and home: it writes none of their logins
  and delivers nothing. Each paste fetches its image with a Mend token of its own that does nothing
  else, is revoked when the paste ends however it ends, and lapses after 15 minutes in any case. In
  every layout the writer follows no link, creates the image only where nothing is, and never
  changes the mode of a directory. A `paste` directory that is a link is refused; before, it led a
  root write, and a 0755 `chmod`, outside the harness home. Slack images go the same way, as the
  person who asked; on the capture store a request that starts a session attaches none (see
  [Known issues](/reference/known-issues/)).
- **Readers.** Conversations and memory are read back per person, for the person each process ran
  as.
- **Shared steering.** Under shared control each turn runs on its sender's login, in one shared
  conversation, with no one's personal memory or instructions. A new sender waits for the previous
  sender's background work, and everyone sees what it waits for. opencode sessions cannot be shared.
- **Workspaces started before 0.36.** They keep their shared home until replaced: on their own when
  nothing would stop, or with **Replace this workspace now** (`mend workspace replace`) by the
  change's owner, always after a saved final capture. Their memory is credited server-side to the
  person who held it, or listed on the worktree as `memory from before 0.36, not credited`.
- **What the product says.** Every client shows who else is live in a workspace, the Shared control
  confirmation, the waiting line and the replacement line, in the same words. The API's session list
  and session view list the people live in each workspace.

Its performance limits, and how they are measured, are in
[Performance](/operate/per-person-workspaces/#performance).

### No credentials in repository URLs

Mend refuses a repository URL with a login or token in it (`https://oauth2:TOKEN@…`) at adoption and
for reference repositories, as it already was for dotfiles, on every client and the API, and points
to `mend keys` and the bridge instead. Before 0.36 such a URL was stored as typed and returned to
everyone who could see the project. On upgrade, Mend removes the credential from every stored
repository URL. A project whose Git store still holds one is refused until an operator removes it
(the server log names the command); the store and its worktrees are kept. Mend also strips URL
credentials from every repository URL it returns, from the Git errors it reports, and from its logs.
See [Known issues](/reference/known-issues/#projects-adopted-with-a-token-in-their-url).
