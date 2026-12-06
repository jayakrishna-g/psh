#!/usr/bin/env bash
#
# cairnly-fix - restart Cairnly until it can actually reach the network.
#
# This is the loop that works, and nothing else. It stops Cairnly and its runtime
# daemon, starts Cairnly again, and then checks two things before believing it: the
# new daemon says it reached the gateway, and the desktop log for that launch does
# not report a refusal. If either fails it tries again.
#
# It is a retry, not a repair. The daemon inherits its broken egress from the app
# that started it, so restarting the daemon alone does not clear it, and a launch
# either wins or loses. Run cairnly-doctor.sh for the diagnosis; this script only gets
# you working again.
#
# It writes nothing itself: the transcript and the report belong to the launcher
# and the doctor. On POSIX the daemon is a packaged binary, so unlike the Windows
# version there is no second copy of "the same image" to re-test with.
#
# Usage: cairnly-fix.sh [--variant prod|beta|nightly|dev] [--attempts N] [--wait-seconds N] [--stop-only]
#
#   --variant       Which install. Default beta, matching cairnly-fix.ps1.
#   --attempts      How many launches to try before giving up. Default 5.
#   --wait-seconds  How long to wait after each launch for the verdict. Default 50.
#   --stop-only     Stop the processes and exit; do not relaunch. This is what the
#                   stop entry runs: a clean baseline before a diagnosis, or a
#                   manual upgrade, without the restart loop.
#
# Exit codes: 0 once a launch is verified, 1 when none was, 2 when this shell is
# root - it cleans up but deliberately does not relaunch, because a Cairnly started as
# root is owned by root from then on and the next normal launch cannot manage it.
# With --stop-only the exit code is 0 when the stop ran, whatever it managed to
# stop: a process that refused a plain TERM is reported, not retried, because there
# is no launch to re-test.
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Helpers are shared with the doctor rather than copied: the JSON extraction, the
# desktop log verdict and the redaction all have to agree between the two.
# shellcheck source=cairnly-doctor.sh
. "$SCRIPT_DIR/cairnly-doctor.sh"

CAIRNLYF_VARIANT="beta"
CAIRNLYF_ATTEMPTS=5
CAIRNLYF_WAIT=50
CAIRNLYF_STOP_ONLY=0

cairnlyf_usage() {
    awk 'NR > 1 { if (!/^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

cairnlyf_parse_args() {
    while [ "$#" -gt 0 ]; do
        case "$1" in
            --variant) CAIRNLYF_VARIANT="${2:-}"; shift 2 ;;
            --variant=*) CAIRNLYF_VARIANT="${1#*=}"; shift ;;
            --attempts) CAIRNLYF_ATTEMPTS="${2:-}"; shift 2 ;;
            --attempts=*) CAIRNLYF_ATTEMPTS="${1#*=}"; shift ;;
            --wait-seconds) CAIRNLYF_WAIT="${2:-}"; shift 2 ;;
            --wait-seconds=*) CAIRNLYF_WAIT="${1#*=}"; shift ;;
            --stop-only) CAIRNLYF_STOP_ONLY=1; shift ;;
            --help|-h) cairnlyf_usage; exit 0 ;;
            *) printf 'cairnly-fix: unknown option %s\n' "$1"; exit 2 ;;
        esac
    done
    if ! launch_variant_is_valid "$CAIRNLYF_VARIANT"; then
        printf 'cairnly-fix: --variant must be one of prod, beta, nightly, dev (got %s)\n' "$CAIRNLYF_VARIANT"
        exit 2
    fi
    case "$CAIRNLYF_ATTEMPTS" in ''|*[!0-9]*) printf 'cairnly-fix: --attempts must be a positive integer\n'; exit 2 ;; esac
    case "$CAIRNLYF_WAIT" in ''|*[!0-9]*) printf 'cairnly-fix: --wait-seconds must be a positive integer\n'; exit 2 ;; esac
}

# The diagnostics chain itself is never a stop target. The folder ships inside
# the app bundle (/Applications/<App>.app/Contents/Resources/diagnostics), so
# when an entry is started from there every process in the chain has
# "/<App>.app/" in its command line and the app-name matcher matches it: the
# restart loop used to TERM its own shell right after "attempt 1 of 5" and die
# as "zsh: terminated". The chain is this script's own process and every
# ancestor up to the session leader - the .command, the .sh, the launcher and
# the shell that opened them.
cairnlyf_own_chain_pids() {
    local pid pids=""
    pid="$$"
    while [ -n "$pid" ] && [ "$pid" != "0" ]; do
        pids="${pids:+$pids
}$pid"
        pid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d '[:space:]' || true)"
        # macOS launchd is pid 1; Linux containers can have other init pids.
        # Either way the walk stops when ppid comes back empty or 0.
        case "$pid" in ''|0) break ;; esac
        # A ppid that no longer resolves would loop forever on a stale value.
        if ! ps -p "$pid" -o pid= >/dev/null 2>&1; then break; fi
        # Guard against a cycle, which a broken ps could theoretically report.
        case "$pids" in
            *"$pid"*) break ;;
        esac
    done
    printf '%s' "$pids"
}

