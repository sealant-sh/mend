# A project changed: its name, a repository's address, and its deletion

SLNT-1799. Until now, a project could only be made, listed and shared. Its name and its repositories'
addresses never changed, and it could not be deleted. This page says how the three changes work
before any code for them is written. What was open on it is decided (the orchestrator's answers,
2027-01-01).

## What is there to change

- A project is a row, `projects`, and its repositories are rows of their own, `repositories`: an
  ordered list of `url`s, each kept as it was typed, with `named_by`, `reach` and a `name`
  (docs/blood-repositories.md). A session of several repositories is refused until they are offered (docs/blood-repositories.md).
- **Names are never a key.** Checkpoint repositories (`<repos>/<project>.git`), store objects
  (`projects/<project>/…`) and landing branches (`mend/<name>`) are all named by ids. Commands the
  server's words print name a project as `id:` and eight characters of its id (#2383), so a rename
  changes what lists and pages show, and nothing else.
- **A repository's address is read at each use.** Each turn sends the project's current first
  repository (`ToNode.Run{repo}`). Landing and export push to its current address, and the Git
  bindings are made from it (`gitlend.git_now`). What keeps the old address is listed below.
- **Nothing deletes a project.** Deleting a session exists (`retention.blood`: preview, confirm,
  discard on the removal ledger, purge). Deleting a project is every one of its sessions deleted
  that way, then what the project itself holds.

## Who

Three new `access` actions, each with rows in `decide`'s table and `access`-tagged tests, and each
written with its audit row in the same transaction:

- **`RenameProject`**: the project's creator, or an owner who sees it (not `ShareProject`'s rule,
  which is an owner's alone). A key is enough, as it is for `share`: a rename changes what lists
  show, and nothing else.
- **`ChangeRepository`**: the same people, signed in (`needs_sign_in`), as `ChangeNetwork` is: a key
  left on a laptop must not be able to point a project's fetches and pushes somewhere else.
- **`DeleteProject`**: signed in too. Its creator, while every session in it is theirs; otherwise an
  owner who sees it. A shared project holds other people's sessions, and a member does not delete
  those. The preview says how many sessions are other people's, and whose.

## Rename

- `POST /projects/{id}/name` `{name}`, and `mend project rename <project> <name>`. The name is
  checked as a new project's is (trimmed, 1 to 200 bytes). Names stay non-unique, as they are now.
- The summaries' trigger on `projects.name` already moves every list that shows it.
- Audited as `project.renamed`, with no name in its detail. The audit log never holds a name it
  need not, as `project.network_changed` holds no host.
- Old events keep the old name in their words. Their commands name the project by `id:`, so they
  still work. Names in words older than #2383 also still work, through `pick_project`, until a
  rename.

## A repository's new address

For a repository at another address that **shares history** with the old one: SSH to https,
renamed on its forge, moved to another host, or a fork the project moves to. A shared commit is all
that is known: it tells an unrelated repository apart, not the same repository from a fork of it, so
nothing here (the page, the answer, the words) says more than "shares history with". A repository
that shares none is refused: make a new project.

`POST /projects/{id}/address` `{url, repository}`, and `mend project address <project> <url>`
(repository 1, the only one a session takes, unless `--repository N`).

### Checked first, as a new project's address is

`ProjectDraft`'s checks: not empty, at most `MAX_URL_BYTES`, no login in it (`holds_login`), not
SSH (`ssh_problem`), and with its scheme or an absolute path (`scheme_problem`: a bare
`host.tld/path` is refused with the https address meant, `meant_url`, and a relative path with the
rule). It must be the https form `forge.repo_url` reads. An address whose normal form
is the one it already has is `unchanged`, and nothing is written.

### Shared history, known by a shared commit

The server knows commits of the old repository: each session's base commit, kept as
`refs/mend/base/<session>` in the project's own repository, and each commit a landing pushed
(`landings.commit_id`). In order,
cheapest first:

1. **Nothing depends on the old address**: no session said a base commit, none may still, and no
   landing pushed. Then there is nothing to prove, and the address changes. This is the case of a
   typo, an SSH address, a private repository with no login or one that moved, fixed right after
   the project was made or after a session failed on it, which is the case #2368 sends people to.
   A base may still come while a session that is not deleted, with none said, has a turn that
   went out and has not settled (`sending` or `running`; one still `queued` never went out): it
   may be cloning the old address now. The change is then refused in words ("the histories
   cannot be compared yet … ask again once the turn has ended, or stop it first"). A node says a
   session's base as soon as its workspace is open with a turn to run (`Base`, with a store or
   without), not only when the agent ends the turn, so a turn that fails, that the agent refuses,
   or whose agent goes away has said it too. A clone that failed says none, and its turn settles
   failed: nothing came from that address. What is left: a node lost for good between the clone
   and that first word, in a window of milliseconds; its workspace went with it, and nothing of
   it reads the old address again.
