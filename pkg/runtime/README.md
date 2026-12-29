# runtime

The `Runtime` service: what a node uses to run a workspace. It says what a workspace is (an id
the caller picks, an owner, an image, a state) and nothing about containers or virtual machines,
so the microVM runtime can provide the same service.

| Operation | What it promises |
| :--- | :--- |
| `prepare(image)` | The image is here, and its id says which content it is. |
| `launch(spec)` | The workspace `spec.id` exists and its guest runs. Repeating it, after a crash or a lost reply, finds the first one and never makes a second. |
| `inspect(id)` | The workspace as it is now, or `None`. |
| `stop(id, grace_ms)` | The guest stops, and every process in it. Files stay. |
| `list()` | Every workspace this owner has here: what a restarted node finds. |
| `remove(id)` | The workspace and its files are gone. Removing one that is gone succeeds. |
| `connect(id)` | A byte stream to the guest, a `Channel`, for `guesthost.Conn`. |
| `tend(id)` | The workspace's network goes on: its proxy's lease is renewed, and a proxy or runner that is gone is started again. |

A runtime acts only for its owner. Something under a workspace's name that is not the owner's is
reported as `NotOurs` and left alone.

`Channel` is a relay process's standard input and output, and implements `guesthost.Stream`.

## runtime.docker

`Runtime.Docker(Config { program, owner, root, sockets, egress })` runs each workspace as one
container:

- named `mend-<owner>-<id>`, so Docker's unique names make a retried launch find the first
  container, and labelled `sh.mend.workspace`, `sh.mend.owner`, `sh.mend.image` and
  `sh.mend.net=proxy`. Every operation reads the labels first and touches nothing whose owner
  label is not its own.
- whose main process is a static `mend-guest serve`, put in between `create` and `start`. The
  image needs nothing from Mend. It goes in as a tar on `docker cp -` that makes it root's,
  mode 0755: `docker cp` of a path keeps this machine's owner, which in a container is often
  the agent's own uid, and the agent could then replace what root runs.
- running as root with every capability dropped except `SETUID`, `SETGID` and `KILL`, which the
  guest needs to run processes as another user and signal them, and `DAC_OVERRIDE`,
  `CHOWN` and `FOWNER`, with which it saves every file of the workspace whatever its mode and gives
  what it restores to the workspace's user, and with `no-new-privileges`. A process the guest starts
  as another user keeps none of them; one it starts as root has them all. `DAC_READ_SEARCH` is never
  given: with it, root inside opens any file of this machine by its handle.
- reached by `docker exec -i -u 0 <container> /.mend-guest connect`, a relay that joins its
  standard streams to the guest's socket. The socket stays `0600` root in a `0700` directory,
  and the guest refuses any other uid, so the agent's user cannot reach it.

### The network

- **None of its own.** `--network none`: the container has `lo` and nothing else, so no rule
  can be missing in the open direction, and the node needs no root and no firewall.
- **One way out.** `<sockets>/<name>/out` is mounted read-only at `/run/mend/net`. It holds one
  thing, `proxy.sock`, mode 0666: the explicit proxy of the workspace's own `mend-egress`, run
  through `egress.node` as for a microVM, outside the container. The admin socket is beside the
  mounted directory, and the proxy's config, CA key and log are under `<root>/<id>`, all in
  directories only this user enters. Nothing else of this machine is mounted.
- **The forwarder.** `mend-guest` listens on `127.0.0.1:3128` in the container and joins each
  connection to the socket, byte for byte (see `apps/mend-guest`). Every process gets
  `HTTP_PROXY` and the rest pointing there, unless it sets its own. **A program that ignores
  proxy variables reaches nothing in a container**, where in a microVM the rules send it to the
  proxy anyway. SSH, raw UDP and ping are among those.
- **The CA** goes in as `/.mend-ca.pem`, root's, mode 0644, and the guest trusts it as in a
  microVM. Its key never leaves this machine.
- **Access** is written to `<root>/<id>/access.json` before the container is made, so a node
  that restarts gives the proxy the same policy. A container whose record is gone gets no proxy,
  and so no network.
- `launch` starts the proxy before the guest; `connect` and `tend` bring back a proxy that is
  gone, and `tend` renews its lease; `stop` ends the proxy, and `remove` ends it and removes its
  files, also when the container went first.
- **Made before.** A container without `sh.mend.net=proxy` was made before this, and keeps
  Docker's own network until it is removed and made again. `Workspace.open_network` says so,
  and the node tells the person once.
- The bind mount is a path on the Docker daemon's machine: a node and a remote `DOCKER_HOST`
  cannot run workspaces together.

### Why the `docker` program and not the Engine API

Reaching the guest is the deciding part. `docker exec -i` gives the relay plain pipes. Through
the Engine API, an exec attach is an HTTP connection upgrade on the Unix socket, followed by
Docker's multiplexed stream framing, and Blood's `http` client dials TCP only, so we would write
our own HTTP/1.1 client and hijack handling first. The program also follows `DOCKER_HOST`,
contexts, rootless sockets and registry credential helpers without code here.

What it costs: one process per operation (tens of milliseconds), and errors as text. Every query
uses a `--format` template we control, and the only error text read is Docker's "No such" and
"Conflict". `$MEND_NODE_DOCKER` can name another program, which is how the tests stop mend-node
between `docker create` and its answer.

