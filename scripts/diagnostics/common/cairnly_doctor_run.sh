#!/usr/bin/env bash
#
# Run one Cairnly POSIX diagnostics scenario and keep a transcript of it.
#
# The launcher behind cairnly_doctor_diagnose.sh, cairnly_doctor_fix.sh and
# cairnly_doctor_restart.sh, and the same contract as the Windows cairnly_doctor_run.ps1.
# It can be run by hand, but the .sh and .command files next to it are what the
# installer puts in front of the user.
#
# Every run:
#
#   1. Creates <system temp>/cairnly-doctor-<yyyyMMdd-HHmmss>/ and transcribes the
#      whole console session into session.log there. The temp root is TMPDIR, or
#      /tmp, with any trailing slash trimmed.
#   2. Runs cairnly-doctor.sh - or cairnly-fix.sh for the restart scenario - with the
#      variant this package was built for, and with --output-dir aimed at the same
#      folder, so report.txt and the collected logs land beside the transcript.
#      The redacted bundle cairnly-doctor.sh writes is a sibling of that folder, not a
#      child of it.
#   3. Removes sessions older than seven days: both the folders and the bundles
#      written beside them.
#   4. Prints where the log went, then exits 0 whatever the scenario found. A run
#      that reports failures is a normal result, not a launcher error, and the
#      terminal has to stay readable afterwards.
#
# Which install it touches comes from variant.env, which the packaging step writes
# beside these scripts, or from CAIRNLY_DOCTOR_VARIANT. A folder that has neither - one
# sent by hand rather than installed - assumes prod and says so, because cairnly-fix.sh
# defaults --variant to beta: a silent default there would stop and restart the
# wrong installation. The restart scenario asks for a yes before it touches
# anything in that case, and refuses when there is no terminal to ask on.
#
# Exit codes: 0 the scenario ran, whatever it found. 1 nothing ran - no readable
# variant, a script missing from the folder, or a restart that was not confirmed.
# 2 bad usage.
#
# The transcript is taken by piping through tee. Unlike the PowerShell original
# that is safe here: tee only owns stdout, and every prompt reads from /dev/tty.
#
# Usage: cairnly_doctor_run.sh --scenario diagnose|fix|restart|stop [--variant prod|beta|nightly|dev]
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# The launcher can sit either beside the common scripts (the packaged layout,
# where the platform set is staged flat) or one directory above them (the
# repository layout, where it lives in macos/ or linux/ and the shared core in
# common/). Probe both, and say which layout is broken rather than exec-ing a
# path that does not exist.
cairnly_doctor_locate() {
    local candidate
    for candidate in "$SCRIPT_DIR/cairnly_doctor_run.sh" "$SCRIPT_DIR/../common/cairnly_doctor_run.sh"; do
        if [ -f "$candidate" ]; then
            printf '%s' "$(cd "$(dirname "$candidate")" && pwd)/$(basename "$candidate")"
            return 0
        fi
    done
    return 1
}
if ! CAIRNLY_RUN_LAUNCHER="$(cairnly_doctor_locate)"; then
    printf 'cairnly_doctor_run.sh: neither this folder nor ../common holds it; nothing to run.\n' >&2
    exit 1
fi
CAIRNLY_COMMON_DIR="$(dirname "$CAIRNLY_RUN_LAUNCHER")"

# Helpers and the variant rules are shared with the doctor rather than copied.
# shellcheck source=cairnly-doctor.sh
. "$CAIRNLY_COMMON_DIR/cairnly-doctor.sh"

cairnly_platform_init

CAIRNLY_SESSION_KEEP_DAYS=7

