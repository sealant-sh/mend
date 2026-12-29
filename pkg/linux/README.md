# linux

The Linux calls of the host side of a microVM, behind one `shareable extern service Sys`:

- `spawn_monitor`: starts a monitor that belongs to no process of the caller's. A double fork
  puts a keeper under init; the keeper closes every descriptor of the caller's (pipes, locks),
  copies the monitor's output to the console file, which it keeps
  to 1 MiB and one older file as large (a guest's root can write to it without end), waits for it and writes how it ended to the
  exit file. So a node killed, or its whole process group, leaves the monitor running, and a
  later node, not its parent, still learns its status.
- Unix sockets with deadlines (`unix_listen`, `unix_accept`, `unix_connect`, `recv`, `send_all`,
  `close`) on plain descriptors. `std.sys.Unix` has them but is not `shareable`, and the
  `Runtime` service is.
- `disk_locked`: whether a process holds the open-file-description lock Cloud Hypervisor takes on
  a disk it runs.

Only `main` and tests provide it. The guest's own calls (mounts, vsock, power) are in
`apps/mend-guest/src/sys.c`, since they run in the guest.
