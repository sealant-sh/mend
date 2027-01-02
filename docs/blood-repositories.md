# A project of several repositories

4.2c, SLNT-1792. A project holds up to 16 repositories (`api.MAX_REPOSITORIES`), and a session
takes from 1 to 8 (`SESSION_REPOS_MAX`). This page says how a session takes several, as ADR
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
  a session is made, with what to do, never at the migration (`session_repos_refusal`).
- **Offered once whole.** While PRs 2 to 5 were being built, sessions of several were behind
  `MEND_SERVER_TEST_SEVERAL_REPOSITORIES=1`. With saves, checkpoints, diffs, landing, pull
  requests, console views and stale exports all landed (PRs 1 to 5c), the gate is removed: any
  project of 1 to 8 repositories can make a session.
- **A repository's own rules and settings.** The agent starts above the repositories, so it loads
  less of each than it does of the one repository it starts in today (below). So:
  - the note names each repository's rules file that is there (`AGENTS.md`, `CLAUDE.md`), and says
    to read it before the first change in that repository. It never copies their text, which would
    go stale;
  - each repository's slash commands and skills are carried up by link: `.claude/commands/<repo>/`,
    `.claude/skills/<repo>-<skill>` and `.agents/skills/<repo>-<skill>`. They sit beside the
    repositories, never in one, so nothing of them lands in a commit. They are made again at each
    turn's start, so a skill added or removed since is right. A link only ever leads to something
    inside that repository: one that leads out of it is skipped, and said;
  - a repository's MCP servers get a PR of their own, after saves and restore and before several
    repositories are offered in the console. They run programs, each in its own directory and
    environment, and a prefixed name changes the tool names the repository's instructions use.
    That PR looks at hooks and the rest of `.claude/settings.json` too. Until then the note tells
    the agent, and the session page the person, "api's MCP servers aren't started in a project
    with several repositories yet", for each repository that has some.

## What the agents load, started above the repositories

Tried on 1 January 2027 with the pinned Claude Code 2.1.358 and Codex 0.180.0, in the workspace
image, before any code for this was written.

- **The setup.** No network, a made-up home and login, and a stand-in model on loopback that kept
  every request. Claude Code ran as the node runs it (stream-json, `bypassPermissions`). Codex ran
  as `codex app-server`, driven as `pkg/agent/codex` drives it, with the node's
  `approval_policy = "never"` and `sandbox_mode = "danger-full-access"`, once as the node sets it
  up and once with `/workspace/repo` trusted.
- **The layout.** `/workspace/repo` held the note (`AGENTS.md`, with `CLAUDE.md` linked to it), and
  `api/` and `web/` were each a git repository. Each rules file held a marker of its own, and each
  kind of setting was put both at the top (to show the agent loads that kind at all) and in `api/`.
- **Both start in `/workspace/repo`, which is no git repository, and finish a turn**, with nothing
  told otherwise: no trust, no git check. A command run from there works, and so does
  `git -C api status`.

| | Claude Code 2.1.358 | Codex 0.180.0 |
|---|---|---|
| The note in `/workspace/repo` | read from the first request, through the `CLAUDE.md` link | read from the first request |
| A repository's rules | `api/CLAUDE.md` loaded by itself once it read a file in `api`; `api/AGENTS.md` only when it read it | `api/AGENTS.md` never by itself; only when it read it |
| Slash commands in `api/.claude/commands` | not loaded (the top's were) | none: Codex has no repository commands |
| Skills in the repository | `api`'s not listed at the start, but in what reached the model once it worked in `api` (the top's were listed) | `api`'s `.agents/skills` never (the top's loaded) |
| MCP servers in the repository | `api/.mcp.json`'s never started (the top's connected) | `api/.codex/config.toml`'s never started (the top's did) |

**Linked into the top**, as 2a does, the probe never tried; the `docker` test did (its first run,
2 January 2027):

