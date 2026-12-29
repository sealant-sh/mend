#!/usr/bin/env bash
# Starts a throwaway S3-compatible store (Garage) in a container of its own, for the tests that
# need S3. Usage: tooling/s3-standin.sh NAME PORT ENVFILE
# It writes MEND_TEST_S3_ENDPOINT, _BUCKET, _REGION, _ACCESS_KEY and _SECRET_KEY to ENVFILE
# (0600). The container holds nothing but test data, and `docker rm -f NAME` ends it.
set -euo pipefail
name="$1"; port="$2"; envfile="$3"
image="${MEND_GARAGE_IMAGE:-dxflrs/garage:v2.4.1}"
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
secret="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
cat > "$dir/garage.toml" <<TOML
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "[::]:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "$secret"
[s3_api]
s3_region = "garage"
api_bind_addr = "[::]:3900"
TOML
docker run -d --name "$name" -p "127.0.0.1:$port:3900" --tmpfs /var/lib/garage \
  -v "$dir/garage.toml:/etc/garage.toml:ro" "$image" /garage server >/dev/null
# The config file is read at start; keep the directory until then.
g() { docker exec "$name" /garage "$@" 2>/dev/null; }
for _ in $(seq 1 100); do g status >/dev/null 2>&1 && break; sleep 0.2; done
node="$(g status 2>/dev/null | awk '/^[0-9a-f]{16}/ {print $1; exit}')"
g layout assign -z dc1 -c 4G "$node" >/dev/null
g layout apply --version 1 >/dev/null
keyinfo="$(g key create mend-test)"
ak="$(printf '%s\n' "$keyinfo" | awk -F': *' '/Key ID/ {print $2; exit}')"
sk="$(printf '%s\n' "$keyinfo" | awk -F': *' '/Secret key/ {print $2; exit}')"
g bucket create mend-test >/dev/null
g bucket allow --read --write --owner mend-test --key mend-test >/dev/null
umask 077
cat > "$envfile" <<ENV
export MEND_TEST_S3_ENDPOINT=http://127.0.0.1:$port
export MEND_TEST_S3_BUCKET=mend-test
export MEND_TEST_S3_REGION=garage
export MEND_TEST_S3_ACCESS_KEY=$ak
export MEND_TEST_S3_SECRET_KEY=$sk
ENV