2. **An advertised tip is a known commit.** `git ls-remote` of the new address, through the
   address guard (`Dial.public_only`, and `--forge-host`), with the asker's own Git login for that
   host when they have one, or none. If any tip it advertises is a base commit or a landed commit,
   it shares history.
3. **The history holds a known commit.** Every branch of the new address (`refs/heads/*`) is
   fetched, commits only (`--filter=tree:0`, no tags), into a bare repository made for the check
   and deleted on every way out, never the project's own repository on the server, whose partial
   objects and promisor config would follow it. It is bounded in time and in bytes: git has no flag
   for the bytes, so it runs under `RLIMIT_FSIZE`, and the pack is one file. A known commit that
   the repository then holds is in the fetched history: one `cat-file --batch-check` asks for them
   all, with `GIT_NO_LAZY_FETCH` so nothing is fetched to answer it.

If none of these shows it, the change is refused in words: "… shares no history with this
project's sessions: if it is another repository, make a new project for it." If the new address
cannot be reached (401, 404, an address the guard refuses), the words say so, and nothing changes.
Step 3 runs the server's own git, which a server has only with a store: on one that keeps no saves,
the change is refused with those words whenever step 2 did not show it. When step 3 stops at its
bound (a very large repository), the change is refused as well, with no
confirm that forces it: the words say that it could not be shown in time, and that a Git login for
the host, if the person has none, lets the check reach the history faster.

A history rewritten on the forge (a force-push over everything) shares no commit and is refused.
That is what it is: another history.

### Written under the project's lock

In one transaction: the project row `FOR UPDATE`, then the repository row. It sets `url`,
`named_by` (the asker), `reach = 'unknown'`, and keeps the old normalized address in a new table,
`repository_addresses (repository_id, url, until)`. What the node and the forge rows below read is
that history. Audited as `project.repository_changed`, with the host kept or changed and never a
path.

It is refused while a landing of the project is pushing, as a session's deletion is: the push would
go to one address or the other, depending on timing.

### What keeps the old address, and what happens to it

| What | Now | After the change |
|---|---|---|
| A running workspace | Its record keeps the repository it was made with (`kept_by`). Its `origin` is the old address. | The next `Run` carries the old addresses (`repo_was`, nodeproto next). The node sets `origin` to the new address only where `origin` is one of them, updates the record, and the session says so: "the project's repository is at <new address> now; this workspace's `origin` follows it." An `origin` the agent or the person changed is left alone. |
| A saved session | Its next workspace restores from saves, and the `.git/config` in them holds the old `origin`. | The same rule, right after the restore and before anything runs. |
| Git bindings | Made from the current address; the lend key holds the URLs, so a change sends new ones (`ensure_git`). | The old address's binding goes, and the new one comes, with no login until asked (below), before the next turn's `Run`. The node puts a changed set in the proxy at once, with an agent up between turns too (`sync_git` in `pump_run`), so that turn and every fetch after it go through the new binding. Only a failed try of the same set waits before the next (`Tried`, 15 s): a second change within seconds of the first is never held back by it. The network policy and a login taken back from an idle workspace's proxy go by the same rule. Under Restricted, a fetch from the old address is refused as not the project's. That is why `origin` follows. |
| Git consents | `(person, repository)`, held only while the URL is the one answered for. | They no longer match, so each person is asked again, on the same host too: the new address may be a fork, and a login would push to a repository its owner never agreed to. |
| Checkpoints and diffs | Keyed by project id, against commits. | Unchanged: the commits they name stay in the project's own repository. |
| Landing and export | Push to the current address. | Go to the new address. A branch landed before stays where it went. |
| Pull requests | Rows keep the normalized address they were opened on (`pull_requests.repository`). | They move to the new address only when the forge itself says the old address is the new one now: its API answers the old path with the new repository's id, or redirects to it. A fork on the same host is another repository, whose #7 is someone else's #7. Otherwise they stay, read as "on the project's old address", and `mend pr` says so instead of asking the old forge as if it were current. |
| The network policy | Only hosts and path prefixes. An owner may have allowed the new address's path by hand, as #2383's interim command tells them to. | Never edited by this change: that is the owner's, with its own revision and audit. The answer lists each rule whose host and path cover the old or new address, and `mend` prints the command that removes it: the repository is now the project's, fetched through its binding, so the rule only opens pushes to that path. |

### The words for a move, once an address can change

