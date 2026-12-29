# vmm.marrow

The `Vmm` layer for [Marrow](https://github.com/sealant-sh/marrow), our own monitor. It starts the
`marrow` program and talks to its API socket. Marrow is a private repo: nothing of it is here, and no
CI job runs it. Cloud Hypervisor stays the default.

A node uses it when `MEND_NODE_MARROW` names the program. Two things it needs:

- **A static build**, since the monitor's file tree has no libraries. In Marrow's repo:
  `blood build marrow.main --target x86_64-linux-musl -o out/marrow-static`. It must be one that has
  `--version`, which is also the first that runs without `/proc`.
- **A guest kernel with `CONFIG_VIRTIO_MMIO=y`**, named by `MEND_NODE_KERNEL`. The one in `kernel/` has
  virtio over PCI only, which is what Cloud Hypervisor offers. `kernel/build-kernel.sh` in Marrow's
  repo builds one with both.

What is the same for every monitor is `vmm.ch`'s: the runner's plan, the wait for the jail, the record
and the exit. What differs:

| | Cloud Hypervisor | Marrow |
| :--- | :--- | :--- |
| seccomp and Landlock | asked for by flags, with a rule for each path | always on; it opens everything first, then can open nothing |
| File tree | also `/dev/urandom` and `/dev/null` | its program, `/dev/kvm` and the machine's files |
| Presence | its API answers with its pid | the kernel says which process listens on the API socket, and it answers `running` |
| Processes | one | two: a confined helper connects the guest's vsock to the host's sockets |
| Limits | | 32 vCPUs, 5 disks |

Stop a node's workspaces before you change its monitor. One that still runs on the other does not
answer as this one, so the node says so and neither kills nor replaces it.
