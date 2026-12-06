#!/usr/bin/env bash
#
# macOS entry point, for the restart scenario. See cairnly_doctor_diagnose.command.
#
exec "$(cd "$(dirname "$0")" && pwd)/cairnly_doctor_restart.sh" "$@"
