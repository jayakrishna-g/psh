#!/usr/bin/env bash
#
# Zod Doctor - stop Zod. Stops this variant's app and runtime processes and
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
ZOD_RUN="$SCRIPT_DIR/zod_doctor_run.sh"
[ -f "$ZOD_RUN" ] || ZOD_RUN="$SCRIPT_DIR/../common/zod_doctor_run.sh"
exec "$ZOD_RUN" --scenario stop --variant "${ZOD_DOCTOR_VARIANT:-}"
