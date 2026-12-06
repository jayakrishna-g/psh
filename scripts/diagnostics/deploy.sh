#!/usr/bin/env bash
#
# deploy.sh - assemble a diagnostics payload into a flat, self-contained folder.
#
# Pure bash: it copies the shared POSIX core (../common) plus one platform's
# set (../macos or ../linux) into a flat folder and writes the two generated
# files (variant.env, the framed README). It mirrors what
# desktop/scripts/desktop-diagnostics-payload.cjs stages for a package -
# prepareMacDiagnosticsPayload / prepareLinuxDiagnosticsPayload - but needs no
# node, because the assembly is only copies; the canonical stager for
# packaging is still the cjs, and a change to what ships belongs there and
# here together.
#
# The platform defaults to this machine (auto: macos on Darwin, linux on
# Linux); pass --platform to assemble for another one.
#
# Usage:
#   ./deploy.sh [--variant prod|beta|nightly|dev] [--platform macos|linux|auto]
#              [--dest DIR] [--force]
#
#   --variant      Which install the payload targets. Default beta.
#   --platform     macos, linux, or auto (the default): assemble for the
#                  machine this runs on.
#   --dest DIR     Where the flat payload goes. Under
#                  .generated/desktop-diagnostics/flat/ when
#                  relative; an absolute path is used as given, which is how
#                  a payload is deployed into an installed app's
#                  <resources>/diagnostics/<platform>.
#   --force        Replace an existing --dest. Without it an existing
#                  destination is refused: a copy that dies halfway must never
#                  leave a folder of mixed old and new files.
#
# Exit codes: 0 deployed, 1 usage or missing sources, 2 the destination was
# refused (exists, no --force).
#
# bash 3.2 dialect, like every script it deploys.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_DIR="$SCRIPT_DIR/common"
GEN_ROOT="$(cd "$SCRIPT_DIR/../../.generated/desktop-diagnostics" 2>/dev/null && pwd || printf '%s' "$SCRIPT_DIR/../../.generated/desktop-diagnostics")"

# What every POSIX payload carries. Mirrors POSIX_CORE_FILES, POSIX_ENTRY_FILES
# and PLATFORM_HOOK_FILE in desktop-diagnostics-payload.cjs; a change there is
# a change here.
CORE_FILES="cairnly-doctor.sh cairnly-fix.sh cairnly_doctor_run.sh"
ENTRY_FILES="cairnly_doctor_diagnose.sh cairnly_doctor_fix.sh cairnly_doctor_restart.sh cairnly_doctor_stop.sh"
MAC_FILES="cairnly_doctor_diagnose.command cairnly_doctor_fix.command cairnly_doctor_restart.command cairnly_doctor_stop.command"

variant="beta"
platform="auto"
dest=""
force=0

usage() {
    awk 'NR > 1 { if (!/^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --variant) variant="${2:-}"; shift 2 ;;
        --variant=*) variant="${1#*=}"; shift ;;
        --platform) platform="${2:-}"; shift 2 ;;
        --platform=*) platform="${1#*=}"; shift ;;
        --dest) dest="${2:-}"; shift 2 ;;
        --dest=*) dest="${1#*=}"; shift ;;
        --force) force=1; shift ;;
        --help|-h) usage; exit 0 ;;
        *) printf 'deploy: unknown option %s\n' "$1" >&2; exit 1 ;;
    esac
done

case "$variant" in prod|beta|nightly|dev) ;; *) printf 'deploy: --variant must be prod, beta, nightly or dev\n' >&2; exit 1 ;; esac

# Auto-detect: assemble for the machine this runs on unless told otherwise, so
# the plain invocation does the right thing on a mac and on a Linux box alike.
if [ "$platform" = "auto" ]; then
    case "$(uname -s 2>/dev/null)" in
        Darwin) platform="macos" ;;
        Linux) platform="linux" ;;
        *) printf 'deploy: cannot tell this platform from uname (got "%s"); pass --platform macos or linux\n' \
            "$(uname -s 2>/dev/null)" >&2
           exit 1 ;;
    esac
