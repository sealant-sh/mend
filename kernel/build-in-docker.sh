#!/usr/bin/env bash
# Builds the guest kernel in a pinned Debian 12 with its GCC 12, the compiler sealantd's images
# build it with, and checks the result against kernel/SHA256SUMS: a build is reproducible, so a
# different hash means a different input. Needs Docker and nothing else.
#
#   kernel/build-in-docker.sh OUT-DIR      # -> OUT-DIR/vmlinux, OUT-DIR/config
#
# KERNEL_CACHE keeps the source tarball between runs (default: ~/.cache/mend-kernel).
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
out=${1:?usage: $0 OUT-DIR}
mkdir -p "$out"
out=$(cd "$out" && pwd)
cache=${KERNEL_CACHE:-$HOME/.cache/mend-kernel}
mkdir -p "$cache"
image=debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c

docker run --rm \
  -v "$here:/kernel:ro" -v "$out:/out" -v "$cache:/cache" \
  -e KERNEL_CACHE=/cache -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  "$image" bash -euo pipefail -c '
    apt-get update -qq
    apt-get install -y -qq --no-install-recommends \
      ca-certificates curl xz-utils make gcc libc6-dev flex bison bc perl libelf-dev libssl-dev >/dev/null
    /kernel/build-kernel.sh x86_64 /out
    chown -R "$HOST_UID:$HOST_GID" /out /cache
  '
cd "$out"
grep -E " (vmlinux|config)$" "$here/SHA256SUMS" | sha256sum -c -
