# guesthost

The host side of the guest protocol, over any byte stream. `caps: []`.

- `Stream` is the transport: `send` all of some bytes, `recv` what arrives within a time. A relay's
  pipes (`runtime.Channel`), a Unix socket or a vsock connection each implement it.
- `Conn<S>` frames calls with `wire`, matches each reply to its call by id, and keeps the events
  that arrive meanwhile, in order, for `next`. `next_for(name)` reads one process's events and
  keeps every other process's queued for whoever reads next. The queue holds at most 4,096
  events or 16 MiB of output; once full, nothing more is read and the reader gets `Backlog`. `start` reports a name that exists as `Already`, so
  a caller that lost a reply can try again. `write_file` sends a file of any size in
  `guestproto.MAX_FILE` pieces, and `write_input` waits while a process's input is full.
- `Follow` is pure: one reader of one process. It delivers each sequence once, drops the repeats
  a resume from an earlier point brings, counts gaps, and refuses an event past the next sequence
  with no gap before it. A reader that keeps `Follow.next` with what it delivered resumes after a
  reconnect or a restart of its own program with `Follow.attach()`.

A `Gap` means output was lost. For a process whose output is a conversation, such as Codex's JSON
lines, that conversation cannot be read on, and `mend-node` reports it as broken.

`saves.blood` is the host's side of a workspace's saves: `keep`, `save` (a final one stops every
process until `thaw`), `saves`, `restore`, and `copy_save`, which moves a save's manifests and packs
from one guest's store to another's a part at a time.
