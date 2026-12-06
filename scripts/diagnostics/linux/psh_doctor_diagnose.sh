#!/usr/bin/env bash
#
# psh Doctor - collect diagnostics. Read only: it reports what it finds and
# changes nothing. Start it from the app's Help menu, or run it here directly.
#
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# variant.env is written by the packaging step, for the variant this package is.
if [ -f "$SCRIPT_DIR/variant.env" ]; then
    # shellcheck source=variant.env
    . "$SCRIPT_DIR/variant.env"
fi
PSH_RUN="$SCRIPT_DIR/psh_doctor_run.sh"
[ -f "$PSH_RUN" ] || PSH_RUN="$SCRIPT_DIR/../common/psh_doctor_run.sh"
exec "$PSH_RUN" --scenario diagnose --variant "${PSH_DOCTOR_VARIANT:-}"
