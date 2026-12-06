#!/usr/bin/env bash
#
# Cairnly Doctor - stop Cairnly. Stops this variant's app and runtime processes and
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
CAIRNLY_RUN="$SCRIPT_DIR/cairnly_doctor_run.sh"
[ -f "$CAIRNLY_RUN" ] || CAIRNLY_RUN="$SCRIPT_DIR/../common/cairnly_doctor_run.sh"
exec "$CAIRNLY_RUN" --scenario stop --variant "${CAIRNLY_DOCTOR_VARIANT:-}"
