#!/usr/bin/env bash
#
# Cairnly Doctor - restart Cairnly until it can reach the network. It stops Cairnly and its
# runtime, launches the app again, and waits for both the runtime and the app to
# report whether they can reach the network, repeating until they do.
#
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/variant.env" ]; then
    # shellcheck source=variant.env
    . "$SCRIPT_DIR/variant.env"
fi
CAIRNLY_RUN="$SCRIPT_DIR/cairnly_doctor_run.sh"
[ -f "$CAIRNLY_RUN" ] || CAIRNLY_RUN="$SCRIPT_DIR/../common/cairnly_doctor_run.sh"
exec "$CAIRNLY_RUN" --scenario restart --variant "${CAIRNLY_DOCTOR_VARIANT:-}"