# Every process this variant owns: its app, its runtime, and any pid one of its
# locks records. Matching is exact - see process_matches_variant - because the
# prod runtime name is a prefix of the beta one and this script kills what it
# finds. The diagnostics chain itself is excluded: it lives inside the bundle,
# so the app-name matcher would otherwise match the doctor's own shell.
cairnlyf_target_pids() {
    local processes locks pids own own_re
    processes="$(ps -eo pid=,ppid=,command= 2>/dev/null || true)"
    pids="$(variant_app_pids "$CAIRNLYF_VARIANT" "$processes")"
    pids="$pids
$(variant_runtime_pids "$CAIRNLYF_VARIANT" "$processes")"
    locks="$(variant_instance_locks "$CAIRNLYF_VARIANT")"
    if [ -n "$locks" ]; then
        while IFS= read -r lock; do
            [ -n "$lock" ] || continue
            local lock_pid_value
            lock_pid_value="$(lock_pid "$lock")"
            [ -n "$lock_pid_value" ] || continue
            if process_exists "$lock_pid_value"; then
                pids="$pids
$lock_pid_value"
            fi
        done <<EOF
$locks
EOF
    fi
    own="$(cairnlyf_own_chain_pids)"
    own_re="$(printf '%s\n' "$own" | grep -v '^[[:space:]]*$' | paste -sd'|' -)"
    printf '%s\n' "$pids" | grep -v '^[[:space:]]*$' | sort -u \
        | grep -Ev "^($own_re)\$" || true
}

# Liveness for stopping: kill -0 and ps answer yes for a zombie - a process
# that is already dead but whose parent has not reaped it. Signalling it
# further proves nothing and reports a kill that happened as "refused", so a
# zombie counts as gone. The parent that owns it will collect it, or init will.
cairnlyf_pid_alive() {
    kill -0 "$1" 2>/dev/null || return 1
    case "$(ps -p "$1" -o stat= 2>/dev/null)" in
        Z*) return 1 ;;
    esac
    return 0
}

# Stop one pid: TERM first, then a bounded wait, then KILL. A plain `kill -TERM`
# succeeding as a syscall proves nothing on its own - the runtime daemon traps
# TERM to start a graceful shutdown whose wait for open connections has no
# deadline (uvicorn's timeout_graceful_shutdown is unset), and the desktop's
# permanent watch streams keep one open forever. The stop loop used to count
# such a daemon as "stopped" while it kept running, so every restart left the
# old runtime alive beside the new one. Mirrors the daemon's own escalation in
# _stop_existing: graceful request, wait, escalate, wait, give up.
cairnlyf_stop_pid() {
    local pid="$1" waited
    if kill -TERM "$pid" 2>/dev/null; then
        waited=0
        while [ "$waited" -lt 5 ]; do
            cairnlyf_pid_alive "$pid" || return 0
            sleep 1
            waited=$((waited + 1))
        done
        if cairnlyf_pid_alive "$pid"; then
            kill -KILL "$pid" 2>/dev/null || return 1
            waited=0
            while [ "$waited" -lt 5 ]; do
                cairnlyf_pid_alive "$pid" || return 0
                sleep 1
                waited=$((waited + 1))
            done
            return 1
        fi
        return 0
    fi
    if ! cairnlyf_pid_alive "$pid"; then
        # Already gone counts as stopped: killing the app takes its runtime
        # with it, so the list is a moment out of date.
        return 0
    fi
    return 1
}

# Any live runtime of this variant that says it reached the gateway counts: several
# instances can have locks, and the newest one is not necessarily the healthiest.
cairnlyf_runtime_verdict() {
    local lock port body verdict
    verdict="no-lock"
    while IFS= read -r lock; do
        [ -n "$lock" ] || continue
        port="$(lock_port "$lock")"
        [ -n "$port" ] || continue
        body="$(http_get "http://127.0.0.1:$port/health" 5)"
        if [ -n "$body" ]; then
            if [ "$(json_scalar "$body" gateway_reachable)" = "true" ]; then
                printf 'ok'
                return 0
            fi
            verdict="cannot-reach-gateway"
        elif [ "$verdict" = "no-lock" ]; then
            verdict="no-answer"
        fi
    done <<EOF
$(variant_instance_locks "$CAIRNLYF_VARIANT")
EOF
    printf '%s' "$verdict"
}

