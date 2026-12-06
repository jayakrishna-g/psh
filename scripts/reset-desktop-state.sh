#!/usr/bin/env bash
set -euo pipefail

remove_app=0
if [[ "${1:-}" == "--remove-app" ]]; then
  remove_app=1
fi

uid="$(id -u)"

osascript -e 'tell application "Cairnly" to quit' >/dev/null 2>&1 || true
sleep 1

for plist in \
  "$HOME/Library/LaunchAgents/com.cairnly.local-runtime.plist" \
  "$HOME/Library/LaunchAgents/com.cairnly.local-scheduler.plist"
do
  if [[ -e "$plist" ]]; then
    launchctl bootout "gui/$uid" "$plist" >/dev/null 2>&1 || true
  fi
done

pkill -TERM -f '/Applications/Cairnly.app' >/dev/null 2>&1 || true
pkill -TERM -f '/Downloads/Cairnly.app' >/dev/null 2>&1 || true
pkill -TERM -f '/Downloads/Cairnly 2.app' >/dev/null 2>&1 || true
pkill -TERM -f 'cairnly-local-runtime.*serve' >/dev/null 2>&1 || true
pkill -TERM -f 'local_runtime.*serve' >/dev/null 2>&1 || true
sleep 1
pkill -KILL -f '/Applications/Cairnly.app' >/dev/null 2>&1 || true
pkill -KILL -f '/Downloads/Cairnly.app' >/dev/null 2>&1 || true
pkill -KILL -f '/Downloads/Cairnly 2.app' >/dev/null 2>&1 || true
pkill -KILL -f 'cairnly-local-runtime.*serve' >/dev/null 2>&1 || true
pkill -KILL -f 'local_runtime.*serve' >/dev/null 2>&1 || true

paths=(
  "$HOME/Downloads/Cairnly.app"
  "$HOME/Downloads/Cairnly 2.app"
  "$HOME/Library/Application Support/cairnly-desktop-client"
  "$HOME/Library/Application Support/cairnly-cli"
  "$HOME/Library/Logs/cairnly-desktop-client"
  "$HOME/Library/Caches/cairnly-desktop-client-updater"
  "$HOME/Library/Caches/com.cairnly.desktop"
  "$HOME/Library/Caches/com.cairnly.desktop.ShipIt"
  "$HOME/Library/HTTPStorages/com.cairnly.desktop"
  "$HOME/Library/Saved Application State/com.cairnly.desktop.savedState"
  "$HOME/Library/Preferences/com.cairnly.desktop.plist"
  "$HOME/Library/LaunchAgents/com.cairnly.local-runtime.plist"
  "$HOME/Library/LaunchAgents/com.cairnly.local-scheduler.plist"
  "$HOME/.cairnly"
  "$HOME/.cairnly-dev"
  "$HOME/.cairnly-runtime"
  "$HOME/.cairnly-runtime-dev"
)

if [[ "$remove_app" == "1" ]]; then
  paths+=("/Applications/Cairnly.app")
fi

rm -rf "${paths[@]}"
rm -f "$HOME"/Library/Preferences/ByHost/com.cairnly.desktop.ShipIt.*.plist
defaults delete com.cairnly.desktop >/dev/null 2>&1 || true

echo "Cairnly desktop/runtime state reset."
