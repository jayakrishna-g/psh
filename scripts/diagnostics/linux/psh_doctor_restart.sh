#!/usr/bin/env bash
#
# psh Doctor - restart psh until it can reach the network. It stops psh and its
# runtime, launches the app again, and waits for both the runtime and the app to
# report whether they can reach the network, repeating until they do.
#
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/variant.env" ]; then
    # shellcheck source=variant.env
    . "$SCRIPT_DIR/variant.env"
fi
PSH_RUN="$SCRIPT_DIR/psh_doctor_run.sh"
[ -f "$PSH_RUN" ] || PSH_RUN="$SCRIPT_DIR/../common/psh_doctor_run.sh"
exec "$PSH_RUN" --scenario restart --variant "${PSH_DOCTOR_VARIANT:-}"
