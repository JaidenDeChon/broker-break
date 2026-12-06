#!/bin/sh
# Broker Break installer for macOS and Linux.
#
#   ./install.sh                 from a clone of the repo
#   curl -fsSL https://raw.githubusercontent.com/JaidenDeChon/broker-break/main/install.sh | sh
#
# It checks for Docker, asks where to keep the data, creates the vault key
# (and shows its recovery code once), builds and starts the app, and opens
# the dashboard. It's safe to run again: it keeps an existing key and data.
#
# Options:
#   --yes            don't ask; keep the data in a Docker volume, skip the Claude token
#   --data <folder>  keep the data in this folder instead of a Docker volume
#   --dir <folder>   where to put the app when not run from a clone (default ~/broker-break)
#   --no-open        don't open the browser at the end
set -eu

REPO_URL="https://github.com/JaidenDeChon/broker-break.git"
URL="http://localhost:4321"
YES=0
DATA=""
DIR="${HOME}/broker-break"
OPEN=1

while [ $# -gt 0 ]; do
  case "$1" in
    --yes) YES=1 ;;
    --data) DATA="${2:?--data needs a folder}"; shift ;;
    --dir) DIR="${2:?--dir needs a folder}"; shift ;;
    --no-open) OPEN=0 ;;
    -h | --help) echo "Usage: install.sh [--yes] [--data <folder>] [--dir <folder>] [--no-open]"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nError: %s\n' "$*" >&2; exit 1; }
# Questions read from the terminal, so they work under "curl | sh" too.
ask() {
  if [ "$YES" = 1 ] || [ ! -r /dev/tty ]; then REPLY=""; return; fi
  printf '%s ' "$1" > /dev/tty
  read -r REPLY < /dev/tty || REPLY=""
}

say "Checking for Docker"
command -v docker > /dev/null 2>&1 || fail "Docker isn't installed. Get Docker Desktop (macOS) or Docker Engine (Linux) from https://docs.docker.com/get-docker/ and run this again."
docker compose version > /dev/null 2>&1 || fail "Docker Compose v2 isn't available. Update Docker, or install the compose plugin: https://docs.docker.com/compose/install/"
docker info > /dev/null 2>&1 || fail "Docker is installed but not running (or this user can't reach it). Start Docker and run this again."

# Run from a clone, or fetch one.
here="$(cd "$(dirname "$0")" 2> /dev/null && pwd || pwd)"
if [ -f "$here/compose.yaml" ] && [ -f "$here/Dockerfile" ]; then
  cd "$here"
elif [ -f "$DIR/compose.yaml" ]; then
  say "Using the copy in $DIR"
  cd "$DIR"
else
  command -v git > /dev/null 2>&1 || fail "git isn't installed. Install git, or download the repo from $REPO_URL and run install.sh inside it."
  say "Downloading Broker Break to $DIR"
  git clone --depth 1 "$REPO_URL" "$DIR"
  cd "$DIR"
fi

OS="$(uname -s)"
APP_UID=1000 # the app's user inside the container

# Where the data lives: a Docker volume unless a folder is chosen. Kept in .env.
if [ -z "$DATA" ] && [ -f .env ] && grep -q '^BROKER_BREAK_DATA=' .env; then
  DATA="$(sed -n 's/^BROKER_BREAK_DATA=//p' .env | head -n 1)"
  say "Keeping the data in $DATA, as before"
elif [ -z "$DATA" ]; then
  echo
  echo "Where should Broker Break keep its data?"
  echo "  1) A Docker volume (recommended)"
  echo "  2) A folder you choose"
  ask "Choose 1 or 2 [1]:"
  if [ "$REPLY" = 2 ]; then
    if [ "$OS" = Darwin ]; then
      echo "Note: on macOS a folder is slower than a volume and its file locking is less reliable."
    fi
    ask "Folder path:"
    [ -n "$REPLY" ] || fail "No folder given."
    DATA="$REPLY"
  fi
fi
if [ -n "$DATA" ]; then
  mkdir -p "$DATA"
  DATA="$(cd "$DATA" && pwd)"
  touch .env
  grep -v '^BROKER_BREAK_DATA=' .env > .env.tmp || true
  echo "BROKER_BREAK_DATA=$DATA" >> .env.tmp
  mv .env.tmp .env
fi

# Secrets: only this user can open the folder. The files inside are readable
# by the container's user, which reaches them through Docker, not the folder.
mkdir -p secrets
chmod 700 secrets
for f in claude_token discord_token; do [ -f "secrets/$f" ] || : > "secrets/$f"; done

say "Building the app (the first build takes a few minutes)"
docker compose build

if [ ! -s secrets/vault.key ]; then
  say "Creating the vault key"
  out="$(docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/secrets:/keys" broker-break:local pd keygen --out /keys/vault.key)"
  code="$(printf '%s' "$out" | sed -n 's/.*"recoveryCode":"\([^"]*\)".*/\1/p')"
  [ -n "$code" ] || fail "Couldn't create the key: $out"
  echo
  echo "  Your recovery code:"
  echo
  echo "      $code"
  echo
  echo "  Save it in a password manager now. It's the only way back in if"
  echo "  secrets/vault.key is lost, and it won't be shown again."
  ask "Press Enter once it's saved."
else
  say "Keeping the existing vault key"
fi
chmod 644 secrets/vault.key secrets/claude_token secrets/discord_token

# A data folder must be writable by the container's user.
if [ -n "$DATA" ] && [ "$OS" = Linux ] && [ "$(id -u)" != "$APP_UID" ]; then
  docker run --rm --user 0 -v "$DATA:/data" broker-break:local chown -R "$APP_UID:$APP_UID" /data
fi

if [ ! -s secrets/claude_token ]; then
  echo
  echo "Optional: let the built-in agent search and file opt-outs. Run"
  echo "\"claude setup-token\" on this computer and paste the token here."
  echo "You can also add it later to secrets/claude_token."
  if [ "$YES" != 1 ] && [ -r /dev/tty ]; then
    printf 'Token (Enter to skip): ' > /dev/tty
    stty -echo < /dev/tty 2> /dev/null || true
    read -r token < /dev/tty || token=""
    stty echo < /dev/tty 2> /dev/null || true
    echo
    if [ -n "$token" ]; then
      printf '%s\n' "$token" > secrets/claude_token
      echo "Saved."
    fi
  fi
fi

say "Starting Broker Break"
docker compose up -d
docker compose exec -T app pd init > /dev/null

say "Waiting for the dashboard"
i=0
until docker compose exec -T app bun -e "fetch('http://127.0.0.1:4321/api/session').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))" > /dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -lt 60 ] || fail "The dashboard didn't start. See: docker compose logs app"
  sleep 2
done

echo
echo "Broker Break is running: $URL"
echo "The first visit shows a short notice and asks you to choose a dashboard password."
echo "To stop it: docker compose down   To update: git pull && ./install.sh"
if [ "$OPEN" = 1 ]; then
  if [ "$OS" = Darwin ]; then
    open "$URL" > /dev/null 2>&1 || true
  elif command -v xdg-open > /dev/null 2>&1; then
    xdg-open "$URL" > /dev/null 2>&1 || true
  fi
fi