# confirm_assumed_variant <variant> - the restart scenario stops and relaunches an
# installation, so it asks before doing that on an assumption instead of a recorded
# fact. No terminal means no: these entry points are double-clicked, and a prompt
# nobody can answer must never turn into a yes.
confirm_assumed_variant() {
    local variant="$1" answer=""
    if [ ! -t 0 ] || [ ! -r /dev/tty ]; then
        printf '\n  Refusing to restart %s on an assumption: there is no terminal to\n' "$variant" >&2
        printf '  confirm on, so nothing was changed. Set CAIRNLY_DOCTOR_VARIANT=prod|beta|nightly|dev\n' >&2
        printf '  and run it again.\n' >&2
        return 1
    fi
    printf '\n  This copy records no variant, so %s is assumed. Restart stops and\n' "$variant" >&2
    printf '  relaunches that installation. Continue? [y/N] ' >&2
    read -r answer </dev/tty || answer=""
    case "$answer" in
        y|Y|yes|YES|Yes) return 0 ;;
        *) printf '  Nothing was changed.\n' >&2; return 1 ;;
    esac
}

scenario=""
variant=""

while [ "$#" -gt 0 ]; do
    case "$1" in
        --scenario) scenario="${2:-}"; shift 2 ;;
        --scenario=*) scenario="${1#*=}"; shift ;;
        --variant) variant="${2:-}"; shift 2 ;;
        --variant=*) variant="${1#*=}"; shift ;;
        --help|-h)
            # The whole leading comment block, not a fixed line range: the header
            # grows, and a range would silently truncate it.
            awk 'NR > 1 { if (!/^#/) exit; sub(/^# ?/, ""); print }' "$0"
            exit 0
            ;;
        *) printf 'cairnly_doctor_run: unknown option %s\n' "$1"; exit 2 ;;
    esac
done

case "$scenario" in
    diagnose|fix|restart|stop) ;;
    *) printf 'cairnly_doctor_run: --scenario must be diagnose, fix, restart or stop\n' >&2; exit 2 ;;
esac

# The variant comes from variant.env, which the packaging step writes for the
# variant being built, or from the environment. The entry points pass both.
if [ -z "$variant" ]; then
    variant="${CAIRNLY_DOCTOR_VARIANT:-}"
fi
assumed_variant=0
if [ -z "$variant" ]; then
    # Neither is set: this folder was copied or sent by hand rather than installed.
    # Assume prod, but never silently - cairnly-fix.sh defaults to beta, and a quiet
    # default there would stop and restart the wrong installation.
    variant='prod'
    assumed_variant=1
fi
if ! launch_variant_is_valid "$variant"; then
    printf '\n  Cairnly Doctor cannot act on the variant "%s".\n' "$variant" >&2
    printf '  It should be one of: prod, beta, nightly, dev\n' >&2
    printf '  Start one of the cairnly_doctor_*.sh files in this folder, or pass --variant.\n' >&2
    exit 1
fi
if [ "$assumed_variant" = "1" ]; then
    printf '\n  No variant.env beside these scripts and CAIRNLY_DOCTOR_VARIANT is unset;\n' >&2
    printf '  assuming %s. Set CAIRNLY_DOCTOR_VARIANT=prod|beta|nightly|dev to target another build.\n' "$variant" >&2
    if [ "$scenario" = "restart" ]; then
        confirm_assumed_variant "$variant" || exit 1
    fi
fi

case "$scenario" in
    diagnose) title='Collect diagnostics' ;;
    fix) title='Diagnose and fix' ;;
    restart) title='Restart Cairnly until it reaches the network' ;;
    stop) title='Stop Cairnly' ;;
esac

target="$CAIRNLY_COMMON_DIR/cairnly-doctor.sh"
if [ "$scenario" = "restart" ]; then
    target="$CAIRNLY_COMMON_DIR/cairnly-fix.sh"
fi
if [ ! -f "$target" ]; then
    printf '\n  %s is missing from this folder, so there is nothing to run.\n' "$(basename "$target")" >&2
    printf '  Reinstall Cairnly to restore the diagnostics files.\n' >&2
    exit 1
fi

