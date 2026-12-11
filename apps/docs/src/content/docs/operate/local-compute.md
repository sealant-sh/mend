---
title: Run sessions on your own computer
description:
  Pair a laptop or workstation with your Mend server so your own sessions run on its Docker, move a
  session between that computer and the server, and continue on the server when the computer goes
  offline.
sidebar:
  order: 5
---

A session usually runs in a workspace on the Mend server. With local compute, you pair a laptop or
workstation with the server, and your own sessions can run on that computer's Docker instead. The
server keeps the rest: your projects, the session's record and saved work, reviews, and every
client. You still steer the session from the web app, the phone, the terminal or Slack, and its work
is saved to the server as it goes, the same as a session that runs on the server.

A paired computer runs only its owner's sessions. Nobody else's session is placed on it, and a
member who wants shared control of a session running there is asked to move it to the server first.

## What you need

- A Mend server, and the `mend` CLI on the computer, signed in to that server with `mend login`.
- Docker running on the computer. `mend node up` refuses to start when Docker does not answer:
  `Docker is not reachable on this computer. Start Docker and run mend node up again.`
- For sessions that use project resources such as `@db`, a server with a resource gateway. A session
  on your computer reaches them over an encrypted tunnel, by the same names a session on the server
  uses. A server without the gateway refuses to start such a session on a paired computer.

A paired computer runs workspaces on Docker today. `mend node up --runtime host-vm` is refused with
`host-vm is not available on this computer yet; run mend node up --runtime docker`. For a virtual
machine of its own per workspace, run the session on a server that offers
[`host-vm`](/operate/host-vm/).

## Pair a computer

From a computer that is signed in with `mend login`:

```sh
mend node pair my-workstation
```

The name is optional and defaults to the computer's host name. The CLI asks the server for a
one-time pairing code and exchanges it for you.

To pair from the web app instead, open **Settings → Compute**, choose **Pair computer…**, name the
computer and choose **Create pairing code**. The code works once and expires after 5 minutes. Run
the command the dialog shows on that computer:

```sh
mend node pair --server https://mend.example.com --code abc123
```

`mend node pair <server-url> <code>` does the same with both as arguments.

Pairing saves the computer's token to `~/.config/mend/node.json` with mode 0600 and never prints it.
`--config <path>` or `MEND_NODE_CONFIG` saves it elsewhere. The CLI then prints the next step:

```text
✓ paired my-workstation (node_…) with https://mend.example.com
  credentials saved to /home/you/.config/mend/node.json (mode 0600)
  run mend node up to bring this computer online
```

## Bring it online

```sh
mend node up
```

`mend node up` connects to the server over an outbound WebSocket and runs the workspaces the server
assigns to this computer on its Docker. The computer needs no inbound port. The command stays in the
foreground. If the connection drops for a moment, it reconnects by itself and leaves running
workspaces as they are. When the computer is revoked, it stops and does not reconnect.

| Option                | What it does                                                                     |
| --------------------- | -------------------------------------------------------------------------------- |
| `--runtime <runtime>` | The runtime this computer offers: `docker` or `host-vm` (refused for now)        |
| `--server <url>`      | Use this server address instead of the one saved in `node.json`                  |
| `--config <path>`     | Read `node.json` from this path                                                  |
| `--state-dir <path>`  | Where to keep control sockets and staged secret files; `MEND_NODE_STATE_DIR` too |

The state directory defaults to `~/.local/state/mend/node`, or `$XDG_STATE_HOME/mend/node`.

`mend node up` loads each project's workspace image from your server and names it `mend-node/…` in
the computer's Docker. It keeps the image across restarts, removes an older image of a project once
a newer one has run and no container uses it, and never removes an image it did not load.

## Check its status

```sh
mend node status
```

`mend node`, with no subcommand, runs the same check. It prints this computer's pairing, what Docker
on this computer can run, and, when you are signed in, each of your paired computers with its
status:

```text
local node: my-workstation (node_…) · online · https://mend.example.com
local runtimes: docker · linux/x64 · 16 CPU

paired computers:
  node_…  my-workstation  online  docker
```

`--json` prints the same as JSON. **Settings → Compute** lists the same computers with their status,
runtimes and when each was last seen.

## Choose where new sessions start

