#!/bin/bash
# Builds the Birdfy plugin and puts it on your Scrypted server.
# Usage: ./install.sh <address of Scrypted>, for example ./install.sh homeassistant.local
set -euo pipefail
[ $# -eq 1 ] || { echo "Usage: ./install.sh <address of your Scrypted server>"; exit 2; }
HOST="$1"; [[ "$HOST" == *:* ]] || HOST="$HOST:10443"
SRC="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
cp -R "$SRC/package.json" "$SRC/package-lock.json" "$SRC/tsconfig.json" "$SRC/src" "$WORK/"
cd "$WORK"
echo "Building the plugin..."
npm ci --no-audit --no-fund --silent
npm run --silent build > build.log 2>&1 || { cat build.log; exit 1; }
echo "Sign in to Scrypted at $HOST:"
npx scrypted login "$HOST" > /dev/null
npm run --silent deploy "$HOST"
echo "Done. Open the Birdfy plugin in Scrypted and paste the connection link into its settings."
