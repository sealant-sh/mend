---
title: t3code
description:
  Use t3code's desktop, mobile or web client with Mend. The t3code gateway shows Mend's projects and
  sessions as t3code projects and threads, as the person who paired.
sidebar:
  order: 2
---

[t3code](https://github.com/pingdotgg/t3code) is a client for coding agents. With the t3code gateway
turned on, its desktop, mobile and web clients add your Mend server as a remote environment. Your
projects are t3code projects and your Codex, Claude and Antigravity sessions are threads: you start
a thread in a new or an existing worktree, send messages and images, answer the agent's approvals,
read each turn's diff, and open a terminal, from t3code. Only sessions whose agent Mend runs over
its protocol show as threads; PTY sessions (`mend codex`, `mend claude` in a terminal), shell
sessions and other harnesses do not.

The gateway supports t3code's core workflow. The remaining T3 Code controls are being built for Mend
0.37. The
[support matrix](https://github.com/sealant-sh/mend/blob/main/docs/t3code-support-matrix.md) records
each remaining gap and its source evidence, rechecked against main on 2026-11-05.

If you have T3 Code threads on your machine, `mend import t3` brings them into Mend as sessions with
their conversations. See [Import from T3 Code](/guides/import-from-t3-code/).

Mend stays the only source of truth. To t3code the gateway is a t3code server; to Mend it is an
ordinary client, calling Mend's API with the device token of the person who paired. Everything a
thread does goes through Mend's own routes and its rules: a session started from t3code is yours,
runs as you, and shows in Mend's web app, CLI and Slack like any other.

## Turn it on

The gateway is off unless you turn it on. On a server installed with `mend server setup`, run it
again and answer yes to "Turn on the T3 Code gateway?" (choose "change something", then "the T3 Code
gateway"). The flag does the same, and keeps everything else as saved:

```sh
mend server setup --t3-gateway
```

It runs in the Mend container on a listener of its own, port `3120`, published on the same address
as Mend's web port ([Where it is reached](#where-it-is-reached)). `--t3-gateway-port <n>` picks
another port. The choice is kept across reruns and upgrades. Setup refuses it on a Mend version
whose image has no gateway, and says whether the gateway answered once Mend was up (it looks for
about a minute). It also refuses a gateway port something on the machine already holds, Mend's own
`--port` or `--ssh-port`, and 80 or 443 when the edge has them. `mend server setup --no-t3-gateway`
turns it off; its state stays in its own volume, `mend_mend-t3-gateway`, and comes back if you turn
it on again. `mend uninstall` removes that volume too.

`mend server status` says where it is published, and whether this machine reached it there. On a
server reached over Tailscale:

```text
t3code gateway · on · published on 100.70.80.90:3120, where Mend's web port is · T3 Code's Remote link takes http://mend-box.tail1234.ts.net:3120
t3code gateway · observed answering at 100.70.80.90:3120 from this machine · T3 Code's Remote link takes http://mend-box.tail1234.ts.net:3120
```

`mend doctor`, from any machine signed in to the server, shows the same address on its
`t3code gateway` line.

From a checkout, run it beside a Mend server instead:

```sh
MEND_T3_GATEWAY_MEND_URL=http://127.0.0.1:3101 pnpm --filter @mend/t3-gateway start
```

`MEND_T3_GATEWAY_PORT` (default `3120`) and `MEND_T3_GATEWAY_HOST` (default `127.0.0.1`) set where
it listens, `MEND_T3_GATEWAY_STATE_PATH` its state file (default
`~/.local/state/mend/t3-gateway/state.sqlite`, under `$XDG_STATE_HOME` when set), and
`MEND_T3_GATEWAY_LABEL` the environment's name in t3code (default `Mend`, which a packaged server
uses).

## Pair a t3code client

The gateway speaks t3code's orchestration protocol 2, built against the t3code release `v0.1.2`. Use
a client of that release. A client of the previous pin, `v0.1.1-preview.20261017.3254`, speaks the
same protocol 2. A protocol-1 client, such as the stable `v0.0.45`, is refused when it connects. A
later nightly that still speaks protocol 2 may have changed what it sends: the gateway follows newer
clients only when its pinned contracts are moved to them, deliberately.

1. Run `mend pair` on the machine running T3 Code. It checks the gateway from there before printing
   a link. The pairing code works for one device for ten minutes. If only the phone code appears,
   check [where the gateway is reached](#where-it-is-reached).

   ```text
   ✓ pairing code ABCD-EFGH
     url     http://mend-box.tail1234.ts.net:3105
     expires in 10 min · one device, once
     t3 code http://mend-box.tail1234.ts.net:3120
             in T3 Code, add a Remote link with this address and the code, or paste http://mend-box.tail1234.ts.net:3120/pair#token=ABCDEFGH
   ```

2. In T3 Code, add an environment with **Remote link**: enter that address (with its `http://`; T3
   Code reads a bare host as `https://`) and the code, or paste the link that carries both.

Use Remote link, not T3 Code's **SSH** mode. SSH mode installs and starts T3 Code's own server on
the remote machine and talks to that, not to Mend; nothing of Mend is in it.

Pairing claims the code through Mend, so Mend lists the client among your devices as
`t3code · <client>`. Revoking that device in Mend signs the client out of the gateway: within five
seconds for a new request or connect, and within 15 seconds for a socket it already holds. t3code
then shows the environment as failed ("The environment credential is invalid.") and stops
reconnecting; pair it again with a new code. A gateway that was not running when the device was
revoked finds it when it starts. While Mend cannot be reached, the gateway serves no new connection
or snapshot, since it cannot confirm the device; t3code retries until Mend answers.

A client of the previous pin keeps what its pairing could do. One granted only `orchestration:read`
by an older gateway no longer reads files, which now need a permission of their own: pair it again.

## Who you are in t3code

- Sessions you start from t3code are yours: Mend records you as their owner, and their agent runs as
  you, with your provider logins (see [Per-person workspaces](/operate/per-person-workspaces/)).
- t3code shows Claude, Codex and Antigravity as signed in when Mend holds an active `default` login
  of yours for them, the one your sessions use. It warns when Mend holds none, or one that is
  invalid, and says when Mend observed it expired or failing to refresh: connect one with
  `mend connect claude`, `mend connect codex` or `mend connect antigravity`, and t3code shows the
  change without reconnecting.
- You see the projects Mend shows you, and of their sessions the Codex, Claude and Antigravity ones
  that run over Mend's protocol. You can send to a session only when Mend lets you steer it: your
  own, or one whose owner turned on shared control. Any other thread is read-only, and t3code says
  you are not authorized when you try.
- A message you send goes as you, with your device, under shared control too: in a per-person
  workspace your turn spends your own login, and in a workspace that shares one home, the owner's
  (see [Per-person workspaces](/operate/per-person-workspaces/)).
- In a Codex, Claude or Antigravity thread, a message you send while your own turn runs goes into
  that turn when T3 Code sends it to steer: Ctrl/⌘+Enter, the steer follow-up setting, or Send now
  on a queued message. It shows in the turn with T3 Code's Steer badge. A message for someone else's
  running turn waits as your own next turn, and so does a `/goal`. When Mend refuses a steer, a
  message from the composer comes back to your composer as a draft, and a queued message you sent
  now goes back to its place in the queue. If nobody is waiting for the draft, for example after a
  gateway restart, the message stays in the turn, marked failed, with your words. When Mend's answer
  does not arrive, the message shows as pending and the gateway asks Mend again with the same key,
  so Mend keeps one copy. If Mend still does not confirm it, the message stays in the turn, marked
  failed, with your words.
- In Codex threads, T3 Code shows a preview of very long commands and ordinary MCP tool results.
  Look for `[shortened in T3 Code]`. Mend keeps the full history. Command output, exit codes,
  interactive MCP apps and your messages are unchanged.
- Antigravity finishes a running tool before acting on your correction. While it waits for an
  approval or an answer, your message waits for the next turn. In a per-person workspace only the
  session's owner can send to Antigravity, since its turns run on the owner's Google login.
- Threads show Mend's own lines about a shared workspace, as its web app does: who else runs in it
  ("Shared workspace with Anna · each of you runs as yourself · either of you can read the other's
  files."), a turn that waits for the previous sender's work, and a workspace that started before
  Mend 0.36 and shares one home ("This workspace started before Mend 0.36 and shares one home · it
  takes only Anna's sessions and turns until it is replaced").
- Renaming and deleting a session, and opening a terminal in it, are its owner's, as in Mend.

## What t3code can do with Mend

For Claude's checklist, add `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` to the project's
[Configuration environment variables](/guides/environment-variables/#edit-in-the-web-app) before
starting a new workspace.

Proof screenshots and the video show inline in the session's thread, where the agent captured them,
with their source, observation time and caption. A video says "recording" until it finishes. A copy
displayed or downloaded in T3 Code follows T3 Code's own client and thread rules. Revoking Mend
access does not recall a copy already delivered.

Agent-created HTML pages open from the thread. Workspace files and recorded media can be opened or
downloaded through raw file reads, including checkpoint files. Project favicons and some T3 image
resource kinds are still unavailable.

You can remove a project or delete an unused worktree from T3 Code's confirmation dialogs. Mend
checks the change's owner and keeps work that its removal rules refuse to discard. Removing a
project keeps it available for restoration in Mend.

| In t3code                          | What happens in Mend                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New project by name                | A private project in Mend, with the first available name, one README commit on `main`, your Mend Git author and no origin. The sidebar shows the allocated name, including a collision suffix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| No project                         | Your private scratch project, made on first use and reused across devices. Each new thread gets its own session and worktree from `main`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| New thread in a new worktree       | A session in a new worktree from the base you chose, fetched from origin first when "Start from origin" is on, named from the branch's last segment and six random characters (`health-check-k3x9qa`), so two launches never share one, labelled with the thread's title or its first message's first line. It launches on the model, reasoning effort and runtime mode you chose, on the standard service tier. When one of your project actions runs on worktree creation, it runs in a shell beside the agent and t3code's setup card shows its output; the first message goes once it starts, or once it exits when it waits for setup. Cancel on the card stops it, and a failed setup offers Retry. A `t3.json` in the worktree never runs by itself: the card says its script did not run until you import it |
| New thread in an existing worktree | A session that joins the worktree of the project's session at that path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Send a message, with images        | A turn, sent as you once no turn is open. When the agent has stopped (the 15-minute idle stop, or a stop), the gateway launches it again on the permission mode it recorded, so a session that asks still asks, and sends the message once it runs. Images (PNG, JPEG, GIF or WebP, at most 8 MiB each, and 100 and 80 MiB a message, as t3code allows) are placed in the session's workspace and named in the turn                                                                                                                                                                                                                                                                                                                                                                                                  |
| Queue, edit, reorder, resume       | The gateway's queue, kept across a restart of the gateway; a message is never sent twice. One that was being sent when the gateway stopped comes back failed, saying so. A message already on its way to Mend is not edited or moved                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Interrupt                          | Stop generation interrupts the current turn and holds the queue until you resume. Stop during workspace preparation or provider startup cancels the opening message and stops the agent without a preparation or provider error. Stopping the Mend session also cancels every open run. The thread stays visible after refresh or a gateway restart, even before its first provider turn. Send a follow-up to restart the agent and continue. If the cancelled startup is still tearing down, the follow-up waits for it before starting the agent. Unfinished required setup runs before that message. Genuine startup failures still show their diagnostics                                                                                                                                                        |
| Approvals and questions            | The agent's requests, answered in Mend. Mend has no "always": allowing always allows for this session. Dismissing a question answers it with cancel                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Runtime mode                       | Applies from your next message after the agent stops: Mend sets the mode per launch. The thread says so until then                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Model                              | Change to another model of the same provider on a started thread. The picker updates immediately and the next new turn uses it in the same conversation. A native steer stays on the running turn with its original model. Queued messages retain the choice they had when sent, including after edits, reorder and gateway restart.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Reasoning effort                   | Changes apply to the next new turn, including a queued turn with its own saved choice. Explicit effort changes keep the live process. Restoring Claude's user-settings effort default automatically replaces the idle process and resumes the same conversation. If background work would be lost, Claude refuses the new turn and keeps that work running.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Plan / Default                     | Select Plan for a proposed plan, then Refine or Implement here. Implement in a new thread starts another conversation in the same worktree. Each new turn retains the mode chosen when its message was admitted, through queue edits and restart.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Read state                         | Your own, kept by the gateway: opening a thread marks it seen, so one that finished while you were away shows as done, and Mark unread brings that back. Every device you pair sees the same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Rename, stop, delete               | Mend's own routes. A delete keeps the worktree and its change, as Mend always does, and t3code does not offer to delete the worktree                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Archive                            | Your own view, kept by the gateway: Mend has no archive. What was queued is held, not lost                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Settle                             | Your own, kept by the gateway as the archive is: Mend has none, and others sharing the session do not see it. A settle is refused while a turn runs, a message waits or a question is open: settle once they are done. With **Stop the session when you settle its thread** on in Mend's **Settings → Your automation** (on by default), a settle also stops the session, as Stop does                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Snooze                             | Your own as well. The thread wakes at the time you chose, or earlier when the agent asks for an approval or an answer, or a turn fails. A turn that completes leaves it snoozed, and settling a thread ends its snooze. A snooze ends in the future, and is refused while a question is open or a message waits to be sent, which it would hide                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Pins and order                     | Your own, kept by the gateway: pin a thread from its menu or with Mod+Shift+P, and drag the pinned threads and the Active list into your order. Settling a thread unpins it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Automatic settlement               | A thread with no activity for three days settles on its own, as on t3code's own server with its default settings. A background agent or task still running keeps it in Active, and so does a snooze ended by hand or by a pin, for three days from then. The settings page shows the defaults; the gateway does not let you change them. Turn it off for one thread with Auto-settle behavior in its menu. A pinned thread never settles on its own                                                                                                                                                                                                                                                                                                                                                                  |
| Diffs                              | Each turn's slice of the worktree's checkpoints, matched to the turn by session and time, and the whole thread's. The changes panel shows the thread's change, the worktree against its base, and a file opened there whole                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Files and `@`-mentions             | The session's worktree as it stands: the file tree, reading a file, searching contents, and a file chip's size. The Files tab is read-only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Find in a thread (Ctrl/⌘+F)        | From T3 Code v0.1.1: every message and plan of the thread, read as t3code renders it. Each match is highlighted, and next and previous move between them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Skills                             | `$`, and `/` unless t3code's setting hides them, lists the skills Mend gives the session: the project's, and your own where the project inherits them. A picked skill goes to Codex as `$name` and to Claude as `/name` at the start of the message, the rest of the message its arguments (Claude takes one skill a message)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Branch status                      | The session's branch and its change against its base. The branch picker lists the project's branches, any of them a new worktree's base, and the thread's own                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Project actions                    | Yours, kept by the gateway per project as t3code saves them: from its action editor, or imported from the worktree's `t3.json` (From t3.json). Only an action you saved runs as a new worktree's setup. Keyboard shortcuts for them stay unavailable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Terminal                           | Mend's own shell beside the agent, opened with a single-use ticket                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Model favorites                    | Your own, kept by the gateway: the star in the model picker sticks on every device you pair, and nobody else sees it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Some of t3code has no counterpart in Mend. The gateway does not grant the permissions behind it, so
t3code shows those controls inert with its own wording, or it refuses them with t3code's own error:

- **In a thread:** holding a message back to send later, runtime modes between asking and full
  access, switching the provider, the Fast service tier, and attachments other than images. Provider
  slash commands are absent: `/` lists t3code's own commands and the skills only. `/feedback` is
  refused.
- **Projects and git:** adding by path or URL, cloning, importing, renaming, Local mode, open in
  editor, editing files, pull request views, publishing a repository, committing without landing,
  pulling and switching branches. Push and create PR land the whole change through Mend, for the
  change's owner ([Land a change](/guides/land-a-change/)). Worktree creation is available through a
  new thread, but the separate create-worktree RPC is unavailable.
- **The environment:** providers other than Codex, Claude and Antigravity, provider sign-in and
  setup, settings and keybinding changes, usage and limits, scheduled tasks (the page lists none),
  the in-app browser, devices (the device panel says Mend runs none), diagnostics and resource
  telemetry, storage cleanup, MCP apps and general-purpose MCP sign-in, T3 Connect, and updating the
  server: the gateway updates with Mend. Pairing and revoking are done in Mend, with `mend pair` and
  your devices.

## Link another T3 Code environment

In T3 Code versions with linked environments, you can give an agent in another environment access to
your Mend sidebar. Pairing your app and linking an agent are separate choices.

1. Run `mend pair` for a fresh code. Use the gateway's HTTPS address, or HTTP on loopback.
2. In T3 Code's linked environments settings, enter that address and choose the access level. Paste
   the code yourself. Keep it out of chat. The code works once.
3. Choose read-only to list your projects and threads and read conversation history. The other
   levels also let the agent organize your threads, including settling and reopening them. A call
   from plan mode can only read. Settling follows your existing stop-on-settle setting.

The gateway supports these four T3 Code peer tools. It cannot launch agents, send messages, forward
calls or pair more devices through a link. Unlink in T3 Code or revoke the linked agent's device in
Mend. For a reverse proxy, preserve the original Host header and forward the gateway's root,
including `/oauth/mcp/` and `/mcp`.

## Fork a response

Choose Fork from a completed response with a retained native boundary. Mend creates a session you
own in a new worktree, with the selected checkpoint's files and the provider conversation through
that response. Later source messages stay out. The source's files, branch, conversation and any
later active turn stay as they were. The new branch starts at the source HEAD observed with that
checkpoint; checkpoint-only file changes are unstaged.

Fork becomes available when Mend retains the completed response's exact boundary. You do not need to
send another message or reload the thread.

Creating the fork sends no model prompt. The child says its native conversation will be prepared on
your first message. That message uses your own selected provider login, prepares the native fork,
then sends through the ordinary session queue. The selected response's model, effort and
Plan/Default choice carry into the child, including explicit defaults. Retrying the same command
finds the same child. Its retained history survives deleting the source.

Old sessions without a provable native cutoff remain readable but cannot be forked. Missing login,
unavailable history or an unsupported native format produces a refusal. Mend does not substitute a
fresh conversation or a summary. For Claude Code 2.1.318, retained history includes referenced
native Plan files, inline todos, the session's task files, and persisted text tool results. Mend
seals those bytes at the selected boundary and prepares them in the child's own conversation home.
Later source edits do not change them. Missing or ambiguous auxiliary files, shared task lists, and
native subagent histories remain refused. Other auxiliary layouts or provider versions need
verification first. Inherited history shows text and its source; it does not copy executions or
costs into the child. Rich inherited tool cards and a fork backlink in the source timeline are not
yet available.

## Merge a fork's context back

Choose Merge back in a fork to save its selected conversation context for the direct parent's next
message. A newer merge-back from the same fork replaces its pending context. Merge back starts no
agent turn, performs no Git merge and copies no files.

A running parent keeps working. Its next new turn receives the saved context once; a stopped parent
keeps it through Resume. The message uses its sender's own login, with the usual shared-control
rules. You must be able to read the fork and control its parent. The parent shows the delivered
context beside that turn, and the saved context survives deleting the fork.

## Undo to a checkpoint

Use Edit from here on a response with an exact retained checkpoint. Mend saves the current managed
files, staged index and native history before preparing an independent replacement conversation. The
session, worktree, branch and HEAD stay the same. By default, files return to the checkpoint as
unstaged changes. Turning off file restoration leaves files and staging unchanged. Ignored files
stay in place.

A proved session origin allows Undo before its first local message. In a fork, that origin keeps the
inherited conversation. Historical sessions whose origin was never sealed cannot offer it.
Timestamp-based diff cards are not conversation rollback targets.

Rollback needs your own active provider login. In a shared workspace, only its verified login holder
can prepare or use the replacement; owning a joined session does not establish that. Restoring files
also requires ownership of the change. Undo stops this session's own Services before preparing and
restarts them after publication or a refusal that leaves nothing held. Active or queued work, open
shells and other sessions' live writers still refuse the operation. Mend does not stop someone
else's work.

Shared workspaces prepare the new native identity using the verified holder's existing login home.
Per-person workspaces keep an isolated revision home. Mend stages the selected history separately,
so preparing the replacement leaves the fuller source transcript unchanged. Recovery retains only
the selected conversation's native files and referenced auxiliary state. Missing history, changed
retained seed bytes and unsupported auxiliary layouts refuse preparation.

Withdrawn messages disappear from the active conversation. Their original executions and costs
remain retained evidence. Retrying the same command returns its original receipt. If preparation
fails before saving anything, the worktree is released unchanged so you can keep working or try
again. A retained save or an uncertain file operation stays held and the receipt explains recovery.
Authenticated recovery can finish the replacement or restore the saved files through the session
rollback API. Mend does not substitute a blank conversation or a summary.

Drafts prepared before a rollback stay held for explicit resume or edit. Reconnecting alone cannot
send them into the new conversation. An uncertain earlier send is reconciled with its original
receipt before a new send can be admitted.

## Limits worth knowing

- **Gateway resources.** The packaged gateway has a 512 MiB heap, a 2 GiB data limit, 1,024 file
  descriptors, 256 processes, and nice 10. The data limit includes the virtual address space V8
  reserves for find and regex-highlight workers, so it is not a measure of resident memory. Find and
  highlighting share four worker slots. Each worker has a 64 MiB code range. Extra requests wait for
  a slot within their existing budgets.
- **Large diffs.** Mend renders the patches of at most 200 files, 8 MiB, within 20 seconds per turn.
  A larger turn's diff ends with `[truncated]`, the marker t3code's own server uses.
- **Files on a server that is not Linux.** Mend reads a worktree's files through the directory
  descriptors only Linux gives it, so it never follows a link out of the worktree. Elsewhere (macOS)
  it refuses to read files as the worktree stands; diffs and checkpoint reads still work. A packaged
  server runs Linux in its container, so this bites only a checkout on macOS.
- **Large files and searches.** A file read answers at most 1 MiB of the file, and a content search
  at most 500 matching lines.
- **Large trees.** Mend lists at most 20,000 files. In a larger tree a file past that cannot be
  found from the composer, and the search says it was cut.
- **Searching threads by their text.** The command palette finds a thread by its title, not by what
  was said in it: Mend has no search over sessions' messages yet. Find in a thread searches all of
  one thread.
- **Find in a thread needs T3 Code v0.1.1 or later.** The gateway counts matches as T3 Code v0.1.1
  renders a message, and older clients show a Codex follow-up suggestion
  (`:codex-followup[label]{prompt="…"}`) as literal text. The gateway therefore offers its find only
  to a client that says it is v0.1.1 or later (web app 0.1.0). Ctrl/⌘+F in an older client, or in
  one that does not say its version, opens the browser's own find.
- **Find in very long messages.** The gateway reads a message as T3 Code renders it when it is at
  most 32 KiB (32,768 characters). A longer message is counted over its text as written, so in one
  with Markdown a link's address or a code fence's syntax can count where the client highlights
  nothing. Prose counts the same either way.
- **Uncommitted changes.** Mend reports a branch's change against its base, committed or not, and
  has no read of what is uncommitted. t3code's branch toolbar shows the branch's changes, and
  "Uncommitted" in the diff panel shows no patch. While the change has files, the git menu takes the
  worktree to have uncommitted work, even when the agent committed all of it: it offers "Commit,
  push & PR" where t3code's own server would offer "Push".
- **Whitespace in "Changes".** Mend's patch for the whole change is shown as git wrote it, so hiding
  whitespace changes does not hide them there. A turn's diff hides them. The comparison base picked
  in the panel is not used either: "Changes" always compares against the base Mend recorded.
- **Shared worktrees.** Mend keeps checkpoints per worktree, not per turn. When other sessions work
  in the same worktree, a turn's diff can include what they changed while it ran, and the thread
  says so: "Other sessions work in this worktree too: a turn's changes can include theirs from while
  it ran."
- **Archive and the queue.** t3code's own server cancels a thread's queued messages on archive; the
  gateway holds them instead, so none is lost. Unarchive the thread and resume, or cancel them.
- **Threads already quiet settle after the upgrade.** The first time you read the gateway after
  upgrading to a version with automatic settlement, every thread of yours with no activity for three
  days moves to Settled, as it would on t3code's own server. Un-settle brings one back, and
  Auto-settle behavior > Disabled keeps it in Active.
- **Settle, snooze, pins, order and read state are per person.** They are kept by the gateway, not
  Mend, so Mend's web app, the CLI and other people's t3code clients do not show them. No thread
  carries a pull request in t3code, so a merged pull request settles nothing on its own. A message
  sent to a settled or snoozed thread brings it back, as on t3code's own server. A thread you never
  opened in t3code shows no unread mark until you do.
- **Service tier.** Mend's agents in a T3 Code thread take no tier, so every thread runs on the
  standard tier and t3code offers no Fast.
- **Choices and shared control.** Model, effort and interaction mode are saved with each new
  message. Changing the picker spends no login. A shared session still uses the sender's own login
  in a per-person workspace, or the owner's in a shared home. Another person's message cannot
  native-steer your running turn. Runtime permission modes still wait for the next launch.
- **Provider defaults.** Codex compiles a reset from its own model catalog. If Codex cannot report
  that model's defaults, choose a named model and effort before sending again. No prompt is sent on
  that refusal. Claude restores its default model live. Restoring its user-settings effort default
  may need the idle replacement described above, and never stops background work.

## Plan, refine and implement

Codex, Claude and Antigravity threads support Plan at launch and on a started thread. In the pinned
T3 Code client, enable **Settings > General > Legacy features > Plan mode (legacy)** first. Use the
toggle, `/plan`, `/default`, or Shift+Tab. Changing the preference sends no prompt and spends no
login. A message already queued keeps its original mode. Steering a running turn adds your words to
that turn; planning controls apply to the next new turn, including a steer that falls back to the
queue.

The proposed-plan card contains the provider's markdown. Codex streams draft text; a completed,
nonempty proposal becomes actionable. Claude's ExitPlanMode proposal is recorded and denied so
Claude waits for your next request. An interrupted or failed draft remains visible without offering
implementation as a completed proposal. Todo checklists and saving the plan to a workspace file are
still being built for Part2.

Claude can write and refine its own native plan file during an admitted Plan turn, in both
Supervised and Full access. When Mend's saved plans directory needs an extra permission check, Mend
verifies the exact file against Claude's native conversation metadata inside the executor. Missing
metadata or an unexpected filesystem link leaves the approval pending. Supervised project writes
still ask for permission. A Default turn has no plan-file allowance.

Under Supervised, a later Plan in the same conversation may ask once to read Claude's own plan file.

Refine sends your feedback as another Plan turn. Implement here selects Default and starts a new
turn linked to the proposal, including while the previous turn is finishing. Implement in a new
thread creates a new session in the same project and worktree. The client supplies the
implementation prompt, including its plan text, once. An admitted implementation marks the source
plan consumed; cancelling that request does not reactivate the old plan. You can refine it or send
another request.

Interaction preferences and implementation history are yours across your paired devices. Another
account has its own preferences and history. Mend's normal ownership, shared-control and own-login
rules still apply. Default restores the agent's ask/bypass permission stance; Plan does not change
that authorization choice. Stop and background work use the existing session controls.

## Where it is reached

The gateway follows the exposure Mend's web port has
([Exposure and the public gate](/operate/exposure/)). Every device pairs through Mend wherever it is
published, so who may use it does not change with where it listens.
[How people reach the server](/getting-started/install/#how-people-reach-the-server) shows where its
port, 3120, listens in each setup, beside Mend's web and SSH ports.

- **Just this machine** (`--exposure loopback`, or Mend on `127.0.0.1`): the gateway is published on
  `127.0.0.1:3120`. T3 Code on the same machine uses `http://127.0.0.1:3120`.
- **[Managed Tailscale](/getting-started/install/#managed-tailscale)**
  (`mend server setup --tailscale`) gives the gateway its own private HTTPS address, typically
  `https://mend-t3.<tailnet>.ts.net`. Run `mend pair` on a device with access to both addresses.
  Mend checks the assigned gateway address from that device.
- **Your private network or Tailscale** (`--exposure private`, Mend's web port on the tailnet or a
  LAN address): the gateway is published on that same address. T3 Code on any machine that reaches
  Mend reaches the gateway at the same name, on its own port: `http://<tailnet name>:3120`. No
  tunnel, and no port opened anywhere else.

  When Mend's web port stays on `127.0.0.1` and Tailscale Serve forwards an HTTPS name to it, the
  gateway is on `127.0.0.1` too. Forward it the same way, on its own port, and use that name:

  ```sh
  tailscale serve --bg --https=3120 http://127.0.0.1:3120
  ```

  T3 Code's Remote link then takes `https://<this machine>.<tailnet>.ts.net:3120`.

  HTTPS you run yourself in front of Mend (nginx, Caddy, a Cloudflare Tunnel, with
  `mend server setup --url https://mend.example.com`) reaches Mend's port alone. Serve the gateway
  from it too, on a name of its own such as `https://t3.mend.example.com` to
  `http://127.0.0.1:3120`, and use that as the Remote link. A port of its own
  (`https://mend.example.com:3120`) works too, but it has to be open in the firewall, and
  Cloudflare's proxy does not carry port 3120. A path under Mend's origin does not work: a T3 Code
  client always uses a server's root path.

  Once your proxy forwards the gateway, save its address on the server so `mend pair` can check it
  from each device.

  ```sh
  mend server setup --t3-gateway-url https://t3.mend.example.com
  ```

  This keeps the listener and firewall as they are. Setup remembers the address across upgrades. Use
  `--no-t3-gateway-url` to clear it. If Mend manages your edge, use the edge option below.

- **The public internet, with the edge** (`--exposure public`): the gateway's own port stays on
  `127.0.0.1`; setup never publishes it on a public address. The edge serves it over HTTPS on a host
  of its own, never under a path of Mend's: a T3 Code client always uses a server's root path. Name
  that host and point its DNS where the edge's own name points:

  ```sh
  mend server setup --t3-gateway-origin t3.mend.example.com
  ```

  Caddy gets its certificate once the name resolves to the server and ports 80 and 443 answer; setup
  says where it resolved. T3 Code's Remote link then takes `https://t3.mend.example.com`, which also
  works from T3 Code's hosted web app. `--no-t3-gateway-origin` stops the edge serving it. The
  edge's lines about requests to that origin hold no URL and no `Location` header, because an
  image's URL path is its token and file name ([what the edge logs](/operate/exposure/)).

  On a public install that is also on a tailnet, Tailscale Serve reaches the gateway from the
  tailnet, with or without an origin: `tailscale serve --bg --https=3120 http://127.0.0.1:3120`, and
  the Remote link takes `https://<this machine>.<tailnet>.ts.net:3120`. Without an origin or Serve,
  the gateway on a public install is reached from the server's own machine only.

From a checkout, the gateway listens on `127.0.0.1` unless `MEND_T3_GATEWAY_HOST` says otherwise.

While the gateway is enabled, `mend operator exposure` lists `t3code-gateway`. Published on
`127.0.0.1` it is observed and closed. Published on a private address, it stays open until you have
checked from each network that should not reach the port and named it in `MEND_EXPOSURE_DECLARED`
(setup's `--declare t3code-gateway`). Served by the edge, it stays open until you have checked its
origin's certificate from another network, and named it the same way.

## Its state

The gateway keeps one SQLite file of its own, in its own volume on a packaged server
(`mend-t3-gateway`, `/opt/mend-t3-gateway/state/state.sqlite` in the container): its environment id,
each paired client, the thread ids t3code gave, the queue, images attached to messages (one never
sent is let go of after seven days) and what each sent message carried, deleted sessions Mend still
keeps, each person's archived, settled, snoozed and pinned threads, their order, and when they last
saw each, their model favorites, model, effort and interaction preferences, each queued message's
selection, canonical proposal references and admitted-message receipts, and the permission mode
chosen for an agent's next start. Mend's database is never touched; losing the file loses pairings
and t3code-side ids, never Mend's records.

The file holds each paired person's Mend device token, which acts as that person until the device is
revoked: the gateway needs it to read Mend and send queued messages when no client is connected. It
is written with mode `0600`. Keep it out of backups others can read, and revoke a `t3code · …`
device in Mend to end its token.

On a packaged server the gateway runs confined, apart from the rest of the Mend container: in a root
of its own holding only node, its own files and that volume, as a user of its own (uid 10120) with
no capabilities, with only the settings it needs and none of Mend's database or platform secrets,
and within limits on memory, processes and files. Mend's store, configuration, SSH keys and the
Docker socket are not visible to it. It reaches Mend over HTTP, as the people who paired.
