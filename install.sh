#!/bin/sh
# Broker Break installer for macOS and Linux.
#
#   ./install.sh                 from a clone of the repo
#   curl -fsSL https://raw.githubusercontent.com/JaidenDeChon/broker-break/main/install.sh | sh
#
# It checks for Docker, asks where to keep the data, creates the vault key
# (and shows its recovery code once), builds and starts the app, and opens
# the dashboard. It also sets up the Broker Break helper (scripts/helper.sh),
# which lets the dashboard's Update button work. It's safe to run again: it
# keeps an existing key and data.
#
# Most people never run this by hand: they double-click "Install Broker
# Break.command" (Mac) or "Install Broker Break.bat" (Windows) once, and
# update from Settings > Updates in the dashboard.
#
# Options:
#   --update         fetch the newest version first (git pull in a clone, else GitHub's download), ask nothing
#   --yes            don't ask; keep the data in a Docker volume, choose the AI later
#   --data <folder>  keep the data in this folder (new or empty) instead of a Docker volume
#   --dir <folder>   where to put the app when not run from a clone (default ~/broker-break)
#   --recover        rebuild a lost secrets/vault.key from its recovery code
#   --no-open        don't open the browser at the end
set -eu

SLUG="JaidenDeChon/broker-break"
REPO_URL="https://github.com/$SLUG.git"
URL="http://localhost:4321"
VOLUME="broker-break_broker-break-data"
IMAGE="broker-break:local"
# The app's user inside the container (the image's "bun" user).
APP_UID=1000

say() { printf '\n==> %s\n' "$*"; }
fail() {
  printf '\nError: %s\n' "$*" >&2
  exit 1
}

# Questions go to the terminal, so they work under "curl | sh" too.
has_tty() { [ "$YES" != 1 ] && (: < /dev/tty) 2> /dev/null; }
ask() {
  REPLY=""
  if has_tty; then
    printf '%s ' "$1" > /dev/tty
    read -r REPLY < /dev/tty || REPLY=""
  fi
}
ask_secret() {
  REPLY=""
  if has_tty; then
    printf '%s ' "$1" > /dev/tty
    stty -echo < /dev/tty 2> /dev/null || true
    read -r REPLY < /dev/tty || REPLY=""
    stty echo < /dev/tty 2> /dev/null || true
    printf '\n' > /dev/tty
  fi
}

# Sets KEY='value' in .env, replacing an earlier line for that key.
set_env() {
  { grep -v "^$1=" .env 2> /dev/null || true; } > .env.tmp
  printf "%s='%s'\n" "$1" "$2" >> .env.tmp
  mv .env.tmp .env
}
get_env() { [ -f .env ] && sed -n "s/^$1=//p" .env | head -n 1 | sed "s/^'\(.*\)'$/\1/" || true; }

# The address this computer uses to reach the internet, whatever it is.
any_address() {
  if [ "$(uname -s)" = Darwin ]; then
    for i in en0 en1 en2; do ipconfig getifaddr "$i" 2> /dev/null && return 0; done
  elif command -v ip > /dev/null 2>&1; then
    ip -4 route get 1.1.1.1 2> /dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1
  fi
}
# This computer's address on the local network: a private (home or office)
# address only, never a public one. Empty if there isn't one.
lan_address() {
  a="$(any_address | head -n 1)"
  case "$a" in
    10.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].*) printf '%s' "$a" ;;
  esac
}

# "~/x" and relative paths, as the user meant them.
absolute() {
  case "$1" in
    \~) printf '%s' "$HOME" ;;
    \~/*) printf '%s/%s' "$HOME" "${1#\~/}" ;;
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$START" "$1" ;;
  esac
}

# Writes the key file from pd keygen's JSON: only this user can open secrets/,
# and the container's user reads the file through Docker.
write_key() {
  key="$(printf '%s' "$1" | sed -n 's/.*"key":"\([^"]*\)".*/\1/p')"
  [ -n "$key" ] || fail "Couldn't create the key: $1"
  (umask 077 && printf '%s\n' "$key" > secrets/vault.key)
}

