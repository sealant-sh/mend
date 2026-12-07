# Live copy: what the server says about a worktree's files

A tool that keeps a copy of a session's files on the person's machine (ADR 0029, "The live copy";
`mend acp` writes it) needs two things from Mend: a cue that the worktree's files moved, and a list
of what changed with enough to fetch and check each file. This file maps both sides: the server's
event, listing and pinned reads, and the copy `mend acp` keeps in the tool's folder.

## Sub-features

- `live-copy-event`: `GET /api/events` carries
  `{"type":"worktree-capture","worktreeId":…, "projectId":…}` each time a capture becomes the head
  of the worktree's capture chain: one per capture, a few seconds after the session's files stop
  changing (sealantd captures after 2 s of quiet, at most every 10 s while they keep changing). It
  carries no content.
- `live-copy-listing`: `GET /api/worktrees/<id>/changed-files?from=start|base` answers
  `{ observation, from, files, skipped, truncated }`. `start` compares with the worktree's first
  capture (what it started from, a handoff's files included), `base` with its base commit. Each file
  has `path`, `status` (`added`, `modified`, `deleted`), `mode` (`100644`, `100755`, `120000`, null
  when deleted), `size`, `blob` and `previousBlob` (git blob ids) and `linkTarget` for a symbolic
  link. A rename is a delete and an add. `skipped` names submodules (`gitlink`), paths a raw read
  refuses or that are not UTF-8 (`path`) and links whose target is not text (`link`). `truncated`
  past 20,000 files.
- `live-copy-pinned-read`: `GET /api/worktrees/<id>/raw?path=<p>&capture=<observation.captureId>`
  serves bytes whose git blob id is the one the listing named.

- `live-copy-acp-folder`: `mend acp` (without `--no-mirror`) writes each file the session it started
  from a folder changes into that folder (from the checkout's top, wherever in it the tool opened):
  adds, edits, deletes, the executable bit and symbolic links, a few seconds after the agent's
  writes settle (a capture after 2 s of quiet, the listing, the download). A file the session puts
  back gets the folder's original. Files the handoff left behind are never written. State:
  `<git-dir>/mend/` (`mirror.json`, `originals/`, `kept/`, a lock), folders 0700, files 0600.
- `live-copy-kept`: before replacing or removing a file the person changed, the copy moves their
  version to `<git-dir>/mend/kept/<time>/<path>` and posts one tool call (`toolCallId`
  `mend-copy:<local id>:<n>`) titled `Kept your version of <path>`. A file the person changes that
  the session does not touch again stays.
- `live-copy-catch-up`: after a gap (the network, a sleep, `mend acp` killed) the next pass brings
  the folder level: on the next capture event, `resync`, a turn ending, every 15 s while a turn
  runs, or the copy's own retry (1 s doubling to a minute). A `session/load` in a folder whose
  `mirror.json` is the session's continues; a lock a dead process left is taken over.
- `live-copy-which-folders`: a loaded session copies only into a folder that already copies it or a
  clean checkout of its base commit (`from=base`); any other folder, a second copy into the same
  folder, or a folder that is no checkout gets chat only, said once in a `mend-copy:` tool call.

## How to get to it (user POV)

- HTTP only, as a client reads it: the browser's own `/api/events` stream and API reads, signed in
  as anyone who sees the worktree. No page of the web app shows either yet.
- A tool that drives `mend acp` (bb, Paseo, Zed): the folder the tool shows, its file list and Diff
  tab, and the copy's tool calls in the thread.

## Driving it with verify

Preconditions: the capture store (the default). A worktree with a session that wrote files.

- **Make the worktree.** The CLI batch `recipes/live-copy-sessions.json`:
  `mend run --project verify-fixture --name live-copy -- sh -c "printf 'one\n' > ONE.md"`.
- **Listen, then write.** Start the web recipe `live-copy`; once its log reads
  `listening on /api/events`, run the CLI batch `recipes/live-copy-write.json`, whose session waits
  60 s, prints `wrote at <ms>`, writes `TWO.md`, makes `ONE.md` executable, links `LINK.md` to it
  and removes `README.md`, then stays 30 s.
- **What the recipe checks.** A `worktree-capture` pointer naming the worktree and its project
  arrives; the `from=start` listing read on it lists `TWO.md` added (`100644`, 4 bytes), `ONE.md`
  added (`100755`), `LINK.md` added (`120000`, `linkTarget` `ONE.md`) and `README.md` deleted; each
  listed regular file read with `raw?capture=` hashes to its listed blob; `from=base` answers;
  `from=yesterday` is refused with 400.
- **Proof.** The recipe's `steps.log` (each pointer with its arrival time in ms, the listing's
  capture and registration time, each blob comparison) and the capture `changed-files-start`. The
  write batch's `01-write.stdout` holds `wrote at <ms>`: the pointer's arrival minus that is how
  long the cue took.

- **The copy, end to end.** It needs a real agent turn, so it runs where `acp.chat` runs: the
  scripted client `.agents/skills/verify/scripts/acp-client.mjs` checks `live-copy-acp-folder` (how
  long `acp-proof.txt` takes to land after the turn's last write), `live-copy-kept` (a local edit
  before the session's edit) and `live-copy-catch-up` (a process killed mid-command, then the
  session loaded again) beside its chat steps; `observations.json` has each with its numbers.
- **The copy, in tests.** `packages/acp/test/mirror/` runs the reconcile on real git checkouts
  against a memory Mend, a crash injected after every file system change included.

## Gotchas

- A listing is pinned to the capture it names: read each file with that capture, not the current
  one, or a later capture can answer bytes the listing does not name.
- The listing reads the capture every read of the worktree takes: the head, or, when the head's git
  section failed verification, the newest capture below it that passed. `observation` says which.
- A worktree with no capture yet answers `StoreFailure` with
  `the worktree has no registered capture yet`, not an empty list.
- The pointer comes once per capture, not per write: several writes within 2 s are one capture.