## runtime.vm

`Runtime.Vm(Config { owner, root, sockets, kernel, guest, ... })` runs each workspace as a
microVM, through any `vmm.Vmm` (`vmm.ch`'s Cloud Hypervisor, or `vmm.marrow`). Three disks, in this order:

| Disk | What | Made |
| :--- | :--- | :--- |
| `/dev/vda` | The boot disk: the node's static `mend-guest` as `/init`, and three empty mount points. Read-only. | Once for each guest binary, `boot/guest-<sha256>.ext4`. |
| `/dev/vdb` | The image: the container image's filesystem as ext4, no journal. Read-only. | Once for each image digest, `images/sha256-<hex>.ext4`, shared. |
| `/dev/vdc` | The data disk: the overlay's upper layer, the guest's journals. Sparse, 20 GiB by default. | Once for each workspace, and never formatted again. |

- **Images without root.** `docker create` and `docker export` give the image's files as a tar,
  and `mke2fs -d` (e2fsprogs 1.47.1 or newer, with libarchive) writes them into the filesystem
  with their owners, modes, set-user-ID bits, hard and symbolic links, devices and the
  attributes Docker keeps (`security.*`). One maker at a time, under a lock; nothing half-made is
  ever in its final place. An image whose file names are not UTF-8 is refused by libarchive.
- **A launch is idempotent** by workspace id. `workspace.json` is written first. `mend-runner`
  writes `monitor.json`, the monitor's pid and start time, before the monitor runs, so no monitor
  runs that a node cannot find. A repeated launch, by this node or one that restarted, finds the
  monitor, and if its guest still waits for its settings (a node that died during the boot),
  gives them.
- **The network.** Each workspace has a network namespace of its own, made by `mend-runner` in
  a user namespace of its own, so the node needs no root: `lo` and `tap0`, nft rules that send
  the guest's DNS and TCP to the proxy's listeners, and no other way out. The monitor runs in it,
  jailed (see `apps/mend-runner`). One `mend-egress` for each workspace runs on this machine's
  side, through `egress.node`, with the listeners the runner hands over; it starts closed and
  gets the workspace's policy and CA. The guest gets 10.200.0.2/30, the gateway and resolver
  10.200.0.1, and the CA's certificate in `guestproto.Boot`; the CA's key stays in
  `workspaces/<id>/egress`, mode 0600, for the proxy alone. A launch, a `connect` and `tend` each
  bring back a runner or a proxy that is gone; until then the guest has no network, never
  another one. `stop` and `remove` end the proxy, and the runner ends with its monitor.
- **A pid is never enough.** A monitor counts as running only when a process has its pid and
  start time and answers `vmm.ping` on the workspace's API socket with that pid. One that does not
  answer is `Silent`: it is never killed, replaced or given a second monitor on its disks.
- **A data disk is left alone when it is in trouble.** The kernel replays its journal at the next
  mount after an unclean stop. One that cannot be mounted fails the launch with the guest's
  reason, unchanged; nothing on this machine parses or repairs it. A disk a killed monitor still
  holds (its io_uring lets go a moment later) is waited for, never shared.
- **The boot channel.** The guest asks for its settings on vsock port 1026, which Cloud
  Hypervisor joins to the Unix socket `<sockets>/<name>/v_1026`, and answers `Up` or why it cannot
  boot. At `stop`, after the power button, it says whether its disks were synced and remounted
  read-only; that goes in `last-stop.json`. Nothing the guest says names a path or a process
  here: its words only go into errors, cut short and printable.
- **`connect`** runs the static guest on this machine as a relay: `mend-guest connect --vsock
  <sockets>/<name>/v --port 1024` writes `CONNECT 1024`, reads Cloud Hypervisor's `OK <port>` a byte
  at a time, then joins its pipes to the guest. The guest takes connections from CID 2 only.
- **Preflight.** No `/dev/kvm`, a `/dev/kvm` this user cannot open, too little memory available,
  no kernel, an `mke2fs` without tar support, another Cloud Hypervisor than v54, no
  `/dev/net/tun`, or a machine that keeps unprivileged users from user namespaces (Ubuntu
  24.04's `kernel.apparmor_restrict_unprivileged_userns=1`) each fail the launch with what to do.
- **Socket paths.** A vsock socket path is at most 96 bytes (`vmm.MAX_VSOCK_PATH`), so the guest's
  `_<port>` still fits sun_path. `sockets` is at most `MAX_SOCKETS_PATH` bytes; the node puts it in
  `$XDG_RUNTIME_DIR` when its state is too deep. `<name>` is `runtime.socket_name(id)`, 12
  digits, so that an install in its usual place never needs that: `$XDG_RUNTIME_DIR` is removed
  when its user logs out of a machine without lingering, and running workspaces would lose their
  sockets, and so their network, with it. A node with a deeper `MEND_NODE_STATE` still would.

Making the image of `mend-base` (780 MB, 539 MB on disk) takes about 1.4 s here; a stopped
workspace boots to its guest answering in about 80 ms; an idle 2 GiB workspace's monitor holds
about 92 MB. See the PR of `mend-runner` for the numbers with the network.
