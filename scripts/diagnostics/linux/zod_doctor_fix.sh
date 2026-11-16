#!/usr/bin/env bash
#
# Zod Doctor - diagnose and repair. Nothing is changed without a yes: every fix
# describes itself and waits, and the ones that could surprise you say whether
# they are reversible. It never asks for root: nothing here needs it.
#
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/variant.env" ]; then
    # shellcheck source=variant.env
    . "$SCRIPT_DIR/variant.env"
fi
ZOD_RUN="$SCRIPT_DIR/zod_doctor_run.sh"
[ -f "$ZOD_RUN" ] || ZOD_RUN="$SCRIPT_DIR/../common/zod_doctor_run.sh"
exec "$ZOD_RUN" --scenario fix --variant "${ZOD_DOCTOR_VARIANT:-}"
