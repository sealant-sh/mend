#!/usr/bin/env bash
# The run's own `mend`: names.sh installs this file in place of the CLI install's
# ~/.local/state/mend-main-run/cli/node_modules/.bin/mend, so every call by that path, the wrappers'
# and a bare one alike, passes through it. It runs the CLI only when the call can reach nothing but
# one of the run's copies, and refuses everything else with exit 3, before the CLI starts.
#
# On 9 Dec the run called that path bare (`… /.bin/mend --version`). With no MEND_URL the CLI read
# the shell's own config, whose server is VM 131 (mend.yiannisp.dev), and asked it for its version.
#
# Every path it trusts comes from where it is installed, never from $HOME: Paseo, bb and
# workspace-ssh.status run the CLI under a scratch HOME of their own, and on 10 Dec a guard that read
# $HOME refused the checker's own config there and logged the refusal under the scratch home
# (SLNT-1679). Installed at <home>/.local/state/mend-main-run/cli/node_modules/.bin/mend, it takes
# <home>/.local/state/mend-main-run as the run's state and <home>/.local/share/mend-boat-check{,-2}
# as its two accounts.
#
# A call runs when all of these hold:
#   - XDG_CONFIG_HOME is one of the run's own configs: the checker's (…/mend-boat-check/cli), the
#     second account's (…-2/cli), or a directory under the run's state (a flow's own, such as
#     pi-client's `no-login`, workspace-ssh's disposable config with a copied login, or a login
#     recipe's under private/). Never unset, and never the shell's ~/.config, whose token belongs to
#     another server.
#   - MEND_URL, when set, is a copy's address, as names.sh read it into lanes/<lane>/web. The CLI
#     then talks to that copy whatever its config says.
#   - `mend login --url <x>`: x is a copy's address too, since a login's `--url` wins over MEND_URL.
#     Every other command's `--url` is its own flag, not the server (`mend pair --url` names a
#     pairing URL the copy checks), so the guard leaves it to Mend.
#   - With no MEND_URL, only `mend login --url <copy>` runs, in a fresh config under the run's
#     state, as the two login recipes run it.
# Each refusal is appended to <state>/mend-refused.log, which the report reads.
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cli=$here/../@sealant/mend/dist/main.js
STATE=$(cd "$here/../../.." 2>/dev/null && pwd)
if [[ ${STATE##*/} != mend-main-run || $STATE != */.local/state/mend-main-run ]]; then
  echo "mend (box-main-run guard): refused: it is not installed under <home>/.local/state/mend-main-run/cli (it is at $here)." >&2
  exit 3
fi
ROOT=${STATE%/.local/state/mend-main-run}
KIT_CONFIG=$ROOT/.local/share/mend-boat-check/cli
KIT2_CONFIG=$ROOT/.local/share/mend-boat-check-2/cli

copies=()
for file in "$STATE"/lanes/*/web; do
  [[ -s $file ]] && copies+=("$(tr -d '[:space:]' <"$file")")
done
is_copy() {
  local url=${1%/} copy
  for copy in "${copies[@]}"; do [[ $url == "${copy%/}" ]] && return 0; done
  return 1
}

refuse() {
  local why=$1
  printf 'mend (box-main-run guard): refused: %s.\n' "$why" >&2
  printf 'Call mend only as a lane'\''s M or M2 (~/.local/state/mend-main-run/lanes/<lane>/bin/M), which name its copy. Nothing was sent.\n' >&2
  # The log keeps the command's first word only: a later word can be a value (`secrets set`).
  mkdir -p "$STATE" 2>/dev/null &&
    printf '%s · %s · mend %s …\n' "$(date -u +%FT%TZ)" "$why" "${2-}" >>"$STATE/mend-refused.log" 2>/dev/null
  exit 3
}

# The command (its first word that is not a flag), and its `--url`, if any.
command=
url_arg=
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  case ${args[i]} in
    --url) url_arg=${args[i + 1]-} && ((i += 1)) ;;
    --url=*) url_arg=${args[i]#--url=} ;;
    -*) ;;
    *) [[ -n $command ]] || command=${args[i]} ;;
  esac
done
login=false
[[ $command == login ]] && login=true

config=${XDG_CONFIG_HOME-}
under_state=false
[[ $config == "$STATE"/* && $config != *..* ]] && under_state=true
if [[ -z $config ]]; then
  refuse "XDG_CONFIG_HOME is unset, so the CLI would read the shell's own config" "$@"
elif [[ $config != "$KIT_CONFIG" && $config != "$KIT2_CONFIG" && $under_state == false ]]; then
  refuse "XDG_CONFIG_HOME $config is not one of the run's account configs" "$@"
fi
((${#copies[@]} > 0)) || refuse "no copy's address in $STATE/lanes/*/web: run names.sh first" "$@"
if [[ -n ${MEND_URL-} ]]; then
  is_copy "$MEND_URL" || refuse "MEND_URL $MEND_URL is not a copy's address" "$@"
  [[ $login == false || -z $url_arg ]] || is_copy "$url_arg" ||
    refuse "mend login --url $url_arg is not a copy's address" "$@"
else
  [[ $login == true && -n $url_arg ]] ||
    refuse "MEND_URL is unset, so the CLI would use the server its config names" "$@"
  is_copy "$url_arg" || refuse "mend login --url $url_arg is not a copy's address" "$@"
  [[ $under_state == true ]] || refuse "mend login without MEND_URL needs a fresh config under $STATE" "$@"
fi

exec node "$cli" "$@"
