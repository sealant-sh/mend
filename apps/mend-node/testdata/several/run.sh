#!/bin/sh
# One run of the pinned Claude Code and Codex in a workspace of two repositories as the node lays
# it out (several_docker_tests.blood): /workspace/repo a plain directory, `api` and `web` each a git
# repository in it, the note and links made as the node makes them (/in/note, /in/links.sh with the
# pairs in /in/pairs). No network, a made-up home and login, and a stand-in model on loopback that
# keeps every request in /out. Each rules file and skill holds a marker of its own.
set -u
W=/workspace/repo
mkdir -p "$W"
cd "$W"
for r in api web; do
  mkdir -p "$r/src"
  git -C "$r" init -q -b main
  printf 'hello from %s\n' "$r" > "$r/src/x.txt"
done
printf '# api rules (MARK-API-AGENTS)\n' > api/AGENTS.md
mkdir -p api/.claude/commands api/.claude/skills/check api/.agents/skills/ccheck
printf -- '---\ndescription: hello of api\n---\nsay hi\n' > api/.claude/commands/hello.md
printf -- '---\nname: check\ndescription: check of api (MARK-API-SKILL)\n---\nRead helper.txt beside this file.\n' > api/.claude/skills/check/SKILL.md
printf 'MARK-API-HELPER\n' > api/.claude/skills/check/helper.txt
printf -- '---\nname: ccheck\ndescription: codex check of api (MARK-API-CSKILL)\n---\nDo it.\n' > api/.agents/skills/ccheck/SKILL.md
# The note and the links, as the node makes them.
cp /in/note "$W/AGENTS.md"
ln -s AGENTS.md "$W/CLAUDE.md"
set --
while IFS= read -r l; do set -- "$@" "$l"; done < /in/pairs
# As the node runs it: `sh -c` with the top directory as $0.
sh -c "$(cat /in/links.sh)" "$W" "$@" > /out/links.out 2>&1
echo "links exit $?" >> /out/exits
ls -la "$W/.claude/commands" "$W/.claude/skills" "$W/.agents/skills" > /out/links.ls 2>&1

# Claude Code, as the node runs it.
export HOME="$(mktemp -d)"
export CLAUDE_CONFIG_DIR="$HOME/.claude"
mkdir -p "$CLAUDE_CONFIG_DIR"
perl /t/claude-api.pl 18080 /out/claude-req &
api=$!
sleep 1  # wait: the stand-in listens within a second; Claude Code retries a refused connection
cd "$W"
printf '%s\n' '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Read api rules and work there."}]}}' | \
  timeout 120 claude --print --verbose --input-format stream-json --output-format stream-json \
    --permission-mode bypassPermissions \
    --settings '{"apiKeyHelper":"echo made-up","env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:18080"}}' > /out/claude.out 2> /out/claude.err
echo "claude exit $?" >> /out/exits
kill "$api" 2>/dev/null  # kill: this script's own stand-in, by its $!

# Codex, as the node runs it: app-server, with the node's settings and a stand-in provider.
export HOME="$(mktemp -d -p /home/agent)"
export CODEX_HOME="$HOME/.codex"
mkdir -p "$CODEX_HOME"
{
  printf 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n'
  printf 'model = "probe-model"\nmodel_provider = "probe"\n\n'
  printf '[model_providers.probe]\nname = "probe"\nbase_url = "http://127.0.0.1:18081/v1"\nwire_api = "responses"\nenv_key = "PROBE_KEY"\n'
} > "$CODEX_HOME/config.toml"
export PROBE_KEY=made-up
mkdir -p /out/codex
perl /t/codex-api.pl 18081 /out/codex/req &
api=$!
sleep 1  # wait: as above, for the stand-in to listen
cd "$W"
timeout 150 perl /t/codex-drive.pl /out/codex/rpc.log "$W" 2> /out/codex/drive.err
echo "codex exit $?" >> /out/exits
kill "$api" 2>/dev/null  # kill: this script's own stand-in, by its $!
