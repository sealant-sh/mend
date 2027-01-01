#!/bin/sh
# One run of the pinned Claude Code in the workspace image, with no network: the Messages API stand-in
# on loopback asks for one call of Mend's tool `land`, whose server (slow.pl, in place of Mend's)
# answers after $1 s, with MCP_TOOL_TIMEOUT at $2 ms. $3 is a file of the words the node gives
# Claude for Mend's server (`claude_tools_with`), one to a line. What came back to the model is in
# /out/results. The node's test (tools_wait_tests.blood) runs it.
set -u
secs="$1"; limit="$2"; words="$3"
export HOME="$(mktemp -d)"
export CLAUDE_CONFIG_DIR="$HOME/.claude"
perl /t/api.pl 18080 mcp__mend__land /out/results &
sleep 1
set --
while IFS= read -r w; do set -- "$@" "$(printf '%s' "$w" | sed "s|@SLOW@|$secs|")"; done < "$words"
printf '%s\n' '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"land it"}]}}' | \
  MCP_TOOL_TIMEOUT="$limit" timeout 300 claude --print --verbose --input-format stream-json --output-format stream-json \
    --permission-mode bypassPermissions "$@" \
    --settings '{"apiKeyHelper":"echo made-up","env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:18080"}}' > /out/claude.out 2> /out/claude.err
echo "exit $?" >> /out/results
