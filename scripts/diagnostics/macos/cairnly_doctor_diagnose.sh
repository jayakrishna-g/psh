#!/usr/bin/env bash
#
# Cairnly Doctor - collect diagnostics. Read only: it reports what it finds and
# changes nothing. Start it from the app's Help menu, or run it here directly.
#
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# variant.env is written by the packaging step, for the variant this package is.
if [ -f "$SCRIPT_DIR/variant.env" ]; then
    # shellcheck source=variant.env
    . "$SCRIPT_DIR/variant.env"
fi
CAIRNLY_RUN="$SCRIPT_DIR/cairnly_doctor_run.sh"
[ -f "$CAIRNLY_RUN" ] || CAIRNLY_RUN="$SCRIPT_DIR/../common/cairnly_doctor_run.sh"
exec "$CAIRNLY_RUN" --scenario diagnose --variant "${CAIRNLY_DOCTOR_VARIANT:-}"
