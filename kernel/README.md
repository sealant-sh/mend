# kernel

The guest kernel of Mend's microVM workspaces: Linux 6.12 LTS, `allnoconfig` plus
`linux-6.12-microvm.x86_64.config`, no modules and no initramfs, booted by Cloud Hypervisor
through PVH. Brought over from sealantd unchanged in what it builds.

```sh
kernel/build-in-docker.sh OUT-DIR   # pinned Debian 12 and GCC 12; checks SHA256SUMS
kernel/build-kernel.sh x86_64 OUT   # with this machine's compiler; the bytes then differ
```

The build is reproducible: `build-in-docker.sh` gives the `vmlinux` in `SHA256SUMS`, the same
bytes sealantd's images ship. `SHA256SUMS` also pins Cloud Hypervisor v54.0's static release
binary. No binary is committed; CI builds the kernel once for each set of inputs and caches it.
