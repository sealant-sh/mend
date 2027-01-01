#!/bin/sh
# Raises a CI job's Postgres service to N connections, which a service container cannot be given
# on its command line: ALTER SYSTEM, then the container restarted, then read back.
#   tooling/pg-connections.sh <container id> <N>
# Each mend-server a test starts holds a pool of up to 16, and a suite runs its tests side by side:
# past the default 100, a test fails on "no free connections" wherever it happens to be.
set -eu
id=$1
n=$2
docker exec "$id" psql -q -U mend -d mend -c "ALTER SYSTEM SET max_connections = $n"
docker restart "$id" >/dev/null
i=0
until docker exec "$id" pg_isready -q -U mend -d mend; do
  i=$((i + 1))
  if [ "$i" -gt 120 ]; then
    echo "Postgres did not answer within 60 s of its restart" >&2
    exit 1
  fi
  sleep 0.5
done
got=$(docker exec "$id" psql -tA -U mend -d mend -c "SHOW max_connections")
if [ "$got" != "$n" ]; then
  echo "Postgres takes $got connections, not $n" >&2
  exit 1
fi
echo "Postgres takes $n connections"
