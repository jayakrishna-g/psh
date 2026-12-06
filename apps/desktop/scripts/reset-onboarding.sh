#!/usr/bin/env bash
set -euo pipefail

echo "=== psh Desktop — Full Onboarding Reset ==="
echo ""

echo "Removing runtime directories..."
rm -rf ~/.psh-runtime ~/.psh-runtime-beta ~/.psh-runtime-dev
echo "  Removed ~/.psh-runtime, ~/.psh-runtime-beta, and ~/.psh-runtime-dev"

echo ""
echo "Removing app data..."
rm -rf ~/Library/Application\ Support/psh-desktop-client
rm -rf ~/Library/Application\ Support/psh
rm -rf ~/Library/Application\ Support/pshBeta
rm -rf ~/Library/Application\ Support/psh\ Beta
rm -rf ~/Library/Application\ Support/psh\ Dev
echo "  Removed app data directories"

echo ""
echo "Done. Restart the desktop app to begin fresh onboarding."