fi
case "$platform" in macos|linux) ;; *) printf 'deploy: --platform must be macos, linux or auto\n' >&2; exit 1 ;; esac

case "$variant" in
    prod) app_name="Cairnly" ;;
    beta) app_name="CairnlyBeta" ;;
    dev) app_name="Cairnly Dev" ;;
esac

PLATFORM_DIR="$SCRIPT_DIR/$platform"
platform_files="$ENTRY_FILES platform.sh"
[ "$platform" = "macos" ] && platform_files="$platform_files $MAC_FILES"

# Every source must exist before anything is written: a payload with a hole in
# it installs and then fails in front of a user.
for file in $CORE_FILES README.md; do
    if [ ! -f "$CORE_DIR/$file" ]; then
        printf 'deploy: %s is missing from %s\n' "$file" "$CORE_DIR" >&2
        exit 1
    fi
done
for file in $platform_files; do
    if [ ! -f "$PLATFORM_DIR/$file" ]; then
        printf 'deploy: %s is missing from %s\n' "$file" "$PLATFORM_DIR" >&2
        exit 1
    fi
done

if [ -z "$dest" ]; then
    dest="$GEN_ROOT/flat/$variant-$platform"
elif [ "${dest#/}" = "$dest" ]; then
    # Relative destinations stay under the generated root: an in-tree default
    # must never resolve against whatever directory the user ran it from.
    dest="$GEN_ROOT/$dest"
fi

if [ -e "$dest" ]; then
    if [ "$force" != "1" ]; then
        printf '  %s already exists; nothing was written.\n' "$dest" >&2
        printf '  Pass --force to replace it (a stale file there cannot survive a\n' >&2
        printf '  partial copy, so the whole folder is wiped first).\n' >&2
        exit 2
    fi
    rm -rf "$dest"
fi
mkdir -p "$dest"

for file in $CORE_FILES README.md; do
    cp "$CORE_DIR/$file" "$dest/$file"
done
for file in $platform_files; do
    cp "$PLATFORM_DIR/$file" "$dest/$file"
done

# variant.env: the variant line because cairnly-fix.sh defaults --variant to beta,
# so a prod payload that passed nothing would stop and restart CairnlyBeta; the
# TMPDIR pin because macOS hands out a per-user temp root and the session
# folder belongs where the README says to look. Mirrors buildVariantEnv.
{
    printf '%s\n' \
        '# Written by the packaging step: the variant this package was built for.' \
        '# cairnly-fix.sh defaults --variant to beta, so without this file a prod' \
        '# package would restart the beta install instead of its own.' \
        "CAIRNLY_DOCTOR_VARIANT=$variant" \
        '' \
        '# Pin the session root to /tmp: macOS sets a per-user TMPDIR (/var/folders/...),' \
        '# and the session folder belongs on the path the README names.' \
        'export TMPDIR=/tmp'
} >"$dest/variant.env"

# The framed README: the source body verbatim, wrapped by where these entries
# are reachable from and which installation this copy belongs to. Mirrors
# buildPosixReadme - same prose, so the hand-carried folder and the installed
# one cannot disagree.
{
    printf '%s\n' \
        'This folder is part of the Cairnly installation: the app opens these entries from' \
        'its Help menu, under Diagnostics. The installation they belong to is the one' \
        'recorded in variant.env beside the scripts.' \
        ''
    # trimEnd, like the cjs: the body's own trailing newline must not double up.
    body="$(cat "$CORE_DIR/README.md")"
    printf '%s\n\n' "$body"
    printf '%s\n' \
        "This package is the \"$variant\" variant, so these entries only touch the" \
        "$app_name installation."
} >"$dest/README.md"

# Every shipped file runs: a .command without its executable bit is not
# something Terminal opens, and neither is an entry a terminal is told to bash.
for entry in "$dest"/*; do
    [ -f "$entry" ] || continue
    chmod 755 "$entry"
done

printf '  Deployed %s files to %s\n' "$(find "$dest" -type f | wc -l | tr -d ' ')" "$dest"
printf '  (%s / %s payload: variant.env pins %s, platform.sh carries the %s hooks)\n' \
    "$platform" "$variant" "$variant" "$platform"
exit 0