- Claude Code 2.1.358 lists a repository's command and skill through their links at the start
  (`api-check`, by the link's name), and reads a skill's own files through its link.
- Codex 0.180.0 follows the link in the top's `.agents/skills` and lists the skill from its first
  request by the skill's own name and its file: `ccheck: (file: r1/api-ccheck/SKILL.md)`, with
  `r1` the top's `.agents/skills`. It lists no skill's description, its own bundled ones' neither:
  the model reads a skill's file when it takes it.

Seen and not explained: in the run where `/workspace/repo` was not trusted, Codex wrote to its
standard error that project-local config, hooks and exec policies in `/workspace/repo/.codex` are
disabled until the project is trusted, "but skills still load". It still started the MCP server
that file names, and offered its tool.

A `docker` test of the node runs this again with the pinned versions (PR 2). It holds what Mend
relies on: each agent starts in a directory that is no git repository, reads the note, and loads
the commands and skills carried up. A new pinned version that changes any of that fails there.

## Order

1. **The data, read as before** (below).
2. **2a: bringing them in, one after another** (below): the layout, the note, the refusal by name,
   each repository's commands and skills carried up by link, and a first and a second start
   measured at 1, 2 and 8. **2b** (one guest connection for each repository, side by side) is not
   built: see "2b: not built" below.
3. Saves and restore, and each repository of a session following its new address (below).
3b. A repository's MCP servers, hooks and the rest of its settings, after a half page of its own.
4. Checkpoints and diffs.
5. `land` and `pull_request`, and the console. This includes its two reads of the first repository,
   the saves tab's and the project list's "first and N more", and the export of a stale workspace
   of several, each repository's work: all of these before sessions of several are offered.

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
  - the packs a machine keeps (`kept.blood`), until PR 2a, where a machine keeps each repository.

  Before, these read the first repository three ways: `position = 1`, `min(position)` and
  `ORDER BY position LIMIT 1`. The view is a `NOT EXISTS` of a lower position, so Postgres folds it
  into each query and reads the index on (project_id, position). A `DISTINCT ON` view is read and
  sorted whole wherever it is joined. With 5,000 projects of two repositories each, a page of 50
  turns took 162.8 ms with `DISTINCT ON` and 0.39 ms with `NOT EXISTS`, and a machine's kept packs
  1.59 ms and 0.027 ms (best of five, `EXPLAIN ANALYZE`, Postgres 17.12).
- **`checkpoints.repository`** and **`landings.repository`**: the position of the repository each is
  of, 1 for every one there is. Nothing reads them yet.

Nothing else changes. A session still needs a project with exactly one repository (until 2a, below, which refuses one of several in its own words).

## 2a. As built: each repository brought in, one after another

- **The turn.** `ToNode.Run.repos` (node protocol 27) names every repository of a project of
  several, each its name, address and earlier addresses; `repo` and `repo_was` stay the first's. The
  server reads them for each turn (`store.run_repositories`), and none for a project of one. The
  node takes them with the session's first turn only, and keeps them (`SessionState.repos`,
  `session_repos_after`): a session of one stays one whatever a later turn names, and a repository
  added to the project later joins new sessions only.
- **Who may make one.** `session_repos_refusal`: originally gated on `MEND_SERVER_TEST_SEVERAL_REPOSITORIES=1`
  during PRs 2–5; now any project of 1 to 8 repositories is accepted, while 0 or 9 to 16 are
  refused in words that give the limit of 8 and the command to make a project of fewer.
- **A project of one** goes through `bring_code` into `REPO` as it always did: `KeepAt.at` is "",
  so `dir_of` is `REPO`, and its time on the forge is its own 20 s.
- **Several** (`bring_all`, apps/mend-node/src/several.blood):
  - every name is checked on the node as one directory name of the store's shape, each once,
    before anything: the node takes no path from the server;
  - the top directory is cleared, and each repository comes into `REPO/<name>` through
    `bring_code`, in the project's order, on the workspace's one connection. #2452's keeping and
    bridge apply to each by its (project, address), and a machine keeps each repository of its
    sessions' projects (`kept_for_node`);
  - **a start loses at most 20 s on its forges in all** (`forge_left_after`, `forge_look_ms`): a
    look at a repository's forge that did not end with the kept pack in (refused, timed out, failed
    after) spends what it took; a look that brought it in spends nothing, and neither does a clone.
    Each look gets at most its own 20 s, and at most what is left; once none is left the rest clone
    as a first start does, fetched in the background after. A project of one has its own 20 s, as
    it always had;
  - **the first that fails ends the start by its name**: "docs couldn't be brought in: …", "web
    couldn't be cloned: …". None after it is brought in, nothing half made of it stays, and what the
    ones before it kept on this machine stays kept;
  - then the note and the links.
