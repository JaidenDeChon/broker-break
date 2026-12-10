#!/bin/sh
# Opens a Chrome window on this computer for Broker Break's agents to browse
# with, instead of the browser inside the container. Sites then see your
# computer (its graphics, fonts, time zone and screen) rather than a Linux
# server, which some bot checks block on sight. See docs/guide.md.
#
# It uses its own profile (~/.broker-break/chrome by default), never your
# everyday one. Its control port has no password: any program or container
# on this computer can drive it, so don't sign in to your own accounts in it,
# and quit it when you're not using Broker Break. A run that starts while
# it's open browses in it; otherwise runs use the container's own browser.
# You can watch the agent work in it, and pass a bot check yourself when a
# card asks.
#
#   CHROME               the Chrome to run (found by itself on macOS and Linux)
#   PD_HOST_CHROME_DIR   the profile folder
#   PD_HOST_CHROME_PORT  the port (default 9339; set the same in the container's .env)
set -eu
PORT="${PD_HOST_CHROME_PORT:-9339}"
DIR="${PD_HOST_CHROME_DIR:-$HOME/.broker-break/chrome}"
if [ -z "${CHROME:-}" ]; then
  for c in \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "$HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "$(command -v google-chrome 2>/dev/null || true)" \
    "$(command -v google-chrome-stable 2>/dev/null || true)" \
    "$(command -v chromium-browser 2>/dev/null || true)" \
    "$(command -v chromium 2>/dev/null || true)"; do
    if [ -n "$c" ] && [ -x "$c" ]; then CHROME="$c"; break; fi
  done
fi
if [ -z "${CHROME:-}" ]; then
  echo "Couldn't find Chrome. Install it from https://www.google.com/chrome/ or set CHROME to its path." >&2
  exit 1
fi
if [ "$(uname)" = "Linux" ]; then
  echo "Note: on Linux, Docker reaches this computer at its docker0 address, and Chrome listens on 127.0.0.1 only." >&2
  echo "Forward the port for it (any container can then reach it): socat TCP-LISTEN:$PORT,bind=172.17.0.1,fork TCP:127.0.0.1:$PORT" >&2
fi
mkdir -p "$DIR"
chmod 700 "$DIR"
echo "Chrome for Broker Break is open. Agent runs use it until you quit it."
exec "$CHROME" \
  --user-data-dir="$DIR" \
  --remote-debugging-port="$PORT" \
  --no-first-run \
  --no-default-browser-check \
  about:blank
