#!/usr/bin/env bash
#
# macOS entry point, for the restart scenario. See psh_doctor_diagnose.command.
#
exec "$(cd "$(dirname "$0")" && pwd)/psh_doctor_restart.sh" "$@"
