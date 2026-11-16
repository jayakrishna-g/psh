#!/usr/bin/env bash
#
# macOS entry point, for the restart scenario. See zod_doctor_diagnose.command.
#
exec "$(cd "$(dirname "$0")" && pwd)/zod_doctor_restart.sh" "$@"
