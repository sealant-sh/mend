#!/usr/bin/env bash
# curl, git clone over HTTPS and a WebSocket client, from a container whose only network is an
# internal one, through mend-egress. The proxy runs in a second container with the stand-in
# internet (testdata/internet.py) beside it.
#
#   apps/mend-egress/check-container.sh out/mend-egress [image]
#
# MEND_EGRESS_REAL=1 also runs the by-hand check: curl https://api.github.com under Standard
# access (it must pass) and under Restricted access that does not list it (it must be refused).
# That one reaches the real api.github.com and is never part of CI.
#
# On NixOS the binary links /nix/store (its rpath names its OpenSSL), which is mounted into the
# proxy container read-only. Elsewhere the image needs the libssl3 the binary was built against.
# Everything this creates is named by this script's PID and removed when it exits.
set -euo pipefail

bin=$(realpath "$1")
image=${2:-node:22-bookworm}
here=$(cd "$(dirname "$0")" && pwd)
id="mend-egress-check-$$"
net="$id-ws"
dir=$(mktemp -d "/tmp/$id.XXXXXX")
chmod 0755 "$dir"

cleanup() {
  docker rm -f "$id-proxy" "$id-ws" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  rm -rf "$dir"
}
trap cleanup EXIT

nix_mount=()
if [ -d /nix/store ]; then nix_mount=(-v /nix/store:/nix/store:ro); fi

fail() { echo "FAIL: $*" >&2; cat "$dir/internet.out" "$dir/proxy.log" 2>/dev/null | tail -30 >&2 || true; exit 1; }

# The stand-in internet's certificates, a bare repository to clone, and its names.
mkdir -p "$dir/tls" "$dir/git"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=internet-ca \
  -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign \
  -keyout "$dir/internet-ca.key" -out "$dir/internet-ca.pem" 2>/dev/null
for name in api.test git.test other.test expired.test; do
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$name" \
    -keyout "$dir/tls/$name.key" -out "$dir/$name.csr" 2>/dev/null
  openssl x509 -req -in "$dir/$name.csr" -CA "$dir/internet-ca.pem" -CAkey "$dir/internet-ca.key" \
    -days 2 -extfile <(printf "subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth" "$name") \
    -out "$dir/tls/$name.pem" 2>/dev/null
done
src="$dir/src"
git init -q "$src"
git -C "$src" -c user.name=t -c user.email=t@t commit -q --allow-empty -m "through the proxy"
git clone -q --bare "$src" "$dir/git/repo.git"
git -C "$dir/git/repo.git" update-server-info
cat > "$dir/names.json" <<EOF
{"api.test": ["127.0.0.2"], "git.test": ["127.0.0.2"], "other.test": ["127.0.0.2"],
 "web.test": ["127.0.0.2"], "meta.test": ["169.254.169.254"]}
EOF
cp "$here/testdata/internet.py" "$here/testdata/wsclient.py" "$dir/"
chmod -R a+rX "$dir"

docker network create --internal "$net" >/dev/null
# The proxy container: the internal network, and Docker's bridge for the by-hand check.
# Unconfined seccomp/AppArmor on the test container lets mend-egress enter its own real jail.
docker run -d --name "$id-proxy" --network "$net" \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined "${nix_mount[@]}" \
  -v "$dir:/rig" -v "$bin:/usr/local/bin/mend-egress:ro" \
  "$image" sleep infinity >/dev/null
docker network connect bridge "$id-proxy"
docker exec -d "$id-proxy" sh -c 'cd /rig && python3 internet.py /rig > /rig/internet.out 2>&1'
for _ in $(seq 100); do [ -s "$dir/ports.json" ] && break; sleep 0.1; done
[ -s "$dir/ports.json" ] || fail "the stand-in internet did not start"
dns=$(python3 -c "import json;print(json.load(open('$dir/ports.json'))['dns'])")
http=$(python3 -c "import json;print(json.load(open('$dir/ports.json'))['http'])")
https=$(python3 -c "import json;print(json.load(open('$dir/ports.json'))['https'])")
proxy_ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$net\").IPAddress}}" "$id-proxy")

