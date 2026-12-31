#!/bin/sh
# Runs a command as a machine of its own, without root: in a user, network and mount namespace
# of its own, whose only network is slirp4netns's tap0 (10.0.2.100, the gateway 10.0.2.2 being
# this machine's 127.0.0.1), with /etc/hosts replaced by HOSTS. It writes DIR/ns.pid (a process
# in the namespace, for nsenter, tc and nft) and DIR/slirp.pid, and waits for the command.
# A test freezes or slows the machine's network from outside with
#   nsenter --preserve-credentials -U -n -t "$(cat DIR/ns.pid)" tc qdisc add dev tap0 root netem ...
# and removes it all by killing the command and DIR/slirp.pid.
#
# usage: tooling/netns-run.sh DIR HOSTS SLIRP4NETNS -- COMMAND...
set -eu
dir=$1
hosts=$2
slirp=$3
shift 4
rm -f "$dir/ns.pid" "$dir/ready"
unshare --user --map-root-user --net --mount --fork sh -c '
  dir=$1; hosts=$2; shift 2
  echo $$ > "$dir/ns.pid.tmp" && mv "$dir/ns.pid.tmp" "$dir/ns.pid"
  i=0
  while [ ! -e "$dir/ready" ]; do
    i=$((i + 1)); [ "$i" -lt 600 ] || { echo "netns-run: the network did not come up" >&2; exit 97; }
    sleep 0.05
  done
  mount --bind "$hosts" /etc/hosts
  exec "$@"' netns-run "$dir" "$hosts" "$@" &
child=$!
i=0
while [ ! -e "$dir/ns.pid" ]; do
  # kill: its own child, started above ($!)
  i=$((i + 1)); [ "$i" -lt 200 ] || { echo "netns-run: no namespace" >&2; kill "$child"; exit 97; }
  sleep 0.05
done
pid=$(cat "$dir/ns.pid")
"$slirp" --configure --mtu=1500 "$pid" tap0 > "$dir/slirp.log" 2>&1 &
echo $! > "$dir/slirp.pid"
i=0
until nsenter --preserve-credentials -U -n -t "$pid" ip -4 addr show tap0 2>/dev/null | grep -q 10.0.2.100; do
  # kill: its own child, started above ($!)
  i=$((i + 1)); [ "$i" -lt 200 ] || { echo "netns-run: slirp4netns did not configure tap0" >&2; kill "$child"; exit 97; }
  sleep 0.05
done
touch "$dir/ready"
status=0
wait "$child" || status=$?
# kill: slirp4netns, which this script started and whose pid it wrote
kill "$(cat "$dir/slirp.pid")" 2>/dev/null || true
exit "$status"
