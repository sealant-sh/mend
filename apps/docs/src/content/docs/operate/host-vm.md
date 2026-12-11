---
title: Run each workspace in a VM
description:
  Offer host-vm on a Linux server with KVM, so each workspace runs in a virtual machine of its own
  with its own kernel and disks, and let organizations choose it.
sidebar:
  order: 5
---

On Docker, a workspace is a container on the server, and containers share the server's Linux kernel.
With `host-vm`, each workspace runs in a virtual machine of its own on the server's KVM, with its
own Linux kernel and disks. The rest of the server is unchanged: Mend, Postgres, Garage and the
mirrors still run on Docker, and the VMs are started from Mend's container.

A server can offer `host-vm` beside Docker, and each organization's owner picks one of them for the
organization's new sessions.

## Where sessions can run

| Runtime                         | Where a workspace runs                         | Its kernel                     |
| ------------------------------- | ---------------------------------------------- | ------------------------------ |
| Docker (`docker`)               | A container on this server                     | The server's, shared           |
| This server's KVM (`host-vm`)   | A virtual machine of its own on this server    | Its own, with its own disks    |
| [Boat](/operate/boat/) (`boat`) | A virtual machine of its own in a Boat account | Its own, away from this server |

A session's **Details** say which of these its workspace runs on. An
[Access policy](/organizations/access-policies/) can require **VM of its own**, and then a launch on
Docker is refused rather than run with less.

## What the server needs

- Linux, with `/dev/kvm` available to Docker.
- Docker Engine 28 or newer. Each VM sits behind an egress proxy on a network of its own, and setup
  checks that Docker can make a network whose gateway is isolated (`gateway_mode_ipv4=isolated`),
  which needs Engine 28. Docker workspaces alone need Engine 25 or newer.
- Mend 0.37.0 or later. Setup offers `host-vm` only with a Mend version that runs it
  (0.37.0-next.1748 or later).
- Disk space for each VM's data disk, ideally on a filesystem apart from Postgres and Garage. See
  [Keep VM disks apart from the server's data](/reference/server-environment/#keep-vm-disks-apart-from-the-servers-data).

## Set it up

Run setup on the server:

```sh
mend server setup
```

On a fresh Linux install with `/dev/kvm`, setup checks the server before it asks anything:

1. It runs the vm-runner's self-test through Docker. The test checks KVM, `/dev/net/tun`, nftables,
   Landlock and Cloud Hypervisor.
2. It creates, and then removes, a network with an isolated gateway.

When both pass, it says so and offers `host-vm` and Docker, with new organizations on `host-vm`:

```text
Observed: this server's KVM passed the vm-runner self-test — offering host-vm (a virtual machine of its own per workspace) and docker; new organizations start on host-vm
```

When a check fails, setup names what it saw and offers Docker alone, for example:

```text
Observed: /dev/kvm unavailable — offering docker runtime (shared Linux kernel; no per-workspace VM isolation)
```

In the guided setup, **Where can sessions run?** lists **This server's KVM or Docker** when the
checks passed. Pressing Enter keeps what the server runs now.

When the server offers `host-vm`, setup writes the Compose overlay `compose.host-vm.yaml` into the
install, and every start, restart and upgrade runs it. The overlay adds two volumes,
`mend-vm-images` for base disks and `mend-vm-data` for each VM's data disk. Setup then compares the
filesystems of `mend-vm-data`, Postgres and Garage, and warns when they share one, because a VM that
fills its disk could leave Postgres and Garage without space:

```text
Warning: mend-vm-data shares one filesystem with mend_mend-postgres (and mend-garage). A workspace VM that fills its disk can leave Postgres and Garage without space. To move mend-vm-data to a filesystem of its own: https://docs.mend.run/reference/server-environment/#keep-vm-disks-apart-from-the-servers-data
```

The warning never stops setup. To keep the disks apart from the start, create `mend-vm-data` on its
own filesystem before the first setup that offers `host-vm`, as
[the server environment reference](/reference/server-environment/#keep-vm-disks-apart-from-the-servers-data)
shows.

### On a server that exists

An install that exists keeps the runtimes it has, whatever a later setup run observes. Offer
`host-vm` with flags:

```sh
mend server setup --yes --session-runtimes host-vm,docker --session-runtime host-vm
```

`--session-runtimes` lists what the server offers and `--session-runtime` names what an organization
gets until its owner chooses. A flag that names `host-vm` runs the same checks first. When one
fails, or when the Mend version predates `host-vm`, setup refuses and changes nothing.

Setup saves the choice as `MEND_SESSION_RUNTIMES` and `MEND_SESSION_RUNTIME` in `server.env`, and
keeps it across reruns and upgrades. A Compose project you run yourself sets the two variables and
adds the overlay by hand:

```sh
docker compose -f compose.v2.yaml -f compose.host-vm.yaml up -d
```

The Mend container refuses to start when a variable names `host-vm` without the overlay's volume
mappings. [Host VM workspaces](/reference/server-environment/#host-vm-workspaces) has the details.

## Choose it for an organization

With more than one runtime offered, an organization's owner picks one in **Settings → Runtime**.
Members see the choice and can't change it. New worktrees start on the organization's choice, and a
worktree keeps the runtime it was created with, after stops and resumes too. Existing sessions keep
running where they are.

## Apple Silicon Macs

A Mend server on an Apple Silicon Mac can offer `host-vm` too, through Apple's Virtualization
framework instead of KVM. It needs macOS 14 or later and a local OrbStack or Docker Desktop, and
setup must run from a signed-in macOS session. Setup installs a helper, `sealant-vmd`, as a
LaunchAgent for this install, runs the same self-test and network check, and writes the same
overlay. `mend server upgrade`, `mend server status` and `mend uninstall --server` manage the helper
without stopping running VMs. When a check fails, setup says what it saw and sets up Docker
sessions.

A paired computer does not run `host-vm` workspaces yet. See
[Run sessions on your own computer](/operate/local-compute/).
