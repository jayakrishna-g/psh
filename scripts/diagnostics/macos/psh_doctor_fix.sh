#!/usr/bin/env bash
#
# psh Doctor - diagnose and repair. Nothing is changed without a yes: every fix
# describes itself and waits, and the ones that could surprise you say whether
# they are reversible. It never asks for root: nothing here needs it.
#
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/variant.env" ]; then
    # shellcheck source=variant.env
    . "$SCRIPT_DIR/variant.env"
fi
PSH_RUN="$SCRIPT_DIR/psh_doctor_run.sh"
[ -f "$PSH_RUN" ] || PSH_RUN="$SCRIPT_DIR/../common/psh_doctor_run.sh"
exec "$PSH_RUN" --scenario fix --variant "${PSH_DOCTOR_VARIANT:-}"
