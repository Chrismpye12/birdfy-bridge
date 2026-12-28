#!/bin/bash
# Stops the bridge and removes it, its settings and the saved Birdfy sign-in.
set -uo pipefail
HOME_DIR="$HOME/Library/Application Support/BirdfyHome"
LABEL="com.birdfyhome.bridge"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
[ -f "$HOME_DIR/app/src/cli.js" ] && node "$HOME_DIR/app/src/cli.js" forget
rm -rf "$HOME_DIR"
rm -f "$HOME/Library/Logs/BirdfyHome.log"
echo "Removed. Also remove Birdfy Bridge in the Home app."
