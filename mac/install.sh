#!/bin/bash
# Installs (or updates) the Birdfy bridge for this Mac user and starts it.
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../birdfy_bridge" && pwd)"
HOME_DIR="$HOME/Library/Application Support/BirdfyHome"
APP="$HOME_DIR/app"
LOG="$HOME/Library/Logs/BirdfyHome.log"
LABEL="com.birdfyhome.bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE="$(command -v node)" || { echo "Node.js 22.20 or newer is needed."; exit 1; }

mkdir -p "$APP" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
chmod 700 "$HOME_DIR"
cp "$SRC/package.json" "$SRC/package-lock.json" "$SRC/../NOTICE.md" "$APP/"
rm -rf "$APP/src"
cp -R "$SRC/src" "$APP/src"
echo "Installing libraries..."
(cd "$APP" && npm ci --omit=dev --no-audit --no-fund --silent)

if [ ! -f "$HOME_DIR/config.json" ] || [ "${1:-}" = "--sign-in" ]; then
  "$NODE" "$APP/src/cli.js" setup
fi

cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$APP/src/cli.js</string><string>run</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict></plist>
PL
plutil -lint -s "$PLIST"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10; do
  launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null && break
  sleep 0.5
done
launchctl print "gui/$(id -u)/$LABEL" >/dev/null || { echo "The bridge could not be started."; exit 1; }

echo
echo "The bridge is running, and starts by itself when you log in."
"$NODE" "$APP/src/cli.js" pair
