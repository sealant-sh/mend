#!/bin/sh
# Which hosts the agents in the workspace image call by themselves: their telemetry, feature flags,
# update checks and model lists (docs/blood-git-logins.md, 6d). Each agent runs as Mend runs it
# (`codex app-server`, Claude Code in stream-json), as the image's agent user, in a container with
# no network, its proxy a logger on loopback that refuses every request, and its API a dead port.
# Nothing reaches the internet. Run it when an agent's version in images/base changes, and update
# the table in apps/mend-node/src/agent_hosts.blood with what it says. Not run in CI.
#
#   tooling/agent-hosts/measure.sh [IMAGE]      IMAGE: one with python3 (default mend-nettest:ci)
set -eu
image="${1:-mend-nettest:ci}"
here="$(cd "$(dirname "$0")" && pwd)"
out="$(mktemp -d)"
proxy='HTTPS_PROXY=http://127.0.0.1:3128 HTTP_PROXY=http://127.0.0.1:3128 https_proxy=http://127.0.0.1:3128 http_proxy=http://127.0.0.1:3128 NO_PROXY=127.0.0.1,localhost'

run() {
    name="$1"; shift
    : > "$out/$name.log"
    timeout 200 docker run --rm --network none -v "$here:/tools:ro" -v "$out:/out" "$image" sh -c "
        python3 /tools/logproxy.py /out/$name.log & sleep 1
        mkdir -p \$HOME/w && cd \$HOME/w && git init -q .
        export $proxy $*
        $RUN
        sleep 30" > "$out/$name.out" 2>&1 || true
    # The driver says whether Codex started a thread: a run that never started proves nothing.
    grep -q "no thread" "$out/$name.out" && echo "   (warning: $name started no thread; see $out/$name.out)"
    echo "== $name"
    if [ -s "$out/$name.log" ]; then sed -E 's/ HTTP\/1\.[01]//' "$out/$name.log" | sort | uniq -c | sort -rn; else echo "   (no host asked for)"; fi
}

claude_turn='printf "%s\n" "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"say hi\"}]}}" | timeout 60 claude --print --verbose --input-format stream-json --output-format stream-json --include-partial-messages --replay-user-messages --permission-mode bypassPermissions'
codex_turn='mkdir -p \$HOME/.codex && timeout 90 python3 /tools/drive_codex.py 60'
claude_env='CLAUDE_CONFIG_DIR=\$HOME/.claude ANTHROPIC_BASE_URL=http://127.0.0.1:9 ANTHROPIC_API_KEY=sk-ant-made-up-0000'
codex_env='CODEX_HOME=\$HOME/.codex OPENAI_BASE_URL=http://127.0.0.1:9/v1 OPENAI_API_KEY=sk-made-up-0000 CODEX_API_KEY=sk-made-up-0000'

RUN="$claude_turn" run claude "$claude_env"
RUN="$claude_turn" run claude-nonessential-off "$claude_env CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"
RUN="$claude_turn" run claude-autoupdater-off "$claude_env DISABLE_AUTOUPDATER=1"
RUN="$codex_turn" run codex-app-server "$codex_env"
# A switch's case writes its config with echo: a printf with quotes in this sh -c once wrote
# nothing, and the run said no host at all.
RUN="mkdir -p \$HOME/.codex && echo analytics.enabled=false > \$HOME/.codex/config.toml && cat \$HOME/.codex/config.toml >&2 && timeout 90 python3 /tools/drive_codex.py 60" run codex-app-server-analytics-off "$codex_env"
echo "(logs in $out)"
