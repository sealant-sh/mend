#!/usr/bin/env bash
# Starts a throwaway S3-compatible store (Versity S3 Gateway, over a directory) in a container of
# its own, for the tests that need S3. Usage: tooling/s3-standin.sh NAME PORT ENVFILE
# It writes MEND_TEST_S3_ENDPOINT, _BUCKET, _REGION, _ACCESS_KEY and _SECRET_KEY to ENVFILE
# (0600). The container holds nothing but test data, and `docker rm -fv NAME` ends it.
#
# As AWS S3, it keeps an object written first when a put says `If-None-Match: *`, which is how the
# server's store is write-once. Garage, tried first, takes such a put over the object: a store
# that does not refuse it cannot keep saves. MinIO refuses it too, and its images can no longer be
# pulled.
set -euo pipefail
name="$1"; port="$2"; envfile="$3"
# v1.12.0, pinned by digest.
image="${MEND_S3_STANDIN_IMAGE:-ghcr.io/versity/versitygw@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158}"
user="mend$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')"
pass="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
# A volume, not tmpfs: the gateway keeps each object's metadata in extended attributes. A
# directory in it is a bucket of the root account's.
docker run -d --name "$name" -p "127.0.0.1:$port:7070" -v /data \
  -e "ROOT_ACCESS_KEY=$user" -e "ROOT_SECRET_KEY=$pass" --entrypoint /bin/sh "$image" \
  -c 'mkdir -p /data/mend-test && exec versitygw --port :7070 --region us-east-1 posix /data' >/dev/null
for i in $(seq 1 150); do
  # Any answer at all, 403 to a request without a signature, means it serves.
  if code="$(curl -s -o /dev/null -w '%{http_code}' -m 2 "http://127.0.0.1:$port/mend-test")" && [ "$code" != 000 ]; then break; fi
  if [ "$i" = 150 ]; then docker logs "$name" >&2; echo "the S3 stand-in does not answer" >&2; exit 1; fi
  sleep 0.2
done
umask 077
cat > "$envfile" <<ENV
export MEND_TEST_S3_ENDPOINT=http://127.0.0.1:$port
export MEND_TEST_S3_BUCKET=mend-test
export MEND_TEST_S3_REGION=us-east-1
export MEND_TEST_S3_ACCESS_KEY=$user
export MEND_TEST_S3_SECRET_KEY=$pass
ENV
