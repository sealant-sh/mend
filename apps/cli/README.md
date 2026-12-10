# mend

The CLI for [Mend](https://github.com/sealant-sh/Mend) — a local-first workbench for developers who
use coding agents heavily. Adopt a repository into Mend's central store, run your agent (Claude
Code, Codex, or any command) in a recorded per-session git worktree, detach, and reattach from any
terminal.

```sh
npm install -g @sealant/mend
```

Requires Node 22.13+ and a running Mend server.

Run bare `mend` for the interactive dashboard. The session pane takes three quarters of the screen
and previews the recorded conversation without taking terminal control. The remaining quarter is a
sidebar of three stacked sections — **Projects**, **Worktrees**, **Sessions** — where the section
you are in stands open and the other two fold to the line that says what is selected; moving into
the session pane leaves the sidebar as it was.

Use `↑↓` to select rows and `←→` or Tab to move between the sections and the session pane. Enter
moves right; it never launches or attaches. Press `a` to attach, `r` to resume a settled session, or
`n` to create a session in the selected worktree (`w` creates a worktree). After starting or
resuming, press `a` when ready to attach. Nothing is ever squeezed: a terminal too narrow for both
gives the whole width to the side you are on, a terminal too short for three drawn panes shows the
open section alone, and a one-line breadcrumb states whatever did not fit.

Highlight a session and press `v` to review its accumulated change in the terminal: navigate files
and hunks, switch between unified and split diffs, reveal whitespace, select line ranges, add line
or whole-change comments, inspect linked evidence, and draft a follow-up for the same session. Press
`y` to deliver a pending follow-up and relaunch that session, or `o` to continue the review in the
web app.

## Local server

