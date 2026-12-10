#!/bin/sh
# Runs the Broker Break agent with Claude Code on this computer, signed in
# as you, instead of inside the container. With "Run the agent on my
# computer" on in the dashboard, the Broker Break helper runs this when work
# is due; you can also run it by hand. See docs/guide.md.
#
# The data, the vault key and the browser stay in the container: Claude Code
# here only gets the two tools the container starts for it, and keeps no
# transcript.
#
#   MAX_JOBS        jobs per run (default 10)
#   CLAUDE          the claude command (default: claude)
#   PD_AGENT_MODEL  a model to use instead of the default
#   PD_OLLAMA_URL   a local Ollama, like http://localhost:11434 (needs PD_AGENT_MODEL;
#                   this computer's address, not the container's)
set -eu
cd "$(dirname "$0")/.."
MAX_JOBS="${MAX_JOBS:-10}"
CLAUDE="${CLAUDE:-claude}"
# Claude Code runs in an empty folder; its tools reach the app through this file.
COMPOSE_FILE="$PWD/compose.yaml"
export COMPOSE_FILE

pd() { docker compose exec -T app pd --actor host-agent "$@" < /dev/null; }

plan="$(pd agent host-plan --max-jobs "$MAX_JOBS")" || {
  echo "Couldn't plan a run: $plan" >&2
  exit 1
}
work="$(printf '%s' "$plan" | sed -n 's/.*"work":"\([^"]*\)".*/\1/p')"
if [ -z "$work" ]; then
  echo "Nothing is due."
  exit 0
fi

tmp="$(mktemp -d)"
cleanup() {
  rm -rf "$tmp"
  pd agent host-done "$work" > /dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT HUP TERM

# Each part goes to a file first, so a failed call stops here instead of reaching claude.
pd agent host-part "$work" system > "$tmp/system.md"
pd agent host-part "$work" mcp > "$tmp/mcp.json"
pd agent host-part "$work" args > "$tmp/args"
# Checked in the container, so the rules live in one place.
docker compose exec -T -e PD_OLLAMA_URL="${PD_OLLAMA_URL:-}" -e PD_AGENT_MODEL="${PD_AGENT_MODEL:-}" \
  app pd --actor host-agent agent host-model < /dev/null > "$tmp/model" || {
  cat "$tmp/model" >&2
  exit 1
}
mkdir "$tmp/run"

set --
while IFS= read -r arg || [ -n "$arg" ]; do
  case "$arg" in
    "{system_file}") arg="$tmp/system.md" ;;
    "{mcp_file}") arg="$tmp/mcp.json" ;;
  esac
  set -- "$@" "$arg"
done < "$tmp/args"

if grep -q '^env=' "$tmp/model"; then
  # Ollama: no Claude login or endpoint from this shell reaches it.
  for v in $(env | sed -n 's/^\(ANTHROPIC_[A-Z_]*\)=.*/\1/p') CLAUDE_CODE_OAUTH_TOKEN; do unset "$v"; done
fi
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    env=*) export "${line#env=}" ;;
    arg=*) set -- "$@" "${line#arg=}" ;;
  esac
done < "$tmp/model"

cd "$tmp/run"
if [ -n "${PD_FROM_HELPER:-}" ]; then
  # Run by the helper, whose output is kept in the dashboard: errors only, not the agent's answer.
  "$CLAUDE" "$@" > /dev/null
else
  "$CLAUDE" "$@"
fi