main() {
  YES=0
  DATA=""
  DIR="$HOME/broker-break"
  OPEN=1
  RECOVER=0
  UPDATE=0
  UPDATED=0
  START="$(pwd)"
  while [ $# -gt 0 ]; do
    case "$1" in
      --yes) YES=1 ;;
      --data)
        DATA="${2:?--data needs a folder}"
        shift
        ;;
      --dir)
        DIR="${2:?--dir needs a folder}"
        shift
        ;;
      --recover) RECOVER=1 ;;
      --no-open) OPEN=0 ;;
      --update) UPDATE=1 ;;
      # Set by --update when it starts the newly fetched installer.
      --updated) UPDATED=1 ;;
      -h | --help)
        echo "Usage: install.sh [--update] [--yes] [--data <folder>] [--dir <folder>] [--recover] [--no-open]"
        exit 0
        ;;
      *) fail "Unknown option: $1" ;;
    esac
    shift
  done
  trap 'stty echo < /dev/tty 2> /dev/null || true' EXIT INT TERM
  # An update keeps every choice made before, so it asks nothing.
  [ "$UPDATE" = 0 ] && [ "$UPDATED" = 0 ] || YES=1
  [ -z "$DATA" ] || DATA="$(absolute "$DATA")"
  DIR="$(absolute "$DIR")"

  say "Checking for Docker"
  command -v docker > /dev/null 2>&1 || fail "Docker isn't installed. Get Docker Desktop (macOS) or Docker Engine (Linux) from https://docs.docker.com/get-docker/ and run this again."
  docker compose version > /dev/null 2>&1 || fail "Docker Compose v2 isn't available. Update Docker, or install the compose plugin: https://docs.docker.com/compose/install/"
  docker info > /dev/null 2>&1 || fail "Docker is installed but not running (or this user can't reach it). Start Docker and run this again."

  # Run from a clone, or fetch one. Under "curl | sh" there's no script file to start from.
  is_repo() { [ -f "$1/Dockerfile" ] && grep -q '^name: broker-break' "$1/compose.yaml" 2> /dev/null; }
  here=""
  [ -f "$0" ] && here="$(cd "$(dirname "$0")" && pwd)"
  if [ -n "$here" ] && is_repo "$here"; then
    cd "$here"
  elif is_repo "$DIR"; then
    say "Using the copy in $DIR"
    cd "$DIR"
  else
    command -v git > /dev/null 2>&1 || fail "git isn't installed. Install git, or download the repo from $REPO_URL and run install.sh inside it."
    say "Downloading Broker Break to $DIR"
    git clone --depth 1 "$REPO_URL" "$DIR"
    cd "$DIR"
  fi
  REPO="$(pwd)"
  OS="$(uname -s)"

  if [ "$UPDATE" = 1 ]; then
    fetch_newest
    # Carry on with the installer that just arrived, which may know more.
    set -- --updated
    [ "$OPEN" = 1 ] || set -- "$@" --no-open
    exec sh "$REPO/install.sh" "$@"
  fi
  [ "$OS" != Darwin ] || leave_protected_folder
  # Settings > This computer can move the dashboard to another port.
  URL="http://localhost:$(get_env PD_DASHBOARD_PORT | grep -E '^[0-9]+$' || echo 4321)"

  # Where the data lives: a Docker volume unless a folder is chosen. A folder is
  # kept in .env; a volume that already exists means the volume was chosen before.
  saved=""
  saved="$(get_env BROKER_BREAK_DATA)"
  has_volume=0
  docker volume inspect "$VOLUME" > /dev/null 2>&1 && has_volume=1
  if [ -z "$DATA" ] && [ -n "$saved" ]; then
    DATA="$saved"
    say "Keeping the data in $DATA, as before"
  elif [ -z "$DATA" ] && [ "$has_volume" = 1 ]; then
    say "Keeping the data in its Docker volume, as before (--data <folder> uses a new folder instead)"
  elif [ -z "$DATA" ]; then
    echo
    echo "Where should Broker Break keep its data?"
    echo "  1) A Docker volume (recommended)"
    echo "  2) A new or empty folder you choose"
    ask "Choose 1 or 2 [1]:"
    if [ "$REPLY" = 2 ]; then
      [ "$OS" != Darwin ] || echo "Note: on macOS a folder is slower than a volume and its file locking is less reliable."
      ask "Folder path:"
      [ -n "$REPLY" ] || fail "No folder given."
      DATA="$(absolute "$REPLY")"
    fi
  fi
  if [ -n "$DATA" ]; then
    case "$DATA/" in "$REPO/"*) fail "Choose a folder outside $REPO: the app is built from that folder." ;; esac
    # A folder that isn't Broker Break's must be empty: the app takes it over.
    if [ "$DATA" != "$saved" ] && [ -d "$DATA" ] && [ -n "$(ls -A "$DATA")" ] && [ ! -e "$DATA/broker-break.db" ]; then
      fail "$DATA isn't empty. Choose a new or empty folder."
    fi
    mkdir -p "$DATA"
    DATA="$(cd "$DATA" && pwd)"
    set_env BROKER_BREAK_DATA "$DATA"
  fi
  choose_phone

  mkdir -p secrets
  chmod 700 secrets
  for f in claude_token discord_token hibp_key twilio; do [ -f "secrets/$f" ] || : > "secrets/$f"; done
  # Lets the helper on this computer, and nothing else, ask the app for work.
  # The app only gets its hash, so nothing in the container can act as the helper.
  [ -s secrets/helper_token ] || (umask 077 && od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > secrets/helper_token)
  chmod 600 secrets/helper_token
  { sha256sum 2> /dev/null || shasum -a 256; } < secrets/helper_token | cut -d ' ' -f 1 > secrets/helper_token.sha256

  # The version this is, so the dashboard can tell when there's a newer one.
  # (git only in a clone: on a Mac without developer tools, running it asks to install them.)
  PD_VERSION=""
  if [ -d .git ]; then
    PD_VERSION="$(git rev-parse HEAD 2> /dev/null || true)"
  elif [ -f .version ]; then
    PD_VERSION="$(cat .version)"
  fi
  export PD_VERSION

  say "Building the app (the first build takes a few minutes)"
  docker compose build

  if [ ! -s secrets/vault.key ]; then
    rm -f secrets/vault.key
    has_data=0
    if [ -n "$DATA" ]; then
      [ ! -e "$DATA/broker-break.db" ] || has_data=1
    else
      has_data="$has_volume"
    fi
    code=""
    if [ "$RECOVER" = 1 ]; then
      ask_secret "Recovery code:"
      [ -n "$REPLY" ] || fail "No recovery code given."
      code="$REPLY"
    elif [ "$has_data" = 1 ]; then
      fail "secrets/vault.key is missing, but there's Broker Break data already. A new key can't open it.
