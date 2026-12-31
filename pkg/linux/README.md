# linux

The Linux calls of the host side of a workspace, behind one `shareable extern service Sys`:

- `spawn_monitor`: starts a monitor that belongs to no process of the caller's. A double fork
  puts a keeper under init; the keeper closes every descriptor of the caller's (pipes, locks),
  copies the monitor's output to the console file, which it keeps
  to 1 MiB and one older file as large (a guest's root can write to it without end), waits for it and writes how it ended to the
  exit file. So a node killed, or its whole process group, leaves the monitor running, and a
  later node, not its parent, still learns its status.
  The keeper is a fork of its caller that never runs a program of its own, so it keeps the
  caller's command line under init; it names itself `mend-keeper` (`PR_SET_NAME`) as it begins,
  and `mend server stop` (`find_parts`) leaves out what bears that name, rather than end it as a
  node and leave its monitor's output nowhere to go.
- Unix sockets with deadlines (`unix_listen`, `unix_accept`, `unix_connect`, `recv`, `send_all`,
  `close`) on plain descriptors. `std.sys.Unix` has them but is not `shareable`, and the
  `Runtime` service is.
- `disk_locked`: whether a process holds the open-file-description lock Cloud Hypervisor takes on
  a disk it runs.
- `start_jailed` (`netns.c`): the child that becomes a monitor in a user and network namespace of
  its own, with `tap0`, the proxy's listeners and nft's rules, a file tree of its own, and then the jail. See
  `apps/mend-runner`. It allocates nothing after fork.
- `listen_in`: the proxy's listeners bound again in the namespaces of a running monitor, through
  a pidfd, for a runner that adopts it.
- Descriptors between processes (`send_fds`, `recv_fds`, `recv_message`), the original destination
  of a redirected connection (`original_dst`), marked datagrams (`want_marks`, `recv_marked`),
  the process at the other end of a Unix socket (`peer_pid`) and whether it is in another user
  namespace (`peer_same_userns`), pidfds, `poll`, and `spawn_detached`, a
  process under init with its output appended to a file.

Only `main` and tests provide it. The guest's own calls (mounts, vsock, power) are in
`apps/mend-guest/src/sys.c`, since they run in the guest.
