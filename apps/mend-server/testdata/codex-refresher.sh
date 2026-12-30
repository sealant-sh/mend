#!/bin/bash
# A stand-in for `codex app-server` asked to refresh, as Codex 0.180.0 does it (docs/blood-agents.md,
# "The refresher"): on `account/read { refreshToken: true }` it sends the login's refresh token to
# the token endpoint at $MEND_TEST_PROVIDER_URL, writes what comes back into $CODEX_HOME/auth.json,
# and only then answers. Like Codex with no network beyond the token endpoint, it answers
# `workspace routing discovery failed` even after a refresh it made, so the server must read the
# file back and never trust the answer. Made-up logins only.
auth="$CODEX_HOME/auth.json"
log="${MEND_TEST_PROVIDER_LOG:-/dev/null}"
while IFS= read -r l; do
  id=$(printf '%s' "$l" | sed -n 's/^{"id":\([0-9]*\),.*/\1/p')
  case "$l" in
    *'"method":"initialize"'*) echo '{"id":'"$id"',"result":{"userAgent":"stand-in"}}' ;;
    *'"method":"account/read"'*)
      rt=$(sed -n 's/.*"refresh_token":"\([^"]*\)".*/\1/p' "$auth")
      echo "refresher asked with $rt" >> "$log"
      reply=$(curl -s --max-time 10 -X POST -H 'content-type: application/json' \
        -d '{"client_id":"stand-in","grant_type":"refresh_token","refresh_reason":"forced","refresh_token":"'"$rt"'"}' \
        "$MEND_TEST_PROVIDER_URL/oauth/token")
      if [ -z "$reply" ]; then
        echo '{"id":'"$id"',"error":{"code":-32603,"message":"failed to refresh: error sending request: connection closed"}}'
        continue
      fi
      case "$reply" in
        *'"error"'*)
          code=$(printf '%s' "$reply" | sed -n 's/.*"error": *"\([^"]*\)".*/\1/p')
          echo '{"id":'"$id"',"error":{"code":-32603,"message":"failed to refresh token: '"$code"'"}}'
          continue ;;
      esac
      at=$(printf '%s' "$reply" | sed -n 's/.*"access_token": *"\([^"]*\)".*/\1/p')
      it=$(printf '%s' "$reply" | sed -n 's/.*"id_token": *"\([^"]*\)".*/\1/p')
      nr=$(printf '%s' "$reply" | sed -n 's/.*"refresh_token": *"\([^"]*\)".*/\1/p')
      printf '{"auth_mode":"chatgpt","OPENAI_API_KEY":null,"tokens":{"id_token":"%s","access_token":"%s","refresh_token":"%s","account_id":"acct-made-up"},"last_refresh":"%s"}' \
        "$it" "$at" "$nr" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$auth.tmp" && mv "$auth.tmp" "$auth"
      echo '{"id":'"$id"',"error":{"code":-32603,"message":"workspace routing discovery failed"}}' ;;
  esac
done
