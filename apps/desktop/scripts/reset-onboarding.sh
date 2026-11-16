#!/usr/bin/env bash
set -euo pipefail

echo "=== Zod Desktop — Full Onboarding Reset ==="
echo ""

echo "Removing runtime directories..."
rm -rf ~/.zod-runtime ~/.zod-runtime-beta ~/.zod-runtime-dev
echo "  Removed ~/.zod-runtime, ~/.zod-runtime-beta, and ~/.zod-runtime-dev"

echo ""
echo "Removing app data..."
rm -rf ~/Library/Application\ Support/zod-desktop-client
rm -rf ~/Library/Application\ Support/Zod
rm -rf ~/Library/Application\ Support/ZodBeta
rm -rf ~/Library/Application\ Support/Zod\ Beta
rm -rf ~/Library/Application\ Support/Zod\ Dev
echo "  Removed app data directories"

echo ""
echo "Done. Restart the desktop app to begin fresh onboarding."
