---
title: bb, Paseo and Zed
description:
  Drive a Mend session from a tool that speaks the Agent Client Protocol. The tool starts `mend acp`
  as one of its agents; the agent, its files and its commands run in a Mend workspace.
sidebar:
  order: 3
---

bb, Paseo and Zed add agents through the Agent Client Protocol (ACP): a command the tool starts on
your machine and talks to over stdin and stdout. `mend acp` is that command for Mend. A thread in
the tool becomes a Mend session that starts from the tool's folder, the way
[`mend handoff`](/guides/hand-off-local-work/) does. Your prompts are its turns; its replies,
reasoning, commands and edits stream back into the thread.

Nothing runs on your machine but `mend acp` itself. The agent, its commands and the session's code
run in the session's workspace, and the session keeps running after the tool closes.

## Before you start

- Install the `mend` CLI and sign in: `mend login`. `mend acp` uses the same login, or `MEND_URL`
  and `MEND_TOKEN`, and an [access key](/guides/automation/) works as `MEND_TOKEN`.
- The folder the tool opens must be a git checkout of a project adopted into Mend. `mend adopt`
  adopts one.

## Add Mend to the tool

**bb.** Install the Mend plugin, which puts Mend in bb's agent list with its name and icon and adds
a Mend tab to each Mend thread:

```sh
bb plugin install git:https://github.com/sealant-sh/mend.git@main --subdirectory integrations/bb
```

Pick **Mend** in a thread's model picker. The plugin's **Agent** setting picks the agent a new
session runs (Mend's default, Claude Code, Codex or Antigravity: the agents Mend runs as a
conversation), in Settings → Plugins → Mend or with `bb plugin config mend set harness codex`.

bb's permission menu is Mend's **Ask before acting**:

- **Full Access**, bb's default: nothing asks, as in Mend.
- **Accept Edits**: the agent asks before it acts. bb accepts edits inside the thread's folder
  itself; commands, and edits anywhere else, come to you as bb's own approval prompt.

Changing the menu between prompts restarts `mend acp` on the same session.

The **Mend tab** shows the thread's session in Mend: the change with its review, its previews and
its services. You can comment on the change, reply, and send the comments to the session there.
**Open in Mend** and **Land in Mend** open Mend in the browser. bb makes a thread when you send its
first prompt, so the tab appears then. While the session starts, the tab says the first prompt
starts it, and it shows the page a few seconds later. In bb's phone app, or when bb is served over
https and Mend over http, it offers **Open in Mend** instead, since the page cannot be shown inside
bb there. The tab shows the page only when `mend` on that machine is signed in through the same
address the web app is served at; signed in through another address, it offers **Open in Mend**
instead.

Without the plugin, add Mend by hand as a custom agent of bb's ACP provider, in Settings → Plugins →
ACP providers, or with the `bb` command (Settings → General → Command line installs it):

```sh
bb plugin config provider-acp set customAgents '[{"id":"mend","displayName":"Mend","command":"mend","args":["acp","--with","codex","--client","bb"]}]'
```

Added that way, Mend shows **Ask before acting** in its model picker beside bb's own permission
menu. To answer Mend's approvals yourself, turn it on and pick **Accept Edits**: under Full Access
bb answers every approval itself.

**Paseo.** Add Mend's plugin, as [Mend in Paseo](#mend-in-paseo) says. It puts Mend in Paseo's agent
list and adds a panel for the session; nothing in Paseo's config needs editing.

**Zed.** In Zed's `settings.json`:

```json
{
  "agent_servers": {
    "Mend": { "command": "mend", "args": ["acp", "--with", "codex"] }
  }
}
```

`--with` picks the agent a new session runs (`claude` by default). `--client` names the tool; it is
kept with each session so the tool's plugins can find it. `--approvals ask` or `--approvals bypass`
lets the tool's own permission setting decide Ask before acting for every turn, and the tool is then
not offered a separate option; the bb plugin uses it.

## What a thread does

