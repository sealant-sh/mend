#!/usr/bin/env bash
# Starts a throwaway S3-compatible store (Versity S3 Gateway, over a directory) in a container of
# its own, for the tests that need S3. Usage: tooling/s3-standin.sh NAME PORT ENVFILE [tls]
# It writes MEND_TEST_S3_ENDPOINT, _BUCKET, _REGION, _ACCESS_KEY and _SECRET_KEY to ENVFILE
# (0600). The container holds nothing but test data, and `docker rm -fv NAME` ends it.
#
# With `tls` it serves HTTPS only, at https://localhost:PORT, with a certificate for localhost and
# for the bucket's own name under it (mend-test.localhost, for virtual-host addressing), signed by
# a CA made for this run alone in ENVFILE.tls/. ENVFILE then names that CA as
# MEND_TEST_S3_CA_FILE. Nothing on the machine trusts it.
#
# As AWS S3, it keeps an object written first when a put says `If-None-Match: *`, which is how the
# server's store is write-once. Garage, tried first, takes such a put over the object: a store
# that does not refuse it cannot keep saves. MinIO refuses it too, and its images can no longer be
# pulled.
set -euo pipefail
name="$1"; port="$2"; envfile="$3"; mode="${4:-plain}"
# v1.12.0, pinned by digest.
image="${MEND_S3_STANDIN_IMAGE:-ghcr.io/versity/versitygw@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158}"
user="mend$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')"
pass="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
bucket=mend-test
tls_args=()
mounts=()
scheme=http
host=127.0.0.1
curl_ca=()
if [ "$mode" = tls ]; then
  dir="$envfile.tls"
  rm -rf "$dir"
  mkdir -m 0700 "$dir"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 \
    -subj "/CN=mend s3 stand-in test CA" -keyout "$dir/ca.key" -out "$dir/ca.pem" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=localhost" \
    -keyout "$dir/leaf.key" -out "$dir/leaf.csr" 2>/dev/null
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,DNS:%s.localhost\n' "$bucket" > "$dir/leaf.ext"
  openssl x509 -req -in "$dir/leaf.csr" -CA "$dir/ca.pem" -CAkey "$dir/ca.key" -CAcreateserial \
    -days 2 -extfile "$dir/leaf.ext" -out "$dir/leaf.pem" 2>/dev/null
  rm -f "$dir/ca.key" "$dir/leaf.csr" "$dir/leaf.ext" "$dir/ca.srl"
  # The gateway reads them as whatever user its image runs as.
  chmod 0755 "$dir"
  chmod 0644 "$dir/leaf.pem" "$dir/leaf.key" "$dir/ca.pem"
  mounts=(-v "$dir:/tls:ro")
  tls_args=(--cert /tls/leaf.pem --key /tls/leaf.key --virtual-domain localhost)
  scheme=https
  host=localhost
  curl_ca=(--cacert "$dir/ca.pem")
fi
# A volume, not tmpfs: the gateway keeps each object's metadata in extended attributes. A
# directory in it is a bucket of the root account's.
"$(dirname "$0")/docker-pull.sh" "$image"
docker run -d --name "$name" -p "127.0.0.1:$port:7070" -v /data "${mounts[@]}" \
  -e "ROOT_ACCESS_KEY=$user" -e "ROOT_SECRET_KEY=$pass" --entrypoint /bin/sh "$image" \
  -c "mkdir -p /data/$bucket && exec versitygw --port :7070 --region us-east-1 ${tls_args[*]} posix /data" >/dev/null
for i in $(seq 1 150); do
  # Any answer at all, 403 to a request without a signature, means it serves.
  if code="$(curl -s "${curl_ca[@]}" --resolve "$host:$port:127.0.0.1" -o /dev/null -w '%{http_code}' -m 2 "$scheme://$host:$port/$bucket")" && [ "$code" != 000 ]; then break; fi
  if [ "$i" = 150 ]; then docker logs "$name" >&2; echo "the S3 stand-in does not answer" >&2; exit 1; fi
  sleep 0.2
done
umask 077
cat > "$envfile" <<ENV
export MEND_TEST_S3_ENDPOINT=$scheme://$host:$port
export MEND_TEST_S3_BUCKET=$bucket
export MEND_TEST_S3_REGION=us-east-1
export MEND_TEST_S3_ACCESS_KEY=$user
export MEND_TEST_S3_SECRET_KEY=$pass
ENV
if [ "$mode" = tls ]; then
  echo "export MEND_TEST_S3_CA_FILE=$dir/ca.pem" >> "$envfile"
fi
