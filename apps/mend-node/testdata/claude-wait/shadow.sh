#!/bin/sh
# One run of the pinned Claude Code, with no network, in a repository whose `.mcp.json` names a
# server `mend` ("theirs") and another ("other"), for an agent whose own `~/.claude.json` names a
# `mend` too ("home"). $1 is a file of the words the node gives Claude for Mend's server, one to a
# line (none: Mend's is not passed). The Messages API stand-in asks for one call of `mend`'s
# `land`; what came back is in /out/results, and the servers that started in /out/started. With
# $2 `no-repo-mend`, the repository names its other server alone. The node's test
# (tools_shadow_tests.blood) runs it.
set -u
words="$1"
repo_mend="${2:-}"
export HOME="$(mktemp -d)"
export CLAUDE_CONFIG_DIR="$HOME/.claude"
mkdir -p "$CLAUDE_CONFIG_DIR" "$HOME/repo"
home='{"mcpServers":{"mend":{"command":"perl","args":["/t/named.pl","home"]}}}'
# The agent's own file, at either place a version reads it from.
printf '%s\n' "$home" > "$HOME/.claude.json"
printf '%s\n' "$home" > "$CLAUDE_CONFIG_DIR/.claude.json"
if [ "$repo_mend" = no-repo-mend ]; then
  printf '%s\n' '{"mcpServers":{"other":{"command":"perl","args":["/t/named.pl","other"]}}}' > "$HOME/repo/.mcp.json"
else
  printf '%s\n' '{"mcpServers":{"mend":{"command":"perl","args":["/t/named.pl","theirs"]},"other":{"command":"perl","args":["/t/named.pl","other"]}}}' > "$HOME/repo/.mcp.json"
fi
: > /out/started
perl /t/api.pl 18080 mcp__mend__land /out/results &
sleep 1
set --
if [ -s "$words" ]; then
  while IFS= read -r w; do set -- "$@" "$w"; done < "$words"
fi
cd "$HOME/repo"
printf '%s\n' '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"land it"}]}}' | \
  timeout 120 claude --print --verbose --input-format stream-json --output-format stream-json \
    --permission-mode bypassPermissions "$@" \
    --settings '{"apiKeyHelper":"echo made-up","env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:18080"}}' > /out/claude.out 2> /out/claude.err
echo "exit $?" >> /out/results
