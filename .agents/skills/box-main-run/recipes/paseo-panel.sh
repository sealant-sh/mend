#!/usr/bin/env bash
# acp.paseo-panel's recipe (flows.md): Paseo from npm in a scratch folder, the Mend plugin added, the
# plugin's Agent set to Codex and read back, an agent started on a fresh clone of <p>, its Mend panel
# read while the turn runs and after, Ask before acting On and Off, then the panel with the daemon's
# mend signed out; then everything it made put back.
#
#   E=<evidence dir> LANE=<lane> .agents/skills/box-main-run/recipes/paseo-panel.sh
#
# Run it from the worktree's root, started with detach.sh (it takes about two minutes). It is the
# driver Opus's second looks used on 16, 17, 18 and 19 Dec, where every part showed each night,
# while Sol's own drives missed Ask before acting and `Running` on all four (SLNT-1732): its plugin
# Agent stayed Claude (a mode menu of only Default and Plan) because a navigation right after the
# click dropped the save, its first read of the panel came after a turn of a few seconds had ended,
# and on 18 Dec its daemon's PATH lacked git. So this script keeps the run shell's PATH for the
# daemon, sets Agent on the host's plugin page and waits for it to read Codex, starts the agent with
# `paseo run` and opens its panel at once, polling every 250 ms.
#
# Writes <E>/acp.paseo-panel/: cli.log, look.log, setup/, picker/, live/ and signed-out/ (each the web
# driver's steps.log and captures; a part not seen is that module's FAILED line), worktrees-before
# and -after, and new-worktrees.txt. Exits 0 when all four modules ended, 1 otherwise, 2 on a usage
# error. The flow's result.txt is still the subagent's, judged against the See line.
set -u

: "${E:?set E to the evidence dir of the run}"
: "${LANE:?set LANE to the lane (a, b or c)}"
root=$(pwd)
[[ -f $root/integrations/paseo/paseo-plugin.json ]] || { echo "paseo-panel.sh: run it from the worktree's root" >&2; exit 2; }
R=$HOME/.local/state/mend-main-run
O=$E/acp.paseo-panel
M=$R/lanes/$LANE/bin/M
W=$R/lanes/$LANE/bin/web
P=boat-check-ubuntu
PORT=${PASEO_PORT:-39193}
URL=http://127.0.0.1:$PORT
VERSION=$(jq -r '.requirements.paseo' integrations/paseo/paseo-plugin.json | sed -E 's/^>=([0-9.]+).*/\1/')
mkdir -p "$O"
S=$(mktemp -d)
echo "$S" >"$O/scratch.txt"
L() { .agents/skills/box-main-run/cli-log.mjs "$O" -- "$@"; }
step() { echo "=== $1 $(date -u +%T)" | tee -a "$O/look.log"; }
# The daemon's PATH: the lane's mend first, then the run shell's own, so it finds node and git.
PX=(env HOME="$S/home" PASEO_HOME="$S/data" PATH="$S/path:$PATH" "$S/tool/node_modules/.bin/paseo")
daemon() {
  .agents/skills/box-main-run/detach.sh start "$O" "$1" -- env HOME="$S/home" PASEO_HOME="$S/data" \
    PASEO_LISTEN=127.0.0.1:$PORT PASEO_RELAY_ENABLED=false PASEO_WEB_UI_ENABLED=true \
    PATH="$S/path:$PATH" "$S/tool/node_modules/.bin/paseo" daemon run
  for _ in $(seq 1 45); do
    curl -s -o /dev/null -w '%{http_code}' "$URL/" | grep -q 200 && return 0
    sleep 2
  done
  echo "paseo-panel.sh: the daemon did not answer on $URL in 90 s" | tee -a "$O/look.log"
  return 1
}
drive() {
  local name=$1 limit=$2
  PASEO_URL=$URL PASEO_SRV=${SRV:-} PASEO_AGENT=${AGENT:-} PASEO_CLONE=${PASEO_CLONE:-} MAIN_RUN_BROWSER=paseo timeout "$limit" \
    "$W" "$O/$name" "$root/.agents/skills/box-main-run/recipes/paseo/$name.mjs" >"$O/$name.out" 2>&1
  local code=$?
  echo "$name exit $code" | tee -a "$O/look.log"
  return $code
}
failed=0

