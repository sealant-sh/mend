# A project of several repositories

4.2c, SLNT-1792. A project holds up to 16 repositories (`api.MAX_REPOSITORIES`), but a session
is refused unless its project has exactly one. This page says how a session takes several, as ADR
0032 (Mend on `main`, accepted 2026-12-27) decided it for the TypeScript Mend. The rules are:

- one directory for each repository;
- one change for each repository, and no landing of several at once: each pushes on its own;
- a project with one repository stays exactly as it is.

The design was approved by the orchestrator on 2027-01-01, and is built in five PRs (below).

## The design

- **Where each goes.** One repository: `/workspace/repo`, as now. Several: `/workspace/repo` is a
  plain directory, with each repository at `/workspace/repo/<name>`.
  - `name` is the repository's own: unique in its project, of `[a-z0-9._-]` and at most 64 bytes.
  - Mend writes `/workspace/repo/AGENTS.md`, with `CLAUDE.md` linked to it. It lists each
    repository, its branch and its base. It also tells the agent to read a repository's own
    `AGENTS.md` or `CLAUDE.md` before working in it, and to run git inside one.
  - The agent and the terminal start in `/workspace/repo`, as now.
- **How each is brought in.** `ToNode.Run` names every repository, and the node brings each in as it
  brings one in now, a few at once. One that fails fails the start, by name: "web couldn't be
  cloned: …". No session starts with a repository missing.
- **Saves.** Each repository root has its own `repo` and `bulk` chains. A `root` chain holds what is
  in `/workspace/repo` beside them. `home` is as now.
- **Checkpoints.** A mark or a final capture makes one commit per repository, each in a server
  repository of its own. The first repository keeps `<project>.git`. Checkpoint N is the session's:
  it holds a commit for each repository, so any two checkpoints are a slice across all of them.
- **`land` and `pull_request`.**
  - `land`, with no repository named, is one ask listing each repository with a change, under its
    name. The secret search, the files a forge runs, whom it notifies and the Git login are each
    per repository. If any one can't be searched, or holds a secret, nothing is asked or pushed,
    for any of them.
  - A yes pushes each repository on its own. The answer, the card, the audit and `mend land` say
    what happened to each, and a retry pushes only what didn't go.
  - `pull_request` names its repository when there are several.
- **Git logins.** Each repository is served by the owner's login for its host. The bindings, the
  consent rule and the proxy already take every repository of a project.
- **Limits.** 8 repositories a session to begin with. A project stored with 9 to 16 is told so when
  a session is made, with what to do, never at the migration.

## Order

1. **The data, read as before** (this PR, below).
2. Bringing them in, with the layout, the note and the refusal by name. It first proves that the
   real Codex and Claude Code start and work in a directory that isn't a git repository. It
   measures a first and a second start with 2 and with 8 repositories.
3. Saves and restore.
4. Checkpoints and diffs.
5. `land` and `pull_request`, and the console. This includes its two reads of the first repository,
   the saves tab's and the project list's "first and N more".

Every PR keeps every suite there is passing unchanged: a project with one repository is exactly as
it was.

## 1. As built: the data, read as before

Migration 31 (`m0031_repository_names.blood`):

- **`repositories.name`**, made by one SQL function, `repository_name_of`, from the address as it
  was named:
  - the last part of the address, in lower case, with `.git` left off;
  - each run of anything but `[a-z0-9._-]` made one `-`, and anything before the first letter or
    digit left off;
  - at most 60 bytes, and `repo` when nothing is left;
  - a name the project has already takes `-2`, `-3` and so on, in the repositories' order, so the
    first keeps the plain name.

  The rows there are were named by the migration, and each one made after is named by a trigger,
  so both agree. A change of address never renames one. Names are unique in a project
  (`repositories_project_name`) and checked for shape.
- **`first_repositories`**, a view: a project's first repository, by position. Every read that takes
  one repository reads it there:
  - the turn's `repo` and `repo_was` (`turns.blood`);
  - what a diff, a landing, a pull request and a tool call read of a session (`ChangeOf.repo`,
    `checkpoints.blood`);
  - the addresses the first repository had (`addresses.blood`);
  - the packs a machine keeps (`kept.blood`).

  Before, these read the first repository three ways: `position = 1`, `min(position)` and
  `ORDER BY position LIMIT 1`.
- **`checkpoints.repository`** and **`landings.repository`**: the position of the repository each is
  of, 1 for every one there is. Nothing reads them yet.

Nothing else changes. A session still needs a project with exactly one repository.
