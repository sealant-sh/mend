#!/usr/bin/env bash
# The guest's one loop never waits more than its spawn deadline (8 s) for a child to reach exec.
# The built guest serves under strace, which holds every child it forks for 15 s before its
# execve; the selftest then starts processes through it. Each start must fail as not reaching
# exec (ETIMEDOUT), and no turn of the loop, as the guest's own `guest.loop` records say, may take
# 9 s or more. Without the deadline every turn waited out each held child and every other caller
# waited with it.
# usage: check-spawn-deadline.sh GUEST   (needs strace and python3)
set -euo pipefail
guest=$(realpath "$1")
command -v strace >/dev/null || { echo "check-spawn-deadline: strace is not installed" >&2; exit 1; }
w=$(mktemp -d)
spid=
cleanup() {
  # kill: this script's own guest under strace, its $!
  if [ -n "$spid" ]; then kill "$spid" 2>/dev/null || true; sleep 0.5; kill -9 "$spid" 2>/dev/null || true; fi
  rm -rf "$w"
}
trap cleanup EXIT
sock="$w/g.sock"
# The first execve of each traced process is let through: the guest's own, at start.
strace -f -qq -o /dev/null -e trace=execve -e inject=execve:delay_enter=15000000:when=2+ \
  "$guest" serve --socket "$sock" --state "$w/state" > "$w/guest.log" 2>&1 &
spid=$!
for _ in $(seq 100); do [ -S "$sock" ] && break; sleep 0.1; done
[ -S "$sock" ] || { echo "the guest did not start:"; cat "$w/guest.log"; exit 1; }
"$guest" selftest --socket "$sock" > "$w/selftest.log" 2>&1 || true
grep -q 'Stage.Exec, errno: 110' "$w/selftest.log" || { echo "no start failed for want of exec:"; cat "$w/selftest.log"; exit 1; }
python3 -I - "$w/guest.log" <<'EOF'
import json, sys
worst = 0
for line in open(sys.argv[1]):
    try:
        r = json.loads(line)
    except ValueError:
        continue
    if r.get("target") == "guest.loop":
        worst = max(worst, int(r.get("fields", {}).get("duration_ms", 0)))
print(f"the longest turn of the guest's loop while starts were held: {worst} ms")
if worst >= 9000:
    sys.exit("a start held the guest's loop past its deadline")
EOF