"$M" worktrees --project "$P" --json >"$O/worktrees-before.json" 2>&1

step install
# Paseo's browser state is cleared once, here: setup connects the browser to this daemon's host and
# the later steps reuse that state. Cleared before each step, picker, live and signed-out land on
# /open-project ("No projects yet") and time out (20 Dec, SLNT-1737).
rm -f "$R/private/paseo-browser-$LANE.json"
mkdir -p "$S/home" "$S/path" "$S/data" "$O/no-login"
env HOME="$S/home" npm_config_cache="$S/npm" npm install --silent --prefix "$S/tool" "@getpaseo/cli@$VERSION" >"$O/install.log" 2>&1
echo "install @getpaseo/cli@$VERSION exit $?" | tee -a "$O/look.log"
printf '#!/bin/sh\nexec %s "$@"\n' "$M" >"$S/path/mend" && chmod +x "$S/path/mend"
printf '{"pluginsEnabled":true}' >"$S/data/config.json"
git clone -q https://github.com/octocat/Hello-World.git "$S/paseo" && git -C "$S/paseo" config maintenance.auto false

step daemon
daemon daemon || failed=1
L "${PX[@]}" plugin add "$root/integrations/paseo" >/dev/null
SRV=$(cat "$S/data/server-id" 2>/dev/null)
echo "$SRV" >"$O/srv.txt"

step setup
drive setup 4m || failed=1

step picker
PASEO_CLONE=$S/paseo drive picker 3m || failed=1

step live
L "${PX[@]}" run --provider mend --cwd "$S/paseo" --no-wait 'Create PASEO.md with one line, then run `ls`' >"$O/run.out" 2>&1
AGENT=$(grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' "$O/run.out" | tail -1)
echo "agent ${AGENT:-none} · host ${SRV:-none}" | tee -a "$O/look.log"
drive live 7m || failed=1

step signed-out
.agents/skills/box-main-run/detach.sh stop "$O" daemon >/dev/null
printf '#!/bin/sh\nexec env XDG_CONFIG_HOME=%s %s "$@"\n' "$O/no-login" "$M" >"$S/path/mend"
daemon daemon2 || failed=1
drive signed-out 3m || failed=1

step restore
printf '#!/bin/sh\nexec %s "$@"\n' "$M" >"$S/path/mend"
L "${PX[@]}" plugin remove mend >/dev/null
.agents/skills/box-main-run/detach.sh stop "$O" daemon2 >/dev/null
"$M" worktrees --project "$P" --json >"$O/worktrees-after.json" 2>&1
jq -rn --slurpfile b "$O/worktrees-before.json" --slurpfile a "$O/worktrees-after.json" \
  '($a[0].worktrees | map(.name)) - ($b[0].worktrees | map(.name)) | .[]' >"$O/new-worktrees.txt" 2>/dev/null
for name in $(cat "$O/new-worktrees.txt"); do
  for id in $("$M" sessions --all --project "$P" --json 2>/dev/null |
    jq -r --arg w "$name" '.data.sessions[] | select((.worktree // .worktreeName) == $w and (.status == "running" or .status == "idle" or .status == "starting" or .status == "waiting")) | .id'); do
    L "$M" stop "${id:0:8}" >/dev/null
  done
  L "$M" worktrees rm "$name" --force --project "$P" >/dev/null
done
"$M" worktrees --project "$P" --json >"$O/worktrees-restored.json" 2>&1
echo "removed: $(tr '\n' ' ' <"$O/new-worktrees.txt")· left: $(jq -r --slurpfile n <(jq -R . "$O/new-worktrees.txt") '[.worktrees[].name] - ([.worktrees[].name] - $n) | join(" ")' "$O/worktrees-restored.json" 2>/dev/null)" | tee -a "$O/look.log"
rm -rf "${S:?}"

step done
exit $failed