**Settings → Compute** also has **Default compute placement**:

- **Account default**: the server or one of your paired computers, used on every device.
- **Runtime on paired computer**: Auto, Docker or Host VM. Auto picks the computer's best runtime.
- **Fall back to server when offline**: start on the server when the computer is offline, instead of
  refusing the launch.
- **This browser override**: a different place for sessions started from this browser, with its own
  fallback switch.

The new-session composer has a **Compute** picker for one session.

## Move a session

A running session can move between a paired computer and the server. Mend saves a final capture on
the machine it runs on, stops its workspace there, and resumes the same conversation on the other
machine.

In the web app, the session's actions and its **Details** offer **Move to computer…** for a session
on the server, and **Move to server…** for one on a paired computer. The **Move session?** dialog
asks where it goes. From a terminal:

```sh
mend move a1b2c3d4 --to server
mend move a1b2c3d4 --to my-workstation
mend move a1b2c3d4 --to my-workstation --runtime docker
```

`--to` takes `server`, or a paired computer's name or id. A move is refused while an agent turn
runs; `--force` interrupts the turn and moves now. When the target cannot start after the capture is
saved, the session stops at that capture, and you can resume it on either machine with nothing lost.
Only the session's owner can move it.

## When the computer goes offline

When a session's computer sleeps or loses its connection, the session page says so, with the last
capture the server holds and how long ago it was saved:

```text
my-workstation offline · last saved capture 14 · 12 s ago
```

The owner can continue on the server straight away, without waiting for the computer. Choose
**Continue on server…**. The **Continue on server?** dialog names the work written on the computer
after that capture, which the server does not have yet. Confirm, and the session resumes on the
server from the last saved capture. From a terminal:

```sh
mend takeover a1b2c3d4
```

`mend takeover` asks the same question (`Continue on the server? [y/N]`). `--yes` answers it for a
script, and without a terminal the command refuses unless `--yes` is given.
`mend move <session> --takeover` does the same. A takeover is refused while the computer is online:
move the session instead, so its latest edits are saved first.

## When the computer wakes up

The computer that went offline may still hold edits made after the last saved capture. When it
reconnects, the server refuses its writes, so it cannot overwrite work done since the takeover. Mend
freezes its copy of the workspace and keeps those edits apart from the session.

When the computer has no unsaved edits, Mend removes its copy and says nothing. When it has some,
the session shows the owner **Unsaved edits from my-workstation**, with two actions:

- **Export as branch** saves the edits on a new branch, `mend/recovered/<id>`, in the project's
  store, and pushes it to the project's origin when Mend can. The computer must be online.
- **Discard…** deletes the edits for good, after you confirm in **Discard unsaved edits?**.

## Terminals, Services and SSH on your computer

When a session runs on the computer you are using, its terminal, its TCP Services and VS Code
Remote-SSH connect to it directly on that computer, and fall back to the server when they can't. If
you set up workspace SSH before 0.37, run `mend ssh setup` again to turn this on.

## Revoke a computer

```sh
mend node revoke
```

With no id, `mend node revoke` revokes the computer saved in `node.json`, stops the workspaces it
runs, removes the images it loaded, and deletes the local credential file. Give a node id to revoke
another of your computers. The server closes that computer's connection at once, and no new session
starts on it. If local cleanup fails, the CLI keeps the credential file so you can run the command
again.

In the web app, **Settings → Compute** lists each computer with a **Revoke…** action. To use the
computer again, pair it again with a new code.

## Commands

| Command                                            | What it does                                                  |
| -------------------------------------------------- | ------------------------------------------------------------- |
| `mend node pair [name]`                            | Pair this computer, using your CLI login                      |
| `mend node pair --server <url> --code <code>`      | Pair with a code from **Settings → Compute**                  |
| `mend node up [--runtime docker] [--server <url>]` | Connect this computer and run the workspaces assigned to it   |
| `mend node status [--json]`                        | Show this computer's pairing, its runtimes and your computers |
| `mend node revoke [node-id] [--json]`              | Revoke a paired computer                                      |
| `mend move <session> --to server\|<computer>`      | Move a running session                                        |
| `mend takeover <session> [--yes] [--json]`         | Continue an offline computer's session on the server          |

The [CLI reference](/reference/cli/#local-compute-commands) lists every option.