Put the old secrets/vault.key back, or run: ./install.sh --recover (it asks for the recovery code)."
    elif has_tty; then
      # Moving computers: the old key opens the old backup, which is then restored in the dashboard.
      echo
      echo "Moving Broker Break from another computer? Type that install's recovery code, and"
      echo "restore its backup under Settings > Backups afterwards. For a new install, press Enter."
      ask_secret "Recovery code (or Enter):"
      code="$REPLY"
    fi
    if [ -n "$code" ]; then
      say "Rebuilding the vault key from its recovery code"
      out="$(printf '%s\n' "$code" | docker run --rm -i "$IMAGE" pd keygen --stdout --recover 2>&1)" ||
        fail "That recovery code didn't work: $out"
      write_key "$out"
    else
      say "Creating the vault key"
      out="$(docker run --rm "$IMAGE" pd keygen --stdout < /dev/null 2>&1)" || fail "Couldn't create the key: $out"
      write_key "$out"
      code="$(printf '%s' "$out" | sed -n 's/.*"recoveryCode":"\([^"]*\)".*/\1/p')"
      echo
      echo "  Your recovery code:"
      echo
      echo "      $code"
      echo
      echo "  Save it in a password manager now. It's the only way back in if"
      echo "  secrets/vault.key is lost. (Settings > Backups in the dashboard can show it again.)"
      ask "Press Enter once it's saved."
    fi
  elif [ "$RECOVER" = 1 ]; then
    fail "secrets/vault.key already exists. Move it aside first if you mean to replace it."
  fi
  # Readable by the container's user, which reaches the files through Docker; secrets/ stays private.
  chmod 644 secrets/vault.key secrets/claude_token secrets/discord_token secrets/hibp_key secrets/twilio secrets/helper_token.sha256

  # A data folder belongs to the container's user (only the folder itself, never what was in it before).
  if [ -n "$DATA" ] && [ "$OS" = Linux ] && [ "$(id -u)" != "$APP_UID" ]; then
    docker run --rm --user 0 -v "$DATA:/data" "$IMAGE" chown "$APP_UID:$APP_UID" /data < /dev/null
  fi

  say "Starting Broker Break"
  # --force-recreate picks up a changed key or token file.
  docker compose up -d --force-recreate app < /dev/null
  # Optional services that are running (Discord, SMS, the CAPTCHA model) move to the new version too.
  # Naming them starts them even though they're behind a profile.
  others="$(docker compose ps --services --status running < /dev/null 2> /dev/null | grep -vx app || true)"
  # shellcheck disable=SC2086 # one service name per word
  [ -z "$others" ] || docker compose up -d $others < /dev/null
  [ -n "${PD_FROM_HELPER:-}" ] || set_up_helper
  # Passphrase mode: nothing opens the data until the key is unlocked, which
  # the dashboard asks for. (Unless another service, still running, kept it unlocked.)
  if grep -q 'pd-locked-key' secrets/vault.key &&
    docker compose exec -T app pd status < /dev/null 2>&1 | grep -q vault_locked; then
    echo
    echo "Broker Break is running and waiting for its passphrase: type it at $URL"
    open_dashboard
    return 0
  fi
  out="$(docker compose exec -T app pd init < /dev/null 2>&1)" || fail "Setup didn't finish: $out"
  choose_agent

  say "Waiting for the dashboard"
  i=0
  until docker compose exec -T app bun -e "fetch('http://127.0.0.1:4321/api/session').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))" < /dev/null > /dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -lt 60 ] || fail "The dashboard didn't start. See: docker compose logs app"
    sleep 2
  done

  echo
  echo "Broker Break is running: $URL"
  echo "The first visit shows a short notice and asks you to choose a dashboard password."
  echo "To update, use Settings > Updates in the dashboard."
  open_dashboard
}

