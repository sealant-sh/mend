#!/usr/bin/env bash
# Starts a throwaway S3-compatible store (MinIO) in a container of its own, for the tests that
# need S3. Usage: tooling/s3-standin.sh NAME PORT ENVFILE
# It writes MEND_TEST_S3_ENDPOINT, _BUCKET, _REGION, _ACCESS_KEY and _SECRET_KEY to ENVFILE
# (0600). The container holds nothing but test data, in memory, and `docker rm -f NAME` ends it.
#
# MinIO, as AWS S3, keeps an object written first when a put says `If-None-Match: *`, which is
# how the server's store is write-once. Garage, tried first, takes such a put over the object:
# a store that does not refuse it cannot keep saves.
set -euo pipefail
name="$1"; port="$2"; envfile="$3"
image="${MEND_MINIO_IMAGE:-quay.io/minio/minio@sha256:14cea493d9a34af32f524e538b8346cf79f3321eff8e708c1e2960462bd8936e}"
# RELEASE.2025-09-07T16-13-09Z, pinned by digest.
user="mend$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')"
pass="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
docker run -d --name "$name" -p "127.0.0.1:$port:9000" --tmpfs /data \
  -e "MINIO_ROOT_USER=$user" -e "MINIO_ROOT_PASSWORD=$pass" "$image" server /data >/dev/null
for _ in $(seq 1 150); do
  docker exec "$name" mc alias set local http://127.0.0.1:9000 "$user" "$pass" >/dev/null 2>&1 && break
  sleep 0.2
done
docker exec "$name" mc mb local/mend-test >/dev/null
umask 077
cat > "$envfile" <<ENV
export MEND_TEST_S3_ENDPOINT=http://127.0.0.1:$port
export MEND_TEST_S3_BUCKET=mend-test
export MEND_TEST_S3_REGION=us-east-1
export MEND_TEST_S3_ACCESS_KEY=$user
export MEND_TEST_S3_SECRET_KEY=$pass
ENV
