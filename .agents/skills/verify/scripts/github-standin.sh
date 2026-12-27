#!/usr/bin/env bash
# A stand-in for github.com on a throwaway Mend: a verify stack, or a check VM. A stack has no GitHub
# account and nothing here may push to a real repository, so landing on GitHub is otherwise fixtures.
#
#   github-standin.sh up                 three repositories, https://github.com/northwind/checkout-{api,web,sdk}
#   github-standin.sh workspaces         `gh` in every running session's workspace
#   github-standin.sh map <project>      map the project to the Linear team CHK
#   github-standin.sh ask <path>         /pulls · /set?number=&state=&mergeable=&above= · /move?repo=&branch= · /unmove?…
#
# Real: Mend's own git (its container's `git` sends github.com/northwind to the stand-in), every push
# and refusal, and everything Mend asks `gh`. Not real: GitHub's answers, and the owner's login.
# It changes the Mend container and the workspaces it finds, so only use it where both are thrown away.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
mend=mend-mend-1

# docker, inside the stack's own daemon or on the check VM.
inside() {
  if [ -n "${MEND_VERIFY_BOX_SSH:-}" ]; then
    # shellcheck disable=SC2086 # the ssh arguments, as MEND_VERIFY_BOX_SSH holds them
    ssh $MEND_VERIFY_BOX_SSH "docker $(printf '%q ' "$@")"
    return
  fi
  local outer=${MEND_VERIFY_OUTER_NAME:-st-verify-outer} service
  service=$(docker exec "$outer" docker ps --format '{{.Names}}' | grep -- '-docker$' | head -1)
  docker exec -i "$outer" docker exec -i -e DOCKER_HOST=tcp://127.0.0.1:2375 "$service" docker "$@"
}

case "${1:-}" in
  up)
    inside exec -i -u 0 "$mend" sh -c 'cat > /opt/github-standin.mjs' < "$here/github-standin/server.mjs"
    inside exec -u 0 -d "$mend" sh -c 'node /opt/github-standin.mjs > /tmp/github-standin.log 2>&1'
    inside exec -i -u 0 "$mend" sh < "$here/github-standin/git.sh"
    for _ in $(seq 1 20); do
      inside exec "$mend" git ls-remote https://github.com/northwind/checkout-api > /dev/null 2>&1 && break
      sleep 0.5
    done
    inside exec "$mend" git ls-remote https://github.com/northwind/checkout-api
    ;;
  workspaces)
    inside ps --format '{{.Names}}' | grep '^sealant-' | grep -v -- '-docker$' | while read -r workspace; do
      inside network connect "$workspace-egress" "$mend" < /dev/null 2> /dev/null || true
      address=$(inside inspect -f "{{(index .NetworkSettings.Networks \"$workspace-egress\").IPAddress}}" "$mend" < /dev/null)
      sed "s/STANDIN/$address/" "$here/github-standin/gh" |
        inside exec -i -u 0 "$workspace" sh -c 'rm -f /usr/bin/gh /usr/local/bin/gh; cat > /usr/local/bin/gh; chmod 755 /usr/local/bin/gh; ln -s /usr/local/bin/gh /usr/bin/gh'
      echo "gh · $workspace"
    done
    ;;
  map)
    printf '%s' "insert into project_linear_mappings (project_id, organization_id, team_id, team_key, team_name) select id, organization_id, 't', 'CHK', 'Checkout' from projects where name = '${2:?a project}' on conflict do nothing" |
      inside exec -i mend-postgres-1 sh -c 'psql -U "$POSTGRES_USER" -d mend'
    ;;
  ask)
    inside exec "$mend" node -e 'fetch("http://127.0.0.1:8099" + process.argv[1]).then((r) => r.text()).then((t) => console.log(t))' "${2:?a path}"
    ;;
  *)
    sed -n '2,14p' "$0" >&2
    exit 2
    ;;
esac
