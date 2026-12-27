# Multi-repo projects: one project, several repositories

Status: accepted 2026-12-27; Yiannis approved the six decisions under "Settled decisions". Read
against `mend` at `bd384dc2e`, `sealantd` at `fdf417e`. Builds on
[ADR 0002](0002-session-capture-store.md) (capture store, worktree leases),
[ADR 0007](0007-landing.md) (landing) and [ADR 0011](0011-repositories-in-a-session.md)
(repositories in a session). Depends on `sealantd` ADR-0016 (repository roots). Phase 1, the data
model, phase 2, the repositories of a project, phase 3, sessions across repositories, phase 4,
review, phase 5, landing, and phase 6, the Feature Map, are all built. Phase 7 is later work.

## Context

Some people treat several repositories as one project: a frontend and its API, a service and its
SDK, Mend with sealant and sealantd. Mend has no such notion. A project is one Git repository
(`projects.originUrl`, `storePath`, `defaultBranch`, `adoptedSha` are single values), and every
object below it assumes that:

- A worktree is one checkout of the project's one repository (`worktrees.branch`, `baseSha`,
  `directory`; unique `(project_id, name)`).
- A change is one per worktree (`worktree_changes.worktree_id` unique). Checkpoints, leases, the
  capture chain and review slices are all keyed by the worktree.
- A session has one worktree (`agent_sessions.worktree_id` NOT NULL), materialised at
  `/workspace/repo`, the one root sealantd captures.
- Landing pushes one branch and opens one pull request, resolved from `project.originUrl`.
- The Feature Map is one per project, its code links built from one `originUrl`;
  `Feature.repositories` points at other projects.
- The Linear mapping is one team per project, and the organization's settings, environment, secrets,
  hot pool and access policy are per project.

Three mechanisms already reach across repositories. None of them makes several repositories one
project:

| Mechanism                                                    | What it is                                                                                                 | Status                                                                                                                                                                         |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Linked projects (`project_links`)                            | Another project's worktree, read-write, shared by every session, bind-mounted at `/workspace/repos/<name>` | Works only in the co-located store, which is deprecated. Captured workspaces (the default, and the box) ignore links                                                           |
| References and folders                                       | Read-only material: a reference is a pinned clone of a dependency, a folder is a host directory            | Captured mode ships them as archives capped at 64 MiB (`capture-sources.ts`)                                                                                                   |
| Repositories in a session (ADR 0011, `session_repositories`) | Another project added to one session with `mend repo add`, on a branch of its own in that project          | The interim is built: cloned from origin, nested inside the main worktree. Mend can't diff, checkpoint or land it. No web or API control. The "own capture" target isn't built |

All three treat the second repository as **someone else's project**, and its change, settings and
context stay there. A multi-repo project is the opposite: the repositories are **the project's
own**. They share context, settings, sessions, the Feature Map and the issue tracker, and Mend
reviews their changes together.

## Decision

### Nouns

- A **project** owns one or more **repositories**. Each repository is a Git repository adopted into
  the store under the project, with its own origin, default branch and Git access. A project with
  one repository is exactly what a project is today.
- A **worktree** of a multi-repo project spans all its repositories. It has one name, one directory
  per repository, and the same branch name in each (`mend/<name>`), each from that repository's own
  base.
- A **change** stays one per repository. A worktree of a three-repository project has up to three
  changes. Mend reviews them on one page and lands each as its own branch and pull request. This
  keeps the non-goal in `PRODUCT.md`: no cross-repository atomic changes.
- A **checkpoint** is taken in every repository of the worktree at once, at the same record
  position. Any two checkpoints still define a reviewable slice, now across repositories.
- A **session** runs in one worktree, so it sees every repository of its project.

