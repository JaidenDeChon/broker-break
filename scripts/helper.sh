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
HELPER_VERSION=5
# With no answer from the app for this long, the run that wanted Chrome open is gone.
APP_SILENT_SECONDS=120
LABEL="org.brokerbreak.helper"
UNIT="broker-break-helper.service"
# Docker Desktop's command, and Claude Code's, can live in any of these; launchd starts with a bare PATH.
export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin:$HOME/.docker/bin:/Applications/Docker.app/Contents/Resources/bin:$HOME/.local/bin:$HOME/.claude/local"

case "$(uname -s)" in
  Darwin) OS=mac ;;
  *) OS=linux ;;
esac

get_env() { [ -f .env ] && sed -n "s/^$1=//p" .env | head -n 1 | sed "s/^'\(.*\)'$/\1/" || true; }
# Sets KEY='value' in .env, replacing an earlier line for that key (as install.sh does).
set_env() {
  { grep -v "^$1=" .env 2> /dev/null || true; } > .env.tmp
  printf "%s='%s'\n" "$1" "$2" >> .env.tmp
  mv .env.tmp .env
}
# The dashboard's port can be changed in Settings, so it's read each time.
url() { printf 'http://127.0.0.1:%s' "$(get_env PD_DASHBOARD_PORT | grep -E '^[0-9]+$' || echo 4321)"; }

# This computer's address on the home network (a private one only), as install.sh finds it.
lan_address() {
  a=""
  if [ "$OS" = mac ]; then
    for i in en0 en1 en2; do a="$(ipconfig getifaddr "$i" 2> /dev/null)" && [ -n "$a" ] && break; done
  elif command -v ip > /dev/null 2>&1; then
    a="$(ip -4 route get 1.1.1.1 2> /dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1)"
  fi
  case "$a" in
    10.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].*) printf '%s' "$a" ;;
  esac
}

# Carries out an apply job's plan. Every line is checked here against a fixed
# list: the app says what's wanted, but only these keys and services can change.
apply_plan() {
  checked="$1.checked"
  : > "$checked"
  # First check every line (and find the address), so nothing changes unless all of it can.
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "env "*)
        kv="${line#env }"
        key="${kv%%=*}"
        value="${kv#*=}"
        case "$key" in
          COMPOSE_PROFILES | PD_PHONE_BIND | PD_PHONE_HOST | PD_PHONE_ASKED | PD_DASHBOARD_PORT | PD_PHONE_PORT) ;;
          *) echo "Refused to set $key." && return 1 ;;
        esac
        case "$value" in *[!A-Za-z0-9.,_@-]*) echo "Refused the value for $key." && return 1 ;; esac
        if [ "$value" = "@lan" ]; then
          value="$(lan_address)"
          if [ -z "$value" ]; then
            echo "This computer doesn't seem to be on a home or office network, so a phone can't reach it. Nothing was changed."
            return 1
          fi
        fi
        printf 'env %s=%s\n' "$key" "$value" >> "$checked"
        ;;
      "stop ollama" | "stop discord" | "stop sms") printf '%s\n' "$line" >> "$checked" ;;
      "key "*)
        # A new key file from Settings > Passphrase: the app's own key, with or without a passphrase.
        value="${line#key }"
        rest="${value#pd-locked-key.v1:}"
        case "$rest" in "" | *[!A-Za-z0-9+/=]*) echo "Refused the key file." && return 1 ;; esac
        printf 'key %s\n' "$value" >> "$checked"
        ;;
      "") ;;
      *) echo "Refused: ${line%% *}" && return 1 ;;
    esac
  done < "$1"
  recreate=0
  while IFS= read -r line; do
    case "$line" in
      "key "*)
        # Written whole and checked before it takes the old one's place; readable by the
        # container's user, as the installer leaves it.
        if printf '%s\n' "${line#key }" > secrets/vault.key.tmp &&
          [ "$(cat secrets/vault.key.tmp)" = "${line#key }" ] &&
          chmod 644 secrets/vault.key.tmp &&
          mv secrets/vault.key.tmp secrets/vault.key; then
          recreate=1
          echo "Saved the new key file."
        else
          rm -f secrets/vault.key.tmp
          echo "Couldn't save the new key file (is the disk full?). The old one is unchanged."
          return 1
        fi
        ;;
      "env "*)
        kv="${line#env }"
        key="${kv%%=*}"
        value="${kv#*=}"
        set_env "$key" "$value"
        echo "Set $key${value:+ to $value}"
        ;;
      "stop "*) docker compose rm -sf "${line#stop }" < /dev/null ;;
    esac
  done < "$checked"
  rm -f "$checked"
  echo "==> Restarting what changed"
  docker compose up -d < /dev/null || return 1
  if [ "$recreate" = 1 ]; then
    # The key file is read when a container starts: start each running one again (the app at least).
    running="$(docker compose ps --services --status running < /dev/null)"
    # shellcheck disable=SC2086 # one service name per word
    docker compose up -d --force-recreate ${running:-app} < /dev/null || return 1
  fi
  echo "==> Waiting for the dashboard"
  i=0
  until curl -fsS -m 5 "$(url)/api/session" > /dev/null 2>&1; do
    i=$((i + 1))
    if [ "$i" -ge 60 ]; then
      echo "The dashboard didn't come back. Its log:"
      docker compose logs --tail 40 --no-color app < /dev/null
      return 1
    fi
    sleep 2
  done
  echo "Done."
}

