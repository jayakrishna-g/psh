#!/usr/bin/env bash
set -euo pipefail

remove_app=0
if [[ "${1:-}" == "--remove-app" ]]; then
  remove_app=1
fi

uid="$(id -u)"

osascript -e 'tell application "psh" to quit' >/dev/null 2>&1 || true
sleep 1

for plist in \
  "$HOME/Library/LaunchAgents/com.psh.local-runtime.plist" \
  "$HOME/Library/LaunchAgents/com.psh.local-scheduler.plist"
do
  if [[ -e "$plist" ]]; then
    launchctl bootout "gui/$uid" "$plist" >/dev/null 2>&1 || true
  fi
done

pkill -TERM -f '/Applications/psh.app' >/dev/null 2>&1 || true
pkill -TERM -f '/Downloads/psh.app' >/dev/null 2>&1 || true
pkill -TERM -f '/Downloads/psh 2.app' >/dev/null 2>&1 || true
pkill -TERM -f 'psh-local-runtime.*serve' >/dev/null 2>&1 || true
pkill -TERM -f 'local_runtime.*serve' >/dev/null 2>&1 || true
sleep 1
pkill -KILL -f '/Applications/psh.app' >/dev/null 2>&1 || true
pkill -KILL -f '/Downloads/psh.app' >/dev/null 2>&1 || true
pkill -KILL -f '/Downloads/psh 2.app' >/dev/null 2>&1 || true
pkill -KILL -f 'psh-local-runtime.*serve' >/dev/null 2>&1 || true
pkill -KILL -f 'local_runtime.*serve' >/dev/null 2>&1 || true

paths=(
  "$HOME/Downloads/psh.app"
  "$HOME/Downloads/psh 2.app"
  "$HOME/Library/Application Support/psh-desktop-client"
  "$HOME/Library/Application Support/psh-cli"
  "$HOME/Library/Logs/psh-desktop-client"
  "$HOME/Library/Caches/psh-desktop-client-updater"
  "$HOME/Library/Caches/com.psh.desktop"
  "$HOME/Library/Caches/com.psh.desktop.ShipIt"
  "$HOME/Library/HTTPStorages/com.psh.desktop"
  "$HOME/Library/Saved Application State/com.psh.desktop.savedState"
  "$HOME/Library/Preferences/com.psh.desktop.plist"
  "$HOME/Library/LaunchAgents/com.psh.local-runtime.plist"
  "$HOME/Library/LaunchAgents/com.psh.local-scheduler.plist"
  "$HOME/.psh"
  "$HOME/.psh-dev"
  "$HOME/.psh-runtime"
  "$HOME/.psh-runtime-dev"
)

if [[ "$remove_app" == "1" ]]; then
  paths+=("/Applications/psh.app")
fi

rm -rf "${paths[@]}"
rm -f "$HOME"/Library/Preferences/ByHost/com.psh.desktop.ShipIt.*.plist
defaults delete com.psh.desktop >/dev/null 2>&1 || true

echo "psh desktop/runtime state reset."