Product-language changes: `project` becomes "one or more Git repositories adopted into Mend's
central store". The cardinality line becomes "one change per repository of a worktree". The glossary
gains `repository` (a project's own) and renames ADR 0011's ad-hoc kind to **a project added to a
session**, so "repository" means one thing.

### How it differs from the other cross-repo mechanisms

|                                        | Repository of the project (this ADR)         | Project added to a session (ADR 0011)                       | Reference                                     |
| -------------------------------------- | -------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------- |
| Whose is it                            | This project's                               | Another project's                                           | The organization's                            |
| Read or write                          | Read-write, own branch per worktree          | Read-write, branch in the other project                     | Read-only, pinned ref                         |
| Change, review, landing                | In this worktree's change, reviewed together | The other project's change                                  | None                                          |
| Which sessions get it                  | Every session of the project                 | The session that adds it (or every session, through a link) | Sessions of projects that attach it           |
| Settings, context, Feature Map, Linear | This project's                               | The other project's                                         | None                                          |
| Use it when                            | The repositories are one product to you      | You need to change a sibling project once                   | The agent needs to read a dependency's source |

Linked projects are retired as their own feature. A link was meant to be "add this project to every
session" (ADR 0011, "Linked projects"), and that is how it stays: the same path as `mend repo add`,
run at launch. Where a link really meant "these are one project", the person makes them one project
instead (see "Combining projects").

### Data model

- **`project_repositories`** (new): `id`, `project_id`, `name` (the directory name, unique per
  project, `^[a-z0-9][a-z0-9._-]{0,63}$`), `origin_url`, `store_path` (unique), `default_branch`,
  `adopted_sha`, `git_auth_mode`, `install_command`, `position`, the removal columns, timestamps.
  The migration writes one row per project from today's columns. The first repository keeps
  `<storeRoot>/<projectId>/repo.git`; later ones go to
  `<storeRoot>/<projectId>/repositories/<repositoryId>/repo.git`, so nothing moves on disk. The
  first repository's id is its project's id.
- `projects.origin_url`, `store_path`, `default_branch`, `adopted_sha`, `git_auth_mode` and
  `install_command` become mirrors of the first repository for one release, then go. The server
  reads a project's repository through the `ProjectRepositories` service. Only the API's `Project`
  answer, which clients still read, is built from the mirrors.
- **`worktree_sets`** (new): `id`, `project_id`, `name`, owner and access columns, removal columns.
  Unique `(project_id, name)`. This is the product's worktree.
- **`worktrees`** keeps its meaning at the storage level, as one checkout of one repository, and
  gains `set_id` and `repository_id`. Unique `(set_id, repository_id)`; name uniqueness moves to the
  set. The migration gives each existing worktree a set of its own, with the same id.
- Everything keyed by a worktree today stays keyed by it: `worktree_changes`, `checkpoints`,
  `worktree_leases`, `worktree_chain`, `captures`, `review_slices`, `change_landings`. This is ADR
  0011's rule ("the data model does not bend") and it matches sealantd ADR-0016, where each
  repository root registers its own capture engine under its own worktree id.
- `agent_sessions` gains `worktree_set_id`. `worktree_id` stays as the session's first repository's
  worktree for one release (it is NOT NULL and widely read), then goes.
- `checkpoints` gains `set_ordinal`: the position of a checkpoint across the set. A repository added
  to the project later has fewer checkpoints of its own, so per-worktree ordinals can't line up. The
  range picker uses `set_ordinal`.
- `session_repositories` (ADR 0011) is unchanged. It still means a project added to a session.

### Settings: what belongs to the project and what to a repository

- **Project:** name, visibility, members and access, workspace image, environment variables,
  secrets, hot sessions, dotfiles, skills, the Feature Map, the Linear mapping, the automation
  switches, the agent's project note.
- **Repository:** origin, default branch, Git access (Mend key or GitHub login; repositories may be
  on different hosts), dependency install command, its own `.mend/`.
- **`.mend/` belongs to each repository.** `.mend/mend.toml` in a repository describes that
  repository's services, setup and preview, and runs with that repository's directory as the working
  directory. Service names show as `<repository>/<service>`, and a service may wait on another
  repository's service by that name. `.mend/features.md` and `.mend/verify.md` are written per
  repository by the setup session. Which repositories make up the project is Mend's state, in the
  database, never a file in one of the repositories: membership is a fact about this Mend's
  adoption, and a repository cloned without Mend shouldn't list its siblings' private URLs.

### Workspace layout

- A single-repository project is unchanged: `/workspace/repo`, a Git repository.
- A multi-repo project's workspace has `/workspace/repo` as a plain directory holding one directory
  per repository, `/workspace/repo/<name>`. The harness starts in `/workspace/repo`, so every path
  and launch rule that names it keeps working. Mend writes `/workspace/repo/AGENTS.md` (and its
  `CLAUDE.md` link) listing the repositories, their branches and bases, and the project note. That
  file is the project-level context and isn't part of any repository.
- **As built:** the folder has a row of its own in `worktrees`, the set's root: `repository_id` is
  null, at most one per set. It is the worktree id the daemon's plain root registers its captures
  under, and `agent_sessions.root_worktree_id` names it. The agent's home and conversations are in
  its captures. Its lease is the set's: an executor claims it first and the repositories' after, and
  releasing or fencing it does the same to theirs. A set without a root has the single-repository
  layout. It gets one when it takes a second repository, never while an executor holds it, and keeps
  it.
- Projects added to a session stay at `/workspace/repos/<name>`.
- The Git transport binds to the set of hosts of the project's repositories, not to one origin host.

### Capture: depends on sealantd repository roots

sealantd captures one root today. A multi-repo worktree needs one capture engine per repository root
(sealantd ADR-0016), plus a plain workspace root for `/workspace/repo` itself (the generated note
and anything the agent writes beside the repositories). Each engine registers under its repository's
worktree id, the executor holds one lease per repository, and Mend's capture channel admits every
worktree id of the session's set (today it answers 409 `wrong-worktree` to any other).

There is no interim. ADR 0011's nested interim saves the files but gives no diff, checkpoint or
landing, and a multi-repo project without review isn't first-class. The ADR-0016 amendment (a
non-Git workspace root holding repository roots) is filed against sealantd with the `sealant` label,
and the SDK change against sealant (`plan.get` answers `repositories`).

