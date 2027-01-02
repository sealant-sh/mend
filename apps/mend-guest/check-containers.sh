#!/bin/sh
# Runs the static mend-guest's selftest in Alpine and Debian: once with the guest as a child of
# the selftest, once with the guest as the container's PID 1 and the selftest beside it, ending
# with `docker stop`, which must leave the guest exiting 0 with no zombie behind.
#   apps/mend-guest/check-containers.sh out/mend-guest-static
set -eu
bin=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
images="alpine:3.22 debian:bookworm-slim"
tag=mend-guest-check-$$
cleanup() { docker rm -f $(docker ps -aq --filter "name=$tag") >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM
# Pulled first, with retries: a registry's passing 502 is not the guest's fault.
"$(dirname "$0")/../../tooling/docker-pull.sh" $images

for image in $images; do
  echo "== $image, guest as a child"
  docker run --rm --name "$tag-child" -v "$bin:/g/mend-guest:ro" "$image" /g/mend-guest selftest

  echo "== $image, guest as PID 1"
  docker run -d --name "$tag-pid1" -v "$bin:/g/mend-guest:ro" "$image" \
    /g/mend-guest serve --socket /run/guest.sock --state /var/lib/mend-guest >/dev/null
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    docker exec "$tag-pid1" test -S /run/guest.sock && break
    sleep 0.2
  done
  docker exec "$tag-pid1" /g/mend-guest selftest --socket /run/guest.sock
  zombies=$(docker exec "$tag-pid1" sh -c 'grep -l "^State:.*Z" /proc/[0-9]*/status 2>/dev/null | wc -l')
  docker stop -t 10 "$tag-pid1" >/dev/null
  code=$(docker inspect -f '{{.State.ExitCode}}' "$tag-pid1")
  docker logs "$tag-pid1" 2>&1 | sed 's/^/   /'
  docker rm "$tag-pid1" >/dev/null
  echo "   zombies after the selftest: $zombies; exit after docker stop: $code"
  [ "$zombies" -eq 0 ] && [ "$code" -eq 0 ]
done
echo "containers passed"
