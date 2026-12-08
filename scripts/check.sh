#!/usr/bin/env bash
# Quick health check: is the repo in sync, and is the connector reachable?
set -uo pipefail

URL="${CONNECTOR_URL:-https://nvidia-claude-connector-mcp.mak-dev-90.workers.dev}"

echo "── repo ─────────────────────────────────────────────"
if [ -d .git ]; then
  git fetch -q origin 2>/dev/null
  local_head=$(git rev-parse --short HEAD)
  remote_head=$(git ls-remote origin refs/heads/main | cut -c1-7)
  echo "local  : $local_head"
  echo "remote : $remote_head"
  [ "$local_head" = "$remote_head" ] && echo "status : in sync ✓" || echo "status : OUT OF SYNC ✗"
  dirty=$(git status --porcelain | wc -l | tr -d ' ')
  echo "dirty  : $dirty file(s)"
else
  echo "not a git checkout"
fi

echo
echo "── connector ────────────────────────────────────────"
health=$(curl -sS -m 10 "$URL/health" 2>&1) || true
echo "health : ${health:-UNREACHABLE}"

code=$(curl -sS -m 10 -o /dev/null -w '%{http_code}' -X POST "$URL/mcp" \
  -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' 2>/dev/null || echo 000)
case "$code" in
  401) echo "mcp    : $code ✓ reachable, OAuth required (expected)";;
  000) echo "mcp    : UNREACHABLE ✗";;
  *)   echo "mcp    : $code ✗ unexpected — expected 401";;
esac

disc=$(curl -sS -m 10 -o /dev/null -w '%{http_code}' "$URL/.well-known/oauth-protected-resource" 2>/dev/null || echo 000)
echo "oauth  : $disc $([ "$disc" = "200" ] && echo '✓' || echo '✗')"