The co-located store, which is deprecated, gets multi-repo projects only if it falls out of the
store code for free (one `git worktree add` per repository, one bind per directory). It isn't a
target.

### Starting work

- A new worktree creates a checkout in **every repository** of the project, each on `mend/<name>`
  from its own default branch. Capture 0 of each is the repository base's packs, which the store
  already holds, so the cost is one materialise per repository.
- "Start from" takes one branch name. Each repository that has it starts there, and the others start
  from their default branch. The composer says which: "Starts from `feat/x` in api and web, from
  `main` in sdk."
- A repository added to the project after a worktree was made joins that worktree at its next
  launch, from its default branch, with a line in the record. Removing a repository from the project
  is refused while a worktree has a live session or an unlanded change in it, and `force` names each
  change it drops.
- Choosing a subset of repositories per worktree is left for later. It saves materialising large
  repositories, and it breaks "every session sees the whole project". The setting would be a
  project's "Repositories in new worktrees: all, or chosen when starting".

### Review across repositories

- The Change view of a multi-repo worktree lists files grouped by repository: a repository heading
  with its branch, base and counts, then its files. A repository with no change folds to one line
  ("sdk · no changes").
- The range picker works on `set_ordinal`, so "checkpoint 3 to now" slices every repository at the
  same moment. A review slice stays per change. A multi-repo review opens one slice per changed
  repository, all from the same set checkpoints.
- Review comments keep their `change_id`, so their anchors still hold bare paths. When Mend sends a
  comment back to the session, it names the full path (`/workspace/repo/api/src/x.ts`).
- "Mend reads the change" reads the worktree's changes together, in one pass keyed by the set and
  the digest of every change, because the useful findings are often across repositories (an API
  changed, its client not). Each draft comment still belongs to one change. The tour can step across
  repositories.

### Landing across repositories

- Land… on a multi-repo worktree opens one dialog listing each repository with a change: a checkbox,
  the branch, the pull request's title (one shared title by default), and the target branch. Each
  repository lands as ADR 0007 says, independently.
