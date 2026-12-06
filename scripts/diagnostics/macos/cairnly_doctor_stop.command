#!/usr/bin/env bash
#
# macOS entry point. Terminal runs a .command file when it is opened, which is
# what a double click does with this one. The logic lives in the .sh beside
# it, so there is only ever one copy of it.
#
exec "$(cd "$(dirname "$0")" && pwd)/cairnly_doctor_stop.sh" "$@"
