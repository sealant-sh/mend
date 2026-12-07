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

**bb.** Add a custom agent to bb's ACP provider, in Settings → Plugins → ACP providers, or with the
`bb` command (Settings → General → Command line installs it):

```sh
bb plugin config provider-acp set customAgents '[{"id":"mend","displayName":"Mend","command":"mend","args":["acp","--with","codex","--client","bb"]}]'
```

Mend is then one of the agents in a thread's model picker. bb starts each thread in its own **Full
Access** permission mode, which answers every approval without asking you. To answer Mend's
approvals yourself, turn **Ask before acting** on in the picker and pick **Accept Edits** in the
thread's permission menu.

**Paseo.** In `~/.paseo/config.json`, then run `paseo reload`:

```json
{
  "agents": {
    "providers": {
      "mend": {
        "extends": "acp",
        "label": "Mend",
        "command": ["mend", "acp", "--with", "codex", "--client", "paseo"],
        "options": { "supportsMcpServers": false }
      }
    }
  }
}
```

Paseo shows Mend's Model, Thinking and Mode, but not **Ask before acting** yet, so a session you
drive from Paseo runs without asking.

**Zed.** In Zed's `settings.json`:

```json
{
  "agent_servers": {
    "Mend": { "command": "mend", "args": ["acp", "--with", "codex"] }
  }
}
```

`--with` picks the agent a new session runs (`claude` by default). `--client` names the tool; it is
kept with each session so the tool's plugins can find it.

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
- **Stop** interrupts the turn, and the tool hears so within three seconds.
- **Closing the tool** ends `mend acp` and never stops the session. The phone, the web app and the
  CLI reach it as before.
- **Reopening a thread** continues the same session. A tool that lists sessions (Paseo, Zed) can
  also open a folder's conversation sessions, ones started from the phone included, with their
  history.

If this machine has no Mend login, the tool is told to sign in: a tool that can open a terminal for
it (bb) offers to run the sign-in there, any other is told to run `mend login`. If the folder is not
a checkout of an adopted project, the first prompt says which command fixes it.

## What the tool does not show yet

The tool's file list and Diff tab read the folder on your machine, and the session changes files in
its workspace. Until the session's files are copied back into the folder, review the change in Mend:
the "Starting the Mend session" step links to it. `--no-mirror` keeps the folder as it is once that
copy arrives.

A turn someone starts from the phone streams into the thread as it happens. bb shows such a turn
once the thread has had a prompt of its own; Paseo shows it as it comes.

## Which session is this thread?

```sh
mend acp sessions --thread "$BB_THREAD_ID" --json
```

lists the ACP sessions this machine opened, with the Mend session each drives.
