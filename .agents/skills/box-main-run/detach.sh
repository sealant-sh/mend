#!/usr/bin/env bash
# Start a long command of a flow in a session of its own, so it outlives the command that started it,
# and wait for it in short calls (SKILL.md, step 5; sol-task.md).
#
#   detach.sh start <flow dir> <name> -- <command> [args…]
#   detach.sh wait  <flow dir> <name> [seconds]     # up to 240; default 120
#   detach.sh stop  <flow dir> <name>               # TERM to its whole session, for a flow past its cap
#
# A subagent's command session can end under a command that is still running: its whole process
# group gets SIGTERM (exit 143), with no call from the subagent (9 Dec: the projects
# recipe, 7.9 min in, while it waited out the server's purge hold; 8 Dec: bb, about 10 min in; 4 Dec:
# two recipes, 36 s and 4 min in). The command runs under setsid, in a process group of its own, so
# that SIGTERM never reaches it; only the short `wait` can be cut, and it is simply called again.
#
# <flow dir> is the flow's evidence directory, an absolute path under ~/.local/state/mend-main-run/
# runs/. The command's stdout and stderr go to <flow dir>/<name>.log, its PID to <name>.pid and, when
# it ends, its exit code to <name>.exit; cli.log gets the command and that exit. `wait` prints the
# log's last lines, then `ended <name> · exit <code>` and exits with that code, or
# `running <name> · <s> s so far` and exits 75.
set -uo pipefail

verb=${1:-}
dir=${2:-}
name=${3:-}
usage() {
  echo "usage: detach.sh start <flow dir> <name> -- <command…> | wait <flow dir> <name> [seconds] | stop <flow dir> <name>" >&2
  exit 2
}
[[ -n $verb && -n $dir && -n $name ]] || usage
runs=$HOME/.local/state/mend-main-run/runs/
if [[ $dir != "$runs"* || $dir == *..* ]]; then
  echo "detach.sh: the flow dir must be an absolute path under $runs (got '$dir')" >&2
  exit 2
fi
[[ $name =~ ^[A-Za-z0-9._-]+$ ]] || { echo "detach.sh: the name is letters, digits, '.', '_' or '-'" >&2; exit 2; }
log=$dir/$name.log
pidfile=$dir/$name.pid
exitfile=$dir/$name.exit
alive() { [[ -s $pidfile ]] && kill -0 "$(<"$pidfile")" 2>/dev/null; }

case $verb in
  start)
    [[ ${4:-} == -- && $# -ge 5 ]] || usage
    shift 4
    if alive; then
      echo "detach.sh: $name is already running (pid $(<"$pidfile")); wait for it or stop it" >&2
      exit 2
    fi
    mkdir -p "$dir"
    rm -f "$exitfile"
    printf '\n%s\n$ %s\ndetached as %s: output in %s\n' "$(date -u +%FT%T.%3NZ)" "$*" "$name" "$log" >>"$dir/cli.log"
    # setsid gives the command a session and process group of its own; nohup keeps a hang-up away.
    nohup setsid bash -c 'echo $$ >"$1"; shift; out=$1; shift; "$@"; code=$?; echo "$code" >"$out.tmp" && mv "$out.tmp" "$out"' \
      detach "$pidfile" "$exitfile" "$@" >"$log" 2>&1 </dev/null &
    for _ in $(seq 50); do [[ -s $pidfile ]] && break; sleep 0.1; done
    echo "started $name · pid $(cat "$pidfile" 2>/dev/null || echo '?') · log $log"
    ;;
  wait)
    seconds=${4:-120}
    [[ $seconds =~ ^[0-9]+$ ]] || usage
    ((seconds > 240)) && seconds=240
    [[ -e $pidfile || -e $exitfile ]] || { echo "detach.sh: nothing named $name was started in $dir" >&2; exit 2; }
    start=$(date +%s)
    while [[ ! -s $exitfile ]] && alive && (($(date +%s) - start < seconds)); do sleep 2; done
    tail -n 5 "$log" 2>/dev/null
    if [[ -s $exitfile ]]; then
      code=$(<"$exitfile")
      mark="$name (pid $(cat "$pidfile" 2>/dev/null)) exit"
      grep -qF "$mark" "$dir/cli.log" 2>/dev/null || printf '%s %s\n' "$mark" "$code" >>"$dir/cli.log"
      echo "ended $name · exit $code"
      exit "$code"
    elif ! alive; then
      printf '%s exit none: it ended without writing its exit (killed)\n' "$name" >>"$dir/cli.log"
      echo "ended $name · killed: no exit code written"
      exit 1
    fi
    started=$(stat -c %Y "$pidfile")
    echo "running $name · $(($(date +%s) - started)) s so far"
    exit 75
    ;;
  stop)
    alive || { echo "detach.sh: $name is not running"; exit 0; }
    pid=$(<"$pidfile")
    kill -TERM -- "-$pid" 2>/dev/null
    printf '%s stopped by detach.sh stop (TERM to its session)\n' "$name" >>"$dir/cli.log"
    echo "stopped $name · pid $pid"
    ;;
  *) usage ;;
esac