- **The first prompt starts the session.** It copies the folder's branch, with its uncommitted and
  untracked files, into a new session; your checkout is not touched. The agent starts in the
  session's workspace and takes the prompt as its first turn. While the workspace comes up, the
  thread shows one tool call, "Starting the Mend session", with each step.
- **Later prompts** are turns of their own; they never steer a turn someone else started.
- **bb's own instructions and skills stay on your machine.** The block bb puts before your first
  prompt, about its CLI and its skills, describes your machine, not the session's workspace, so it
  never reaches the session: the turn holds what you typed. Text you write yourself always goes
  through as it is.
- **What streams back.** Replies and reasoning as the tool's own messages; each command as a tool
  call with its output; each edit as a diff, with the path under your folder. A page, a proof or a
  screen shows as a link to the session in Mend.
- **Approvals.** With **Ask before acting** on, an approval the agent asks for is the tool's own
  prompt. A question with one single-choice answer is too, except in bb, which shows it as a link to
  Mend; any other question links to Mend, where you answer it. A single-choice question you dismiss
  stays open in Mend, and the thread says where to answer it. A request someone answers in Mend
  first is closed in the tool.
- **Options.** Model, Thinking, Mode (Default or Plan) and Ask before acting apply to the next turn,
  the first one included. A reopened thread starts with the model, Thinking and Ask before acting
  its last turn ran with.
- **Stop** interrupts the turn, and the tool hears so within three seconds. Stopping a thread's
  first prompt while its folder is still being copied to Mend is safe: your next prompt in the
  thread runs in the session that copy made. If you changed the folder in between, the next prompt
  starts a session from the folder as it is now, and the stopped prompt's session is stopped.
- **Closing the tool** ends `mend acp` and never stops the session. The phone, the web app and the
  CLI reach it as before.
- **Reopening a thread** continues the same session. A tool that lists sessions (Paseo, Zed) can
  also open a folder's conversation sessions, ones started from the phone included, with their
  history.

If this machine has no Mend login, the tool is told to sign in: a tool that can open a terminal for
it (bb) offers to run the sign-in there, any other is told to run `mend login`. If the folder is not
a checkout of an adopted project, the first prompt says which command fixes it.

## Your folder follows the session

While the session runs, `mend acp` copies the files it changes into the tool's folder, a few seconds
after the agent writes them, so the tool's file list and Diff tab show the session's change. The
copy goes one way: an edit you make in the folder does not reach the session.

- **What arrives.** Every file the session adds, changes or deletes, and symbolic links. A file
  keeps its permissions; its execute bit follows the session only when the session changes it, so a
  `chmod +x` of your own stays. A new file gets what your umask gives. A file the session returns to
  how it started gets your folder's version back; a file it added and then deleted goes again.
- **Your edits are never lost.** Before the copy replaces or removes a file you changed, it moves
  your version to `.git/mend/kept/<time>/<path>`, and the thread says so once for that file. A file
  you change that the session does not touch again stays as you left it.
- **What is never written.** The files the handoff left behind: ignored files, `.env` files, files
  over the handoff limit and files with a git filter. If the session changes one, the thread says so
  and your version stays. The same goes for any file you have under a name the checkout ignores,
  and, on macOS and other file systems that fold names, for a file whose name differs from the
  session's only by case or Unicode form. A name the checkout ignores that you don't have is copied.
  A path that would leave the folder, name `.git`, or pass through a symbolic link is refused.
- **Limits.** A file over 64 MiB is not copied, and the thread names it; set `MEND_ACP_FILE_BYTES`
  where the tool starts `mend acp` to change the limit. When the session has changed more than
  20,000 files, the copy writes nothing and says so. Chat goes on, and the copy picks up again once
  the change is smaller.
- **Nothing runs.** The copy only writes files. It reads your checkout with git's read-only
  commands, never checks anything out, and runs no hook or filter.
- **Sleep and network drops.** The folder catches up by itself on the next change, or within a
  minute once Mend answers again.
