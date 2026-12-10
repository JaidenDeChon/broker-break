#!/bin/sh
# The Broker Break helper, for macOS and Linux.
#
# The app runs in Docker and can't touch this computer, so a few buttons in
# the dashboard (like Update) need something here to do the work. This is
# it: every few seconds it asks the app, on this computer only, whether a
# person clicked one of those buttons, does that one thing, and sends back
# what happened. It only knows the actions listed in run_job below.
#
# The installer sets it up; nobody needs to run this by hand.
#
#   helper.sh install    start it now and at every login
#   helper.sh uninstall  stop it and don't start it at login
#   helper.sh run        what launchd or systemd runs
set -u
cd "$(dirname "$0")/.." || exit 1
REPO="$(pwd)"
# Raise when the helper's behaviour changes, so the dashboard can tell an old one.
HELPER_VERSION=1
LABEL="org.brokerbreak.helper"
UNIT="broker-break-helper.service"
URL="http://127.0.0.1:4321"
# Docker Desktop's command can live in any of these; launchd starts with a bare PATH.
export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin:$HOME/.docker/bin:/Applications/Docker.app/Contents/Resources/bin"

case "$(uname -s)" in
  Darwin) OS=mac ;;
  *) OS=linux ;;
esac

# Sends a request to the app, with the token only the installer and the app know.
call() {
  path="$1"
  shift
  token="$(cat secrets/helper_token 2> /dev/null)" || return 1
  [ -n "$token" ] || return 1
  curl -fsS -m 20 -X POST -H "Authorization: Bearer $token" -H "X-Broker-Break: 1" "$@" "$URL/helper/$path"
}

# What the job printed so far, and whether it's finished.
send() {
  tail -c 16000 "$2" | call "jobs/$1?state=$3" -H "Content-Type: text/plain" --data-binary @- > /dev/null 2>&1
}

run_job() {
  id="$1"
  log="$(mktemp)"
  case "$2" in
    # Fetch the newest version, rebuild and restart. The installer keeps the key, data and settings.
    update) set -- sh "$REPO/install.sh" --update --no-open ;;
    *)
      echo "This helper doesn't know how to do \"$2\". Update Broker Break." > "$log"
      send "$id" "$log" failed
      rm -f "$log"
      return
      ;;
  esac
  PD_FROM_HELPER=1 "$@" > "$log" 2>&1 < /dev/null &
  pid=$!
  while kill -0 "$pid" 2> /dev/null; do
    send "$id" "$log" running
    sleep 3
  done
  state=failed
  wait "$pid" && state="done"
  # The app may be restarting: keep trying for two minutes.
  i=0
  until send "$id" "$log" "$state" || [ "$i" -ge 40 ]; do
    i=$((i + 1))
    sleep 3
  done
  rm -f "$log"
}

run() {
  while :; do
    answer="$(call check-in -H "Content-Type: application/json" -d "{\"os\":\"$OS\",\"version\":\"$HELPER_VERSION\"}" 2> /dev/null)"
    id="$(printf '%s' "$answer" | sed -n 's/.*"id":"\([0-9a-f-]*\)".*/\1/p')"
    action="$(printf '%s' "$answer" | sed -n 's/.*"action":"\([a-z-]*\)".*/\1/p')"
    if [ -n "$id" ] && [ -n "$action" ]; then
      run_job "$id" "$action"
      # An update may have brought a new helper: stop, and launchd or systemd starts the new one.
      [ "$action" = update ] && exit 0
    fi
    sleep 5
  done
}

install_mac() {
  agent="$HOME/Library/LaunchAgents/$LABEL.plist"
  logs="$HOME/Library/Logs/Broker Break"
  mkdir -p "$HOME/Library/LaunchAgents" "$logs"
  # Written in full every time, so a moved folder is picked up.
  cat > "$agent.tmp" << PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>$(xml "$REPO/scripts/helper.sh")</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>$(xml "$logs/helper.log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml "$logs/helper.log")</string>
</dict>
</plist>
PLIST
  mv "$agent.tmp" "$agent"
  domain="gui/$(id -u)"
  launchctl bootout "$domain/$LABEL" 2> /dev/null || true
  # The old one can take a moment to stop; until it has, bootstrap fails.
  i=0
  until launchctl bootstrap "$domain" "$agent" 2> /dev/null; do
    i=$((i + 1))
    [ "$i" -lt 10 ] || return 1
    sleep 1
  done
}

install_linux() {
  if ! command -v systemctl > /dev/null 2>&1 || ! systemctl --user show-environment > /dev/null 2>&1; then
    echo "This system has no systemd user session, so the helper can't start by itself."
    echo "Start it at login some other way: sh \"$REPO/scripts/helper.sh\" run"
    return 1
  fi
  dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$dir"
  cat > "$dir/$UNIT" << UNITFILE
[Unit]
Description=Broker Break helper (does what the dashboard's Update button asks)

[Service]
ExecStart=/bin/sh "$REPO/scripts/helper.sh" run
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
UNITFILE
  systemctl --user daemon-reload
  systemctl --user enable "$UNIT" > /dev/null 2>&1
  systemctl --user restart "$UNIT"
  if [ "$(loginctl show-user "$USER" -p Linger --value 2> /dev/null)" != yes ]; then
    echo "The helper runs while you're logged in. To keep it running on a server nobody logs in to,"
    echo "run: loginctl enable-linger $USER"
  fi
}

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

case "${1:-}" in
  install)
    if [ "$OS" = mac ]; then install_mac; else install_linux; fi
    ;;
  uninstall)
    if [ "$OS" = mac ]; then
      launchctl bootout "gui/$(id -u)/$LABEL" 2> /dev/null || true
      rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
    else
      systemctl --user disable --now "$UNIT" 2> /dev/null || true
      rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$UNIT"
    fi
    ;;
  run) run ;;
  *)
    echo "Usage: helper.sh install|uninstall|run"
    exit 1
    ;;
esac
