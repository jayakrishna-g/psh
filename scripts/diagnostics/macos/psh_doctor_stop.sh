#!/usr/bin/env bash
#
# psh Doctor - stop psh. Stops this variant's app and runtime processes and
# exits; it does not relaunch. Run it from this folder directly. It is
# deliberately not in the app's Help menu: it is a folder convenience for a
# clean baseline before a diagnosis, or a manual upgrade.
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
exec "$PSH_RUN" --scenario stop --variant "${PSH_DOCTOR_VARIANT:-}"