cairnlyf_app_verdict() {
    local log
    log="$(variant_desktop_log "$CAIRNLYF_VARIANT")"
    desktop_session_health "$log"
}

# cairnlyf_launch is a platform hook: macos/platform.sh opens the bundle with open -a,
# linux/platform.sh starts the packaged command name. Best effort everywhere:
# when neither the hook nor anything it tries is found the user is told to start
# it themselves rather than the script silently claiming it relaunched something.
# The default here is the honest refusal, so a folder with no platform hooks
# (the core scripts sent by hand) never pretends to have relaunched.
cairnlyf_launch() {
    printf '  This platform has no launcher hook. Start Cairnly yourself.\n'
    return 1
}

main() {
    cairnly_platform_init
    cairnlyf_parse_args "$@"
    if [ "$CAIRNLYF_STOP_ONLY" = "1" ]; then
        printf '\n  Cairnly stop (%s)\n' "$CAIRNLYF_VARIANT"
    else
        printf '\n  Cairnly restart loop (%s)\n' "$CAIRNLYF_VARIANT"
    fi

    if [ "$(id -u)" = "0" ]; then
        printf '  This shell is root. Stopping everything, but NOT relaunching:\n' >&2
        printf '  an app started as root owns its data directory from then on, and the\n' >&2
        printf '  next normal launch cannot manage it.\n' >&2
        local pid
        for pid in $(cairnlyf_target_pids); do
            kill -TERM "$pid" 2>/dev/null || true
        done
        exit 2
    fi

    local attempt pid refused stopped
    attempt=1
    while [ "$attempt" -le "$CAIRNLYF_ATTEMPTS" ]; do
        printf '\n  attempt %s of %s\n' "$attempt" "$CAIRNLYF_ATTEMPTS"
        stopped=0
        refused=""
        for pid in $(cairnlyf_target_pids); do
            if cairnlyf_stop_pid "$pid"; then
                stopped=$((stopped + 1))
            else
                refused="$refused $pid"
            fi
        done
        printf '  stopped %s process(es)\n' "$stopped"
        if [ -n "$refused" ]; then
            printf '  could not stop:%s\n' "$refused" >&2
            if [ "$CAIRNLYF_STOP_ONLY" = "1" ]; then
                # No launch follows that would reattach to a stubborn daemon, so
                # the lock is left alone: dropping it is what makes the next
                # launch start a fresh runtime, and that decision belongs to
                # whoever runs the restart entry next.
                printf '  Nothing else was changed.\n' >&2
                exit 1
            fi
            # A daemon that refuses to stop keeps its broken egress, and the next
            # launch must not reattach to it: drop the lock instead.
            local lock
            while IFS= read -r lock; do
                [ -n "$lock" ] || continue
                local lock_pid_value
                lock_pid_value="$(lock_pid "$lock")"
                case "$refused" in
                    *" $lock_pid_value"*)
                        rm -f "$lock" 2>/dev/null || true
                        printf '  removed its lock so the new Cairnly starts a fresh runtime\n'
                        ;;
                esac
            done <<EOF
$(variant_instance_locks "$CAIRNLYF_VARIANT")
EOF
        fi

        if [ "$CAIRNLYF_STOP_ONLY" = "1" ]; then
            printf '\n  Cairnly is stopped.\n'
            exit 0
        fi

        sleep 8
        if ! cairnlyf_launch; then
            exit 1
        fi
        printf '  relaunched; waiting up to %ss\n' "$CAIRNLYF_WAIT"

        local waited=0 runtime app
        while [ "$waited" -lt "$CAIRNLYF_WAIT" ]; do
            sleep 5
            waited=$((waited + 5))
            runtime="$(cairnlyf_runtime_verdict)"
            app="$(cairnlyf_app_verdict)"
            if [ "$runtime" = "ok" ] && [ "$app" != "denied" ]; then
                break
            fi
        done
        printf '  runtime: %s   app: %s\n' "$runtime" "$app"

        if [ "$runtime" = "ok" ] && [ "$app" != "denied" ]; then
            printf '\n  Cairnly is working.\n'
            exit 0
        fi
        attempt=$((attempt + 1))
    done

    printf '\n  Gave up after %s launches.\n' "$CAIRNLYF_ATTEMPTS"
    printf '  Each launch is judged independently, so this can happen.\n'
    printf '  Run cairnly-doctor.sh for the diagnosis: the lasting fix is a rule in\n'
    printf '  whatever refuses that process, for the app and the runtime both.\n'
    exit 1
}

# Only run when executed, so a test can source this file and exercise the
# read-only helpers (which processes it would stop, what the daemon and the app
# report) without restarting anything.
if [ "${BASH_SOURCE[0]:-$0}" = "$0" ]; then
    main "$@"
fi
