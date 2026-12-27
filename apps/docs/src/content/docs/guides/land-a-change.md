---
title: Land a change
description:
  Push a session's change to origin and open or update its pull request, by hand or after each
  completed turn, and pull a change into your own clone.
sidebar:
  order: 2
---

Landing publishes a change. Mend commits what the worktree holds, pushes it to a branch on the
project's origin, and opens or updates a GitHub pull request into the session's base branch. Landing
again after more work adds commits to the same branch and updates the same pull request. Merging
stays on GitHub. Mend never merges, never force-pushes, and never says a change is ready to merge.

Landing is optional. You can [review a change](/guides/review-a-change/), send comments back, and
[pull it into your own clone](#pull-a-change-into-your-own-clone) without ever landing it.

## What a landing does

A landing runs four steps in order and stops at the first one that fails.

1. Mend takes a checkpoint of the worktree, so what lands is a recorded object and not a tree the
   agent may still be writing. This is the landed checkpoint.
2. Mend commits what the agent left uncommitted. The agent's own commits are pushed as they are, and
   Mend squashes and rewrites nothing. Mend's commit, `M` below, has the checkpoint's tree:

   ```text
   agent committed everything     main ── A1 ── A2          Mend adds nothing
   agent committed some of it     main ── A1 ── A2 ── M     M holds only the leftovers
   agent committed nothing        main ── M                 M holds the whole change
   ```

   The author of `M` is the change's owner. Its message comes from the tour's summary when a tour
   exists, or from the session's label, and ends with a `Mend-Session:` trailer that links to the
   session. On later landings `M` is parented on the last landed commit, and on the agent's head too
   when the agent committed since, so every push is a fast-forward.

3. Mend pushes to origin with the project's [git access](/guides/git-access/) and the change owner's
   key. The push only fast-forwards. If origin's branch has commits Mend has not seen, or origin
   refuses the push for any other reason, nothing is pushed and Mend reports the remote's own words.
4. When origin is on github.com, Mend opens a pull request into the session's base branch, or
   updates the one it opened or adopted before. For any other origin the push happens and the pull
   request step says why it did not run, for example
   `pull request unavailable · origin is on gitlab.com, not GitHub`.

For an HTTPS github.com origin, landing uses the equivalent SSH URL for that push when the change's
owner has a Mend key. For example, `https://github.com/acme/api.git` pushes to
`git@github.com:acme/api.git` with that owner's key, including when the project uses bridge mode.
The project's saved origin, Git config and displayed URL stay the same. SSH origins and HTTPS
origins on other hosts keep their configured git access.

Add your Mend public key to your GitHub account's SSH keys; `mend keys` shows it. If GitHub rejects
the key or the account lacks write access, Mend reports GitHub's words and offers two ways on: add
the Mend key to GitHub, or adopt the SSH URL with the git access you want to use. The account must
have write access in either case. Connecting GitHub for the pull request step does not register the
SSH key.

Mend never moves the session's branch. `mend/<name>` in the store, and the worktree's files, index,
and HEAD, stay where the agent left them. Mend's commit is kept under `refs/mend/landed/<worktree>`,
never under `refs/heads`.

A landing asked while the session is stopping waits for the Stop to finish, up to 45 seconds, then
lands what the Stop saved. A Stop that takes longer lands nothing, and the landing says
`the session is stopping · nothing landed · land after it settles`.

When nothing is new since the last landing to the same branch, Mend pushes nothing, records nothing,
and says `landing not started · nothing new since the last landing`. A landing whose pull request
step failed, or one given a new title or description, still goes ahead.

### The branch on origin

Unless you name a branch, the landing pushes to the first of these that applies:

1. the branch the change's last landing pushed, leaving out landings made with `--no-pr` or
   `--branch`;
2. the branch the agent last pushed itself;
3. the head branch of the change's pull request, whether Mend opened it or someone
   [opened it outside Mend](#pull-requests-opened-outside-mend);
4. the worktree's own branch, `mend/<worktree>`.

A landing made with `--no-pr` or `--branch` is a one-off: it pushes where you asked, and the next
landing without `--branch` goes back to the branch above, usually the one carrying the pull request.
To keep pushing to another branch, name it with `--branch` each time.

The branch is never the project's default branch or the pull request's base. Naming one of those is
refused with `landing not started · <branch> is the project's default branch · name another branch`.

### The pull request

The pull request step needs the change owner's GitHub account, connected with `mend connect github`
(see [provider accounts](/guides/provider-accounts/#connect-github)). The token stays on the
platform and in workspaces, so Mend runs `gh` in a workspace:

- in the session's own workspace when it is live and belongs to the change's owner;
- otherwise in a short-lived workspace with the owner's GitHub account and nothing else: no
  worktree, no dotfiles, no secrets. Mend stops it when `gh` returns.

The short-lived workspace adds workspace start time to the landing. It mounts an empty directory
from the Mend host, so a workspace runtime that accepts no host mounts refuses it. The push has
already happened by then, and the landing records the platform's refusal as the pull request step's
failure.

The title defaults to the session's label. A title edited on GitHub is kept on later updates. The
description is Mend's section between `<!-- mend:landing:start -->` and `<!-- mend:landing:end -->`:
the tour's summary and approach, the changed files with their line counts, and links to the session,
the review, and the landed checkpoint. An update replaces only that section, so text people wrote
above or below it on GitHub survives. When no tour exists yet, the pull request opens with the file
list and the links, Mend queues the tour, and the description gains it when the tour completes.

## Who lands

Only the change's owner lands it. The change's owner is the owner of the worktree's first session,
the one that started the change. A teammate who starts a session in that worktree later, steers it
under shared control, or is an organization owner cannot land it. The push uses the owner's key,
Mend's commit is authored as the owner, and `gh` speaks on GitHub as the owner, so no one else can
publish as them.

Anyone who can see the project can see the landing record and the observed facts.

## Land from the web

The change's toolbar, in the workspace's **Change** view, has a line about the pull request and a
**Land…** button (**Land again…** once something has landed). The workspace's **…** menu has
**Land…** too, and `/changes/<id>#land` opens the dialog directly.

The **Land change** dialog says where the change goes and lists what Mend observed about earlier
landings, or `Nothing has landed yet.`

For the change's owner, the dialog has **Pull request title**, a **Description** (written above
Mend's section) with **Write** and **Preview**, and one button:

- `Push and open pull request` for the first landing on GitHub;
- `Push and update pull request` once there is an open pull request to update;
- `Push to origin` when origin is not on GitHub, or when the change's pull request is from a fork.

Everyone else reads what landed, and `Only the change's owner lands it.`

The dialog also has:

- **Check origin**, which fetches the branch the next landing pushes with your git access and
  compares it with what Mend last pushed there;
- **Check GitHub**, for the owner, which looks for a pull request opened outside Mend;
- **Refresh pull request**, for the owner, which asks GitHub for the pull request's state now;
- the pull request's number, which opens it on GitHub.

Mend does not poll GitHub. A pull request's state is as fresh as the last landing, refresh, or
check.

## Land several repositories

In a project of [several repositories](/getting-started/adopt-project/#add-more-repositories), a
worktree has a change in each. **Land…** opens one dialog for all of them, with a row for each
repository: its branch and the branch it merges into, what it changed, and what landing does
(`New pull request`, `Updates #41`, or `Nothing to land`). Untick a repository to leave it out. One
**Pull request title** is used for them all, and **Own title** gives a repository a different one.

Each repository lands on its own, with its own origin, git access and pull request. Mend never lands
them as one: when a push is refused, the others still land. The dialog then stays open and says
which landed, for example `api and web landed. sdk wasn't pushed: the remote branch moved.`, and
**Land sdk again** tries only that one. The session's conversation keeps the same line. Opening
**Land…** later offers what didn't land, with what stopped it.

Each pull request's description ends with a line naming the others:

```text
Also in this worktree: acme/web#41, acme/sdk#12
```

When a sibling pull request opens later, Mend adds it to that line in the ones already open, and
changes nothing else in them.

When the worktree is for a Linear issue, each description names it. The first pull request Mend
opens says `Fixes CHK-212` and the others `Part of CHK-212`, because Linear closes an issue when the
pull request that fixes it merges. You can change this for each repository in the dialog, or leave
the issue out, and later landings keep what you chose. Mend finds the issue from the change on the
Feature Map, a `linear.app` link in what you asked for, or a key of the Linear team the project is
mapped to, in the session's title, its request or the branch name.

`mend land`, the agent's own `mend land`, Slack and [automatic landing](#automatic-landing) land
every repository with a change by the same rules. `mend land` prints a line for each, and exits 1
when any didn't land.

The session's icon takes one colour from all of its pull requests: conflict when one of them has a
merge conflict, else open when one is open, else merged once all are merged. Resting the pointer on
the session's tab lists them. Merging stays one pull request at a time, on GitHub.

The phone app, VS Code and T3 Code land and show the first repository's change only.

## Where the pull request shows

Wherever you are, the change's pull request is a way to GitHub:

- in the session's conversation, on the phone, a card where Mend first recorded it: its number and
  title, its state, its branch, whether it was opened outside Mend, when it was observed, and
  `changed since landing · 3 files` when the worktree moved on. `Open on GitHub` opens it, and the
  owner's `Refresh` asks GitHub for its state now. A terminal session shows the newest one at the
  end of its transcript;
- on the phone's review, as a line above the change;
- on every list row whose change has one, in the web app's sidebar and project pages and the phone's
  Now, Projects and project screens, as `#412 · open` and its title, which opens it on GitHub.

Lists never ask GitHub, so `merged` shows there only after a landing, a refresh, or a check saw it.

## Land from the CLI

```sh
mend land <session> [--branch <name>] [--no-pr] [--title <text>] [--project <p>]
mend land <session> --check [--project <p>]
```

`<session>` is a prefix of the session id or the worktree's name. Settled sessions count.

```sh
# push mend/fix-login and open its pull request
mend land fix-login

# push only, to another branch
mend land 3f2a --no-pr --branch wip/login

# set the pull request's title
mend land fix-login --title "Retry the login request once on a 502"
```

The command first says which branch it pushes to, in the Land dialog's words. When Mend pushed that
branch before and origin no longer has it, it prints
`origin no longer has <branch> · this landing creates it again` before the push. Then it prints the
landing, what it wrote, and every fact Mend observed:

```text
  landing mend/fix-login to origin · web · session 3f2a1c0b · checkpoint · commit · push · pull request
✓ pushed · mend/fix-login · 3f2a1c0 · pull request #412 · opened
  checkpoint 91bd2e4
  commit 3f2a1c0 · Mend's, for the work left uncommitted
  pull request https://github.com/acme/web/pull/412
  observed
    pushed · mend/fix-login · 3f2a1c0 · observed
    pull request #412 · open · observed 0 s ago
```

It exits 1 when the push was refused or a step failed.

## Ask the agent to land

Inside a session's workspace, the agent has its own `mend land`. When you ask it to land, push, or
open a pull request, it runs `mend land`, and Mend lands the change exactly as the Land dialog does:
as the change's owner, fast-forward only, without moving the session's branch. The agent never
pushes itself. It reports what Mend printed:

```text
pushed · mend/fix-login · 3f2a1c0 · pull request #412 · open · observed
https://github.com/acme/web/pull/412
```

or why nothing landed, for example
`not landed · only the change's owner lands it · someone else sent this turn`. The helper speaks
only for its own session, and it lands only when the session is the change owner's and the turn
under way is one they sent. In a terminal session it lands only while shared control is off.

## What Mend reports

Landing facts are observations, with where Mend saw them. The web, the CLI, and Slack use the same
lines:

```text
pushed · mend/fix-login · 3f2a1c0 · observed
pull request #412 · open · observed 2 min ago
pull request #412 · merged · observed 1 h ago
origin has moved · mend/fix-login has 2 commits Mend has not seen
changed since landing · 3 files
push refused · mend/fix-login · <the remote's words>
landing failed · <what stopped it>
pull request step failed · <gh's words>
pushed by the agent · refs/heads/wip · 91bd2e4
changes not landed · the request read as a question
not landed · the change was not captured
not landed · the change is empty
not landed · nothing new since the last landing
intent not read
```

A pull request's state is `open`, `closed`, or `merged`, as `gh` last reported it. Pushes the agent
made itself, through the workspace's git transport, are shown beside Mend's landings and are not
landings. Failures do not retry. The next completed turn or a manual landing tries again.

## Automatic landing

With automatic landing on, Mend lands the change after each completed turn whose request asked for a
change. The first landing opens the pull request and later ones update it.

### When it is on

- A session started from the web or the CLI follows its owner's own **Automatic landing**, in
  **Settings → Your automation**, which is off until they turn it on.
- A session can choose for itself when it starts. The web composer's menu has **Land when a turn
  completes**, which starts from your **Automatic landing**; the session keeps what you picked, so
  changing the setting later never changes a session already started. The CLI has `--land` and
  `--no-land`:

  ```sh
  mend claude "fix the flaky login test" --land
  ```

- A session started from Slack lands automatically when the Slack app's `Land automatically` setting
  is on, which it is by default. `autopr=true` or `autopr=false` in the request decides for that
  request. See [Slack](/integrations/slack/).
- A project set to `off` wins over everything: the composer, `--land`, the Slack setting, and
  `autopr=true`. The web app no longer sets a project's own landing switch, but one saved earlier
  still holds; the composer then shows **Land when a turn completes** off.

Mend lands only after turns it runs itself. A terminal session, where `mend codex` or `mend claude`
attaches the agent to your terminal, has no turns Mend sees end, so it never lands by itself. It
does once the session is picked up as a conversation, on the phone for example. Until then, land it
with `mend land` or the Land dialog.

### When a completed turn lands

Mend checks these in order, and all must hold:

1. The turn completed. A turn that failed, was interrupted, or was cancelled never lands.
2. The agent is not waiting on a question or an approval, and no later turn follows.
3. The change's owner sent the turn, in a session they own. A follow-up someone else sent under
   shared control does not land, and neither does a turn in a session a teammate started in the
   owner's worktree. Review comments sent back to a session count as sent by whoever sent them.
4. The request asked for a change, or asked to land the change as it stands.
5. The change is captured, not empty, and not what the last landing already pushed.

Every turn that does not land records why, and the Land dialog and the Slack thread say it. A
question that left nothing to land says nothing.

Before it reads the change, Mend asks the session's executor to register what its disk holds, up to
three times 15 seconds apart. If the executor's captures never catch up, Mend neither lands nor
calls the change empty. It says `not landed · the change was not captured`, and Slack offers the
button.

### Questions do not open pull requests

Mend guards the last check twice. First, the opening turn of every Slack request and of any session
with automatic landing on carries these instructions after the request:

```text
--- How this work is published ---
Mend publishes this session's change, not you: after a turn that asked for a change, Mend pushes the branch and opens or updates the pull request.
- If the request is a question, answer it and change no files.
- Change code only when the request asks for a change.
- If the user asks you to land, push, publish or open a pull request, run `mend land` and report the lines it prints as they are. It lands as the change's owner, or says why it did not.
- Never push and never open a pull request yourself. Committing is fine.
--- End of how this work is published ---
```

Second, Mend uses inference to read each request as a change, a question, or a request to land. For
a Slack request this is the same call that picks the thread's project. Follow-ups, and web and CLI
sessions with automatic landing on, make one small call per turn. `autopr=true` reads as a change
and `autopr=false` as a question, without a call. A later request that asks for a change lands, even
if the first one was a question.

A request to land (`land it`, `open a PR`, `push it`) lands the change for its owner even when that
turn changed nothing, and in a Slack thread even with automatic landing off. Asking whether it was
landed (`did you open a PR?`) is a question.

When a question still left files changed, Mend does not land it and says
`changes not landed · the request read as a question`. The Land dialog then notes that a completed
turn left changes Mend did not land, and in Slack the reply carries a `Push and open pull request`
button that acts only for the change's owner.

When the request could not be read, because inference is off or over its budget, Mend treats it as a
change and reports `intent not read` beside the landing.

## Pull requests opened outside Mend

The agent may push a branch and open a pull request itself, despite the instructions, or a person
may open one by hand. Mend adopts that pull request instead of opening a second one. It asks GitHub,
as the change's owner, about the worktree's branch, every branch the agent pushed to origin, and any
pull request that holds the agent's head commit, including one from a fork.

Mend looks:

- when a turn that ran `gh pr create` ends, at the pull request the turn named, if GitHub says it
  was opened during that turn;
- 45 seconds after the agent pushes a branch through the workspace's git transport;
- when an agent ends while its workspace is still up;
- when the owner presses `Check GitHub` or runs `mend land <session> --check`.

The first three use only a live workspace of the owner's. An adopted pull request reads
`pull request #368 · open · observed 2 min ago · opened outside Mend`, and the next landing pushes
to its branch and updates it.

A pull request from a fork is shown and never updated, because Mend pushes to origin only:

```text
pull request #367 · open · observed 2 min ago · opened outside Mend · from anna's fork
```

While it is open, the Land button reads `Push to origin` and the landing skips its pull request
step, saying `pull request #367 is from anna's fork · Mend pushes to origin only`.

## Removing a landed worktree

Removing a worktree refuses when its change is not on origin, and names what is unlanded:

```text
This worktree holds a change that was never landed · 2 files · +32 −5 · src/login.ts +30 −5, test/login.test.ts +2 −0. Land it or discard it before removal. Pass force=true to remove it anyway.
```

A worktree that changed after its last landing is refused the same way, naming the files changed
since.

A worktree whose sessions added repositories with `mend repo add` is refused too, naming each one.
Their files and history are saved only inside this worktree, and Mend cannot see whether they hold
commits or edits that are not on origin. Pushing does not lift that refusal: push what you need from
a session in the worktree, then remove it with force.

In a project with no origin, nothing can be landed, so any work past the base is refused as work
that is not on any remote.

Removal lists everything that stands in the way at once: a session that is live or starting, a
process or Service still running, a Service setup that has not ended, a workspace still saving, a
change not on origin and nested repositories. A session counts wherever it works in the worktree: in
it, holding it as a repository, or mounting it as a linked project. Mend never stops a session for
you; stop it, then remove the worktree again.

The refusal is the first step, never the last. In the web app, the worktree menu's **Remove
worktree** shows these words with the files and line counts not on origin, and offers **Remove
anyway**, which is the same removal with `force=true`. Force lifts only work that is not on origin.
It never lifts a live session or a save under way, and the web app does not offer it then. **Clear
finished** never forces: it says how many worktrees it kept for this reason, and each one's menu
shows what it holds. From a terminal, `mend worktrees rm <name>` prints the refusal as the server
said it, and `mend worktrees rm <name> --force` removes the worktree anyway when force lifts the
refusal.

Only the change's owner removes a worktree: the person whose session started it. Anyone else, an
organization owner included, is refused with the owner's name, with or without force. A teammate's
session in the worktree does not make it theirs, and deleting the first session does not change
whose it is.

A worktree is removable without force when it holds nothing past its base, or when its latest
landing's checkpoint is what it holds and either the pull request was last reported merged or
origin's branch still has the landed commit. A merged pull request counts even after its branch was
deleted, because a squash merge leaves no ancestry to fetch. Mend fetches origin's branch with your
git access to check.

## Removing a project

Removing a project deletes every worktree in it, so it is refused while any of them, whoever started
it, has a session live, a workspace saving, or a change not on origin. The refusal names each
worktree and whose work it is, and the project, its worktrees and its sessions stay as they were.
There is no force for a project: each owner lands or removes their own worktree first. Only an
organization owner, or the creator of a private project, removes a project.

## Pull a change into your own clone

`mend pull` fetches a session's change into a local clone of the same repository, as a branch named
after the session's branch:

```sh
cd ~/src/web
mend pull fix-login
git switch mend/fix-login
```

```text
✓ fetched mend/fix-login · 3f2a1c0 · 2 commits on 9e11c4a · created
    3f2a1c0 Retry the login request once on a 502
    b71d02e Add a failing test for the 502 case
  switch to it git switch mend/fix-login
```

The CLI downloads a git bundle with the commits from the session's base to the latest checkpoint.
Uncommitted work is committed the way a landing commits it, without pushing. So pulling works before
landing, without origin, and for projects nobody can push to.

- Pulling moves nothing on the server and writes no branch there. When the change's owner pulls,
  Mend takes a checkpoint first. Anyone else gets the latest checkpoint that already exists.
- Your working tree, index, and current branch are not touched. An existing local branch of the same
  name only fast-forwards.
- Pull again after more work and the branch fast-forwards. The clone records the commit each pull
  left (`refs/mend/pulled/<branch>`), and the next pull asks the server to commit the new checkpoint
  on top of it. When nothing changed since the last pull, the branch stays where it is and the CLI
  says `unchanged since the last pull · nothing moved`.
- A branch that cannot fast-forward is left alone, and the CLI says why: you committed on it, or the
  server no longer holds the last pull's commit. Pull into a new branch with
  `mend pull <session> --branch <name>`, or delete the branch and pull again.
- The clone needs the session's base commit, so fetch from origin first when it is missing.
- One of the clone's remotes must be the project's origin: the same host, port and path. SSH, HTTPS
  and `git@host:path` spellings match, a scheme's default port matches no port, and the path's case
  counts except on github.com. Otherwise the CLI refuses and lists the clone's remotes, for example
  `web's origin is git@git.example.com:team/web.git · this clone's remotes are origin https://git.example.com/Team/Web.git · run mend pull in a clone of it, or pass --force`.
  `--force` skips that check.
- A bundle over the server's limit (`MEND_BUDGET_BUNDLE_BYTES`, 64 MiB by default) is refused with
  its size, and nothing is fetched.

## Where landing is not available

The mobile app shows the change's pull request (see
[Where the pull request shows](#where-the-pull-request-shows)) and cannot land. The VS Code
extension shows no landing facts and cannot land. A project whose origin is not on GitHub gets the
push and no pull request. GitLab and other hosts are not supported for the pull request step.
