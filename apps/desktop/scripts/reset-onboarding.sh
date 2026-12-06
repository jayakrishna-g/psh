#!/usr/bin/env bash
set -euo pipefail

echo "=== Cairnly Desktop — Full Onboarding Reset ==="
echo ""

echo "Removing runtime directories..."
rm -rf ~/.cairnly-runtime ~/.cairnly-runtime-beta ~/.cairnly-runtime-dev
echo "  Removed ~/.cairnly-runtime, ~/.cairnly-runtime-beta, and ~/.cairnly-runtime-dev"

echo ""
echo "Removing app data..."
rm -rf ~/Library/Application\ Support/cairnly-desktop-client
rm -rf ~/Library/Application\ Support/Cairnly
rm -rf ~/Library/Application\ Support/CairnlyBeta
rm -rf ~/Library/Application\ Support/Cairnly\ Beta
rm -rf ~/Library/Application\ Support/Cairnly\ Dev
echo "  Removed app data directories"

echo ""
echo "Done. Restart the desktop app to begin fresh onboarding."
