#!/usr/bin/env bash
#
# Cairnly Doctor - diagnose and repair. Nothing is changed without a yes: every fix
# describes itself and waits, and the ones that could surprise you say whether
# they are reversible. It never asks for root: nothing here needs it.
#
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/variant.env" ]; then
    # shellcheck source=variant.env
    . "$SCRIPT_DIR/variant.env"
fi
CAIRNLY_RUN="$SCRIPT_DIR/cairnly_doctor_run.sh"
[ -f "$CAIRNLY_RUN" ] || CAIRNLY_RUN="$SCRIPT_DIR/../common/cairnly_doctor_run.sh"
exec "$CAIRNLY_RUN" --scenario fix --variant "${CAIRNLY_DOCTOR_VARIANT:-}"