- Mend adds a line to each pull request body naming the others ("Also in this worktree:
  `org/web#41`, `org/sdk#12`"), and updates it when a sibling pull request appears.
- No atomicity. If one repository's push is rejected, the others still land. The dialog and the
  record say exactly which landed: "api and web landed. sdk wasn't pushed: the remote branch moved."
  Land… again retries what didn't land.
- Automatic landing lands each changed repository after a completed turn, as it does today.
- The lump's pull-request colour with several pull requests: conflict if any has a conflict, else
  open if any is open, else merged once all are merged, else none. The session's tab lists each pull
  request on hover.
- Merging from a client stays per pull request. Mend never merges siblings together.

### Feature Map across repositories

- One map per project, as now. Discovery runs in one session that sees every repository. The prompt
  lists them, and runs `git ls-files` per repository.
- Evidence paths carry the repository (`api:src/routes/x.ts`), and code links use that repository's
  origin. A feature's `commit` becomes a map from repository to SHA.
- `Feature.repositories` today holds other project ids. It becomes the feature's repositories within
  the project. Links to other projects move to a separate "Related projects" field, kept as they
  are.
- The branch picker takes one branch name, applied as "Start from" above.

### Issue trackers

- The Linear mapping stays one team (and optional Linear project) per Mend project. With several
  repositories, that is the mapping people want: one product, one team.
- "Start change" from a Linear issue creates a worktree across every repository, as any new worktree
  does.
- Each pull request names the issue. Linear closes an issue when the first pull request whose body
  says "Fixes" merges, so Mend writes "Fixes" in the first pull request it opens and "Part of" in
  the others. The person can change that in the dialog.

### Combining projects

People who already run sibling repositories as separate projects (Mend, sealant and sealantd here)
need a way in:

- **Add repository…** adopts a repository into the project from a URL, as a project adoption does
  today, or from an existing project's store: a local clone of its bare repository, so nothing is
  fetched. The other project is untouched and can be removed later.
- **Move into project…**, which carries the other project's worktrees, sessions and history across,
  is a later step. It has to settle conflicting settings, secrets, Feature Maps and Linear mappings,
  and it can't be undone.

### Phases

0. **sealant and sealantd.** ADR-0016 repository roots, with the non-Git workspace root, built in
   sealantd; `plan.get` repositories in the SDK; one lease per repository. Mend's half: the capture
   channel admits a set's worktree ids.
1. **Data model, no behaviour change.** `project_repositories`, `worktree_sets`, backfill, every
   reader off `projects.store_path`/`origin_url`/`default_branch`.
2. **Repositories of a project.** API, `mend project repo add|list|remove`, the Repositories
   settings page, adoption into the project's store.
3. **Sessions across repositories.** Launch materialises every repository, plus the layout, the
   generated note, the multi-host Git transport, services per repository and the hot-pool
   fingerprint.
4. **Review.** The grouped Change view, set checkpoints, comments, and the combined read pass.
5. **Landing.** The multi-repository Land… dialog, cross-linked pull request bodies, the lump rule,
   Linear "Fixes"/"Part of".
6. **Feature Map.** Repository-qualified evidence and multi-repository discovery.
7. **Later.** Move into project…, the per-worktree subset, and the phone, VS Code and t3-gateway
   surfaces.

Phases 1 and 2 can land before phase 0. Phase 3 can't.

### What phase 3 leaves out

- Turn checkpoints, the Change view and landing cover the set's first repository until phases 4
  and 5. (Both are built.)
- Forks and rollbacks of a conversation are refused in a worktree with a root: both restore one
  repository's files to a turn's boundary, and the others would stay ahead of the conversation.
- A worktree has one preview and one set of resources. The first repository, in order, to declare a
  preview names it, and only the first repository's `[resource.*]` tables are read.
- The shared dependency cache holds the first repository's tree. The others install in the session.
- An added repository's `.agents/skills` are copied into the project's skills once, when it is
  added. A name the project has already keeps its skill, whichever repository or person it came
  from: skills are the project's, and the order repositories were added in shouldn't overwrite one.
- The co-located store works in the first repository only.

### Phase 4 as built

- A snapshot of a worktree flushes the executor once, then takes a checkpoint in every repository at
  one `set_ordinal`, stored together or not at all. This holds for every trigger, a turn's end, a
  review and a mark alike. A repository's first checkpoint is its base, at `set_ordinal` 0 whenever
  it joined, so "what this repository held at N" is its newest checkpoint at or before N.
- Opening a review on any of the worktree's changes slices them all from the same two moments, and
  answers them as `repositories`. A repository with nothing changed in the range has no slice.
- What Mend writes about the whole worktree is kept on its first repository's change: the tour, the
  read, tour and suggestion passes, their digest over every changed repository's diff, and the
  follow-up that carries the comments. That change is one to one with the set, so the pass is keyed
  by the set without tables of its own. Its stats, and the inbox's counts, are the whole worktree's.
- A tour stop names its repository beside its path. A draft is on the change of the repository it is
  about, which can be one with no changes.
- Going back to a checkpoint puts back every repository's files to that moment.
- The terminal dashboard, the phone and VS Code still review the first repository's change.
- Forks and rollbacks of a conversation are still refused in a worktree with a root.

### Phase 5 as built

- `POST /sessions/:id/land-worktree` lands each repository of the session's worktree in the
  project's order, one after the other, each through ADR 0007's landing with its own origin, git
  access, base and `change_landings` row. The rows made together share `together_id`, which is how
  the conversation says what they came to in one line. `POST /sessions/:id/land` still lands the
  first repository, for clients that know one.
- They land one moment: the first takes the worktree's checkpoint and the others land what they held
  at its `set_ordinal`, unless one's captures moved on since, and then it takes a new one.
- A repository with no change is left out. One whose last landing has everything answers
  `nothing new since the last landing`, which is no failure beside others that landed.
- The line naming the siblings has markers of its own inside Mend's section of the description.
  After each landing Mend reads the worktree's other open pull requests and writes only that line
  where it is out of date. One it can't write is logged, and the next landing tries it again. A
  closed pull request is not named, and one from a fork is never written to.
- Nothing stored which Linear issue a worktree is for, so Mend works it out: the issue attached to
  its change on the Feature Map, else a `linear.app` link in the request, else a key of the team the
  project is mapped to, in the title, the branch or the request. Any other key is ignored, because
  "Fixes" closes an issue. How a pull request names the issue is kept on its landing (`issue_key`,
  `issue_relation`), and later landings repeat it. A person can also leave the issue out.
- "Fixes" goes in the first pull request that really opened: when the first repository's push is
  refused, the next one says it.
- A conflict is what GitHub's `mergeable` said when Mend last asked (`pr_conflict`). Mend still
  never polls GitHub.
- Only worktrees of several repositories name siblings and an issue. A project of one repository
  lands as it did.
- The phone, VS Code, the t3code gateway and `mend agent` still land and show the first repository's
  change.

### Phase 6 as built

- The agent's prompt lists every repository with its folder, branch and commit, and an update gives
  each one's range: from the commit the map holds there to where the session starts. A repository
  the map has never read is read whole, and one that left the project is named so its features go.
- What was read is stamped with a list of commits, one for each repository, beside the single
  `commit` it always had, which is the first repository's. The list is absent in a project of one.
  Each entry has the repository's id and the name it had then, so a link still opens the right
  repository after a rename, and opens nothing once the repository has left.
- A file is saved as `api:src/routes/x.ts`. Mend also takes `api/src/routes/x.ts` and the full path
  in the workspace, and refuses a file that names no repository. One saved before the project had
  several stays bare and opens in the first repository. In a project of one, nothing is qualified.
- `Feature.repositories` holds ids of the project's own repositories, read from the feature's files.
  Migration 0264 moved every link to another project into `relatedProjects`, in the map and in the
  copy kept for Undo.
- An operation's or a query's repository is in its file, so the catalogue has no field for it. A
  query saved under its bare path is replaced when an update saves it with its repository.
- A change's scope and the check that its files haven't moved since a live check read every
  repository of the worktree.
- The phone starts discovery across the repositories and opens each file in its own. It has no
  branch picker: every repository starts from its default branch.

## Considered options

- **A project-level worktree with per-repository checkouts under it.** It is the truest naming. It
  re-keys every capture, change, checkpoint and landing table from the worktree to a new checkout
  id, against a sealantd design that already registers one engine per worktree id. Refused for
  `worktree_sets` above the rows that already exist.
- **A "project group" above today's projects.** It keeps each repository a project with its own
  settings, sessions and context, and adds a container. It is ADR 0011 with a list. The repositories
  wouldn't share context, settings or a Feature Map, and review would still be per project. Refused:
  it is what people have today, with a label.
- **The repository list in a file (`.mend/project.toml`) in one "home" repository.** It is reviewed
  like code, but it makes one repository special and puts the siblings' URLs in a file anyone with
  the repository can read. Refused. A home repository can still be chosen later for the generated
  note's order.
- **A symmetric layout at `/workspace/project/<name>`.** It is cleaner, and it breaks every launch
  rule, script and doc that names `/workspace/repo`. Refused while `/workspace/repo` can be the
  project directory.
- **Ship on ADR 0011's nested interim.** It is quick to dogfood, but a project whose second
  repository can't be reviewed or landed isn't the feature. Refused.

## Settled decisions

Yiannis approved the recommended option of each on 2026-12-27.

1. The data model is `worktree_sets` above per-repository `worktrees`, not a project-level worktree
   with checkouts.
2. Every repository of the project is in every worktree. A subset chosen per worktree is a later
   setting.
3. Combining projects starts with Add repository…. Move into project… comes later.
4. The lump colour rule for several pull requests: conflict if any has a conflict, else open if any
   is open, else merged once all are merged, else none.
5. Linked projects are retired into "add this project to every session".
6. There is no interim before sealantd repository roots.