open_dashboard() {
  [ "$OPEN" = 1 ] || return 0
  if [ "$OS" = Darwin ]; then
    open "$URL" > /dev/null 2>&1 || true
  elif command -v xdg-open > /dev/null 2>&1; then
    xdg-open "$URL" > /dev/null 2>&1 || true
  fi
}

# Optional: adding a redacted ID from a phone on the same Wi-Fi. The app
# listens on the network only while a one-time link is open. Asked once; a
# yes is kept and its address refreshed on every run (addresses change).
choose_phone() {
  addr="$(lan_address)"
  if [ "$(get_env PD_PHONE_BIND)" = 0.0.0.0 ]; then
    [ -z "$addr" ] || set_env PD_PHONE_HOST "$addr"
    return 0
  fi
  [ -n "$addr" ] && has_tty && [ -z "$(get_env PD_PHONE_ASKED)" ] || return 0
  echo
  echo "Some sites want a redacted photo ID (a driver's license or state ID with the"
  echo "number, address and barcode covered). The dashboard can show a QR code so you"
  echo "can take that photo with your phone. While the code is on screen (ten minutes"
  echo "at most), the app accepts that one photo from your Wi-Fi at $addr."
  ask "Allow adding an ID from your phone? [Y/n]:"
  set_env PD_PHONE_ASKED 1
  case "$REPLY" in
    n | N | no | No) return 0 ;;
  esac
  set_env PD_PHONE_BIND 0.0.0.0
  set_env PD_PHONE_HOST "$addr"
}

# Optional: the AI the agent uses, asked until one is ready. Any provider
# works; the common ones are asked here and the rest are in the dashboard.
# The key goes to pd on stdin, which keeps it sealed in the vault.
choose_agent() {
  has_tty || return 0
  show="$(docker compose exec -T app pd agent show < /dev/null 2>&1)" || return 0
  printf '%s' "$show" | grep -q '"problem":null' && return 0
  echo
  echo "Optional: choose the AI that searches and files opt-outs. Any AI works:"
  echo "  1) Claude      a token from \"claude setup-token\", or an Anthropic API key"
  echo "  2) ChatGPT     an OpenAI API key (platform.openai.com)"
  echo "  3) Gemini      a Google AI Studio API key"
  echo "  4) OpenRouter  one key for hundreds of models"
  echo "  Others (a model on this computer with Ollama, any OpenAI-compatible API,"
  echo "  or your own agent like Codex) are under Settings > AI agent in the dashboard."
  ask "Choice (Enter to skip):"
  case "$REPLY" in
    1) provider=claude ;;
    2) provider=openai ;;
    3) provider=gemini ;;
    4) provider=openrouter ;;
    *) return 0 ;;
  esac
  set -- agent use "$provider" --key-stdin
  if [ "$provider" != claude ]; then
    hint="$(printf '%s' "$show" | sed -n "s/.*\"id\":\"$provider\"[^}]*\"modelHint\":\"\([^\"]*\)\".*/\1/p")"
    ask "Model (Enter for $hint):"
    set -- "$@" --model "${REPLY:-$hint}"
  fi
  ask_secret "Key (it isn't shown):"
  [ -n "$REPLY" ] || return 0
  out="$(printf '%s\n' "$REPLY" | docker compose exec -T app pd "$@" 2>&1)" || {
    echo "That didn't save: $out"
    echo "You can finish this under Settings > AI agent."
    return 0
  }
  echo "Saved. Checking it with one small request..."
  # The message is a JSON string: read it whole, escaped quotes included, then unescape them.
  docker compose exec -T app pd agent test < /dev/null 2>&1 |
    sed -nE 's/.*"message":"(([^"\\]|\\.)*)".*/  \1/p' | sed 's/\\"/"/g'
}

