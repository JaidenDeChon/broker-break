#!/bin/sh
# Opens Google Chrome on this computer for one Broker Break run, when "Use
# Chrome on my computer" is on (Settings > The agent's browser). The helper
# runs this with the plan the app sent: the DevTools port the run drives
# Chrome on, and the most minutes Chrome may stay open. The run closes
# Chrome when it ends; so can you, at any time. See docs/bot-blocking-plan.md.
#
# Chrome gets a profile of its own for Broker Break, never your everyday one,
# and keeps only cookies, site storage and settings between runs, as the
# browser in the container does: history, saved passwords, form data and the
# rest are removed before and after each run. Chrome listens for DevTools on
# this computer only. Chrome turns down every site's permission prompt
# (notifications, location, camera, microphone), and the run turns down the
# permissions themselves too.
#
# Chrome's only way out is Broker Break, in Docker, which opens sites on the
# internet and never this computer or the home network. Without it, Chrome
# isn't opened.
#
#   host-browser.sh <plan file>
#   host-browser.sh --close       close a Chrome a run left open, if there is one (the helper does as it starts)
set -u

# How long Chrome gets to save its cookies and close before it's stopped.
CLOSE_SECONDS=10

case "$(uname -s)" in
  Darwin) profile="$HOME/Library/Application Support/Broker Break/Host browser" ;;
  *) profile="${XDG_DATA_HOME:-$HOME/.local/share}/broker-break/host-browser" ;;
esac
# Chrome's processes on this profile, and only those.
ours() { pgrep -f -- "--user-data-dir=$profile" > /dev/null 2>&1; }
# Closes every Chrome on this profile, whoever opened it. One that doesn't close when asked is stopped.
close_all() {
  ours || return 0
  pkill -f -- "--user-data-dir=$profile" 2> /dev/null
  i=0
  while ours && [ "$i" -lt "$CLOSE_SECONDS" ]; do
    i=$((i + 1))
    sleep 1
  done
  pkill -9 -f -- "--user-data-dir=$profile" 2> /dev/null
}

if [ "${1:-}" = --close ]; then
  close_all
  exit 0
fi
plan="${1:-}"
[ -f "$plan" ] || {
  echo "No plan for Chrome."
  exit 1
}
port=""
minutes=""
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    "port "*) port="${line#port }" ;;
    "minutes "*) minutes="${line#minutes }" ;;
    "") ;;
    *) echo "Refused: ${line%% *}" && exit 1 ;;
  esac
done < "$plan"
case "$port" in "" | *[!0-9]*) echo "Refused the port." && exit 1 ;; esac
case "$minutes" in "" | *[!0-9]*) echo "Refused the time limit." && exit 1 ;; esac
if [ "$port" -lt 1024 ] || [ "$port" -gt 65535 ]; then echo "Refused the port." && exit 1; fi
if [ "$minutes" -lt 1 ] || [ "$minutes" -gt 600 ]; then echo "Refused the time limit." && exit 1; fi

# Where Docker put Broker Break's way out for Chrome, on this computer: any free port.
gate="$(cd "$(dirname "$0")/.." && docker compose port app 14321 < /dev/null 2> /dev/null | grep -m 1 '^127\.0\.0\.1:[1-9][0-9]*$')"
if [ -z "$gate" ]; then
  echo "Couldn't find the part of Broker Break that keeps Chrome off your home network. Updating Broker Break usually fixes this."
  exit 1
fi

chrome=""
case "$(uname -s)" in
  Darwin)
    for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
      "$HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; do
      [ -x "$c" ] && chrome="$c" && break
    done
    ;;
  *)
    for c in google-chrome google-chrome-stable; do
      command -v "$c" > /dev/null 2>&1 && chrome="$(command -v "$c")" && break
    done
    ;;
esac
if [ -z "$chrome" ]; then
  echo "Google Chrome isn't installed on this computer."
  exit 1
fi

# Chrome's lock on its profile is a link to nothing, which -e alone doesn't see.
there() { [ -e "$1" ] || [ -L "$1" ]; }
# Everything but cookies, site storage and settings. (Newer Chrome keeps cookies under Network.)
prune() {
  [ -d "$profile" ] || return 0
  for e in "$profile"/* "$profile"/.[!.]*; do
    there "$e" || continue
    case "${e##*/}" in "Local State" | Default) ;; *) rm -rf "$e" ;; esac
  done
  for e in "$profile/Default"/* "$profile/Default"/.[!.]*; do
    there "$e" || continue
    case "${e##*/}" in Cookies | Cookies-journal | Network | "Local Storage" | Preferences | "Secure Preferences") ;; *) rm -rf "$e" ;; esac
  done
  for e in "$profile/Default/Network"/* "$profile/Default/Network"/.[!.]*; do
    there "$e" || continue
    case "${e##*/}" in Cookies | Cookies-journal) ;; *) rm -rf "$e" ;; esac
  done
}

# A Chrome left open on this profile would take the new one's place, and stay open after it.
close_all
prune
mkdir -p "$profile/Default"
chmod 700 "$profile"
# The first time: no history, autofill, saved passwords or session restore, and no site may show
# notifications or use the location, camera or microphone (as PROFILE_PREFS in the app).
[ -f "$profile/Default/Preferences" ] || cat > "$profile/Default/Preferences" << 'JSON'
{"history":{"saving_disabled":true},"autofill":{"enabled":false,"profile_enabled":false,"credit_card_enabled":false},"credentials_enable_service":false,"profile":{"password_manager_enabled":false,"default_content_setting_values":{"notifications":2,"geolocation":2,"media_stream_camera":2,"media_stream_mic":2,"midi_sysex":2,"clipboard":2,"idle_detection":2,"window_placement":2,"local_fonts":2}},"session":{"restore_on_startup":5},"search":{"suggest_enabled":false},"translate":{"enabled":false}}
JSON

# "<-loopback>" sends this computer's own addresses there too, and the WebRTC setting (it has had
# two names) keeps video calls from going around it.
"$chrome" --user-data-dir="$profile" --remote-debugging-port="$port" --no-first-run --no-default-browser-check \
  --proxy-server="http://$gate" --proxy-bypass-list="<-loopback>" \
  --webrtc-ip-handling-policy=disable_non_proxied_udp --force-webrtc-ip-handling-policy=disable_non_proxied_udp \
  --deny-permission-prompts --window-size=1366,768 about:blank > /dev/null 2>&1 &
pid=$!
echo "Opened Chrome for a run."

stop_chrome() {
  kill "$pid" 2> /dev/null
  i=0
  while kill -0 "$pid" 2> /dev/null && [ "$i" -lt "$CLOSE_SECONDS" ]; do
    i=$((i + 1))
    sleep 1
  done
  kill -9 "$pid" 2> /dev/null
  pkill -9 -f -- "--user-data-dir=$profile" 2> /dev/null
}
finish() {
  # The helper keeps asking until this ends. Chrome is asked once, and gets its time to close.
  trap '' TERM INT HUP
  stop_chrome
  sleep 1
  prune
  echo "Chrome closed."
  exit 0
}
# The helper stops this when the app no longer wants Chrome open.
trap finish TERM INT HUP

started="$(date +%s)"
while kill -0 "$pid" 2> /dev/null; do
  if [ $(($(date +%s) - started)) -ge $((minutes * 60)) ]; then
    echo "The run's time was up."
    finish
  fi
  sleep 2
done
wait "$pid" 2> /dev/null
sleep 1
# Chrome can hand its window to another of its processes and end itself.
close_all
prune
echo "Chrome closed."