- **When `mend acp` stops**, the files stay as they are, and the copy picks up where it left off
  once `mend acp` runs for the thread again: when the thread reopens, in a tool that starts its
  agent then. bb starts it only when you send a prompt, so after you close bb during a turn and
  reopen the thread, the folder catches up on your next prompt.

The copy keeps what it needs in `.git/mend/` (a linked worktree's own git directory), so none of it
shows in a diff: `mirror.json`, the files as they were before the copy first changed them in
`originals/`, and your kept versions in `kept/`.

### Which folders get a copy

- **A session the thread started from this folder:** always.
- **A session opened from the tool's list** (Paseo, Zed), such as one started from the phone: the
  copy goes on in a folder that already copies that session. Otherwise the folder must be a clean
  checkout of the session's base commit. Any other folder gets chat only, and the thread names the
  commit to check out.
- **One copy per folder.** A second thread on a folder that is being copied into gets chat only.
- **A folder that is not a git checkout**, or `mend acp --no-mirror`: chat only.

## Turns from elsewhere

A turn someone starts from the phone streams into the thread as it happens. bb shows such a turn
once the thread has had a prompt of its own; Paseo shows it as it comes.

## Mend in Paseo

Mend's Paseo plugin adds Mend as an agent, labelled with its mark, and a Mend panel beside a Mend
agent. It needs Paseo 0.19.3 or a later 0.19 release, and `mend` installed and signed in on the
machine Paseo's daemon runs on: the plugin uses that login and holds none of its own.

Until the plugin is published, add it from a checkout of Mend, or straight from its repository:

```sh
paseo plugin add /path/to/mend/integrations/paseo
paseo plugin add git:sealant-sh/mend:integrations/paseo
```

Turn on **Enable plugins** in **Settings → Plugins** first. The first time an app loads the plugin,
it asks you to allow it.

- **The agent.** Pick **Mend** as a workspace's agent. Each thread is a Mend session, as
  [What a thread does](#what-a-thread-does) says. The composer shows the Model, Thinking and Mode
  for the next turn, and **Ask before acting** as an Off or On choice: Paseo 0.19 applies a plugin's
  option changes only through that kind of choice, so it cannot be a switch there yet.
- **Which agent a session runs.** **Settings → Plugins → Mend → Agent** picks the agent a new
  session runs in its workspace, from the ones Mend runs as a conversation (`mend acp harnesses`
  lists them): Claude (the default), Codex or Antigravity. The next new session uses it, and the
  model list follows it; a session already started keeps its own.
- **The Mend panel.** The **Mend** pill above a Mend agent's composer, or **Open the Mend session**
  in the Command Center, opens it beside the thread. It shows the session's title and server, what
  it is doing (`Running`, `Waiting for you` with what the agent asks, `Turn completed · observed`,
  `Completed · observed`, `Failed` with Mend's words for why), the size of the change and its open
  review comments, the session's previews and Services with links to open them (a Service that
  listens only on the Mend host shows the `mend service connect` command that tunnels it), and
  **Open in Mend**. An approval or question you answer in Mend; the panel links to it. The diff
  itself is Paseo's own Diff tab, over the files the session changed
  ([Your folder follows the session](#your-folder-follows-the-session)).
- **Before the first prompt** the panel says there is no session yet. When `mend` is missing, signed
  out, signed in to another server, or the session is gone, it says so and what to do, and shows
  nothing of the session. When Mend stops answering for a moment, it keeps the last thing it read,
  marked with the time it was read and without the link to answer a request.
- The panel reads the session again every 5 seconds while the agent works and every 30 seconds
  otherwise, only while it is open and the app is in front. The change's size costs the server a git
  run, so it is read at most every 30 seconds and when a turn ends.

The plugin finds a thread's Mend session with `mend acp status`, which you can run yourself:

```sh
mend acp status --client paseo --thread "$PASEO_AGENT_ID" --json
```

## Which session is this thread?

```sh
mend acp sessions --thread "$BB_THREAD_ID" --json
```

lists the ACP sessions this machine opened, with the Mend session each drives.