# Fetches the newest version into this folder: with git in a clone, else
# GitHub's download of the newest commit, which replaces the app's files and
# keeps .env and secrets/. The old files are put aside first and put back if
# anything goes wrong, so a failed download never leaves half an app.
fetch_newest() {
  if [ -d .git ] && command -v git > /dev/null 2>&1; then
    say "Fetching the newest version"
    # The newest version is on main; pulling another branch would build that branch and look like it worked.
    branch="$(git rev-parse --abbrev-ref HEAD 2> /dev/null || true)"
    [ "$branch" = main ] ||
      fail "This copy is on the branch \"$branch\", not main, so updating wouldn't bring the newest version. Run \"git checkout main\" in $REPO, then update again."
    git pull --ff-only || fail "git couldn't update this copy (it may have changes of its own). See above."
    return 0
  fi
  command -v curl > /dev/null 2>&1 || fail "curl isn't installed."
  say "Downloading the newest version"
  sha="$(curl -fsSL -H "Accept: application/vnd.github.sha" "https://api.github.com/repos/$SLUG/commits/main")" ||
    fail "Couldn't reach GitHub. Check the internet connection and try again."
  case "$sha" in "" | *[!0-9a-f]*) fail "GitHub didn't say which version is the newest." ;; esac
  # In this folder, so moving files in and out is a rename on the same disk.
  work="$(mktemp -d "$REPO/.update.XXXXXX")" || fail "Couldn't make a folder for the download in $REPO."
  mkdir "$work/new" "$work/old"
  if ! curl -fsSL "https://codeload.github.com/$SLUG/tar.gz/$sha" | tar -xz -C "$work/new" --strip-components 1 ||
    [ ! -f "$work/new/install.sh" ] || ! grep -q '^name: broker-break' "$work/new/compose.yaml" 2> /dev/null; then
    rm -rf "$work"
    fail "Couldn't download the newest version. Nothing was changed."
  fi
  ok=1
  for f in "$work/new"/* "$work/new"/.[!.]*; do
    [ -e "$f" ] || continue
    name="$(basename "$f")"
    case "$name" in secrets | .env | .version | .git | .update.*) continue ;; esac
    if [ -e "./$name" ] && ! mv "./$name" "$work/old/$name"; then
      ok=0
      break
    fi
    mv "$f" "./$name" || {
      ok=0
      break
    }
  done
  if [ "$ok" = 0 ]; then
    # Put back what was moved aside.
    for f in "$work/old"/* "$work/old"/.[!.]*; do
      [ -e "$f" ] || continue
      name="$(basename "$f")"
      rm -rf "./$name"
      mv "$f" "./$name"
    done
    rm -rf "$work"
    fail "Couldn't replace the app's files, so the old version was put back. Is a file in $REPO open somewhere?"
  fi
  rm -rf "$work"
  printf '%s\n' "$sha" > .version
}

# macOS keeps programs that start on their own (like the helper) out of
# Downloads, Desktop and Documents. A new install there moves to ~/broker-break.
leave_protected_folder() {
  case "$REPO/" in
    "$HOME/Downloads/"* | "$HOME/Desktop/"* | "$HOME/Documents/"*) ;;
    *) return 0 ;;
  esac
  # Installed there already (this is a second download, or a repair): carry on with that copy.
  if [ ! -s secrets/vault.key ] && is_repo "$DIR"; then
    say "Using the copy in $DIR"
    cd "$DIR"
    REPO="$(pwd)"
    return 0
  fi
  if [ -s secrets/vault.key ] || [ -e "$DIR" ]; then
    echo "Note: macOS may stop the helper from reaching $REPO. If the dashboard's Update button never"
    echo "starts, move this folder out of Downloads, Desktop and Documents, and run the installer again."
    return 0
  fi
  say "Moving Broker Break to $DIR, where it can update itself"
  cp -R "$REPO" "$DIR" || fail "Couldn't copy Broker Break to $DIR."
  echo "The copy in $REPO isn't needed any more; you can delete it."
  cd "$DIR"
  REPO="$(pwd)"
}

# The helper does what the dashboard's Update button asks. It starts now and at every login.
set_up_helper() {
  say "Setting up the Broker Break helper"
  sh "$REPO/scripts/helper.sh" install ||
    echo "The helper didn't start, so the dashboard's Update button won't work. Everything else does."
}

# Everything runs from here, so a partly downloaded script does nothing.
main "$@"
