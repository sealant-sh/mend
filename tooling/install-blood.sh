#!/bin/sh
# Installs the pinned Blood release into $1 (default ~/.local/blood), checked by SHA-256.
# A new version changes `ver`, both sums and `toolchain` in workspace.blood.
set -eu
ver=0.0.26
dir=${1:-$HOME/.local/blood}
case "$(uname -sm)" in
  "Linux x86_64") host=linux-x86_64 sum=48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6 ;;
  "Linux aarch64") host=linux-arm64 sum=5dfb7513c951b806aa32caf6c2bfedefd07e509571634624f5f27062ad219870 ;;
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
