#!/usr/bin/env bash
#
# macOS entry point, for the repair scenario. See zod_doctor_diagnose.command.
#
exec "$(cd "$(dirname "$0")" && pwd)/zod_doctor_fix.sh" "$@"