- **When the top is cleared.** Only by a start that brings code in: `brings_code(w, rec.base)`, while
  the workspace's record (`WorkspaceRecord`, saved in the node's state) has no `base`. The start sets
  `base` to the first repository's commit and saves the record as soon as `bring_all` returns,
  before the workspace runs anything. So a workspace where any turn has run is never cleared: a
  resume or a node started again brings nothing in. A start that ended between repositories, or
  whose record could not be saved, has no `base`, and the next start clears it and does it whole.
- **A stop between two repositories** ends the start there, as one in the middle of a clone does:
  the workspace is stopped, and the next repository's first command into the guest fails.
- **The links** are made again before every turn (`refresh_links`), as the agent's own user in the
  guest. Mend keeps a list of the links it made (`REPO/.mend-links`), and takes away each only while
  it is still that link. The list is the agent's to write too, so it is a hint only: no path in it is
  taken but one in the three places (`.claude/commands`, `.claude/skills`, `.agents/skills` of the
  top directory) with no `..` in it. Anything else at a link's place is the person's: it stays, and
  the node says so. The note is written by a start alone, never over the person's edits.
- **Tests.** Plain: `layout_tests` (the note, the plan and its hostile cases), `several_tests`,
  `forge_keep_tests` (the one allowance), the codec's. In CI: `several_e2e_tests` (two repositories
  in, the note and links, the person's files and links kept, the node started again bringing
  nothing in, a failure by name and the clean next start, a stop between; and the one allowance on
  a forge that stalls 25 s) and `several_docker_tests` (the pinned agents through the links).

### Not built yet

- **A repository's new address** (`follow_origin`, `repo_was`) is followed only for `REPO`
  itself, so for a session of several it does nothing: PR 3 follows each by its own `was`
  (built: "3. As built").
- **Two repositories with a skill of one `name:`.** Claude Code keeps them apart, each by its
  link's name (`api-check`, `web-check`). Codex lists each by its own `name:`, so both show as one
  name (`check`) with two files (`r1/api-check/SKILL.md`, `r1/web-check/SKILL.md`), and the model
  must tell them apart by their paths. Not handled yet.
- Its MCP servers and settings (3b), checkpoints and diffs (PR 4), `land`, `pull_request`, the
  console and the export of a stale workspace (PR 5). Sessions of several stay refused until all
  of these are in.

### Starts measured