log_dir="$(cairnly_temp_root)/cairnly-doctor-$(date '+%Y%m%d-%H%M%S')"
mkdir -p "$log_dir"
transcript="$log_dir/session.log"

# Housekeeping first, so a failing removal never costs the run its report. Both
# artifacts carry the same stem: the folder the launcher fills and the
# "<folder>.tar.gz" bundle the doctor writes beside it.
cleanup_sessions() {
    local root item stem now mtime age limit
    root="$(cairnly_temp_root)"
    now="$(date '+%s')"
    limit=$((CAIRNLY_SESSION_KEEP_DAYS * 86400))
    for item in "$root"/cairnly-doctor-*; do
        [ -e "$item" ] || continue
        stem="$(basename "$item")"
        # The bundle is the folder's sibling and its name is the folder's plus
        # .tar.gz, so the strict stem is what both are matched on.
        stem="${stem%.tar.gz}"
        case "$stem" in
            cairnly-doctor-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]) ;;
            *) continue ;;
        esac
        case "$item" in
            "$log_dir"|"$log_dir.tar.gz") continue ;;
        esac
        mtime="$(file_mtime "$item")"
        age=$((now - mtime))
        if [ "$age" -gt "$limit" ]; then
            rm -rf "$item" 2>/dev/null || true
        fi
    done
}
cleanup_sessions

run_scenario() {
    case "$scenario" in
        diagnose)
            "$CAIRNLY_COMMON_DIR/cairnly-doctor.sh" --variant "$variant" --collect-logs --output-dir "$log_dir" "$@"
            ;;
        fix)
            "$CAIRNLY_COMMON_DIR/cairnly-doctor.sh" --variant "$variant" --fix --collect-logs --output-dir "$log_dir" "$@"
            ;;
        restart)
            "$CAIRNLY_COMMON_DIR/cairnly-fix.sh" --variant "$variant"
            ;;
        stop)
            "$CAIRNLY_COMMON_DIR/cairnly-fix.sh" --variant "$variant" --stop-only
            ;;
    esac
}

hint_for() {
    case "$scenario" in
        diagnose) printf 'Read the Root causes section above first: it keeps only the findings that explain something.\n' ;;
        fix) printf 'Some fixes cannot be undone by this script. Re-run the diagnosis afterwards to confirm the state you are left in.\n' ;;
        restart) printf 'This is a retry of a race, not a repair. If it gave up, run cairnly_doctor_diagnose.sh for the full diagnosis.\n' ;;
        stop) printf 'Start Cairnly again the way you usually do when you want it back.\n' ;;
    esac
}

{
    printf '\n  Cairnly Doctor\n'
    printf '  %s  (%s)\n' "$title" "$variant"
    if [ "$assumed_variant" = "1" ]; then
        printf '  Assumed: no variant.env in this folder and CAIRNLY_DOCTOR_VARIANT is unset.\n'
    fi
    printf '  %s\n\n' "$(basename "$target")"

    # Not `run_scenario` on its own: under set -e a non-zero scenario would end the
    # group before the summary, and "failures were found" is a normal result.
    rc=0
    run_scenario || rc=$?

    printf '\n  %s finished with exit code %s.\n' "$title" "$rc"
    hint_for
    printf '\n  Session log: %s\n' "$log_dir"
    printf '  Attach that folder - the report and the session log - to the support ticket.\n'

    # Last, and inside the transcript on purpose: on Linux the terminal emulator
    # closes its window as soon as this exits, so without this the report is gone
    # before it can be read. It is a no-op wherever stdin is not a terminal, which
    # keeps a pipeline, CI and the test suite from ever waiting on a key.
    hold_window_open
} 2>&1 | tee -a "$transcript"

# Always 0. The scenario's own exit code is reported above; passing it on would
# only make an entry point treat a normal "failures were found" run as a launcher
# failure and print a second, misleading message.
exit 0
