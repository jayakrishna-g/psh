#!/usr/bin/env bash
#
# Zod Doctor - restart Zod until it can reach the network. It stops Zod and its
# runtime, launches the app again, and waits for both the runtime and the app to
# report whether they can reach the network, repeating until they do.
#
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/variant.env" ]; then
    # shellcheck source=variant.env
    . "$SCRIPT_DIR/variant.env"
fi
ZOD_RUN="$SCRIPT_DIR/zod_doctor_run.sh"
[ -f "$ZOD_RUN" ] || ZOD_RUN="$SCRIPT_DIR/../common/zod_doctor_run.sh"
exec "$ZOD_RUN" --scenario restart --variant "${ZOD_DOCTOR_VARIANT:-}"
