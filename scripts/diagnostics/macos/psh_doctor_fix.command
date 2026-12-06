#!/usr/bin/env bash
#
# macOS entry point, for the repair scenario. See psh_doctor_diagnose.command.
#
exec "$(cd "$(dirname "$0")" && pwd)/psh_doctor_fix.sh" "$@"
