---
title: Product model
description:
  The machines, organizations, projects, worktrees, sessions, workspaces, processes, and changes
  that make up Mend.
sidebar:
  order: 2
---

Mend organizes work around a project on a machine you control. Issues and pull requests are optional
references, not the identity of the work.

```text
Machine
└── Organization
    ├── Members, folders, references, audit log
    └── Project
        ├── Project setup
        └── Worktrees
            ├── Sessions
            │   ├── Agent, shell, and Service processes
            │   └── Durable records
            ├── Checkpoints
            └── Change
                └── Landings
```

## Current model

### Machine

A machine runs Mend and Sealant. It may be your laptop, a home server, or a remote server. It owns
the project store and launches session workspaces. Its operator states how it is reached, its
exposure: `loopback`, `private` (a network they control admission to, the default) or `public`. See
[Exposure and budgets](/operate/exposure/).

### Organization

An organization is the tenant. It owns its members, projects, folders, reference repositories and
audit log. An account belongs to one or more organizations, with a role in each, and each sign-in
acts in one of them at a time. Owners invite people and manage the organization; members work in the
projects they can see. The operator is an instance role that administers the machine and has no
default read access to organization content. A machine runs one organization unless its operator
turns on multi tenancy, which refuses to start until its gate passes. See
[Organizations](/organizations/overview/).

### Project

