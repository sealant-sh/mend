# mend-guest

The daemon inside a workspace. It starts processes, keeps their output, and streams it to the
host over one socket. In Phase 1 it runs in a Docker container on a Unix socket. Later it is PID 1
in a microVM on vsock. The socket calls are all in `sys.c` (`mg_listen`, `mg_accept`,
`mg_peer_uid`), so vsock replaces those three and nothing else.

```sh
mend-guest serve --socket /run/guest.sock --state /var/lib/mend-guest [--journal-bytes N]
mend-guest selftest [--socket PATH]   # drives a guest over its socket, its own or a running one
mend-guest probe --socket PATH        # 0 answered, 3 refused, 1 unreachable
mend-guest connect --socket PATH      # joins stdin and stdout to the socket, byte for byte
```

`connect` is how a host reaches a guest in a container: `docker exec -i -u 0` runs it beside the
guest as root, and the host speaks the protocol over its pipes. The socket itself is never opened
to the container's other users.

## What holds

- **Journal first.** Output is written to a per-process journal under `--state`, then sent. A
  client attaches from the sequence after the last one it saw and gets the rest, with no gap and
  no repeat. The journal keeps two segment files, `--journal-bytes` in all (8 MiB by default).
  When a reader asks for output that was dropped, the `Attached` reply counts it and a `Gap`
  event comes first. Output that could not be stored also reads as a `Gap`.
- **Processes outlive clients.** Up to 64 clients can attach to any process.
- **Exit last.** `Exited` comes after the last output: once every stream reached end of file, or
  2 s after the process was reaped if something it left behind still holds a pipe. The guest is
  a subreaper, and PID 1 in a VM, and it is the only thing that waits for children. Its own get
  their status and every other child is reaped as an orphan.
- **Groups.** Each process starts in its own session. `Signal` goes to the group. `Stop` sends
  TERM, waits for the grace period, then sends KILL.
- **Slow clients.** Output is queued for a client only while it has less than 256 KiB unsent,
  and its requests are not read past 1 MiB unsent. A client that falls behind reads on from the
  journal. Neither the process nor other clients wait for it.
- **Peers.** The socket is 0600 from the moment it exists. A peer whose uid is neither the
  guest's nor root is closed on accept.
- **Files.** `WriteFile` writes up to 512 KiB as a given user, in a child that has become that
  user, so that user's own permissions decide what it reaches. A replace writes a new file beside
  the path and renames it over, so a link planted there is replaced, never followed. An append
  refuses a link. Missing parents are made 0700. Paths must be absolute with no `.` or `..`
  parts, and modes may not set the set-user-ID, set-group-ID or sticky bits. It is how a login
  goes in without ever being in an argument or the environment.

## Layout

| File | What |
| :--- | :--- |
| `src/daemon.blood` | The event loop: one thread, epoll, every descriptor non-blocking. |
| `src/journal.blood` | The journal index and what a reader gets next. Pure. |
| `src/journal_tests.blood` | Its tests and the `verify` model of readers that disconnect anywhere. |
| `src/users.blood` | `/etc/passwd` and `/etc/group` lookup. Pure. |
| `src/sys.c`, `src/sys.blood` | The Linux calls: fork and exec, PTYs, signals, epoll, sockets. |
| `src/client.blood`, `src/selftest.blood` | A blocking client and the end-to-end check. |
| `check-containers.sh` | The static build's selftest in Alpine and Debian, as a child and as PID 1. |

The messages are in `pkg/guestproto` and the frames in `pkg/wire`.
