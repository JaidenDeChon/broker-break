#!/bin/sh
# Runs the Broker Break agent with Claude Code on this computer, signed in
# as you, instead of inside the container. Turn on "Run the agent on my
# computer" in the dashboard (or: docker compose exec app pd settings set
# agent.on_host true) so the app stops starting its own runs, then run this
# from cron, launchd or by hand. See docs/guide.md.
#
# The data, the vault key and the browser stay in the container: Claude Code
# here only talks to the two tools the container starts for it.
#
#   MAX_JOBS   jobs per run (default 10)
#   CLAUDE     the claude command (default: claude)
set -eu
cd "$(dirname "$0")/.."
MAX_JOBS="${MAX_JOBS:-10}"
CLAUDE="${CLAUDE:-claude}"

pd() { docker compose exec -T app pd "$@" < /dev/null; }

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
trap 'rm -rf "$tmp"; pd agent host-done "$work" > /dev/null 2>&1 || true' EXIT
pd agent host-part "$work" system > "$tmp/system.md"
pd agent host-part "$work" mcp > "$tmp/mcp.json"

"$CLAUDE" -p "$(pd agent host-part "$work" prompt)" \
  --append-system-prompt-file "$tmp/system.md" \
  --mcp-config "$tmp/mcp.json" \
  --strict-mcp-config \
  --allowedTools "$(pd agent host-part "$work" allowed)" \
  --disallowedTools "$(pd agent host-part "$work" disallowed)" \
  --output-format json