A project is one or more Git repositories adopted into Mend's central store. Each repository has its
own origin, default branch, Git access and install command; the project's settings, people and
sessions are shared by all of them. Every worktree has a checkout of each repository, and a session
works in all of them. See
[Add more repositories](/getting-started/adopt-project/#add-more-repositories). Mend treats a
previous checkout as a Git peer, not as an execution target. A project belongs to an organization
and is `private` (its creator only, the default) or `shared` (its whole organization). Its name is
unique within its organization.

A project can also start without a source repository. Created by name, it is private, holds one
README commit on `main` by its creator, and has no origin. Each person also has one such scratch
project, made on first use. Today [t3code](/integrations/t3code/) is the client that creates them.

A project also owns the setup used by future workspaces: image, dependency install, ready
workspaces, variables, secrets, skills, linked projects, and which folders and references its
sessions receive. Its Services come from `.mend/mend.toml` in the repository. Its image is its own,
a copy of its organization's starting image taken when it was created. Dotfiles, Git access and the
automation switches are each person's own and follow them into every project.

### Worktree

A worktree is a durable named place in the project store: its own checkout on its own branch,
created from a chosen base. In a project of several repositories it is one checkout of each, side by
side. It owns the change, the checkpoint chain, and their review, and it outlives every conversation
inside it. Removing a worktree is its own explicit act. It is refused while any session is live, and
deleting a session never removes the worktree.

A worktree can also come from a checkout on someone's machine, through `mend handoff`. Its branch
starts at that checkout's `HEAD` with its uncommitted files, its base is the merge base with the
default branch, and it records the machine, which sessions in it show as
`handed off from <machine>`. A handoff always makes a new worktree and never joins one. See
[Hand off local work](/guides/hand-off-local-work/).

Starting a session with a worktree name that already exists joins that worktree as a new
conversation; requesting a different base for an existing worktree is refused rather than silently
re-basing it.

### Session

A session is one supervised coding-agent conversation inside a worktree. A worktree holds many
sessions over its life, and several can be live at once. A session remains the same Mend session
when an agent settles and later resumes.

A session has an owner, the account that started it; the agent runs with the owner's provider logins
and Git access. Only the owner steers it unless they turn on shared control, which lets everyone who
can see the session send turns and answer approvals. In a per-person workspace each turn runs on its
sender's own login; in a workspace that shares one home, on the owner's. Only the owner types in a
session's terminal or opens a shell; others read the terminal. A session records where it was
started from: Mend itself (the CLI, web, VS Code or phone) or Slack.

A session can contain several agent processes over its life. Supporting shells and Services belong
to the same session because they can read or change its worktree.

A session's agent runs in one of two modes. A terminal session runs the unmodified harness in a
recorded terminal; it is what `mend claude`, `mend codex` and the other CLI commands start, and any
agent command works this way. A conversation session drives Claude Code, Codex or Antigravity
through its structured protocol, so turns, approvals and questions arrive as separate items; Slack,
the phone and the web composer start these, and the HTTP API does when asked. For Claude Code, Codex
and Antigravity, a mode switch moves a session's agent from one mode to the other and keeps the same
provider conversation.

A session's status follows its live processes, not any single one:

- `waiting` when a live agent has a request for you: an approval or a question;
- `running` when a live agent is working;
- `idle` when every live agent has finished its turn, or only shells and Services are live;
- `completed`, `failed` or `stopped` once nothing is live, from how the last agent ended.

`starting` and `stopping` cover a launch or a stop in progress.

Mend's record begins when Mend launches a process or observes one in the session's workspace. Work
done before that, such as the commits a [handoff](/guides/hand-off-local-work/) brings, appears in
the change with no record behind it.

### Process

A process is one running or settled interaction with a session workspace. Current process kinds are:

- `agent-pty` for an interactive agent terminal;
- `agent-external` for a coding agent Mend observed but did not launch, such as one run by hand in a
  shell, an SSH session, or an editor terminal;
- `agent-protocol` for a conversation session's agent, Claude Code or Codex driven through its
  structured protocol;
- `shell` for a supporting terminal;
- `service` for a declared development process.

Process state and session state are separate. A settled agent can leave a workspace retained by a
shell or Service.

### Workspace

A workspace is the Sealant environment where session processes run. Mend creates it for the
session's worktree and resolves the image, environment, secrets, references, folders, accounts, and
dotfiles at creation. On a server the live sessions of one worktree share its workspace: a session
started there while another runs joins it. It works on its own disk and captures its work to the
machine's capture store, where the worktree's history lives; nothing is bind-mounted from the host.

By default a workspace runs per person: each person who runs anything there gets their own Linux
user and home and runs on their own logins. Where the image or runtime cannot do that, or the
operator sets `MEND_HARNESS_LAYOUT=shared`, the workspace shares one home, and every process runs as
root in the home of the person who started it. See
[Per-person workspaces](/operate/per-person-workspaces/).

The workspace is an execution environment. The session is the longer-lived product object.

### Change

A change is a repository comparison. The main comparison is the worktree against its base: one
change per worktree, and every conversation inside the worktree contributes to it. It does not
require a commit, issue, or pull request.

A change's owner is the owner of the worktree's first session. Only that owner lands it.

### Checkpoint

A checkpoint is a hidden Git ref paired with observed positions in the process records. The chain
belongs to the worktree: one ordered sequence across every conversation in it, and any two
checkpoints define a reviewable slice, even when different sessions took them. Git supplies the
comparison, and the record positions bound what Mend had observed. In a project of several
repositories, one checkpoint is of all of them at the same moment, so a slice between two covers
every repository.

Mend takes a checkpoint when a session starts, at each turn boundary, when a review opens, when a
proof artifact is captured, and when you choose `Mark checkpoint`. The first one, the worktree's
base state, anchors the chain.

The change's owner can go back to a checkpoint, from a checkpoint's line in the conversation or from
the Change tab's range picker. Mend first saves the files as they are as a new checkpoint, then puts
the worktree's files back to how they were at the one you picked, and takes one more checkpoint
after. Going back to the saved checkpoint undoes it. Tracked files and untracked files that aren't
ignored go back; ignored files, the branch and its commits stay as they are. Every session in the
worktree shows the line `Went back to checkpoint N`, and each agent reads a note about it ahead of
your next message. Mend refuses while an agent in the worktree is working.

### Landing

A landing is one push of a change to origin, plus its pull request when origin is on GitHub,
recorded against the landed checkpoint: the checkpoint whose tree Mend committed. Later landings add
commits to the same branch and update the same pull request. Mend never moves the session's branch,
never merges, and never force-pushes. A pull request opened outside Mend for the worktree's branch
is adopted as the change's own.

### Service

A Service is a stable, explicitly declared development process or forwarded port associated with a
session. It retains its process-attempt history and endpoint while individual attempts restart.

## Review and landing

Reviewing a change happens beside the session that made it. The review shows the worktree against
its base, or any slice between two checkpoints. You write comments on lines and send them back to
the same session as its next turn. Mend reads the change and writes a description, a tour through
the diff, findings and suggested fixes. Findings are draft comments that cite the record events they
rest on, never a verdict, and a tour stop with no record event behind it says `inferred reading`.
These passes run on the connected account of the person who asked; Mend ships no model of its own
and no model keys. See [Review a change](/guides/review-a-change/).

Landing is the optional publication step after review. The owner lands from the web or with
`mend land`, or turns on automatic landing, which lands after a completed turn whose request asked
for a change and never after a question. Each landing reports what was pushed and what GitHub last
said, for example `pull request #412 · open · observed`. See
[Land a change](/guides/land-a-change/).

## Planned context model

The schemas contain an early context-snapshot shape, but current session provisioning does not
create or attach operational context packs or snapshots.

The product direction defines:

- a **context item**: a file, document, note, URL, or previous session summary;
- a **context pack**: an editable named selection for recurring work;
- a **context snapshot**: the immutable selection supplied to one session;
- a **session summary**: an editable end-of-session summary promoted into durable context.

Read [Context](/concepts/context/) for what sessions can receive today.

## Publication

Publication is optional output from a useful local session. Landing pushes a change and opens or
updates its pull request, but it does not define projects, sessions, or changes, and a change is
reviewable before and without it.
