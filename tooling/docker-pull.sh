#!/bin/sh
# Pulls each image it is given, trying each up to five times with a longer pause each time, so a
# registry's passing 502 (Docker Hub's, GitHub's) does not fail a CI job before its tests run. An
# image it never gets fails it, naming the image.
#   tooling/docker-pull.sh IMAGE...
set -eu
for image in "$@"; do
  try=1
  until docker pull -q "$image" >/dev/null; do
    if [ "$try" -ge 5 ]; then
      echo "docker-pull: $image could not be pulled in $try tries" >&2
      exit 1
    fi
    echo "docker-pull: $image: try $try failed; again in $((try * 10)) s" >&2
    sleep $((try * 10))
    try=$((try + 1))
  done
done
