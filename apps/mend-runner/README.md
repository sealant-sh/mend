# mend-runner

One for each microVM. The node starts it, detached, and it outlives the node. It gives the
monitor a network whose only way out is the workspace's proxy, jails the monitor, records it
before it runs, and keeps its console, its exit and the proxy's listeners.

```sh
mend-runner keep --plan FILE     # start the monitor of a plan, and keep it
mend-runner adopt --plan FILE    # take over a running monitor whose runner is gone
```

The plan is `runnerproto.Plan`, JSON, mode 0600, written by `vmm.ch`: the monitor's arguments, its
console, exit and handle files, the control socket, the lock, `nft` and the guest's MAC.

## What `keep` does

The runner forks a child, M, that becomes the monitor. In order:

1. **A user, a network and a mount namespace of its own.** M unshares all three. The user namespace maps one
   id, the node's own, so the node needs no root, and the monitor's files and sockets stay the
   node's. A node run as root keeps one supplementary group first, `/dev/kvm`'s.
   There every id is mapped, not root's alone, so that the runner can pass a directory another
   user keeps private on the way to the monitor's files; the monitor still holds no capability.
2. **`lo` and `tap0`, nothing else.** `tap0` is `IFF_TAP | IFF_NO_PI | IFF_VNET_HDR`,
   10.200.0.1/30, MTU 1500. There is no veth and no route to the host, so a wrong or missing rule
   cuts the guest off; it never lets it out. IPv6 is off in the namespace.
3. **The proxy's listeners**, bound on 10.200.0.1 in the namespace: DNS over UDP and TCP on
   15053, and 15080, 15443 and 15444 for HTTP, HTTPS and every other TCP port. They go to the
   runner by descriptor.
4. **The rules** (`runnerproto.ruleset`), one `nft -f -` batch, run with `CAP_NET_ADMIN` in its
   ambient set. At `tap0`'s ingress only frames from the guest's MAC pass, and of those only its
   ARP and IPv4 from 10.200.0.2. DNS, HTTP, HTTPS and all other TCP are redirected to the
   listeners, and DNS datagrams are marked on the way. Input from `tap0` is accepted only when it
   was redirected; nothing is forwarded; the host end takes nothing addressed to it but DNS. If
   `nft` is missing or refuses, the monitor never starts, and nft's words are in the error.
5. **A file tree of its own.** M's root becomes a read-only tmpfs that holds only the plan's
   `paths`: the monitor's program, `/dev/kvm`, `/dev/urandom`, `/dev/null`, its kernel, its disks
   and its socket directory. Landlock keeps a monitor from opening files but not from connecting
   to Unix sockets, and it runs as the node's user. With the host's tree, one that a guest broke
   out of could reach Docker's socket, which is root on the host, or the user's session bus.
6. **The record, then the word to go.** M says it is ready. The runner writes the monitor's pid
   and start time to the handle file (`monitor.json`), and only then tells M to go. A runner
   that dies before that takes M with it: no monitor ever runs that a node cannot find.
7. **The jail.** M keeps descriptors 0 to 2, the TAP at 3, and nothing else. It locks the
   securebits so that root gains nothing at exec, drops every capability from the bounding set,
   clears the ambient and inheritable sets, empties the rest, sets no_new_privs, checks all of
   that, and execs the monitor. Cloud Hypervisor's own seccomp and Landlock stay on.
8. **The check.** The runner reads `/proc/<pid>/status` and `mountinfo` back after the exec: the node's uid and
   gid in all four places, its groups (only kvm's for root), no_new_privs, all five capability
   sets empty, and no mount but its own paths. On any difference it kills the monitor and says why. Only then does the handle
   file say `jailed`, which is what the node waits for.

Then it serves until the monitor ends: the monitor's output goes to the console file, kept to
1 MiB and one older file as large; the control socket answers; and the monitor's exit goes to
the exit file.

## The control socket

`<sockets>/<name>/r`, mode 0600. A peer must have this runner's uid and be in its user namespace:
the monitor has the same uid, in a namespace of its own, and is refused.

| Ask | Answer |
| :--- | :--- |
| `listeners\n` | `dns_udp dns_tcp http https tcp`, with the five listeners by `SCM_RIGHTS` |
| `status\n` | `runnerproto.Status`: the runner's pid, the monitor's handle, whether it adopted it |

## When something dies

- **The node:** the monitor, the runner and the proxy go on. The next node finds the monitor by
  its handle, its start time and its API socket (`vmm.Presence`), and the runner and proxy by
  their sockets.
- **The proxy:** the guest has no network: its connections are redirected to listeners nobody
  accepts on. The node starts another proxy on the same listeners, from the runner, the next time
  it reaches the workspace or tends it (every 30 s while it runs it).
- **The runner:** the monitor goes on, and so does the proxy, which holds its own copies of the
  listeners. Its console is lost from then on. The node starts `mend-runner adopt`, which opens
  a pidfd of the recorded monitor and checks its start time and jail. When a proxy next asks for
  the listeners (the one that held them is gone by then, and their ports with it), it enters the
  monitor's user and network namespaces (`setns` on the pidfd, in a child, since that needs one
  thread), binds them again, and hands them over.
- **The runner and the proxy:** the listeners are gone with them, so the adopting runner binds
  them again for the new proxy.

## Tests

`src/runner_tests.blood` drives the built runner with a shell as the monitor: a planted
difference in the jail is refused, an `nft` that refuses keeps the monitor from starting, and a
runner killed between M's start and its record leaves nothing. The microVM tests are in
`apps/mend-node/src/vm_net_tests.blood`. `testdata/` holds their image, the rig of namespaces
they run in, and a script that sends forged frames.

```sh
MEND_RUNNER_TEST_BIN=$PWD/out/mend-runner MEND_NODE_NFT=$(command -v nft) blood test --tag vm apps/mend-runner
```
