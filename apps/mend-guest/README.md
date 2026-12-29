# mend-guest

The daemon inside a workspace. It starts processes, keeps their output, and streams it to the
host over one socket: a Unix socket in a Docker container, or vsock port 1024 as PID 1 of a
microVM.

```sh
mend-guest serve --socket /run/guest.sock --state /var/lib/mend-guest [--journal-bytes N] \
    [--proxy-socket /run/mend/net/proxy.sock [--ca /.mend-ca.pem]]
mend-guest forward --listen 127.0.0.1:3128 --to /run/mend/net/proxy.sock
mend-guest vm                         # PID 1 of a microVM: the kernel runs `/init vm`
mend-guest selftest [--socket PATH]   # drives a guest over its socket, its own or a running one
mend-guest probe --socket PATH        # 0 answered, 3 refused, 1 unreachable
mend-guest probe --vsock CID:PORT     # the same from inside a microVM
mend-guest connect --socket PATH      # joins stdin and stdout to the socket, byte for byte
mend-guest connect --vsock PATH [--port N]  # the same through Cloud Hypervisor's vsock socket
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

## In a container: the way out

A container has no network of its own. With `--proxy-socket`, `serve`:

- **Starts the forwarder**, `mend-guest forward`, a process of its own, and starts it again a
  quarter of a second after it ends. It listens on `127.0.0.1:3128` and joins each connection
  to a new one on the workspace proxy's socket, byte for byte, both ways, with a half-close
  passed on. It never reads what passes, so a program that dials the socket itself gets the
  same policy. Each direction holds at most 64 KiB; a side whose buffer is full is not read.
  It takes at most 1024 connections, as the proxy does (it raises its own open-file limit for
  that when the container allows), and closes more at once. A flood of connections here
  shares nothing with the control channel but the machine.
- **Points every process at it**, unless the process sets its own: `http_proxy`,
  `https_proxy`, `all_proxy` and their capitals to `http://127.0.0.1:3128`, `no_proxy` and
  `NO_PROXY` to `localhost,127.0.0.1,::1`, and `NODE_USE_ENV_PROXY=1` for Node's `fetch` and
  `https` (Node 22.21 and 24 or later). Also in `/etc/profile.d/mend-proxy.sh` for login
  shells. curl, git, pip and Python's `urllib`, npm, apt, cargo, Go programs and Codex read
  them. **A program that ignores them reaches nothing**: SSH, ping, plain UDP, or a tool told
  to use no proxy. In a microVM the host's rules send such a program to the proxy instead.
- **Trusts the workspace CA** in `--ca`, as in a microVM (below). A CA it cannot read or write
  stops the guest: the container ends and its launch fails.

## As PID 1 of a microVM

The node's boot disk holds this program as `/init` and nothing else. `vm`:

1. **Settings.** Connects to the host (CID 2) on vsock port 1026, the boot channel, for its
   hostname, the wall clock and the stop grace (`guestproto.Boot`), within 30 s. They hold no
   secret, and the kernel command line holds none either.
2. **Layout** (`vm.blood`, `layout()`): the image `/dev/vdb` read-only on `/mnt/image`, the data
   disk `/dev/vdc` on `/mnt/data`, an overlay with its upper layer on the data disk, `/proc`,
   `/sys`, `/dev`, `/dev/pts`, `/dev/shm`, `/run`, `/tmp` and cgroup2 in it, the data disk moved
   to `/run/mend/data` (0700), and `pivot_root` into the overlay. It never formats or repairs a
   disk: ext4 replays its own journal, and a disk that cannot be mounted stops the boot.
3. **Network.** When the host gives one (`guestproto.Net`), `eth0` gets its address and a default
   route through the host end, `/etc/resolv.conf` names the host end, and IPv6 is off. The
   workspace CA is added once to each roots bundle the image has (Debian's, RHEL's, Alpine's),
   kept as `/etc/mend/ca.pem` and in `/usr/local/share/ca-certificates` (so a rebuild of the
   roots keeps it), and every process gets `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`,
   `REQUESTS_CA_BUNDLE` and `PIP_CERT` unless it sets them (also in `/etc/profile.d`). The image's
   own roots stay. The guest never gets the CA's key or a secret. A network that cannot be
   brought up stops the boot. The guest sets no proxy variable: every connection goes to the
   workspace's proxy because the host's rules send it there.
4. **Serves** on vsock port 1024, taking connections from CID 2 alone: a process in the machine,
   root included, is refused whatever address it uses. The power button (`KEY_POWER` on any
   `/dev/input/event*`) stops it as SIGTERM does, with the host's grace. `lo` is up.
5. **Stops** every process left (TERM, then KILL), syncs the data disk, remounts `/` and the data
   disk read-only, reports `Down { synced, read_only }` on the boot channel and the console, and
   powers off.

A guest that cannot boot says why on the console and on the boot channel (`Failed`), and powers
off. The vsock, mount and power calls are in `sys.c` too: musl has no `<linux/vm_sockets.h>`, so
the vsock address is written out there.

## Layout

| File | What |
| :--- | :--- |
| `src/daemon.blood` | The event loop: one thread, epoll, every descriptor non-blocking. |
| `src/vm.blood` | PID 1 of a microVM: the boot channel, the layout, the power-off. |
| `src/journal.blood` | The journal index and what a reader gets next. Pure. |
| `src/journal_tests.blood` | Its tests and the `verify` model of readers that disconnect anywhere. |
| `src/users.blood` | `/etc/passwd` and `/etc/group` lookup. Pure. |
| `src/net.blood` | The network of a guest in a microVM, the trust of the workspace CA, and a container's proxy variables. |
| `src/forward.blood` | The forwarder of a container: `127.0.0.1:3128` to the proxy's socket. |
| `src/sys.c`, `src/sys.blood` | The Linux calls: fork and exec, PTYs, signals, epoll, sockets. |
| `src/client.blood`, `src/selftest.blood` | A blocking client and the end-to-end check. |
| `check-containers.sh` | The static build's selftest in Alpine and Debian, as a child and as PID 1. |

The messages are in `pkg/guestproto` and the frames in `pkg/wire`.