# Sends a request to the app, with the token only the installer and the app know.
call() {
  path="$1"
  shift
  token="$(cat secrets/helper_token 2> /dev/null)" || return 1
  [ -n "$token" ] || return 1
  curl -fsS -m 20 -X POST -H "Authorization: Bearer $token" -H "X-Broker-Break: 1" "$@" "$(url)/helper/$path"
}

# What the job printed so far, and whether it's finished. Prints the app's answer: the job as it stands.
send() {
  tail -c 16000 "$2" | call "jobs/$1?state=$3" -H "Content-Type: text/plain" --data-binary @- 2> /dev/null
}

run_job() {
  id="$1"
  job_action="$2"
  log="$(mktemp)"
  case "$2" in
    # Fetch the newest version, rebuild and restart. The installer keeps the key, data and settings.
    update) set -- sh "$REPO/install.sh" --update --no-open ;;
    apply | browser)
      plan="$(mktemp)"
      call "jobs/$id/plan" > "$plan" 2> /dev/null || {
        echo "Couldn't get the plan for this job." > "$log"
        send "$id" "$log" failed > /dev/null
        rm -f "$log" "$plan"
        return
      }
      if [ "$2" = apply ]; then set -- apply_plan "$plan"; else set -- sh "$REPO/scripts/host-browser.sh" "$plan"; fi
      ;;
    restart) set -- docker compose restart app ;;
    logs) set -- sh -c 'docker compose ps; echo; docker compose logs --tail 300 --no-color app' ;;
    # "Run the agent on my computer": Claude Code here, with this computer's own login.
    agent-run) set -- sh "$REPO/scripts/host-agent.sh" ;;
    *)
      echo "This helper doesn't know how to do \"$2\". Update Broker Break." > "$log"
      send "$id" "$log" failed > /dev/null
      rm -f "$log"
      return
      ;;
  esac
  PD_FROM_HELPER=1 "$@" > "$log" 2>&1 < /dev/null &
  pid=$!
  silent_since=""
  while kill -0 "$pid" 2> /dev/null; do
    if answer="$(send "$id" "$log" running)"; then silent_since=""; else silent_since="${silent_since:-$(date +%s)}"; fi
    # The run that wanted Chrome ended or gave up on it: close Chrome (host-browser.sh does on TERM).
    case "$job_action:$answer" in browser:*'"state":"failed"'* | browser:*'"state":"done"'*) kill "$pid" 2> /dev/null ;; esac
    if [ "$job_action" = browser ] && [ -n "$silent_since" ] &&
      [ $(($(date +%s) - silent_since)) -ge "$APP_SILENT_SECONDS" ]; then
      kill "$pid" 2> /dev/null
    fi
    sleep 3
  done
  state=failed
  wait "$pid" && state="done"
  # Whatever ended the script, its Chrome goes with it.
  [ "$job_action" = browser ] && sh "$REPO/scripts/host-browser.sh" --close
  # The app may be restarting: keep trying for two minutes.
  i=0
  until send "$id" "$log" "$state" > /dev/null || [ "$i" -ge 40 ]; do
    i=$((i + 1))
    sleep 3
  done
  rm -f "$log" ${plan:+"$plan"}
  plan=""
}

run() {
  # One this helper's last self left open, if it was stopped partway through a run.
  sh "$REPO/scripts/host-browser.sh" --close
  # The folder goes in settings the dashboard shows (an agent's MCP settings), as a JSON string.
  dir_json="$(printf '%s' "$REPO" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  while :; do
    answer="$(call check-in -H "Content-Type: application/json" -d "{\"os\":\"$OS\",\"version\":\"$HELPER_VERSION\",\"dir\":\"$dir_json\"}" 2> /dev/null)"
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