start_proxy() { # upstream_dns
  # kill: inside the proxy's own container, whose pids are its own.
  docker exec "$id-proxy" sh -c 'pkill -f "mend-egress serve" || true' >/dev/null 2>&1 || true
  docker exec "$id-proxy" sh -c "cat /etc/ssl/certs/ca-certificates.crt /rig/internet-ca.pem > /rig/roots.pem"
  cat > "$dir/config.json" <<EOF
{"explicit": "0.0.0.0:3128", "upstream_dns": "$1", "roots": "/rig/roots.pem",
 "admin_token": "check-container-admin-token-0123456789abcdef0123456789abcdef",
 "open_for_tests": ["127.0.0.2/32"], "ports_file": "/rig/proxy-ports.json"}
EOF
  rm -f "$dir/proxy-ports.json"
  docker exec -d "$id-proxy" sh -c 'exec mend-egress serve --config /rig/config.json --admin /rig/admin.sock 2>> /rig/proxy.log'
  for _ in $(seq 100); do [ -s "$dir/proxy-ports.json" ] && break; sleep 0.1; done
  [ -s "$dir/proxy-ports.json" ] || fail "mend-egress did not start: $(cat "$dir/proxy.log")"
}

policy() {
  docker exec "$id-proxy" curl -sS -m 10 --unix-socket /rig/admin.sock -H "X-Mend-Admin-Token: check-container-admin-token-0123456789abcdef0123456789abcdef" -X PUT --data-binary "$1" http://proxy/v1/policy
  echo
}

ws() { # the workspace: the internal network and nothing else
  docker run --rm --network "$net" -v "$dir:/rig:ro" \
    -e HTTPS_PROXY="http://$proxy_ip:3128" -e HTTP_PROXY="http://$proxy_ip:3128" \
    -e https_proxy="http://$proxy_ip:3128" -e http_proxy="http://$proxy_ip:3128" \
    "$image" sh -c "$1"
}

start_proxy "127.0.0.2:$dns"
policy '{"mode": "standard", "revision": 1}'

echo "== the workspace has no other way out"
ws 'curl -sS -m 5 --noproxy "*" https://1.1.1.1/ >/dev/null 2>&1 && exit 1; getent hosts example.com && exit 1; echo none' \
  || fail "the workspace reached the network without the proxy"

echo "== curl"
out=$(ws "curl -sS -m 10 http://web.test:$http/hello && echo && curl -sS -m 10 --cacert /rig/internet-ca.pem https://api.test:$https/hello")
[ "$out" = $'hello\nhello' ] || fail "curl through the proxy: $out"
echo "$out"
code=$(ws "curl -s -m 10 -o /dev/null -w '%{http_code}' http://meta.test/latest/meta-data/" || true)
[ "$code" = 403 ] || fail "metadata by name was not refused: $code"
echo "metadata by name: $code"

echo "== git clone over HTTPS"
out=$(ws "cd /tmp && git -c http.sslCAInfo=/rig/internet-ca.pem clone -q https://git.test:$https/git/repo.git && git -C repo log --format=%s")
[ "$out" = "through the proxy" ] || fail "git clone: $out"
echo "$out"

echo "== a WebSocket client"
out=$(ws "python3 /rig/wsclient.py $proxy_ip 3128 web.test $http && python3 /rig/wsclient.py $proxy_ip 3128 api.test $https /rig/internet-ca.pem")
[ "$out" = $'hello through mend-egress\nhello through mend-egress' ] || fail "websocket: $out"
echo "$out"

echo "== the proxy's log"
grep -E '"ingress":"explicit","host":"(web|api|git)\.test"' "$dir/proxy.log" | head -5
if grep -qE '/hello|/git/|meta-data' "$dir/proxy.log"; then fail "the log has a path"; fi

if [ "${MEND_EGRESS_REAL:-}" = 1 ]; then
  echo "== by hand: the real api.github.com"
  start_proxy "1.1.1.1:53"
  policy '{"mode": "standard", "revision": 1}'
  code=$(ws "curl -s -m 20 -o /dev/null -w '%{http_code}' https://api.github.com/" || true)
  echo "standard: $code"
  [ "$code" = 200 ] || fail "standard access to api.github.com: $code"
  policy '{"mode": "restricted", "revision": 2, "allow": [{"host": "example.com"}]}'
  code=$(ws "curl -s -m 20 -o /dev/null -w '%{http_code} %{http_connect}' https://api.github.com/" || true)
  echo "restricted: $code"
  case "$code" in *" 403") ;; *) fail "restricted access to api.github.com was not refused: $code" ;; esac
  grep -E '"host":"api\.github\.com"' "$dir/proxy.log" | tail -3
fi

echo "OK"
