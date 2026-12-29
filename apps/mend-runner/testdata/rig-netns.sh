#!/bin/sh
# The network tests' own "host", so they change nothing of this machine's network:
#
#   unshare --user --map-current-user --net --keep-caps sh rig-netns.sh DIR
#
# This namespace plays the host: lo, and v0 with 10.88.0.1/24 and fd88::1/64, the host's own
# addresses. A second namespace plays the internet: v1 with 10.88.0.7 (the stand-in servers),
# 10.88.0.9 (another machine on the host's LAN) and fd88::7. Both let unprivileged users bind
# ports below 1024. It writes DIR/host.pid and DIR/inet.pid, then holds the namespaces until it is
# killed.
set -eu
dir=$1
ip link set lo up
echo 0 > /proc/sys/net/ipv4/ip_unprivileged_port_start
unshare --net sh -c 'echo 0 > /proc/sys/net/ipv4/ip_unprivileged_port_start; ip link set lo up; exec sleep 7200' &
inet=$!
mine=$(readlink /proc/self/ns/net)
i=0
while [ "$(readlink /proc/$inet/ns/net)" = "$mine" ]; do
    i=$((i + 1))
    [ $i -lt 500 ] || { echo "the internet's namespace did not appear" >&2; exit 1; }
    sleep 0.01
done
ip link add v0 type veth peer name v1 netns "$inet"
ip addr add 10.88.0.1/24 dev v0
ip -6 addr add fd88::1/64 dev v0 nodad
ip link set v0 up
nsenter -t "$inet" -n sh -c 'ip addr add 10.88.0.7/24 dev v1; ip addr add 10.88.0.9/24 dev v1; ip -6 addr add fd88::7/64 dev v1 nodad; ip link set v1 up; ip route add default via 10.88.0.1'
echo "$inet" > "$dir/inet.pid.tmp" && mv "$dir/inet.pid.tmp" "$dir/inet.pid"
echo $$ > "$dir/host.pid.tmp" && mv "$dir/host.pid.tmp" "$dir/host.pid"
exec sleep 7200
