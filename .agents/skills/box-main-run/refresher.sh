#!/usr/bin/env bash
# Make lane A's copy the one place the run's agent logins are refreshed (SKILL.md, steps 3 and 6).
#
#   MEND_VERIFY_BOX_SSH='<lane A>' .agents/skills/box-main-run/refresher.sh lift
#   MEND_VERIFY_BOX_SSH='<lane A>' .agents/skills/box-main-run/refresher.sh state
#   MEND_VERIFY_BOX_SSH='<lane A>' .agents/skills/box-main-run/refresher.sh next <UTC>
#   MEND_VERIFY_BOX_SSH='<lane B or C>' .agents/skills/box-main-run/refresher.sh hold
#
# Every copy holds the same Codex and Claude logins, and a refresh spends the refresh token every
# other copy holds. So the saved data holds each login against refresh (`pnpm verify vm save` sets a
# refresh claim of 2999 that sealant's keep-fresh sweepers never take), and only lane A lifts it.
#
#   lift    clears that claim in the copy: its sweepers then refresh a login that is due, Claude's
#           within 15 minutes, Codex's at its next check once its access token is within 24 hours
#           of expiry. Prints `lifted=<n>`.
#   hold    sets that claim in a copy whose data lacks it (a master built before SLNT-1216): every lane
#           but A, at once after it boots. Prints `held=<n>`.
#   state   one line per active login, non-secret columns only:
#           `login <provider> <kind> · <status> · synced <UTC> · claim held|free|<until> · <outcome>`
#           then `sweeper · worker started <UTC> · next Codex check about <UTC>`.
#   next    the first check of the Codex sweeper at or after <UTC> (logins.mjs's `window opens`)
#           and after now, and how long to sleep to read `state` 5 minutes past it:
#           `next Codex check about <UTC> · at or after <UTC> · worker started <UTC> · wait <s> s`.
#
# sealant's Codex sweeper (apps/worker/src/workers/refresh-codex-sessions.ts) checks 60 minutes
# after its worker starts, then 60 minutes after each check ends; its worker is a process in the
# Mend container, so a deploy restarts it and its checks. A check takes a second or two, so `next`
# counts whole hours from the worker's start; the 5 minutes cover the drift.
set -uo pipefail

verb=${1:?usage: refresher.sh lift|hold|state|next <UTC>}
: "${MEND_VERIFY_BOX_SSH:?set MEND_VERIFY_BOX_SSH to the copy of lane A}"
read -r -a box_ssh <<<"$MEND_VERIFY_BOX_SSH"
# q <sql>: runs it in sealant's database on the copy, the SQL on stdin, one row per line.
q() {
  ssh -o BatchMode=yes -o ConnectTimeout=10 "${box_ssh[@]}" \
    "docker exec -i mend-postgres-1 psql -U postgres -d sealant_control_plane -At -F ' · ' -v ON_ERROR_STOP=1" <<<"$1"
}
now=${REFRESHER_NOW:-$(date +%s)}
utc() { date -u -d "@$1" +%FT%TZ; }
# The epoch second the copy's sealant worker started, from its process's elapsed time.
worker_started() {
  local up
  up=$(ssh -o BatchMode=yes -o ConnectTimeout=10 "${box_ssh[@]}" \
    'pid=$(pgrep -o -f "^(/[^ ]*/)?node /opt/sealant/worker/dist/index.js") && ps -o etimes= -p "$pid"') || return 1
  up=${up//[[:space:]]/}
  [[ $up =~ ^[0-9]+$ ]] || return 1
  echo $((now - up))
}
# next_check <worker start> <epoch>: the first check at or after <epoch>, the first an hour in.
next_check() {
  local k=$(( ($2 - $1 + 3599) / 3600 ))
  (( k < 1 )) && k=1
  echo $(( $1 + k * 3600 ))
}

LIFT="update connected_accounts set refresh_claimed_until = null where refresh_claimed_until >= '2999-01-01'"
HOLD="update connected_accounts set refresh_claimed_until = '2999-01-01 00:00:00+00' where archived_at is null and kind in ('auth-json', 'credentials-json')"
read -r -d '' STATE_SQL <<'SQL'
select 'login ' || provider || ' ' || kind,
  status,
  'synced ' || coalesce(to_char(last_synced_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI"Z"'), 'never'),
  'claim ' || case when refresh_claimed_until is null then 'free'
    when refresh_claimed_until >= '2999-01-01' then 'held'
    else 'until ' || to_char(refresh_claimed_until at time zone 'utc', 'HH24:MI"Z"') end,
  coalesce(metadata->>'lastRefreshOutcome', '-')
from connected_accounts
where archived_at is null and kind in ('auth-json', 'credentials-json')
order by provider
SQL

if [[ $verb == lift ]]; then
  out=$(q "$LIFT") || { echo "lifted=failed"; exit 1; }
  echo "lifted=${out#UPDATE }"
elif [[ $verb == hold ]]; then
  out=$(q "$HOLD") || { echo "held=failed"; exit 1; }
  echo "held=${out#UPDATE }"
elif [[ $verb == state ]]; then
  q "$STATE_SQL" || exit 1
  if started=$(worker_started); then
    echo "sweeper · worker started $(utc "$started") · next Codex check about $(utc "$(next_check "$started" "$now")")"
  else
    echo "sweeper · worker not found"
  fi
elif [[ $verb == next ]]; then
  after=$(date -u -d "${2:?usage: refresher.sh next <UTC>}" +%s) || exit 2
  started=$(worker_started) || { echo "next · worker not found"; exit 1; }
  from=$(( after > now ? after : now ))
  check=$(next_check "$started" "$from")
  echo "next Codex check about $(utc "$check") · at or after $(utc "$after") · worker started $(utc "$started") · wait $((check + 300 - now)) s"
else
  echo "usage: refresher.sh lift|hold|state|next <UTC>" >&2
  exit 2
fi
