#!/usr/bin/env bash
#
# Zod Doctor - collect diagnostics. Read only: it reports what it finds and
# changes nothing. Start it from the app's Help menu, or run it here directly.
#
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# variant.env is written by the packaging step, for the variant this package is.
if [ -f "$SCRIPT_DIR/variant.env" ]; then
    # shellcheck source=variant.env
    . "$SCRIPT_DIR/variant.env"
fi
ZOD_RUN="$SCRIPT_DIR/zod_doctor_run.sh"
[ -f "$ZOD_RUN" ] || ZOD_RUN="$SCRIPT_DIR/../common/zod_doctor_run.sh"
exec "$ZOD_RUN" --scenario diagnose --variant "${ZOD_DOCTOR_VARIANT:-}"
