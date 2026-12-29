#!/usr/bin/env bash
# Builds mke2fs and debugfs from e2fsprogs 1.47.2, checked against kernel.org's signed sha256,
# for a machine whose own are older than 1.47.1: making a microVM image needs `mke2fs -d` to
# read a tar, which came in 1.47.1 and needs libarchive (libarchive-dev to build).
#
#   tooling/build-e2fsprogs.sh OUT-DIR     # -> OUT-DIR/mke2fs, OUT-DIR/debugfs
set -euo pipefail

version=1.47.2
sha256=08242e64ca0e8194d9c1caad49762b19209a06318199b63ce74ae4ef2d74e63c
out=${1:?usage: $0 OUT-DIR}
mkdir -p "$out"
out=$(cd "$out" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/mend-e2fsprogs.XXXXXX")
trap 'rm -rf "$work"' EXIT
curl -fsSL --retry 5 --retry-all-errors -o "$work/e2fsprogs.tar.xz" \
  "https://mirrors.edge.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v$version/e2fsprogs-$version.tar.xz"
echo "$sha256  $work/e2fsprogs.tar.xz" | sha256sum -c -
tar -xJf "$work/e2fsprogs.tar.xz" -C "$work"
cd "$work/e2fsprogs-$version"
# NLS stays on: with --disable-nls mke2fs never takes its locale from the environment, and libarchive
# then refuses `docker export`'s tar at the first name that is not ASCII.
./configure --quiet --disable-fuse2fs --disable-elf-shlibs >/dev/null
make -j"$(nproc)" -s libs >/dev/null
make -j"$(nproc)" -s -C misc mke2fs >/dev/null
make -j"$(nproc)" -s -C debugfs debugfs >/dev/null
install -m 0755 misc/mke2fs debugfs/debugfs "$out/"
"$out/mke2fs" -V
