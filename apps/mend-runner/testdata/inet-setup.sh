#!/bin/sh
# What the stand-in internet (apps/mend-egress/testdata/internet.py) serves in the network tests:
#
#   sh inet-setup.sh DIR
#
# DIR/internet-ca.pem, the internet's own root, and a certificate for each server name in
# DIR/tls; DIR/names.json, the names its DNS answers; DIR/git/repo.git, a repository served over
# dumb HTTP. Nothing here reaches a real service.
set -eu
dir=$1
mkdir -p "$dir/tls" "$dir/git"
cd "$dir"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 -subj /CN=internet-ca \
    -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign \
    -keyout internet-ca.key -out internet-ca.pem 2>/dev/null
for name in api.test web.test git.test; do
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$name" \
        -keyout "tls/$name.key" -out "tls/$name.csr" 2>/dev/null
    printf 'subjectAltName=DNS:%s\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' "$name" > "tls/$name.ext"
    openssl x509 -req -in "tls/$name.csr" -CA internet-ca.pem -CAkey internet-ca.key -CAcreateserial \
        -days 7 -extfile "tls/$name.ext" -out "tls/$name.pem" 2>/dev/null
    rm "tls/$name.csr" "tls/$name.ext"
done
cat > names.json <<'EOF'
{
  "web.test": ["10.88.0.7"], "git.test": ["10.88.0.7"], "api.test": ["10.88.0.7"],
  "lan.test": ["10.88.0.9"], "own.test": ["10.88.0.1"], "loop.test": ["127.0.0.1"],
  "meta.test": ["169.254.169.254"], "six.test": ["fd88::1"], "mapped.test": ["::ffff:10.88.0.1"]
}
EOF
work=$(mktemp -d "$dir/work.XXXXXX")
git -C "$work" init -q -b main
git -C "$work" -c user.email=t@example.com -c user.name=t -c maintenance.auto=false commit -q --allow-empty -m "from the stand-in internet"
git clone -q --bare -c maintenance.auto=false "$work" git/repo.git
git -C git/repo.git update-server-info
rm -rf "$work"
