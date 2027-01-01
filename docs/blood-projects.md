# A project changed: its name, a repository's address, and its deletion

SLNT-1799. Until now, a project could only be made, listed and shared. Its name and its repositories'
addresses never changed, and it could not be deleted. This page says how the three changes work
before any code for them is written. A **Question** marks something that is not decided yet.

## What is there to change

- A project is a row, `projects`, and its repositories are rows of their own, `repositories`: an
  ordered list of `url`s, each kept as it was typed, with `named_by` and `reach`. A session takes
  exactly one repository for now.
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

All three are for **the project's creator, or an owner who sees it**: `ShareProject`'s rule. They
are new `access` actions (`RenameProject`, `ChangeRepository`, `DeleteProject`), each with rows in
`decide`'s table and `access`-tagged tests. Each needs a sign-in, not a key, as `ChangeNetwork`
does: a key left on a laptop must not be able to point a project's pushes somewhere else, or
delete it. Each is written with its audit row in the same transaction.

**Question 1.** Should deleting be for owners only? A creator who is a member can delete their own
private project in this proposal.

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

For the **same** repository at another address: SSH to https, renamed on its forge, or moved to
another host. A different repository is refused: make a new project.

`POST /projects/{id}/repositories/{n}` `{url}`, and `mend project address <project> <url>`
(repository 1, the only one a session takes, unless `--repository N`).

### Checked first, as a new project's address is

`ProjectDraft`'s checks: not empty, at most `MAX_URL_BYTES`, no login in it (`holds_login`), not
SSH (`ssh_problem`). It must be the https form `forge.repo_url` reads. An address whose normal form
is the one it already has is `unchanged`, and nothing is written.

### The same repository, known by a shared commit

The server knows commits of the old repository: each session's base commit, kept as
`refs/mend/base/<session>` in the project's own repository, and each commit a landing pushed
(`landings.commit_id`). In order,
cheapest first:

1. **Nothing depends on the old address**: no session ever had a base commit, no landing pushed.
   Then there is nothing to prove, and the address changes. This is the case of a typo or an SSH
   address fixed right after the project was made, which is the case #2368 sends people to.
2. **An advertised tip is a known commit.** `git ls-remote` of the new address, through the
   address guard (`Dial.public_only`, and `--forge-host`), with the asker's own Git login for that
   host when they have one, or none. If any tip it advertises is a base commit or a landed commit,
   it is the same repository.
3. **The history holds a known commit.** The new address's default branch is fetched into the
   project's repository, under `refs/mend/probe/<change>`, commits only (`--filter=tree:0`, no
   tags), with a deadline and a byte bound. If any base commit is then reachable from it, it is
   the same repository. The probe ref is deleted either way.

If none of these proves it, the change is refused in words: "… shares no commit with this
project's sessions: if it is another repository, make a new project for it." If the new address
cannot be reached (401, 404, an address the guard refuses), the words say so, and nothing changes.

**Question 2.** When step 3 stops at its bound (a very large repository), should the change be
refused, or may the creator confirm it with `--confirm`? I'd refuse, and say to try again with a
Git login, which reaches the same history faster. A forced confirm is a door to "a different
repository" that the issue means to keep shut.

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
| Git bindings | Made from the current address; the lend key holds the URLs, so a change sends new ones (`ensure_git`). | The old address's binding goes, and the new one comes, with no login until asked (below). Under Restricted, a fetch from the old address is refused as not the project's. That is why `origin` follows. |
| Git consents | `(person, repository)`, held only while the URL is the one answered for. | They no longer match, so each person is asked again. |
| Checkpoints and diffs | Keyed by project id, against commits. | Unchanged: the same repository's commits. |
| Landing and export | Push to the current address. | Go to the new address. A branch landed before stays where it went. |
| Pull requests | Rows keep the normalized address they were opened on (`pull_requests.repository`). | Same forge host (a rename): the rows move to the new address in the same transaction, since the forge keeps the pull request. Another host: they stay, read as "on the project's old address", and `mend pr` says so instead of asking the old forge as if it were current. |
| The network policy | Only hosts and path prefixes. An owner may have allowed the new address's path by hand, as #2383's interim command tells them to. | Never edited by this change: that is the owner's, with its own revision and audit. The answer lists each rule whose host and path cover the old or new address, and `mend` prints the command that removes it: the repository is now the project's, fetched through its binding, so the rule only opens pushes to that path. |

**Question 3.** Should a consent carry over when the host stays the same (a rename on GitHub)? The
issue says to ask again, which I kept. Carrying it over would mean one consent reached a
repository its giver never saw named; asking again costs one answer.

### The words for a move, once an address can change

`repository_moved` (#2383) gets, in both modes:

- **Words:** "the repository moved to <address>. The project's creator or an owner can change its
  address to it."
- **Command:** `mend project address <id:…> <address>`.

The interim Restricted command, a path rule, goes. Under Standard there is then something to do
too, so the same words and command apply there. Events from before keep their old command, which
still works but opens more than the change would.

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
- **In one transaction:** the project row `FOR UPDATE` first, then each session in id order, each
  by `delete_session`'s own steps (the session, then its worktree, then its workspaces, as every
  writer locks them). It marks the project `deleted_at` and `deleted_by`, so it is hidden from
  every list at once and no new session can start in it. Each workspace is discarded on the
  removal ledger: the node removes it as it removes any, never around it. Audited as
  `project.deleted`, with how many sessions and how many workspaces were discarded, and no name.
- **What is left goes by itself.** Sessions purge as they do now (`purge_due`, `purge_session`).
  Retention keeps nothing of a deleted session, so the store's objects are doomed under the
  project's guard and deleted twice, a day apart. When the project has no session left to purge
  and no object in the store, a last step of retention's removes its repositories' rows, consents
  and policy (`ON DELETE CASCADE`), its checkpoint repositories on disk (`<repos>/<project>*.git`),
  and its sealed key (`project_keys`).
- **What stays:** the project row, as a tombstone (`deleted_at`, no name), because the session rows
  `purge_session` keeps and the audit rows name it; and the branches already landed or exported to
  the repository, which are the person's, as a session's deletion says.

**Question 4.** Should the project's sealed key go at once, at the deletion, rather than last? Then
whatever the store still holds is unreadable from that moment (crypto-shredding), and the purge only
reclaims space. Retention dooms by spans in the database and never reads an object, so I think it
can. I'd do that, if a check of retention's code confirms it.

## Where it shows

- **`mend project rename|address|delete`**, each on 4.1e's table of commands run as built, with
  `command_tests`' rule for any command the words print.
- **The project's page in the console:** name, address and delete, each showing the server's words
  as they come (4.2a).
- **`docs/blood-api.md`:** the routes, the new audit kinds, and the `repository_moved` change.

## Tests it owes

- **Plain:**
  - the `access` rows for the three actions;
  - the same-repository decision as a pure function of what the server knows (the base commits,
    the landed commits, the tips advertised, what the probe reached), one row per case above;
  - the node's `origin` rule: followed only from a known old address;
  - the words.
- **Store `db`:**
  - rename and address under their locks, with the history and audit rows;
  - delete's refusals and its transaction;
  - the last step of the purge, only once nothing is left.
- **Rig (`db`, CI):**
  - an address changed from the stand-in forge's `smart/moved/app` to `smart/open/app`, with a
    running session whose `origin` follows and a saved one restored with it;
  - a different repository refused;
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
