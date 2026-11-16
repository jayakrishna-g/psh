#!/usr/bin/env bash
set -euo pipefail

remove_app=0
if [[ "${1:-}" == "--remove-app" ]]; then
  remove_app=1
fi

uid="$(id -u)"

osascript -e 'tell application "Zod" to quit' >/dev/null 2>&1 || true
sleep 1

for plist in \
  "$HOME/Library/LaunchAgents/com.zod.local-runtime.plist" \
  "$HOME/Library/LaunchAgents/com.zod.local-scheduler.plist"
do
  if [[ -e "$plist" ]]; then
    launchctl bootout "gui/$uid" "$plist" >/dev/null 2>&1 || true
  fi
done

pkill -TERM -f '/Applications/Zod.app' >/dev/null 2>&1 || true
pkill -TERM -f '/Downloads/Zod.app' >/dev/null 2>&1 || true
pkill -TERM -f '/Downloads/Zod 2.app' >/dev/null 2>&1 || true
pkill -TERM -f 'zod-local-runtime.*serve' >/dev/null 2>&1 || true
pkill -TERM -f 'local_runtime.*serve' >/dev/null 2>&1 || true
sleep 1
pkill -KILL -f '/Applications/Zod.app' >/dev/null 2>&1 || true
pkill -KILL -f '/Downloads/Zod.app' >/dev/null 2>&1 || true
pkill -KILL -f '/Downloads/Zod 2.app' >/dev/null 2>&1 || true
pkill -KILL -f 'zod-local-runtime.*serve' >/dev/null 2>&1 || true
pkill -KILL -f 'local_runtime.*serve' >/dev/null 2>&1 || true

paths=(
  "$HOME/Downloads/Zod.app"
  "$HOME/Downloads/Zod 2.app"
  "$HOME/Library/Application Support/zod-desktop-client"
  "$HOME/Library/Application Support/zod-cli"
  "$HOME/Library/Logs/zod-desktop-client"
  "$HOME/Library/Caches/zod-desktop-client-updater"
  "$HOME/Library/Caches/com.zod.desktop"
  "$HOME/Library/Caches/com.zod.desktop.ShipIt"
  "$HOME/Library/HTTPStorages/com.zod.desktop"
  "$HOME/Library/Saved Application State/com.zod.desktop.savedState"
  "$HOME/Library/Preferences/com.zod.desktop.plist"
  "$HOME/Library/LaunchAgents/com.zod.local-runtime.plist"
  "$HOME/Library/LaunchAgents/com.zod.local-scheduler.plist"
  "$HOME/.zod"
  "$HOME/.zod-dev"
  "$HOME/.zod-runtime"
  "$HOME/.zod-runtime-dev"
)

if [[ "$remove_app" == "1" ]]; then
  paths+=("/Applications/Zod.app")
fi

rm -rf "${paths[@]}"
rm -f "$HOME"/Library/Preferences/ByHost/com.zod.desktop.ShipIt.*.plist
defaults delete com.zod.desktop >/dev/null 2>&1 || true

echo "Zod desktop/runtime state reset."
