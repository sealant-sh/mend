# Live copy: what the server says about a worktree's files

A tool that keeps a copy of a session's files on the person's machine (ADR 0029, "The live copy";
`mend acp` writes it) needs two things from Mend: a cue that the worktree's files moved, and a list
of what changed with enough to fetch and check each file. This file maps the server's side. The copy
itself, in `mend acp`, is not built yet.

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

## How to get to it (user POV)

- HTTP only, as a client reads it: the browser's own `/api/events` stream and API reads, signed in
  as anyone who sees the worktree. No page of the web app shows either yet.
- CLI, TUI, desktop, mobile, VS Code: none yet. `mend acp` (SLNT-1595) will.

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

## Gotchas

- A listing is pinned to the capture it names: read each file with that capture, not the current
  one, or a later capture can answer bytes the listing does not name.
- The listing reads the capture every read of the worktree takes: the head, or, when the head's git
  section failed verification, the newest capture below it that passed. `observation` says which.
- A worktree with no capture yet answers `StoreFailure` with
  `the worktree has no registered capture yet`, not an empty list.
- The pointer comes once per capture, not per write: several writes within 2 s are one capture.