On a machine with a local Docker daemon and Compose v2 (Linux is verified; macOS with Docker Desktop
or OrbStack is still being validated, see
[docs/MACOS-VALIDATION.md](https://github.com/sealant-sh/Mend/blob/main/docs/MACOS-VALIDATION.md)):

```sh
mend server setup
mend server status
mend server logs --tail 100
mend server stop
mend server start
mend server restart
```

Setup preserves the existing server pin even when this CLI is newer. To change the pin, use
`mend server upgrade --version TARGET`; `latest` is accepted only when explicitly requested. Upgrade
checks release assets and image labels before stopping app writers, then makes a private Postgres
database backup before target startup. Once migrations may have started, failures retain the target
pin rather than automatically downgrading or restoring the database.

For local release assets and preloaded images:

```sh
mend server setup --version <version> --assets-dir ./release-<version> --offline
mend server upgrade --version <target> --assets-dir ./release-<target> --offline
```

Each asset directory must contain `compose.v2.yaml` and `postgres-init.sh`. Mend copies them into an
immutable private generation; the source directory is not needed afterward. Preload official
`postgres:17-alpine`, `dxflrs/garage:v2.4.1` and canonical `ghcr.io/sealant-sh/mend:VERSION`. Image
labels and health must report that exact version. `--offline` forbids GitHub requests and
release-image pulls. Start/restart always reuse local release images and retained assets. The bundle
publishes only the web port (`--port`, default `3105`) and the SSH gateway port (`--ssh-port`,
default `2222`); the two must differ.

Stop/restart/upgrade interrupt connections. Workspace containers and data remain, but active work
may lose connectivity and need reconnection. No volumes are deleted. Status/logs never start an
installation or change its configuration. See [SERVER-RUNTIME.md](SERVER-RUNTIME.md) for the backup
layout, lock recovery, and migration-failure procedure.

## Getting started

Once per machine, in this order:

```sh
mend login                       # sign in to the server; the token is saved 0600
mend connect codex               # send this machine's codex (or claude, github) credential
mend adopt                       # adopt the repository you are standing in
mend codex "fix the flaky test"  # new session worktree, harness running in it
mend pair                        # hand a phone the same server
mend doctor                      # every fact above, on one screen
```

`mend help` prints the same sequence under `start`, then everything else.

### mend pair

```text
mend pair [--url <base url>]
```

Asks the server for a pairing code and prints it three ways: a QR of the `mend://pair` deep link,
the code grouped as `ABCD-EFGH`, and the base URL the device should reach, chosen from the origins
configured on the server (`--url` selects one of them; it cannot add an address the server does not
know). Scan it in the Mend app, or type the URL and the code in by hand. The code is single use and
expires in 10 minutes; the device's own token is minted when it claims the code, and can be revoked
from the Mend app later. The device names itself when it claims the code.

### mend doctor

```sh
mend doctor
```

Reads, and changes nothing: server reachable, token accepted, the Sealant connection, each connected
account, adopted projects, the `claude` / `codex` / `gh` CLIs on PATH and whether their credentials
exist on this machine, and how the instance is exposed: what its operator declared and what the
server observed. One line per fact — `✓` observed, `○` not set up yet, `✗` a blocker — and every
line that needs an action ends with the one command that takes it:

```text
✓ server      http://localhost:3105 · mend 0.5.0
✓ signed in   token accepted
✓ sealant     connected · http://127.0.0.1:4000
✓ claude      connected · you@example.com
○ codex       not connected → mend connect codex
✓ projects    2 adopted
○ gh cli      on PATH · no credential here → gh auth login
✓ exposure    declared loopback · http origin
```

It exits 1 when a `✗` is printed, so a setup script can gate on it. No request waits longer than 3s.

```sh
mend doctor --bundle [--out <path>] [--tail <n>]
```

`--bundle` writes one `tar.gz` for a bug report instead of printing the checklist: this CLI and its
environment, the doctor lines, the server's health, the local server's compose file and the names of
its `.env` keys (never their values), Docker facts, the Mend and workspace containers' inspect facts
and logs, every session with its processes and recorded terminal output, the connected accounts, and
the versions of `claude`, `codex`, `gh`, `git` and `docker`. A part that fails leaves a
`<name>.error.txt` in the bundle. A redactor removes token, password and secret values from every
file before it is written, and the archive is mode 0600. It still holds logs and configuration, so
read it before you share it. The default path is `~/.config/mend/bundles/mend-bundle-<time>.tgz`;
`--tail` sets lines per log, 1 to 2000, default 500.

## Commands

```text
start
mend login [--url <server>]           sign this terminal in through the browser
mend connect <claude|codex|github> [--use-my-login] [--from-stdin] [--remove]
                                      send this machine's provider credential to the server
mend adopt [git-url] [--name <name>] [--auth mend-key|bridge] [--private|--shared]
                                      clone a network Git repository into the store
                                      (default: the current checkout's origin URL)
mend codex|claude|opencode ["prompt"] new session worktree + launch the harness in it
mend pair [--url <base url>]          pair a phone or a second machine: QR + code + URL
mend doctor [--bundle]                read-only checklist, or a redacted archive for a bug report

sessions
mend ui [--no-tunnel]                 the dashboard (same as bare mend)
mend attach [session-id-prefix]       reattach this terminal to a running session
mend stop [session] | --all | --services [session]
                                      stop the agent; the record and the review remain
mend shell [session-id-prefix]        open a shell in a live session's workspace
mend run [--project p] -- <command...>
                                      run any command as a session
mend continue [session-id]            resume a session with its pending review follow-up
mend resume [session-id] [--with h]   rejoin a settled session (state restored; --with switches harness)
mend rejoin [session-id] [--harness h] attach if live, otherwise resume; newest live wins
mend sessions [--all] [--project p] [--json | --json=v2]
mend status                           alias of mend sessions
mend worktrees [--project p] [--json] every worktree and the sessions inside it
mend projects                         adopted projects and their live sessions
mend refresh [project]                fetch origin's branches into the store
mend land <session> [--branch b] [--no-pr] [--title t] | --check
                                      push the change to origin, open or update its pull request
mend pull <session> [--branch b] [--force]
                                      fetch the change into this clone as mend/<name>
mend handoff ["prompt"] [--with h] [--project p] [--yes]
                                      copy this checkout's branch, staged, unstaged and
                                      untracked files into a new session; the checkout
                                      is not written to
mend workspace replace <session> [--yes]
                                      replace a workspace that started before Mend 0.36

services
mend service run|add|connect|list|logs|restart|stop|init
                                      supervise servers in a session's workspace and bring
                                      them to this machine's loopback

project setup
mend env show|load|cluster            the project's environment: names, .env files, Kubernetes bindings
mend skills [--project [p]]           your skill library on the server (or a project's)
mend skills push [--project [p]] [--prune] [--dir <path>]
                                      upload ~/.agents/skills bundles; sessions receive
                                      them at launch (--prune removes what's gone)
mend dotfiles [show] | repo | sync    your dotfiles on the server: repository and synced files
mend git-author [<name> <email>] | --clear
                                      the name and email your workspaces commit as
mend keys init|show|mode|share        your Mend git key, default access mode, agent bridge

organization
mend members                          who belongs to your organization, and their roles
mend invite [--role member|owner] [--email <address>] [--days <n>]
                                      print a one-time invitation link
mend folder list|create|push|rm       your organization's folders
mend session share <session> on|off [--yes]
                                      shared control: each turn runs on its sender's login

this machine
mend operator org list|create|rename|invite-owner
mend operator exposure                how this instance is exposed, as declared and as observed
mend operator gate                    what MEND_TENANCY=multi still needs on this instance
mend operator grant-owner|reset-link  owner grants and one-time password reset links
mend server <command>                 this machine's Docker server: setup, status, logs,
                                      start, stop, restart, upgrade
mend ssh [setup]                      workspace SSH status; register a key + Host block
mend accounts                         your connected accounts on the server
mend logout                           revoke this terminal's device token and forget it
mend uninstall [--all | --server | --home] [--yes]
                                      remove the server, this machine's Mend files, or both
mend completions zsh|bash             print the TAB-completion hook
mend version                          this CLI's version, and the server's when it answers
mend help|man [command...]            one command's page with usage, options and examples
```

The sections follow `mend help`. `mend help <command>` prints each command's full usage.

## Signing in

```sh
mend login                 # opens the browser at <server>/authorize; press Authorize there
mend login --url https://mend.example.com
mend logout                # revokes this terminal's device token and forgets it
```

`mend login` opens the browser at `<server>/authorize?code=…` and waits, using the server already
configured (`--url`, `MEND_URL`, or the config file). Only a fresh machine with nothing set asks for
the URL, with Enter accepting `http://localhost:3105`. Sign in there if needed, check that the code
on the page matches the one in the terminal, and press **Authorize**. The CLI receives a device
token of its own, the same revocable kind a paired phone holds, listed under Settings → Devices. No
password is ever typed into the terminal. Over SSH the browser does not open by itself; open the
printed URL on any signed-in device instead.

The token is stored 0600 in the CLI config below; every command uses it until `mend logout`. On a
dev instance with `MEND_STATIC_TOKEN` set, `MEND_TOKEN=<that value>` also works.

## Workspace SSH

```sh
mend ssh                          # inspect config and this client's key registration
mend ssh setup                    # register a key and reconcile this server's Host block
mend ssh 3f2a9c1e                 # print the exact ssh command for one session's workspace
mend ssh setup --key ./my-key      # explicitly select private key or its .pub file
mend ssh setup --host mend.example.com
mend ssh keys                     # your registered keys, from every machine; this one is marked
mend ssh keys remove SHA256:…     # stop the gateway accepting one of them
```

Setup puts the managed block before wildcard defaults and restores all-host scope before your
original configuration. It preserves other servers and hand-written Host/Match rules. An older
release's unscoped `Host mend-ws` block is migrated only when it points at this server's gateway
(the same HostName and Port); one for another server stays.

The gateway's user names the workspace, `ws-<workspace id>`, and no other output shows that id: the
Docker container's name is a different one, and the gateway closes such a connection after its
banner. `mend ssh <session>` prints the exact command, on stdout alone. If moving an older block
would change the scope of trailing directives, it refuses the write; put those directives in an
explicit Host or Match block and rerun setup.

Relative `--key` paths resolve against the invoking directory; `~/` resolves against your home.
Identity paths with spaces, quotes, backslashes and literal `%` are escaped for OpenSSH. Control
characters, `~user` paths and `${…}` expansions are rejected. Mend reuses a selected key, never
silently substitutes another identity when it disappears. A readable, unencrypted private key must
match the public half; otherwise the exact public identity must be available in an unlocked
ssh-agent. Unlock encrypted keys yourself with `ssh-add` before setup. Checks are noninteractive and
time-bounded. First setup can pin an agent public key or generate a dedicated key under the Mend
config directory. Later setup preserves private keys.

Status and setup report config and client-key registration, not a successful SSH connection or
verified host trust. The public Sealant SDK's gateway info supplies host, port and username prefix,
not a host-key fingerprint. Mend cannot authenticate a rotated host key from that metadata.

### Removing a key

`mend ssh keys` lists every key your account registered, with its fingerprint, name, algorithm and
the day it was registered; `--json` prints the same with `thisMachine` on each. The platform does
not record when a key was last used. `mend ssh keys remove <fingerprint>` removes one of your own
keys; another person's fingerprint answers as an unknown one. The gateway looks a key up on every
new connection, so the next connection offering it is refused. A connection already open stays open
until it ends. The key file and this server's `~/.ssh/config` block stay on the machine that
registered it; `mend ssh setup` there registers it again.

`mend uninstall --home` removes the key this machine registered before it revokes the terminal's
device token, then deletes the key file and the signed-in server's managed block. Other servers'
blocks and an older release's unscoped `Host mend-ws` block stay (uninstall says how to delete the
latter by hand), and so does the key file while a block that stays signs with it. The key is found
by its public half, so an encrypted private key or a stopped agent does not hide it. When the server
refuses the removal, or this machine's public key cannot be read, the uninstall still finishes and
exits 1, naming the fingerprint that may still be registered and `mend ssh keys remove` to run from
another signed-in machine.

### Gateway host-key rotation

Mend uses a stable per-server `HostKeyAlias`. OpenSSH's `accept-new` policy accepts an unknown key
on first connection, but refuses a changed key. Rerunning setup does not replace or remove any
`known_hosts` entry. Treat a mismatch as a possible interception until verified.

1. On the trusted server, through its console or a separately trusted administrative connection,
   find the SSH host-key file configured for the **gateway container**, not a session workspace.
   Read its SHA-256 fingerprint there. For Docker, substitute the actual container and its
   configured host-key file in this command:

   ```sh
   docker exec GATEWAY_CONTAINER ssh-keygen -lf HOST_KEY_FILE -E sha256
   ```

   Use the host key or its `.pub` file; do not copy or print private key contents. Keep the gateway
   host-key storage persistent across ordinary restarts. A genuine rotation should be deliberate.

2. Compare that fingerprint out-of-band with the gateway fingerprint in the client's SSH warning. If
   they differ, or you cannot access the trusted server, stop. `ssh-keyscan` alone is not
   verification, and an API response containing only host/port does not establish host trust.
3. Only after the fingerprints match, locate this server's exact `HostKeyAlias` and
   `UserKnownHostsFile` with `ssh -G YOUR_MEND_ALIAS`. Back up that known-hosts file. Remove only
   the exact alias entry from that file, not the hostname, other server aliases, or the whole file:

   ```sh
   ssh-keygen -F 'EXACT_HOST_KEY_ALIAS' -f ~/.ssh/known_hosts
   ssh-keygen -R 'EXACT_HOST_KEY_ALIAS' -f ~/.ssh/known_hosts
   ```

   Replace the alias and file path with the values you inspected. These commands also find and
   remove hashed entries for that exact alias.

4. Reconnect explicitly with `ssh -o StrictHostKeyChecking=ask USER@YOUR_MEND_ALIAS`. Compare the
   prompt's fingerprint with the trusted-server fingerprint again before accepting. A different
   fingerprint is a reason to stop, not to bypass host-key checking.

## Configuration

| Source                    | What                                                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `MEND_URL`                | The Mend server (default `http://localhost:3105`)                                                          |
| `MEND_TOKEN`              | Bearer token for that server (normally written by `mend login`)                                            |
| `MEND_DETACH_KEY`         | Set to `none` when an outer multiplexer detaches                                                           |
| `~/.config/mend/cli.json` | `{ "url": ..., "token": ..., "deviceId": ... }` — env vars win; a pre-XDG `~/.mend/cli.json` keeps working |

## Colors

The dashboard and review screen draw in your terminal's own theme, so they look right on light, dark
and transparent terminals alike. They paint no fixed color: backgrounds and text are the terminal's
default background and foreground (SGR `49` and `39`), and every hue is one of its sixteen ANSI
palette slots: blue for focus and the selected row's gutter, green and red for diff signs, red and
bold for errors. Quiet text is the foreground drawn dim (SGR `2`), and the selected row's name is
bold. Dialogs stand on the default background, which still hides the pane under them.
`src/tui-theme.ts` defines the colors; the web theme is unchanged.

The renderer sends a palette slot as `38;5;n` (n below 16), which every terminal paints from its own
palette, when the terminal says it has color: `COLORTERM=truecolor` or `24bit`, or a `TERM` ending
in `256color`. Under a bare `TERM=xterm` with no `COLORTERM`, opentui falls back to xterm's stock
RGB values for those slots.

Each frame passes through `nativeFrame` (`src/tui-theme.ts`) before it is sent: blank cells take the
terminal's foreground in place of opentui's fixed white, and the last column of every row carries no
attribute, since opentui 0.5.3 would otherwise carry a dim or bold run into the next row.

Diff lines carry no background wash: a line's `+` or `−` sign, in green or red, says what it is.
Input placeholders and scrollbar thumbs use bright black (slot 8), since neither takes text
attributes. The TUI paints no hue behind text at all: the review's comment anchor is a blue `▌`
before its line number, and selected text is the palette's black on its white (slots 0 and 7), a
pair every theme keeps apart.

## Herdr

When Mend attaches Codex, Claude Code, or OpenCode inside a Herdr pane, it reports that harness to
Herdr for the lifetime of the attachment. The session therefore appears in Herdr's Agents sidebar
whether it was started from the `mend` dashboard or a one-shot CLI command. Mend supplies Herdr's
foreground-process hint rather than claiming lifecycle authority, so Herdr continues to derive
working, idle, and blocked from its native agent screen rules.

## Building and checking the npm package

`pnpm --filter @sealant/mend typecheck` runs TypeScript 7's `tsc` without emission.
`pnpm --filter @sealant/mend build` bundles the CLI and its private workspace dependencies with
esbuild, follows transitive imports, and generates the man pages. Split chunks stay directly in
`dist/` so package-relative version reads work. Only declared public runtime dependencies remain
external. The dashboard still loads OpenTUI lazily; ordinary commands do not require its native
runtime. Source files remain runnable by the existing tests.

`pnpm --filter @sealant/mend test:package` packs the CLI and uses npm to install the tarball into a
fresh directory outside the checkout. It needs registry access. The smoke test checks the published
files and runs server-independent commands with OpenTUI temporarily removed. Set
`MEND_KEEP_PACKAGE_TEST=1` to retain the printed directory and installed package for inspection.
Neither installation nor the build installs or starts a Mend server. CI's `packaging` job runs it.

## How it works

Every session runs in its own git worktree over the adopted repository, inside a recorded workspace.
The terminal you see is a held WebSocket to that workspace's PTY: `Ctrl+]` detaches and the session
keeps running; `mend attach` reconnects with full scrollback — from this machine or any other that
can reach the server. When a session settles, Mend harvests the harness's own state into the store,
so `mend resume` restores it natively (a Claude session resumes with its memory intact, even across
machines), and `--with` carries the conversation into a different harness.

The reviewable object is the session's accumulated local change — worktree versus base — with the
session record beside it. Review it in the terminal dashboard or the Mend web app. No issue tracker
or pull request required.
