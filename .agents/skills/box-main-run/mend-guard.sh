#!/usr/bin/env bash
# The run's own `mend`: names.sh installs this file in place of the CLI install's
# ~/.local/state/mend-main-run/cli/node_modules/.bin/mend, so every call by that path, the wrappers'
# and a bare one alike, passes through it. It runs the CLI only when the call can reach nothing but
# one of the run's copies, and refuses everything else with exit 3, before the CLI starts.
#
# On 9 Dec the run called that path bare (`… /.bin/mend --version`). With no MEND_URL the CLI read
# the shell's own config, whose server is VM 131 (mend.yiannisp.dev), and asked it for its version.
#
# A call runs when all of these hold:
#   - XDG_CONFIG_HOME is one of the run's own configs: the checker's (~/.local/share/mend-boat-check/
#     cli), the second account's (…-2/cli), or a directory under ~/.local/state/mend-main-run/ (a
#     flow's own, such as pi-client's `no-login`, or a login recipe's under private/). Never unset,
#     and never the shell's ~/.config, whose token belongs to another server.
#   - MEND_URL, when set, is a copy's address, as names.sh read it into lanes/<lane>/web.
#   - `--url`, when given, is a copy's address too.
#   - With no MEND_URL, `--url` names a copy and the config is under ~/.local/state/mend-main-run/:
#     only `mend login --url <copy>` in a fresh config, as the two login recipes run it.
# Each refusal is appended to ~/.local/state/mend-main-run/mend-refused.log, which the report reads.
set -uo pipefail

STATE=$HOME/.local/state/mend-main-run
KIT_CONFIG=$HOME/.local/share/mend-boat-check/cli
KIT2_CONFIG=$HOME/.local/share/mend-boat-check-2/cli
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cli=$here/../@sealant/mend/dist/main.js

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

url_arg=
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  case ${args[i]} in
    --url) url_arg=${args[i + 1]-} ;;
    --url=*) url_arg=${args[i]#--url=} ;;
  esac
done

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
  [[ -z $url_arg ]] || is_copy "$url_arg" || refuse "--url $url_arg is not a copy's address" "$@"
else
  [[ -n $url_arg ]] || refuse "MEND_URL is unset, so the CLI would use the server its config names" "$@"
  is_copy "$url_arg" || refuse "--url $url_arg is not a copy's address" "$@"
  [[ $under_state == true ]] || refuse "--url without MEND_URL needs a fresh config under $STATE" "$@"
fi

exec node "$cli" "$@"