`several_measure_e2e_tests` (tagged `db` and `measure`), on a draft of its own never merged
(#2467), on GitHub's runner: a project of 1, 2 and 8 repositories on the stand-in forge over HTTPS,
each 30 MiB of history in files of random bytes, a first start (nothing kept) and a second (what
the machine kept). The node's own records time each part; the test times the turn to its end.

| Repositories, start | Workspace asked to agent ready | Of it, the code | Each repository | Note and links | Turn's end, with its checkpoint |
| --- | --- | --- | --- | --- | --- |
| 1, first | 2282 ms | 1912 ms | cloned in 1912 ms | none | 827 ms |
| 1, second | 933 ms | 237 ms | kept, 237 ms | none | 650 ms |
| 2, first | 4622 ms | 3873 ms | cloned in 1929 and 1944 ms | 10 ms | 2320 ms |
| 2, second | 1623 ms | 484 ms | kept, 248 and 236 ms | 8 ms | 2327 ms |
| 8, first | 17900 ms | 16773 ms | cloned in 1881 to 2212 ms | 20 ms | 5691 ms |
| 8, second | 3890 ms | 1929 ms | kept, 229 to 265 ms | 16 ms | 5191 ms |

A bare `git clone` of one of them inside the workspace just after took 1884 to 1922 ms. An earlier
run on a faster runner had each clone at about 1.5 s, the same as a bare clone there, and each kept
one at about 170 ms.

What this says:

- **A first start is the clones, one after another**: each costs what a bare clone costs, the
  transfer from the forge, and 8 cost 8 times one. Nothing of several adds to it but the note and
  links, 8 to 20 ms.
- **A second start is already fast**: each repository from what the machine kept, about 240 ms,
  most of it putting the pack into the guest.
- **The turn's end** is the checkpoint: the guest saves the whole repository directory as a mark
  before the turn ends (`mark_now`), 240 MiB at 8. It costs what a project of one with as much data
  costs, and is not the start's.
- The rest, the workspace's runtime (0.2 to 1.7 s), grew from round to round as the workspaces of
  the rounds before stayed up and shipped their saves: it is the test's, not the number of
  repositories'.
- **The 20 s on the forge** counted from the start's beginning when these were measured, so the
  clones of a start's new repositories spent it too: 8 first clones took 16.8 s here. It now counts
  only what a look lost (above), so clones of new repositories leave the kept ones after them their
  time.

### 2b: not built

Measured on #2467 (never merged) at b01896bf, in one workspace of 4 cores, each repository 30 MiB
of random bytes through the proxy from the stand-in forge on the same machine:

| Bare git clones | Time |
| --- | --- |
| One | 1.42 to 1.56 s |
| 8, one after another | 11.36 and 11.77 s |
| 8, all at once | 5.83 and 5.51 s (all 8 came in) |

All at once is about twice as fast, not eight times: the clones share the machine's cores, with
TLS through the proxy, git's index-pack and checkout, and the stand-in forge itself. By the rule
2b was to be built by, that is git's work on one machine, not the network's or the forge's. A
second start is already fast, about 240 ms a repository from what the machine keeps, so 2b would
help only a first start, at the cost of a guest connection for each repository and of the failure
by name, a stop between repositories and the 20 s on the forge holding with looks side by side.
So it is not built.

**What would change it:** a first start of several from a real forge, on a real node, timed once
sessions of several are offered. If those clones are bound by the network's latency rather than
the machine, 2b, or two at a time, is worth building then.

## 3. As built: saves and restore

- **One save holds the whole top directory.** The guest saves `/workspace/repo` as one `repo`
  chain, as it always did: each `<name>/` with its own `.git` (the reader takes any number of git
  directories, each read in order and checked again), the note, the links as links, and
  `.mend-links`; the build files of each go in `bulk-<platform>`, the agent's home in `home`. One
  mark a turn covers every repository at one moment. Not a chain for each: the guest restores at
  most 8 chains, a chain's name is `[a-z0-9_-]` of 64 at most, and each would be saved at another
  moment.
- **The session's own repositories** (migration 32, `session_repositories`): written in the
  transaction that makes a session of several, none for a session of one. A turn names them from
  there (`run_repositories`), each at its address now with its earlier ones, so a session moved to
  another machine brings in exactly its own, and one its project gained since never joins it. The
  node takes the list with the session's first turn (`session_repos_after`): each repository's
  name and place for good, its earlier addresses from every turn, and a new address only from one
  of them (`follows`), as a session of one does.
- **A restore** brings the whole top back, as for one repository; the chain's own checks say
  whether what came back is what was saved. Then the node looks at each repository of the session
  (`look_restored`, as the agent's own user): at a commit, on a branch with no commit yet, there
  but unreadable to git, or not there. None fails the restore, which would keep the person out of
  the rest, and of the means to mend one, at every start:
  - one git can't read is restored as it was saved, and said once by name: "web is as it was
    saved, but git can't read its HEAD: …";
  - one the save did not hold (the person removed it) is said once, "docs was not in the
    workspace when it was last saved, so it is not there now", and never cloned again;
  - a branch with no commit is nothing to say.
  What is said goes on the workspace's record, is said once on the turn that runs, and is then
  forgotten.
- **What stops the code being brought in again** is `base` not being empty (`brings_code`), and
  for several it must never hang on a HEAD: `base` is the first repository's commit, or "HEAD"
  when it is gone, on a branch with no commit, unreadable or not looked at (`restored_base`). So no
  later start clears the top directory and brings the code in over what was restored. A project of
  one keeps its rule: "HEAD" when git says its restored repository has no commit, so a start of it
  never fails for that, and never brings its code in again over the restore.
- **A new address** is followed for each repository in its own directory (`follow_origin`), when
  the workspace opens and before each turn.
- **Checkpoints**: one for each repository, from the one save of the top (PR 4, below). A
  landing of a session of several, a person's or the agent's `land`, ends at once refused: "this
  session has several repositories, and landing them isn't offered yet". PR 5 lands them.
- **An export** of a stale workspace of several is refused (409 `several`). An export is for work
  that could not be saved, so it says only what is true: when the code was last saved, that
  anything done in the workspace since is only there, and that the workspace is left as it is.
- **Measured** (`several_measure_e2e_tests`, "a save and a restore of a session of 8
  repositories of 30 MiB, timed", on GitHub's runner, on a draft never merged, #2471): the first
  turn, the 8 brought in and its mark saved, 10.0 s; a turn with a change in each repository, to
  its end with its mark, 1.4 s; from that turn's start to everything shipped to the store, 7.6 s;
  the restore on another machine, 3 chains, 480 MiB fetched in 2.0 s, 3.3 s in all; the turn
  after the move, to its end, 34.3 s, about 30 s of it waiting for the first machine's lease.
- **Not for several**: `mend-node run --from` (a person's restore of one workspace into another on
  the same machine) makes a workspace of one repository only, so it keeps its one rule.
- **Tests.** Plain: `several_tests` (the restore's look read back from any bytes, its words, and
  `base` never empty whatever the first repository is; the session's repositories), the export's
  words in `lostwords_tests`. Store, db: migration 32 and its backfill, the session's own list and
  one its project gained, a new address followed, the refused checkpoint. CI, `resume`:
  `several_saves_e2e_tests`, a session of three saved on node A and brought back on node B after A
  dies, once with its first repository on a branch with no commit and another removed, once with
  its first removed: a turn completes, everything is there, the removed one is said once and not
  brought in, one the project gained is not there, node B started again clears nothing; and in the
  first, a landing refused within seconds and an export refused in its words. PR 4 adds the
  checkpoints' checks to both (below).

## 4. As built: a checkpoint and a diff of each repository

- **Rows.** Checkpoint N is capture N of the one `repo` chain, as for one repository, with a row
  for each of the session's repositories (migration 35): `checkpoints.repository` is its position
  in `session_repositories` (1 for every row of a session of one), in the primary key with the
  worktree and N. `add_checkpoint` writes them all when the capture is registered, and the one
  `capture_needs` row stays until the last of them is made, gone or refused, so retention keeps the
  capture while any repository still needs it.
- **Each from its own directory.** The checkpointer takes the repository's `<name>/` from the
  capture's top (`capture.git.repository_root`) and derives from it as from a root. Only a real
  directory is the repository: a file or a symlink of its name is never followed.
  - One that is not there, or not a directory, is `gone`: "docs is not in the workspace, so it has
    no changes here". Not a failure: a diff goes on without it and says so.
  - A repository on a branch with no commit makes its row as one repository does, with head "".
- **Where the commits go.** The project's first repository, by its id, keeps `<project>.git`; each
  other one has a repository of the server's of its own, `<project>-r-<repository id>.git` (and a
  shallow session's, `<project>-s-<session>-r-<id>.git`). A repository's first checkpoint decides,
  and every later one goes to the same (`repo_of_repository`), so a turn's diff is always between
  two commits of one repository whatever the project's repositories became. The derive cache is
  kept for each repository of the server's (`checkpoint_cache.repo`): what one holds another may
  not. The sweep reads whose each repository is (`repo_owners`), and removes one whose repository
  its project no longer has.
- **Each repository's start.** The node says the commit each repository came in at
  (`nodeproto.Body.Base.repository`, protocol 33), once, when
  the workspace opens with a turn to run; the server keeps the first of each
  (`session_repositories.base_commit`). A name the session has no repository of changes nothing.
- **Beside the repositories.** The agent works from the top, so it may write a file there, in no
  repository: saved, but in no checkpoint, so no diff would show it and no landing take it. Each
  row keeps what its capture held there (`capture.git.beside`): the first 20 paths, how many more,
  and whether the walk of at most 10,000 entries stopped first. Mend's own are left out: the note,
  its link, `.mend-links`, and its links in `.claude/commands/`, `.claude/skills/` and
  `.agents/skills/` into a repository of the session.
- **`GET /sessions/{id}/diff`** of a session of several is each repository's diff in the session's
  order, every path under the repository's name (`a/web/...`, `b/web/...`), so `git apply` at the
  top of the workspace takes it whole. It opens with lines `git apply` passes over: each
  repository gone, and what is in no repository. The 16 MiB and 60 s bound the whole, not each
  repository's. `?repository=NAME` is that repository's alone, with its own paths; a name the
  session has none of is `404 no_repository`, with its names. `?path=` takes the path the change
  lists, and only that path's repository matters to it: the console opens api's files while
  web is refused. With none named, the patch is of the newest checkpoint whose every row is made
  or gone (`X-Mend-Behind` says when a newer one is not, and `mend diff` says which repository's
  is refused or still being made).
- **A row really refused** refuses the whole diff, by name, with the command for each of the
  others: "web's checkpoint 4 could not be made: …; `mend diff 0b1e2f3a --repository api` reads
  api's alone". A patch someone pipes into `git apply` must be whole. One still being made is
  `503 making`, as for one repository.
- **`GET /sessions/{id}/change`** gives what there is, of the newest checkpoint with no row still
  to derive, whatever each came to: a repository refused at every later turn never keeps the
  others' files old. Each repository's files come under its name, each with `repository`, every
  repository's state in `repositories` (`made`, `gone`, `refused` with why, `making`), and
  `beside`, `beside_more` and `beside_cut`. A repository whose start is no longer in its server
  repository is `refused` with that why, and the others go on.
- **The session's "+N −N"** is the sum over its repositories of each one's newest checkpoint made
  or gone, against its own start: a repository the person removed counts nothing, never its work
  before, which is no longer there. Whether there is work since the last landing reads the first
  repository's, the one a landing is of (PR 5 changes that). A project deleted asks about work
  never landed in any of its repositories the same way (`session_unlanded`).
- **`GET /sessions/{id}/checkpoints`**: a row for each (N, repository), each with `repository`,
  and `bases`, where each repository started; `base` is "". `mend checkpoints` shows each row's
  repository and each start; `mend diff --repository NAME` reads one repository's change.
- **Made together.** The rows of one capture are derived under one slot of their project, with one
  read of its manifest, one cache of its packs and one walk of the top; the slot is held at most
  30 s (`CHECKPOINT_HOLD_MS`) before the rest wait for the next look, and each outcome is written
  before the slot is let go, so no row is derived twice. Measured on GitHub's runner
  (`several_measure_e2e_tests`, a draft never merged, #2495), a session of 8 repositories of 30 MiB:
  a turn's checkpoint of all 8 took 0.8 s under one hold (95 to 103 ms a row); the first, each
  repository's first import into its repository of the server's, 4.1 s (476 to 557 ms a row).
  The test's wait, from the second turn's end to its checkpoint made, was 8.1 s: it holds the first
  turn's checkpoint too, whose save was registered only as the second's was.
- **What an older client reads.** Sessions of several are not offered yet, so little: every new
  field has a default and is left out for a session of one, and a plain test reads the new JSON
  with the structs of before (`api_tests`).
- **Not in PR 4**: landing, `pull_request`, the agent's land ask and the console's view of several
  (PR 5). Until then a landing of several is refused at once, and the agent's ask never reaches
  the person (`ask_ends`).
- **Tests.** Plain: `capture.git`'s `several_tests` (a repository only ever a real directory, what
  is beside and never Mend's own, the words), `severaldiff_tests` (the names of the server's
  repositories and whose each is, the cache's scope, a patch's opening lines), the node's
  `bases_to_say`, the protocol's checks, the old client's reading, one file's diff refused only
  for its own repository (`severaldiff_tests`), `mend diff`'s words naming each repository
  (`behind_tests`). Store, db: a row for each
  repository, the capture kept until the last is done, one gone counting nothing, the counts
  summed, each repository's start. CI, `resume`: `several_saves_e2e_tests` after the move, with a
  repository removed, and once with the first removed: each row made or gone in words, each start
  kept, the change listed under each name with each state and what is in no repository, the
  session's counts the change's, the whole diff opening with its lines and taken by
  `git apply --check` at the top of the workspace as it started, one repository's alone, a turn's
  own, a name the session has none of refused.

## 5a. As built: landing, pull requests and the agent's tools

- **One landing, a part for each repository** (migration 37: `landing_parts`, `landings.only_repository`,
  `partial` in `landings.state`, `pull_requests.repository_name`, and `pull_requests_live` unique per
  `(session_id, repository, head, base)`). One `POST /sessions/{id}/land` takes one mark and one
  checkpoint, and lands to the same `mend/<name>` in every changed repository (`--repository NAME`
  lands that repository alone). Each repository gets a row in `landing_parts` with its own commit,
  state (`pending`, `ready`, `pushing`, `pushed`, `nothing`, `gone`, `refused`, `declined`, `failed`),
  reason and `asked_login`. Sessions of one write no rows to `landing_parts`.
- **Unchanged repositories ask for nothing.** `plan_landing` runs first for every repository; one
  with nothing new to land records `nothing` before any look at a Git login, consent, branch rule
  or forge. Changing only `api` never blocks on a missing login for `web`'s host.
- **Check everything the server knows before the first push.** Every repository with a change is
  checked before pushing starts: refused checkpoints, files needing a workspace filter, default or
  workspace branch collisions, Git login and consent, ask bindings (account and address unchanged
  since asked), and for an agent's ask, secret search across every ready repository (failing closed).
  Any refusal there ends the landing `refused` with nothing pushed anywhere, and suggests
  `mend land <session> --repository <name>` for repositories that could have landed.
- **`partial`, and resuming between parts.** Once pushing begins, only what a forge or target alone
  can say (such as a diverged branch or branch protection) can fail one repository after another
  pushed. That ends the landing `partial`, leading with what was pushed and naming what failed;
  landing again skips already-pushed repositories (`nothing`) and pushes only the rest. Each part's
  outcome is committed on its own row before the next push begins, and restarting after a crash
  checks whether the target branch already holds the part's commit so nothing is pushed twice.
- **What won't land is named.** Files in no repository (`beside`, `beside_more`, `beside_cut`) are
  in no part and are named on the landing response, the agent's publish ask and result, and
  `mend land`'s output.
- **What reads landings reads the parts.** `since_landing` (`summaries.blood`, with triggers on
  `landing_parts`), `session_unlanded` (`projects_delete.blood`), `declined_in_turn_parts`
  (`checkpoints.blood`), and the console's inbox (`web/src/lib/inbox.ts`: `partial` stays in
  To review as `"Partially landed"`, never Done) all read `landing_parts`.
- **Pull requests.** Each pull request belongs to one repository (`repository_name` on
  `PullRequest`, `PullRequestPreview`, `PullRequestChanged`, and `repository` on
  `PullRequestDraft` and `GET .../pull-request-preview`). `POST .../pull-requests` requires
  `repository` on a session of several (`409 several` otherwise). In the CLI, `mend pr <session>`
  with no `--repository` previews every repository pushed by the last landing, prints every
  repository and title before asking the forge, and opens one for each; `mend pr --show` shows
  them all, `mend pr --list` prefixes each with `[<repository>]`, and `mend pr --merge` takes
  `--repository` and refuses ambiguity.
- **Agent tools.** `land` takes an optional `repository` and sends one publish ask covering every
  changed repository (`PublishAsk.parts`, `skipped`, `beside`). `pull_request` requires `repository`
  on a session of several and opens a pull request for that repository alone (skipping a second push
  if the branch already holds the commit).
- **Not in 5a**: the console's multi-repository views and multi-repository Add project (5b), and
  export of a stale workspace of several (5c).
- **Tests.** Plain: `tools_tests` (`repository` on `land` and `pull_request`), `args_tests` and
  `command_tests`, `publish_tests` (multi-repo publish ask text with parts, skipped and beside),
  `severalland_tests` (`several_landing_view`, `several_tool_result`), `web/src/lib/inbox.test.ts`
  (`partial` in To review). Store, db: migration 37, `landing_parts`, `partial`, `since_landing`
  trigger coverage (`summaries_tests`), `session_unlanded`, `declined_in_turn_parts`, concurrent
  multi-repo pull requests. CI, `landing` and `db`: `several_landing_e2e_tests` (local trio with
  pre-push refusal, kill between parts via `MEND_SERVER_TEST_LANDING_DIE=between_parts`, `partial`
  on diverged branch and retry pushing only the rest; stand-in GitHub forge with unchanged
  unauthenticated repository, missing login stopping all pushes before the first, `mend pr --show`
  and `mend pr` opening PRs for all pushed repos, agent `land` with secret refusal and `beside`,
  and agent `pull_request` requiring `repository`), plus `several_saves_e2e_tests` turn-5 landing
  all refused vs `--repository api` pushed.

## 5c. As built: exporting a stale workspace of several

- **One export, a part for each repository** (migration 39: `stale_export_parts`, `'partial'` in
  `stale_workspaces.export_state`; `nodeproto.VERSION` 35: `ExportWord.parts` and optional
  `repository` query parameter on `PUT /node/export/{session}/{ask}`). `POST /sessions/{id}/export`
  no longer returns `409 several`: it checks `push_decision` for every repository reached by URL
  before asking the node, seeds one `pending` row per session repository in `stale_export_parts`,
  and exports each repository to the same branch name `mend/export/<sid8>-<ask>`.
- **One open of the stale workspace.** The node opens the stale workspace once, delivers the
  removal ledger ask once, thaws once, and runs `EXPORT_SCRIPT` inside `/workspace/repo/<name>`
  for each repository in `s.st.repos`. A directory missing, removed, or not a real git repository
  is marked `gone` rather than failing the export, and a failure in one repository never blocks
  exporting the others. Local repositories fetch their bundle on the node; URL repositories upload
  each bundle in parts to `PUT /node/export/{session}/{ask}?offset=O&repository=<name>`
  (`<exports>/<session>-<ask>-<name>.bundle`) and report `"uploaded"`.
- **Per-part server push and crash safety.** The server pusher validates each uploaded bundle's
  size and SHA-256, checks `push_decision` and `push_login`, takes the bundle into that
  repository's server bare repo (`repo_of_checkpoint` / `repo_name`), checks `branch_at` first so
  crash recovery pushes nothing twice, pushes to `mend/export/<sid8>-<ask>`, deletes its bundle
  and ref, and commits the part's outcome (`exported`, `refused`, `failed`) before moving to the
  next repository. Once no `uploaded` parts remain, `stale_workspaces.export_state` finalizes as
  `exported`, `partial` (leading with what exported), `refused`, or `failed`. `sweep_exports`
  keeps live per-repository bundle files and sweeps ended ones.
- **API, CLI and discard safety.** `StaleWorkspace.export_parts` and `ExportChanged.parts` carry
  each repository's state, commit and reason. `mend export` and `mend saves` list each repository's
  outcome and handle `partial`. `discard_words_several` names each exported repository and commit
  (and any `gone` ones) while noting files in no repository are not in any branch, and on `partial`
  explicitly warns which repositories were not exported before discarding; `discard_code` covers
  every part's state.
- **Tests.** Plain: `lostwords_tests` (`discard_words_several` for `exported` and `partial`).
  Store, db: `placement_tests` (migration 39, `stale_export_parts`, `export_part_sending`,
  `partial`, `exports_live_files`, `discard_preview` wording and code). CI, `gitexport`:
  `several_export_e2e_tests` (two nodes, stand-in GitHub forge, committed and uncommitted work
  across `app` and `web`, removed `pub` marked `gone`, `mend export`, discard preview, login
  removal refusal, and zero token leaks).

## Un-gating (after 5a, 5b, 5c)

- Removed `MEND_SERVER_TEST_SEVERAL_REPOSITORIES` (`SEVERAL_ENV`, `Hub.several`, startup warning)
  so projects with 1 to 8 repositories can create sessions directly without a test flag.
- Extended `AGENTS.md` note detection (`NOTE_LOOK` / `RepoNote.settings`) to also note when a
  repository has `.claude/settings.json` or `.claude/settings.local.json` hooks/project settings
  that are not loaded automatically in a workspace of several repositories.
- Per-repository MCP server lifting (3b) and the console's multi-repository Add project dialog /
  optional session MCP notice follow separately.