`repository_moved` (#2383) gets, in both modes:

- **Words:** "the repository moved to <address>. The project's creator or an owner can change its
  address to it."
- **Command:** `mend project address <id:…> <address>`.

The interim Restricted command, a path rule, goes. Under Standard there is then something to do
too, so the same words and command apply there. Events from before keep their old command, which
still works but opens more than the change would.

## A new project's address, looked at first

`POST /projects/check-address` `{url}` looks at an address before a project is added with it, and
changes nothing. After `scheme_problem` and the rest of `url_problem`, one look at the address's
advertisement, through the address guard as every call to a forge goes, with the asker's own Git
login for its host when they have one, in one of their forge slots (`FORGE_SLOTS`), within
`CHECK_MS` (4 s). What it found (`api.AddressCheck.reach`, `forge.check_reach`):

- `readable`: git answered.
- `private`: 401, 403 or 404 with no login. A forge answers a private repository and a missing one
  alike, so it says only that a Git login for the host is needed.
- `not_found`: the same with the person's own login, which reads nothing there.
- `unreachable`: no answer at all (no address for the name, no connection, a certificate, the
  guard), with which.
- `unclear`: no answer within `CHECK_MS`, or one that is not git's. Never taken as anything else.
- `local` (a path) and `unchecked` (not an https address of a named host, or a server that keeps no
  logins): nothing to look at.

Adding (`POST /projects`) does not look, for every client as before. The console looks first and
asks before adding when the look says `not_found` or `unreachable` ("Add anyway": a repository may
not be made yet, or its server offline); a `private` or `unclear` project is added, and its page
says so once, with the link to Git logins. `mend project add` looks, adds all the same, and says
what it found, with `mend connect github|gitlab --host HOST` for a private one.

## Delete

- `GET /projects/{id}/deletion` says what would go, with a code. `POST /projects/{id}/deletion`
  `{code, discard_unsaved}` does it. `mend project delete <project> [--confirm CODE]
  [--discard-unsaved]`, shown first as `mend session delete` is.
- **What would go:** each session (how many, how many running), each workspace whose work is not
  saved, the checkpoints, and the store's bytes. The words are `delete_words`' for each session,
  summed.
- **Refused while** a turn runs or a landing is open in any of its sessions (`DELETE_BUSY`,
  `DELETE_LANDING`), or while a workspace holds work that is not saved, by the removal ledger's
  evidence, unless `discard_unsaved`. Also refused when the code is stale: the project changed
  since it was shown.
- **In one transaction:** each session's row in id order first, then the project row `FOR
  UPDATE`, then the list of sessions read again: one started between the two is one the code did
  not name, and the deletion answers `changed`. A person's action on a session locks the session,
  then the project for share (`hold`), so this order never waits on one the other way round. Then
  each session's worktree and workspaces, and each session by `delete_session`'s own steps, with
  its own words of what went with it. It marks the project `deleted_at` and `deleted_by`, so it is
  hidden from every list at once and no new session can start in it. Each workspace is discarded
  on the removal ledger: the node removes it as it removes any, never around it. Audited as
  `project.deleted`, with how many sessions and how many workspaces were discarded, and no name.
- **What is left goes by itself.** The server's own repositories of the project on disk
  (`<repos>/<project>.git`, `-sha256.git` and each session's `-s-<session>`) hold its code as
  plain git objects, so they go at retention's first look after the deletion
  (`projects_repos_due`, `repos_removed_at`), not with the purge: no landing is open and every
  session is deleted, so nothing needs them, and a machine that never comes back does not keep
  them. They are removed with the project's derive slot held, so no checkpoint of it is being
  made as they go. A checkpoint that starts after cannot make one again: `make_checkpoint` opens
  the project's key before it makes a repository, and the key is gone. A directory that cannot be
  listed, or a repository that cannot be removed, is tried again at the next look. Sessions purge
  as they do now (`purge_due`, `purge_session`). Retention keeps nothing of a deleted session, so
  the store's objects are doomed under the project's guard and deleted twice, a day apart. When
  the project has no session left to purge, no object in the store, no pack but in its final state
  (`gone` or `lost`), and no deletion still to come (each key is deleted twice, the second a day after
  the first, so this is a day after its last machine answered at the soonest), a last step of
  retention's removes the repositories on disk once more, then its repositories' rows, consents
  and policy, its variables, its checkpoint cache, what is left of its key, and the store's rows of its
  packs, directories, candidates and uploads: every row that names it but its own, a tombstone, and its
  sessions' own rows.
- **Its variables and secrets go at once** too, in the deletion's transaction
  (`drop_project_env`): no workspace is given them again, and no sealed secret of it is left.
- **The sealed key goes at once,** in the deletion's transaction, so whatever the store still holds
  is unreadable from that moment (crypto-shredding), and the purge only reclaims space there. The
  server's repositories on disk are not sealed: they are unreadable only once retention's first
  look after the deletion has removed them, above. The code
  bears it out:
  - nothing of retention's sweep, doom, trash or store deletion opens an object: it dooms by spans
    in the database, and deletes by name;
  - a node still holding a workspace of the project finishes its removal without the key: a
    discarded workspace is removed with no save, and everything the server does for it is SQL.

  One thing had to change for it. The server made a project's key whenever it found none, so a
  late lease, register or restore from such a node would have made the deleted project a new one.
  It never makes one for a deleted project now (`store.project_key_gone`). Those calls answer as
  for a key that does not open, and end with the workspace's removal.
- **What stays:** the project row, as a tombstone (`deleted_at`), because the session rows
  `purge_session` keeps and the audit rows name it. It keeps its name if the project was shared,
  so the activity page says which project an owner deleted for the people who saw it. It drops the
  name if the project was private: nobody else saw it, as for removed people in #2379. The
  branches already landed or exported to the repository also stay: they are the person's, as a
  session's deletion says.
- **What someone in the project sees** when it is deleted while their page is open: each session
  gets `session.deleted`, whose words say the project was deleted, and by whom ("Ada deleted the
  project; its sessions are deleted."). Then its stream ends. The console shows those words where
  today it says "The session was deleted.", and its page then reads as a session that is gone.
  `mend attach` and a `mend` following a turn print the words and exit, where today they pass
  over `session.deleted` and go on waiting. That gap is the delete PR's to close, for a session's
  own deletion too.

## Where it shows

- **`mend project rename|address|delete`**, each on 4.1e's table of commands run as built, with
  `command_tests`' rule for any command the words print.
- **The project's page in the console:** name, address and delete (4.2a). Each project listed says
  what its reader may do to it, decided as each change is (`may_rename`, `may_change_address`,
  `may_delete`), and no control is offered without it; the access walk checks each against
  `decide`.
  - **Rename** opens a name field in place. **A new address** is asked on the repository's row; a
    refusal is said in the console's words around the address as typed, with the way to connect a
    Git login where one would let it be read; the rules of the network policy the answer names are
    listed, with a button that opens the policy's change, where each is removed (an owner's).
  - **Delete** reads the preview in a dialog: what goes, with its variables and secrets; what isn't
    touched ("The repository itself isn't touched: branches and pull requests already pushed
    stay."); each session from the preview's `each`, those with changes never pushed first, at most
    eight in a scroll of their own, then "And N more, M with changes never pushed"; other people's
    sessions; work not saved, with a switch, never on by default, that must be on; and the
    project's name to type. The preview's `code` goes with it, so the deletion is of what was shown;
    `changed` reads it again in place. A project that can't be deleted now names the session, linked
    to its page, with Check again. The person lands on Projects, told "Deleted checkout and its 3
    sessions.", with focus there.
  - **`unlanded`** (`store.session_unlanded`): a session's latest checkpoint's files differ from
    where it started (`files`) and from the tree its last landing was made from (pushed, or
    `nothing` new), and no export was asked after that checkpoint; a session with turns and no
    checkpoint made is one the store cannot tell of, so it has them. Never from its saves.
    `mend project delete` lists those sessions first, with "has changes never pushed".
- **`docs/blood-api.md`:** the routes, the new audit kinds, and the `repository_moved` change.

## Tests it owes

- **Plain:**
  - the `access` rows for the three actions;
  - the shared-history decision as a pure function of what the server knows (the base commits,
    the landed commits, the tips advertised, what the probe reached, whether it hit its bound),
    one row per case above;
  - who may do each: a creator deleting a project with another person's session is refused, an
    owner is not; a rename by key;
  - whether pull requests move: only on the forge's own word that the old path is the new
    repository;
  - the node's `origin` rule: followed only from a known old address;
  - the words.
- **Store `db`:**
  - rename and address under their locks, with the history and audit rows;
  - delete's refusals and its transaction, the tombstone's name kept for a shared project and
    dropped for a private one, and the key gone at once;
  - the last step of the purge, only once nothing is left.
- **Rig (`db`, CI):**
  - an address changed from the stand-in forge's `smart/moved/app` to `smart/open/app`, with a
    running session whose `origin` follows and a saved one restored with it;
  - a repository sharing no history refused;
  - a person following a session of a project an owner deletes sees the words, and their stream
    ends;
  - a project deleted with a workspace not saved: refused, then deleted with `--discard-unsaved`,
    and everything gone from the store and the disk by the end.
- **The built `mend`:** `mend project rename`, `address` and `delete`, pasted from the words where
  the words give them.

## Order

1. Rename: small, with the `access` actions and the CLI's lookup.
2. A repository's new address: the check, the history table, the node's `origin` rule (a
   nodeproto version), the forge rows, and the words for a move.
3. Delete, on the removal ledger, and its purge.

Each is a PR of its own.
