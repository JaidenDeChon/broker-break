#!/bin/sh
# Double-click this on a Mac to install Broker Break, or to repair an install.
# It opens Terminal and runs install.sh from this folder. Updates after that
# are a button in the dashboard: Settings > Updates.
cd "$(dirname "$0")" || exit 1
export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin:$HOME/.docker/bin:/Applications/Docker.app/Contents/Resources/bin"
sh ./install.sh
status=$?
printf '\nYou can close this window. (Press Enter to close it.)'
read -r _
exit "$status"
