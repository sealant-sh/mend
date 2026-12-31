#!/bin/sh
# Installs the pinned Blood release into $1 (default ~/.local/blood), checked by SHA-256.
# A new version changes `ver`, both sums and `toolchain` in workspace.blood.
set -eu
ver=0.0.28
dir=${1:-$HOME/.local/blood}
case "$(uname -sm)" in
  "Linux x86_64") host=linux-x86_64 sum=6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b ;;
  "Linux aarch64") host=linux-arm64 sum=657610f36a2c0b04148a651f2f1308f58ef304e11f2991a4b7e0ad2207db1bce ;;
  *) echo "no pinned Blood for $(uname -sm)" >&2; exit 1 ;;
esac
if [ -e "$dir" ]; then echo "$dir already exists" >&2; exit 1; fi
tmp=$(mktemp -d)
trap 'rm -f "$tmp/blood.tar.gz"; rmdir "$tmp"' EXIT
curl -fsSL --retry 5 --retry-all-errors -o "$tmp/blood.tar.gz" \
  "https://github.com/anomalyco/blood/releases/download/v$ver/blood-$ver-$host.tar.gz"
echo "$sum  $tmp/blood.tar.gz" | sha256sum -c -
mkdir -p "$dir"
tar -xzf "$tmp/blood.tar.gz" -C "$dir"
"$dir/blood" --version
