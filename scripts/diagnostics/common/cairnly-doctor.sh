#!/usr/bin/env bash
#
# cairnly-doctor - offline diagnostics for the Cairnly desktop app and its local runtime.
#
# POSIX port of the Windows cairnly-doctor.ps1. It answers the same question - "why
# is Cairnly not working on this machine?" - using only what macOS and Ubuntu already
# ship. Nothing is downloaded, no package manager runs, and every network call is
# a measurement rather than a dependency.
#
# What is portable, and what is not:
#
#   Ported: environment and variant inventory, network latency to the services
#   Cairnly needs, the ports the runtime actually listens on, the runtime's own
#   /health verdict versus what this script can reach, the Chromium error codes
#   in the desktop log, and who holds the database files.
#
#   Not ported, because Windows has no POSIX equivalent and inventing one would
#   mislead: the Windows Filtering Platform and its dumps, Defender and Attack
#   Surface Reduction, IIS-style URL reservations and portproxy, the Windows
#   Runtime Manager API (lsof replaces it), PE import tables and the VC++
#   redistributable, and the Windows event log.
#
# Portable to macOS stock bash 3.2: no associative arrays, no `mapfile`, no
# `setsid`, and no expansion of possibly-empty arrays without a length check.
# No jq, no python3, no timeout command; perl is used for redaction only, because
# the patterns it replaces are .NET regexes and rewriting them in POSIX ERE
# would trade tested behaviour for unreadable character classes.
#
# Usage: cairnly-doctor.sh [options]
#
#   --variant prod|beta|nightly|dev|all  Which install to inspect. Default all.
#   --fix                        Offer mitigations. Each one still asks.
#   --yes                        Approve every mitigation in advance.
#   --collect-logs               Write the support bundle even when nothing failed.
#   --output-dir DIR             Where the report and bundle go. Default a
#                                timestamped folder under the system temp dir.
#   --ping-count N               Echo requests per target. Default 10.
#   --skip-network               Local checks only.
#   --json                       Also write report.json.
#   --self-test                  Run the built-in assertions and exit.
#   --verbose                    Show the probes that succeeded quietly.
#
set -euo pipefail

# ═══════════════════════════════════════════════════════════════════════════
#  Constants - what Cairnly is
# ═══════════════════════════════════════════════════════════════════════════

# Mirrors apps/runtime/local_runtime/settings.py (_BUILTIN_VARIANTS)
# and packages/runtime-bindings/src/node-runtime/variant.ts.
CAIRNLY_VARIANTS="prod beta nightly dev"

# From infra-urls.cjs and runtime/local_runtime/network/connectivity.py.
# Each host and port can be overridden for a self-hosted deployment.
# name|host|port|why
CAIRNLY_SERVICE_TARGETS="
gateway|${CAIRNLY_DOCTOR_GATEWAY_HOST:-localhost}|${CAIRNLY_DOCTOR_GATEWAY_PORT:-8000}|Model execution. Chat cannot run without it.
registry|${CAIRNLY_DOCTOR_REGISTRY_HOST:-localhost}|${CAIRNLY_DOCTOR_REGISTRY_PORT:-8001}|Service discovery.
web|${CAIRNLY_DOCTOR_WEB_HOST:-localhost}|${CAIRNLY_DOCTOR_WEB_PORT:-3000}|Web client and marketplace assets.
internet|${CAIRNLY_DOCTOR_INTERNET_HOST:-pypi.org}|443|Public-internet probe and the package index for optional features.
gitlab|${CAIRNLY_DOCTOR_GITLAB_HOST:-gitlab.com}|443|MR Hub and skill installs.
"

# Mirrors runtime/local_runtime/network/egress.py (PER_PROCESS_EGRESS_REASONS).
# A refusal and a blocked socket are deliberately absent: something answered, so
# the flow is not black-holed and the remedy is different.
CAIRNLY_PER_PROCESS_EGRESS_REASONS=" timeout connection_failed network_unreachable host_unreachable "

CAIRNLY_SERVICE_PORTS="443"

# ═══════════════════════════════════════════════════════════════════════════
#  Output, findings, and the run's own state
# ═══════════════════════════════════════════════════════════════════════════

CAIRNLY_F_IDS=()
CAIRNLY_F_SEVS=()
CAIRNLY_F_TITLES=()
CAIRNLY_F_DETAILS=()
CAIRNLY_F_CAUSES=()
CAIRNLY_F_REMEDIES=()

CAIRNLY_OPT_VARIANT="all"
CAIRNLY_OPT_FIX=0
CAIRNLY_OPT_YES=0
CAIRNLY_OPT_COLLECT=0
CAIRNLY_OPT_OUTPUT_DIR=""
CAIRNLY_OPT_PING_COUNT=10
CAIRNLY_OPT_SKIP_NETWORK=0
CAIRNLY_OPT_JSON=0
CAIRNLY_OPT_SELF_TEST=0
CAIRNLY_OPT_VERBOSE=0

cairnly_use_colour() {
    [ -t 1 ] && [ "${CAIRNLY_NO_COLOUR:-0}" != "1" ]
}

cairnly_c() {
    # cairnly_c <colour> <text> - colour only when stdout is a terminal, so a
    # redirected session.log stays plain and readable.
    if cairnly_use_colour; then
        printf '\033[%sm%s\033[0m' "$1" "$2"
    else
        printf '%s' "$2"
    fi
}

cairnly_say() { printf '%s\n' "$*"; }
cairnly_detail() { printf '  %s\n' "$*"; }
cairnly_section() {
    cairnly_say ""
    cairnly_say "$(cairnly_c 1 "  $1")"
}
cairnly_ok() { printf '  %s %s\n' "$(cairnly_c 32 '[+]')" "$*"; }
cairnly_info() { printf '  %s %s\n' "$(cairnly_c 36 '[i]')" "$*"; }
cairnly_warn() { printf '  %s %s\n' "$(cairnly_c 33 '[!]')" "$*"; }
cairnly_failure() { printf '  %s %s\n' "$(cairnly_c 31 '[X]')" "$*"; }
cairnly_verbose() { if [ "$CAIRNLY_OPT_VERBOSE" = "1" ]; then printf '      %s\n' "$*"; fi; }

# add_finding <id> <severity> <title> [detail] [root-cause] [remedy]
add_finding() {
    local id="$1" severity="$2" title="$3" detail="${4:-}" cause="${5:-}" remedy="${6:-}"
    CAIRNLY_F_IDS[${#CAIRNLY_F_IDS[@]}]="$id"
    CAIRNLY_F_SEVS[${#CAIRNLY_F_SEVS[@]}]="$severity"
    CAIRNLY_F_TITLES[${#CAIRNLY_F_TITLES[@]}]="$title"
    CAIRNLY_F_DETAILS[${#CAIRNLY_F_DETAILS[@]}]="$detail"
    CAIRNLY_F_CAUSES[${#CAIRNLY_F_CAUSES[@]}]="$cause"
    CAIRNLY_F_REMEDIES[${#CAIRNLY_F_REMEDIES[@]}]="$remedy"
    case "$severity" in
        ok) cairnly_ok "$title" ;;
        info) cairnly_info "$title" ;;
        warn) cairnly_warn "$title" ;;
        fail) cairnly_failure "$title" ;;
        *) cairnly_info "$title" ;;
    esac
    if [ -n "$detail" ]; then
        printf '%s\n' "$detail" | while IFS= read -r line; do cairnly_detail "$line"; done
    fi
}

finding_count() { printf '%s' "${#CAIRNLY_F_IDS[@]}"; }

count_severity() {
    local wanted="$1" total=0 i=0
    while [ "$i" -lt "${#CAIRNLY_F_SEVS[@]}" ]; do
        if [ "${CAIRNLY_F_SEVS[$i]}" = "$wanted" ]; then total=$((total + 1)); fi
        i=$((i + 1))
    done
    printf '%s' "$total"
}

# ═══════════════════════════════════════════════════════════════════════════
#  Pure helpers - no system access, all covered by --self-test
# ═══════════════════════════════════════════════════════════════════════════

# severity_rank <severity> -> 0 fail, 1 warn, 2 info, 3 ok, 4 anything else.
# Lower sorts first. Case-insensitive, like the PowerShell switch it mirrors.
severity_rank() {
    case "$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')" in
        fail) printf '0' ;;
        warn) printf '1' ;;
        info) printf '2' ;;
        ok) printf '3' ;;
        *) printf '4' ;;
    esac
}

# variant_is_valid <variant> - the values cairnly-doctor accepts via --variant.
variant_is_valid() {
    case "${1:-}" in
        prod|beta|nightly|dev|all) return 0 ;;
        *) return 1 ;;
    esac
}

# launch_variant_is_valid <variant> - what a launcher may pin. `all` is valid for
# a manual run but never for a packaged entry point: a launcher speaks for the
# install it came from.
launch_variant_is_valid() {
    case "${1:-}" in
        prod|beta|nightly|dev) return 0 ;;
        *) return 1 ;;
    esac
}

# session_name_matches <name> - the strict stem shared by a session folder and the
# bundle written beside it. Only these two shapes are ever cleaned up.
session_name_matches() {
    case "${1:-}" in
        cairnly-doctor-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]) return 0 ;;
        *) return 1 ;;
    esac
}

# cairnly_temp_root [candidate] - the directory sessions are created under, with no
# trailing slash.
#
# macOS sets TMPDIR to a path that already ends in one, which printed every path
# as ".../T//cairnly-doctor-..." in messages a user is meant to copy. A candidate that
# trims down to nothing is the filesystem root, and returning it empty is what the
# callers want: "${root}/cairnly-doctor-..." is still absolute.
cairnly_temp_root() {
    local dir="${1:-${TMPDIR:-/tmp}}"
    while [ -n "${dir%/}" ] && [ "${dir%/}" != "$dir" ]; do
        dir="${dir%/}"
    done
    printf '%s' "${dir%/}"
}

# hold_window_open - whether the terminal window should be kept open after the
# run; the default is a no-op and the Linux platform overrides it.
#
# Platform hooks, overridden per platform. The packaged layout is flat - the
# platform's platform.sh lands beside these scripts - and a repository checkout
# keeps them one directory up (../macos, ../linux), so both are probed. When
# neither is found the defaults below stay in force, which keeps a hand-sent
# folder of only the core scripts working: every hook's default is the safe
# no-op.
cairnly_platform_init() {
    local candidate
    for candidate in \
        "$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)/platform.sh" \
        "$(cd "$(dirname "${BASH_SOURCE[0]}")/../$(uname -s 2>/dev/null | tr '[:upper:]' '[:lower:]' | sed -e 's/^darwin$/macos/')" 2>/dev/null && pwd)/platform.sh"
    do
        if [ -f "$candidate" ]; then
            # shellcheck source=/dev/null
            . "$candidate"
            return 0
        fi
    done
    return 0
}

# hold_window_open - whether the terminal window should be kept open after the
# report. The Linux terminal emulators close their window the moment the script
# exits, which is the whole reason a run appears to "flash and vanish".
# Windows' .cmd has an explicit pause for this. macOS is deliberately excluded:
# Terminal itself keeps the window of a .command open, so a prompt there would
# be an extra keypress for nothing.
#
# The default is the no-op: a platform that needs the prompt overrides it in
# its platform.sh. The override gates on stdin being a terminal, which is also
# what makes it safe everywhere else: a pipeline, a CI job or the test suite
# has no terminal, so this prints nothing and returns immediately rather than
# blocking on a prompt nobody can answer. Reads from /dev/tty for the same
# reason the other prompts do - the launcher is writing its transcript through
# a pipe by then.
hold_window_open() {
    return 0
}

# cairnly_platform_os - "macos" or "linux", asked of the running system. Used by
# the checks that report platform-specific state; a platform that cannot be
# identified reports nothing rather than guessing.
cairnly_platform_os() {
    case "$(uname -s 2>/dev/null)" in
        Darwin) printf 'macos' ;;
        Linux) printf 'linux' ;;
    esac
    return 0
}

# ping_statistic <attempts> [response-times...] -> "replies loss min avg max jitter"
#
# Loss is measured against attempts, not replies: a target that answered three of
# ten echoes has lost 70%. Jitter is the mean absolute difference between
# consecutive replies, so it depends on the order they arrived in. Fields with no
# value print as "-", and a single reply has no jitter to measure, so it is 0.
ping_statistic() {
    local attempts="$1"
    shift || true
    local times=""
    if [ "$#" -gt 0 ]; then
        times="$(printf '%s\n' "$@")"
    fi
    printf '%s' "$times" | awk -v attempts="$attempts" '
        # .NET Math.Round(x, 1) rounds half to even; printf "%.1f" would round
        # half away from zero and disagree in the last decimal.
        function round1(x,   s, i, f) {
            s = x * 10
            i = int(s)
            f = s - i
            if (f > 0.5) i++
            else if (f == 0.5 && i % 2 != 0) i++
            return i / 10
        }
        { n++; v[n] = $1 + 0 }
        END {
            replies = n
            denom = attempts + 0
            if (denom <= 0) denom = replies
            loss = (denom > 0) ? round1(((denom - replies) / denom) * 100) : 0
            if (replies == 0) { printf "0 %.1f - - - -\n", loss; exit }
            min = v[1]; max = v[1]; sum = 0
            for (i = 1; i <= n; i++) {
                if (v[i] < min) min = v[i]
                if (v[i] > max) max = v[i]
                sum += v[i]
            }
            jitter = 0
            if (n > 1) {
                dsum = 0
                for (i = 2; i <= n; i++) { d = v[i] - v[i-1]; if (d < 0) d = -d; dsum += d }
                jitter = round1(dsum / (n - 1))
            }
            printf "%d %.1f %d %.1f %d %.1f\n", replies, loss, int(min), round1(sum / n), int(max), jitter
        }
    '
}

# parse_ping_output <file> <attempts> -> one response time per line (no replies
# produces nothing). BSD and GNU ping word their summaries differently and neither
# is guaranteed to be a specific dialect here, so only the per-reply "<n> ms" /
# "time=<n>" shapes are read, and the summary lines, which contain no such match,
# are ignored on both.
parse_ping_output() {
    local file="$1"
    awk '
        {
            line = $0
            if (match(line, /time[=<][ ]*[0-9]+(\.[0-9]+)?/)) {
                s = substr(line, RSTART, RLENGTH)
                sub(/^[^0-9]*/, "", s)
                sub(/[^0-9.].*$/, "", s)
                if (s != "") printf "%d\n", s + 0
            }
        }
    ' "$file"
}

# redact [text] -> the text with credentials replaced. With no argument it reads
# stdin, which is how the report, the log tails and the bundle contents are
# cleaned. An argument-less call must still consume stdin: returning early left
# the writing side of the pipe with a SIGPIPE and killed the run.
#
# Patterns are ported verbatim from the PowerShell ConvertTo-RedactedText so the
# two platforms redact identically; perl is used because they are .NET regexes.
# The URL rule deliberately keeps the user name and drops only the password.
redact() {
    if [ "$#" -gt 0 ]; then
        printf '%s' "$1"
    else
        cat
    fi | perl -pe '
        s/(?i)("?(?:token|access_token|refresh_token|id_token|session_token|api[_-]?key|secret|password|passphrase)"?\s*[:=]\s*"?)([^"\s,;}]+)/$1<redacted>/g;
        s/(?i)(authorization\s*:\s*bearer\s+)(\S+)/$1<redacted>/g;
        s/(?i)\bglpat-[A-Za-z0-9_\-]{8,}/<redacted-gitlab-pat>/g;
        s/\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]+/<redacted-jwt>/g;
        s/(?i)\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/<redacted-email>/g;
        s/(?i)(:\/\/[^\/\s:@]+):([^\/\s@]+)@/$1:<redacted>@/g;
    '
}

redact_available() {
    command -v perl >/dev/null 2>&1
}

# json_scalar <json-text> <key> -> the first scalar value for that key, or "".
#
# Deliberately a targeted scan rather than a parser: the lock file is flat and
# /health only needs top-level scalars, so key, colon and value sit on one line in
# both compact and pretty-printed output. A key name occurring inside a string
# value could produce a wrong match; the inputs here are machine-written JSON.
json_scalar() {
    local json="${1:-}" key="$2"
    printf '%s' "$json" | awk -v key="$key" '
        function scan(line,   pat, rest) {
            pat = "\"" key "\"[ \t]*:[ \t]*"
            if (!match(line, pat)) return ""
            rest = substr(line, RSTART + RLENGTH)
            if (match(rest, /^"[^"]*"/)) return substr(rest, 2, RLENGTH - 2)
            if (match(rest, /^-?[0-9]+(\.[0-9]+)?/)) return substr(rest, 1, RLENGTH)
            if (match(rest, /^(true|false|null)/)) return substr(rest, 1, RLENGTH)
            return ""
        }
        {
            if (found) next
            value = scan($0)
            if (value != "") { print value; found = 1 }
        }
    '
}

# json_str_object <json-text> <key> -> "member=value" lines for a flat object of
# strings, in document order. Used for connectivity.observed.reasons, which maps a
# fact name to the reason its probe gave.
json_str_object() {
    local json="${1:-}" key="$2"
    printf '%s' "$json" | tr -d '\n' | awk -v key="$key" '
        {
            doc = $0
            pat = "\"" key "\"[ \t]*:[ \t]*\\{"
            if (!match(doc, pat)) exit
            rest = substr(doc, RSTART + RLENGTH)
            depth = 1
            body = ""
            i = 1
            while (i <= length(rest)) {
                ch = substr(rest, i, 1)
                if (ch == "\"") {
                    # Copy the whole string, escapes included.
                    str = "\""
                    i++
                    while (i <= length(rest)) {
                        c = substr(rest, i, 1)
                        if (c == "\\") { str = str substr(rest, i, 2); i += 2; continue }
                        str = str c
                        i++
                        if (c == "\"") break
                    }
                    body = body str
                    continue
                }
                if (ch == "{") depth++
                if (ch == "}") {
                    depth--
                    if (depth == 0) break
                }
                body = body ch
                i++
            }
            n = split(body, members, ",")
            for (m = 1; m <= n; m++) {
                item = members[m]
                if (!match(item, /"[^"]*"[ \t]*:[ \t]*"/)) continue
                mk = substr(item, RSTART, RLENGTH)
                name = mk
                sub(/^"/, "", name); sub(/"[ \t]*:.*$/, "", name)
                rest2 = substr(item, RSTART + RLENGTH)
                if (!match(rest2, /^[^"]*/)) continue
                value = substr(rest2, 1, RLENGTH)
                printf "%s=%s\n", name, value
            }
        }
    '
}

# json_escape <text> -> the text as a JSON string body, without the quotes.
json_escape() {
    printf '%s' "${1:-}" | awk '
        BEGIN {
            # awk has no ord(), so the remaining control characters get a table.
            for (i = 1; i < 32; i++) ctrl[sprintf("%c", i)] = sprintf("\\u%04x", i)
        }
        {
            if (NR > 1) printf "\\n"
            line = $0
            out = ""
            for (i = 1; i <= length(line); i++) {
                c = substr(line, i, 1)
                if (c == "\\") out = out "\\\\"
                else if (c == "\"") out = out "\\\""
                else if (c == "\t") out = out "\\t"
                else if (c == "\r") out = out "\\r"
                else if (c in ctrl) out = out ctrl[c]
                else out = out c
            }
            printf "%s", out
        }
    '
}

# desktop_network_error <log-file> -> "code count" lines for the Chromium error
# codes logged since the app's current launch, most frequent first is not assumed:
# document order is kept and the caller sums. Also prints "last=<timestamp>" when a
# timestamped error line was seen.
#
# The launch boundary is the last "configured app identity" line, the first thing
# the desktop main process writes, so a refusal recorded by an earlier launch is
# not held against this one.
desktop_network_error() {
    local file="${1:-}"
    if [ ! -f "$file" ]; then
        return 0
    fi
    awk '
        { lines[NR] = $0 }
        END {
            start = 0
            for (i = 1; i <= NR; i++) {
                if (tolower(lines[i]) ~ /configured app identity/) start = i
            }
            for (i = start + 1; i <= NR; i++) {
                line = lines[i]
                if (match(line, /net::ERR_[A-Za-z0-9_]+/)) {
                    code = substr(line, RSTART + 5, RLENGTH - 5)
                    counts[code]++
                    order[++seen] = code
                    # No {n} intervals: mawk, the default awk on Debian and
                    # Ubuntu, reads them as literal braces before 20200717.
                    if (match(line, /^\[[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9:.]+/)) {
                        stamp = substr(line, RSTART + 1, RLENGTH - 1)
                    }
                }
            }
            if (seen == 0) exit
            emitted = ""
            for (i = 1; i <= seen; i++) {
                code = order[i]
                if (index(" " emitted " ", " " code " ") > 0) continue
                emitted = emitted " " code
                printf "%s %d\n", code, counts[code]
            }
            if (stamp != "") printf "last=%s\n", stamp
        }
    ' "$file"
}

# desktop_session_health <log-file> -> healthy | denied | unknown
#
# Scoped to the current launch for the same reason as desktop_network_error, and
# the last matching line wins: a launch that got refused and then recovered is
# healthy, and one that recovered and then died is not.
desktop_session_health() {
    local file="${1:-}"
    if [ ! -f "$file" ]; then
        printf 'unknown'
        return 0
    fi
    awk '
        { lines[NR] = $0 }
        END {
            start = 0
            for (i = 1; i <= NR; i++) {
                if (tolower(lines[i]) ~ /configured app identity/) start = i
            }
            verdict = "unknown"
            for (i = start + 1; i <= NR; i++) {
                line = lines[i]
                if (index(line, "ERR_NETWORK_ACCESS_DENIED") > 0) { verdict = "denied"; continue }
                if (index(line, "LLM registry still empty") > 0) { verdict = "denied"; continue }
                if (line ~ /Gateway reachability changed:[ \t]*true[ \t]*.{1,3}[ \t]*false/) { verdict = "denied"; continue }
                if (line ~ /Gateway connectivity diagnosis changed:.*reachable/) { verdict = "healthy"; continue }
                if (line ~ /Gateway reachability changed:[ \t]*false[ \t]*.{1,3}[ \t]*true/) { verdict = "healthy"; continue }
            }
            print verdict
        }
    ' "$file"
}

# select_orphans <live-pids-csv> <serving-pids-csv> < "<pid> <ppid>" lines ->
# "pid ppid" lines that are orphans.
#
# The parent of a detached runtime has always exited, so a dead parent alone means
# nothing: a runtime is only an orphan when its parent is gone AND it is not
# serving a client. Reporting a serving daemon as an orphan sent the Windows fix
# list after a healthy process.
select_orphans() {
    local live="$1" serving="$2"
    awk -v live="$live" -v serving="$serving" '
        BEGIN {
            n = split(live, a, /[ ,]+/)
            for (i = 1; i <= n; i++) if (a[i] != "") is_live[a[i]] = 1
            m = split(serving, b, /[ ,]+/)
            for (i = 1; i <= m; i++) if (b[i] != "") is_serving[b[i]] = 1
        }
        NF >= 2 {
            # Parent gone (never a live pid, so a parent of 0 lands here too) and
            # not serving anyone: only then is it an orphan.
            if (is_live[$2] == "" && is_serving[$1] == "") print $1, $2
        }
    '
}

# holder_is_serving_daemon <holder-pids-csv> <serving-pids-csv> -> true|false
#
# A running runtime holds cairnly.db and its -wal and -shm sidecars open for its whole
# life, and that only blocks a migration when the holder is some other process. An
# empty holder list is not "a serving daemon" either.
holder_is_serving_daemon() {
    local holders="$1" serving="$2"
    if [ -z "$holders" ]; then
        printf 'false'
        return 0
    fi
    awk -v holders="$holders" -v serving="$serving" '
        BEGIN {
            m = split(serving, b, /[ ,]+/)
            for (i = 1; i <= m; i++) if (b[i] != "") is_serving[b[i]] = 1
            n = split(holders, a, /[ ,]+/)
            result = "true"
            for (i = 1; i <= n; i++) {
                if (a[i] == "") continue
                if (is_serving[a[i]] == "") { result = "false"; break }
            }
            print result
        }
    '
}

# per_process_egress_signature <link-up true|false> <fresh-targets-reached> <reason...>
# -> true|false
#
# True only when the link is up, this script reached at least one service host
# moments ago, and the daemon failed at least two probes without any of them
# answering. A refusal means something replied, so the flow is not black-holed;
# a blocked socket is the firewall defect and has its own remedy.
per_process_egress_signature() {
    local link_up="$1" reached="$2"
    shift 2 || true
    if [ "$link_up" != "true" ]; then
        printf 'false'
        return 0
    fi
    case "$reached" in
        ''|*[!0-9]*) printf 'false'; return 0 ;;
    esac
    if [ "$reached" -lt 1 ]; then
        printf 'false'
        return 0
    fi
    if [ "$#" -lt 2 ]; then
        printf 'false'
        return 0
    fi
    local reason
    for reason in "$@"; do
        case "$CAIRNLY_PER_PROCESS_EGRESS_REASONS" in
            *" $reason "*) ;;
            *) printf 'false'; return 0 ;;
        esac
    done
    printf 'true'
}

# select_fresh_probe_result <file> -> "target connected ms" lines.
#
# The probe prints TAB-separated "PROBE <host> ok|fail <ms>" lines; anything else
# on stdout (a traceback, a warning) is dropped.
select_fresh_probe_result() {
    local file="${1:-}"
    if [ ! -f "$file" ]; then
        return 0
    fi
    awk -F'\t' '
        $1 ~ /^[Pp][Rr][Oo][Bb][Ee]$/ && NF >= 4 {
            connected = (tolower($3) == "ok") ? "true" : "false"
            ms = $4 + 0
            printf "%s %s %d\n", $2, connected, ms
        }
    ' "$file"
}

# deny_window_open <probe-file> -> true|false
#
# Every target refused for a brand new process is the deny window: the verdict is
# applied per process at creation, so for that instant nothing gets out. A single
# success means a new process can still get out and the window is not the story.
deny_window_open() {
    local file="${1:-}"
    local rows
    rows="$(select_fresh_probe_result "$file")"
    if [ -z "$rows" ]; then
        printf 'false'
        return 0
    fi
    local any_connected
    any_connected="$(printf '%s\n' "$rows" | awk '$2 == "true" { print "yes"; exit }')"
    if [ -n "$any_connected" ]; then
        printf 'false'
    else
        printf 'true'
    fi
}

# select_inherited_network_variable < "name=value" lines -> "name=value" lines,
# sorted by name. Only the variables a client library acts on: a proxy without a
# loopback bypass breaks the runtime while a raw TCP test looks perfect, and none
# of these are visible in any settings UI.
select_inherited_network_variable() {
    awk '
        # The PowerShell original matched with (?i), so the names are folded first.
        function wanted(name,   upper) {
            upper = toupper(name)
            if (upper == "HTTP_PROXY" || upper == "HTTPS_PROXY" || upper == "ALL_PROXY" || upper == "NO_PROXY") return 1
            if (upper ~ /^CAIRNLY_[A-Z0-9_]*$/) return 1
            if (upper == "NODE_OPTIONS" || upper == "NODE_EXTRA_CA_CERTS" || upper == "NODE_TLS_REJECT_UNAUTHORIZED") return 1
            if (upper == "SSL_CERT_FILE" || upper == "SSL_CERT_DIR") return 1
            if (upper == "REQUESTS_CA_BUNDLE" || upper == "CURL_CA_BUNDLE") return 1
            if (upper ~ /^ELECTRON_[A-Z0-9_]*$/) return 1
            return 0
        }
        {
            eq = index($0, "=")
            if (eq < 2) next
            name = substr($0, 1, eq - 1)
            if (!wanted(name)) next
            print name "=" substr($0, eq + 1)
        }
    ' | LC_ALL=C sort
}

# proxy_bypasses_loopback <no-proxy-value> -> true|false
#
# A proxy that does not spare the loopback sends the client's local-runtime
# requests to the corporate proxy, and a healthy runtime is then reported as
# unreachable. Only an exact loopback entry counts.
proxy_bypasses_loopback() {
    local value="${1:-}" entries entry trimmed
    if [ -z "$(printf '%s' "$value" | tr -d '[:space:]')" ]; then
        printf 'false'
        return 0
    fi
    # Commas and semicolons both separate entries. The list is fed through a
    # here-document rather than a pipe so the loop can return at the first match:
    # a pipeline would run it in a subshell and a single-entry value has no
    # trailing newline, which makes `read` fail and the body never run at all.
    entries="$(printf '%s' "$value" | tr ',;' '\n\n')"
    while IFS= read -r entry; do
        trimmed="$(printf '%s' "$entry" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' | tr '[:upper:]' '[:lower:]')"
        case "$trimmed" in
            127.0.0.1|localhost|::1) printf 'true'; return 0 ;;
        esac
    done <<EOF
$entries
EOF
    printf 'false'
}

# parse_excluded_port_range <file> -> "start end administered" lines.
# parse_dynamic_port_range <file> -> "start number end"
# port_in_range <port> <start> <end> -> true|false
parse_excluded_port_range() {
    local file="${1:-}"
    if [ ! -f "$file" ]; then
        return 0
    fi
    awk '
        {
            line = $0
            gsub(/^[ \t]+/, "", line)
            gsub(/[ \t]+$/, "", line)
            administered = "false"
            if (line ~ /\*$/) { administered = "true"; sub(/[ \t]*\*$/, "", line); gsub(/[ \t]+$/, "", line) }
            n = split(line, f, /[ \t]+/)
            if (n != 2) next
            # Lengths checked apart from the pattern, which avoids {n,m}
            # intervals that older mawk does not support.
            if (f[1] !~ /^[0-9]+$/ || f[2] !~ /^[0-9]+$/ || length(f[1]) > 5 || length(f[2]) > 5) next
            start = f[1] + 0; end = f[2] + 0
            if (start < 1 || end < start || end > 65535) next
            printf "%d %d %s\n", start, end, administered
        }
    ' "$file"
}

parse_dynamic_port_range() {
    local file="${1:-}"
    if [ ! -f "$file" ]; then
        return 0
    fi
    awk '
        {
            line = $0
            if (match(line, /[Ss]tart[ \t]*[Pp]ort[ \t]*:[ \t]*[0-9]+/)) {
                s = substr(line, RSTART, RLENGTH); sub(/^[^0-9]*/, "", s); start = s + 0
            }
            if (match(line, /[Nn]umber[ \t]*of[ \t]*[Pp]orts[ \t]*:[ \t]*[0-9]+/)) {
                s = substr(line, RSTART, RLENGTH); sub(/^[^0-9]*/, "", s); number = s + 0
            }
        }
        END {
            if (start == "" || number == "") exit
            printf "%d %d %d\n", start, number, start + number - 1
        }
    ' "$file"
}

port_in_range() {
    local port="$1" start="$2" end="$3"
    if [ "$port" -ge "$start" ] && [ "$port" -le "$end" ]; then
        printf 'true'
    else
        printf 'false'
    fi
}

# ═══════════════════════════════════════════════════════════════════════════
#  Self-test - the pure helpers, plus a couple of files they read. No user data
#  is touched; the fixtures live in a temporary directory that is removed again.
# ═══════════════════════════════════════════════════════════════════════════

CAIRNLY_TEST_TOTAL=0
CAIRNLY_TEST_FAILED=0

assert_eq() {
    local expected="$1" actual="$2" name="$3"
    CAIRNLY_TEST_TOTAL=$((CAIRNLY_TEST_TOTAL + 1))
    if [ "$expected" = "$actual" ]; then
        printf '  %s %s\n' "$(cairnly_c 32 '[+]')" "$name"
    else
        printf '  %s %s: expected "%s", got "%s"\n' "$(cairnly_c 31 '[X]')" "$name" "$expected" "$actual"
        CAIRNLY_TEST_FAILED=$((CAIRNLY_TEST_FAILED + 1))
    fi
}

run_self_test() {
    local dir
    dir="$(mktemp -d "$(cairnly_temp_root)/cairnly-doctor-selftest.XXXXXX")"
    # shellcheck disable=SC2064
    trap "rm -rf '$dir'" EXIT

    cairnly_section "Self-test"

    # ping statistics
    local stats
    stats="$(ping_statistic 4 10 20 30)"
    assert_eq "3 25.0 10 20.0 30 10.0" "$stats" 'ping statistics count replies and measure loss against attempts'
    stats="$(ping_statistic 5)"
    assert_eq "0 100.0 - - - -" "$stats" 'a target that never answers is 100 percent loss with no average'
    stats="$(ping_statistic 1 42)"
    assert_eq "1 0.0 42 42.0 42 0.0" "$stats" 'a single reply has no jitter to measure'
    stats="$(ping_statistic 0)"
    assert_eq "0 0.0 - - - -" "$stats" 'no attempts and no replies is zero loss, not a division by zero'

    # BSD and GNU ping wording
    printf '%s\n' \
        'PING gateway.example.com (1.2.3.4): 56 data bytes' \
        '64 bytes from 1.2.3.4: icmp_seq=0 ttl=54 time=12.345 ms' \
        '64 bytes from 1.2.3.4: icmp_seq=1 ttl=54 time=11.005 ms' \
        '' \
        '--- gateway.example.com ping statistics ---' \
        '2 packets transmitted, 2 packets received, 0.0% packet loss' \
        'round-trip min/avg/max/stddev = 11.005/11.675/12.345/0.670 ms' >"$dir/ping-bsd.txt"
    printf '%s\n' \
        'PING gateway.example.com (1.2.3.4) 56(84) bytes of data.' \
        '64 bytes from 1.2.3.4: icmp_seq=1 ttl=54 time=12.3 ms' \
        '' \
        '--- gateway.example.com ping statistics ---' \
        '2 packets transmitted, 2 received, 0% packet loss, time 1001ms' \
        'rtt min/avg/max/mdev = 11.005/11.675/12.345/0.670 ms' >"$dir/ping-gnu.txt"
    assert_eq "12
11" "$(parse_ping_output "$dir/ping-bsd.txt")" 'BSD ping replies parse to integers'
    assert_eq "12" "$(parse_ping_output "$dir/ping-gnu.txt")" 'GNU ping replies parse to integers'
    local gnu_times
    gnu_times="$(parse_ping_output "$dir/ping-gnu.txt" | tr '\n' ' ' | sed -e 's/[[:space:]]*$//')"
    # shellcheck disable=SC2086
    assert_eq "1 50.0 12 12.0 12 0.0" "$(ping_statistic 2 $gnu_times)" 'parsed replies feed the statistics, and the summary line is not a reply'

    # redaction
    assert_eq 'true' "$(redact '{"pid": 42, "token": "abc123secret", "port": 54321}' | grep -q 'abc123secret' && printf 'false' || printf 'true')" 'lock file tokens are redacted'
    assert_eq 'true' "$(redact '{"pid": 42, "token": "abc123secret", "port": 54321}' | grep -q '54321' && printf 'true' || printf 'false')" 'non-secret fields survive redaction'
    assert_eq 'true' "$(redact 'Authorization: Bearer eyJhbGciOi.payloadpayload.signature' | grep -q 'payloadpayload' && printf 'false' || printf 'true')" 'bearer headers are redacted'
    assert_eq "<redacted-gitlab-pat>" "$(redact 'using glpat-ABCDEFGHIJKLMNOP now' | awk '{ print $2 }')" 'GitLab PATs are redacted'
    assert_eq 'ok' "$(redact 'ok')" 'ordinary text is untouched'
    assert_eq 'true' "$(redact 'https://alice:hunter2@example.test/x' | grep -q 'hunter2' && printf 'false' || printf 'true')" 'a password inside a URL is redacted'
    assert_eq 'true' "$(redact 'https://alice:hunter2@example.test/x' | grep -q 'alice' && printf 'true' || printf 'false')" 'the user name in that URL survives'
    # The no-argument form is what the report and the log tails use, and it has to
    # consume stdin: bailing out early used to SIGPIPE the writer and end the run.
    assert_eq 'true' "$(printf '{"token":"abc123secret"}' | redact | grep -q 'abc123secret' && printf 'false' || printf 'true')" 'redaction reads stdin when given no argument'
    assert_eq 'kept' "$(printf 'kept' | redact)" 'the stdin form passes text through unchanged'

    # severity ordering
    assert_eq '0' "$(severity_rank fail)" 'failures sort first'
    assert_eq '1' "$(severity_rank warn)" 'warnings come next'
    assert_eq '2' "$(severity_rank info)" 'info comes after warnings'
    assert_eq '3' "$(severity_rank ok)" 'successes sort last'
    assert_eq '4' "$(severity_rank bogus)" 'an unknown severity sorts last'
    assert_eq '0' "$(severity_rank FAIL)" 'severity matching is case-insensitive'

    # variant and session-name rules
    assert_eq 'true' "$(variant_is_valid beta && printf 'true' || printf 'false')" 'a manual run accepts a single variant'
    assert_eq 'true' "$(variant_is_valid all && printf 'true' || printf 'false')" 'a manual run accepts all'
    assert_eq 'false' "$(variant_is_valid '' && printf 'true' || printf 'false')" 'an empty variant is rejected'
    assert_eq 'false' "$(launch_variant_is_valid all && printf 'true' || printf 'false')" 'a launcher may never pin all'
    # The Linux package names. cairnlyf_launch relaunches the app by command name on
    # Linux, and the packaged executable is the electron-builder package name
    # (cairnly-desktop-client[-beta|-dev]), not a mechanical munging of the display
    # name. Guessing "cairnlybeta" used to fail with "Cannot find a cairnlybeta
    # launcher" on every real Linux install.
    assert_eq 'cairnly-desktop-client' "$(variant_command_name prod)" 'the prod Linux package command name'
    assert_eq 'cairnly-desktop-client-beta' "$(variant_command_name beta)" 'the beta Linux package command name'
    assert_eq 'cairnly-desktop-client-dev' "$(variant_command_name dev)" 'the dev Linux package command name'
    # The temp root: macOS hands out a path with a trailing slash, and every path
    # this script prints to the user is built from it.
    assert_eq '/tmp' "$(cairnly_temp_root /tmp/)" 'a trailing slash is trimmed from the temp root'
    assert_eq '/tmp' "$(cairnly_temp_root /tmp)" 'a clean temp root is left alone'
    assert_eq '/tmp/a/b' "$(cairnly_temp_root /tmp/a/b//)" 'every trailing slash is trimmed'
    assert_eq '' "$(cairnly_temp_root /)" 'slashes alone become empty, so joining keeps the path absolute'
    assert_eq "$(cairnly_temp_root)" "$(cairnly_temp_root '')" 'an empty candidate falls back to the environment'
    # The window hold is a platform hook with a no-op default, so with no platform
    # file loaded it prints nothing and returns success - a test, a CI job or any
    # pipeline is never left blocking on a prompt nobody can answer. The Linux
    # override is what prompts, and it must stay equally silent without a terminal.
    assert_eq '' "$(hold_window_open 2>&1)" 'the window hold default prints nothing'
    assert_eq 'true' "$(hold_window_open >/dev/null 2>&1 && printf 'true' || printf 'false')" 'the window hold default returns success'
    # cairnly_platform_os identifies the running system, or prints nothing when it
    # cannot. The uname probe is inside the hook, so a host with no uname at all
    # reads as unidentified rather than failing.
    case "$(cairnly_platform_os)" in
        macos|linux|'') ;;
        *) assert_eq 'macos|linux|empty' "$(cairnly_platform_os)" 'the platform report is macos, linux or nothing' ;;
    esac
    # file_mtime has to print one number and no surroundings. It tries BSD stat
    # then GNU stat, and on GNU `stat -f` does not fail - it reads the format
    # string as a filename and prints the whole filesystem block - so the BSD
    # attempt succeeds with a multi-line blob. The launcher does arithmetic on
    # that, so the first sweep of an existing session folder used to abort the run
    # under `set -u` before a single check had run.
    # The leading ( on each pattern keeps bash 3.2 from ending $( ) at the pattern's ).
    assert_eq 'true' "$(case "$(file_mtime "$dir")" in (''|*[!0-9]*) printf 'false' ;; (*) printf 'true' ;; esac)" 'file_mtime prints a numeric epoch and nothing else'
    assert_eq '0' "$(file_mtime "$dir/does-not-exist")" 'a file that is gone reads as epoch zero, not an error'
    assert_eq 'true' "$(session_name_matches 'cairnly-doctor-20260920-101530' && printf 'true' || printf 'false')" 'a session folder name matches'
    assert_eq 'false' "$(session_name_matches 'cairnly-doctor-keepme' && printf 'true' || printf 'false')" 'a folder that merely starts with the prefix does not'

    # Process matching. The prod runtime name is a prefix of the beta one and the
    # prod app name is a prefix of CairnlyBeta, and getting this wrong means a repair
    # for one variant stops the other.
    assert_eq 'true' "$(process_matches_variant '/Applications/CairnlyBeta.app/Contents/MacOS/CairnlyBeta' CairnlyBeta cairnly-local-runtime-beta)" 'a beta app process belongs to beta'
    assert_eq 'false' "$(process_matches_variant '/Applications/CairnlyBeta.app/Contents/MacOS/CairnlyBeta' Cairnly cairnly-local-runtime)" 'the same process is not the prod app'
    # The packaged runtime runs as "<pyapp>/bin/python3 -m local_runtime serve", so
    # this matcher deliberately does not claim it: variant_runtime_pids adds the
    # variant's own runtime directory as the rule that does.
    assert_eq 'false' "$(process_matches_variant '/Users/x/.cairnly/runtime/versions/1/pyapp/bin/python3 -m local_runtime serve' Cairnly cairnly-local-runtime)" 'the runtime directory rule lives in variant_runtime_pids, not here'
    assert_eq 'true' "$(process_matches_variant '/Applications/Cairnly Dev.app/Contents/Frameworks/Cairnly Dev Helper.app/Contents/MacOS/Cairnly Dev Helper --type=renderer' 'Cairnly Dev' cairnly-local-runtime-dev)" 'a helper process belongs to its app'
    assert_eq 'false' "$(process_matches_variant '/usr/bin/somewhere/cairnly-local-runtime-dev' Cairnly cairnly-local-runtime)" 'the bare prod runtime name does not match the dev binary'
    assert_eq 'true' "$(process_matches_variant '/opt/cairnly/cairnly-local-runtime --serve' Cairnly cairnly-local-runtime)" 'the bare prod runtime name matches its own binary'
    # The Linux app form. On Linux the packaged app runs as the package
    # executable - /opt/CairnlyBeta/cairnly-desktop-client-beta - whose basename has
    # nothing to do with the display name. The stop loop's target list was
    # built from the display-name rules alone, so the UI main process was never
    # in it: the restart stopped a few child processes and left both the main
    # app and the daemon it owns running.
    assert_eq 'true' "$(process_matches_variant '/opt/CairnlyBeta/cairnly-desktop-client-beta' CairnlyBeta cairnly-local-runtime-beta cairnly-desktop-client-beta)" 'the Linux package executable belongs to its variant'
    assert_eq 'true' "$(process_matches_variant '/opt/CairnlyBeta/cairnly-desktop-client-beta --type=renderer --user-data-dir=/home/x/.config/CairnlyBeta' CairnlyBeta cairnly-local-runtime-beta cairnly-desktop-client-beta)" 'a Linux child process belongs to its variant'
    assert_eq 'false' "$(process_matches_variant '/opt/CairnlyBeta/cairnly-desktop-client-beta' Cairnly cairnly-local-runtime cairnly-desktop-client)" 'the beta executable does not belong to the prod matcher'
    assert_eq 'false' "$(process_matches_variant '/opt/Cairnly/cairnly-desktop-client --type=renderer' CairnlyBeta cairnly-local-runtime-beta cairnly-desktop-client-beta)" 'the prod executable does not belong to the beta matcher'
    assert_eq 'true' "$(process_matches_variant '/opt/Cairnly Dev/cairnly-desktop-client-dev' 'Cairnly Dev' cairnly-local-runtime-dev cairnly-desktop-client-dev)" 'the dev executable belongs to the dev matcher'
    # And the pid list built from those rules, in the ps shape the machine
    # actually reports. The Linux main app process must be in its variant's
    # list - before the command-name rule existed it was not, and the stop
    # loop left the UI alive.
    assert_eq '2847334
2847937' "$(printf '%s\n' \
'2847334 3370623 /opt/CairnlyBeta/cairnly-desktop-client-beta' \
'2847937 2847334 /opt/CairnlyBeta/cairnly-desktop-client-beta --type=utility' \
'2848114 2847342 /opt/Cairnly/cairnly-desktop-client --type=renderer' \
| variant_app_pids beta "$(printf '%s\n' \
'2847334 3370623 /opt/CairnlyBeta/cairnly-desktop-client-beta' \
'2847937 2847334 /opt/CairnlyBeta/cairnly-desktop-client-beta --type=utility' \
'2848114 2847342 /opt/Cairnly/cairnly-desktop-client --type=renderer')")" 'the Linux app pids include the main process and exclude other variants'
    # GNU ps right-aligns the pid column, so a row whose pid is narrower than
    # the table's widest starts with spaces. The pid extraction used to read
    # that as an empty pid: the matcher matched, the pid printed as an empty
    # line, and the stop loop's list came out empty - the stop entry "succeeded"
    # while every process kept running.
    assert_eq '346707
346711' "$(printf '%s\n' \
' 346707 3369897 /opt/CairnlyBeta/cairnly-desktop-client-beta' \
' 346711 346707 /opt/CairnlyBeta/cairnly-desktop-client-beta --type=zygote' \
'3437978      1 /some/other/process' \
| variant_app_pids beta "$(printf '%s\n' \
' 346707 3369897 /opt/CairnlyBeta/cairnly-desktop-client-beta' \
' 346711 346707 /opt/CairnlyBeta/cairnly-desktop-client-beta --type=zygote' \
'3437978      1 /some/other/process')")" 'a right-aligned pid column still yields the real pids'

    # desktop log scoping
    cat >"$dir/main.log" <<'EOF'
[2026-09-09 12:04:33.266] [info]  [main] configured app identity: {
[2026-09-09 12:04:35.167] [error] Error: Error: net::ERR_NETWORK_ACCESS_DENIED
[2026-09-09 12:11:00.081] [info]  [main] configured app identity: {
[2026-09-09 12:11:01.961] [error] [updater] error Error: net::ERR_NETWORK_ACCESS_DENIED
[2026-09-09 12:11:02.100] [error] [updater] error Error: net::ERR_CONNECTION_TIMED_OUT
[2026-09-09 12:11:03.000] [info]  nothing to see here
EOF
    assert_eq "ERR_NETWORK_ACCESS_DENIED 1
ERR_CONNECTION_TIMED_OUT 1
last=2026-09-09 12:11:02.100" "$(desktop_network_error "$dir/main.log")" 'only the current session counts, with the last timestamp'
    cat >"$dir/denied.log" <<'EOF'
[2026-09-09 14:41:36.000] [info]  [main] configured app identity: {
[2026-09-09 14:41:38.000] [error] Error: Error: net::ERR_NETWORK_ACCESS_DENIED
[2026-09-09 14:42:56.827] [warn]  metadata retry 5: LLM registry still empty after retry budget
EOF
    assert_eq "denied" "$(desktop_session_health "$dir/denied.log")" 'a refused app session is recognised'
    cat >"$dir/stale.log" <<'EOF'
[2026-09-09 12:04:33.000] [info]  [main] configured app identity: {
[2026-09-09 12:04:35.000] [error] Error: Error: net::ERR_NETWORK_ACCESS_DENIED
[2026-09-09 13:48:44.000] [info]  [main] configured app identity: {
[2026-09-09 13:49:20.986] [warn]  Gateway connectivity diagnosis changed: checking -> reachable
EOF
    assert_eq "healthy" "$(desktop_session_health "$dir/stale.log")" 'a refusal in an earlier session is not held against this one'
    printf '%s\n' '[2026-09-09 14:00:00.000] [info] nothing relevant' >"$dir/quiet.log"
    assert_eq "unknown" "$(desktop_session_health "$dir/quiet.log")" 'a log with no verdict yet says so'

    # orphan runtimes: 23356 is spared only because it serves
    assert_eq "7072 6960" "$(printf '%s\n' '23356 23208' '7072 6960' | select_orphans '1944' '23356')" 'a detached daemon that is serving is not an orphan'
    assert_eq "" "$(printf '%s\n' '23356 23208' '7072 6960' | select_orphans '23208,6960' '')" 'a daemon whose parent is alive is never an orphan'

    # file holders
    assert_eq 'true' "$(holder_is_serving_daemon '23356' '23356')" 'the serving daemon holding its own database is expected'
    assert_eq 'false' "$(holder_is_serving_daemon '23356' '')" 'a holder that is not serving is a real lock'
    assert_eq 'false' "$(holder_is_serving_daemon '' '23356')" 'no holder at all is not a serving daemon'
    assert_eq 'false' "$(holder_is_serving_daemon '23356,4242' '23356')" 'one foreign holder is enough to keep the finding'

    # per-process egress signature
    assert_eq 'true' "$(per_process_egress_signature true 5 connection_failed connection_failed)" 'a daemon failing while this script succeeds is the signature'
    assert_eq 'false' "$(per_process_egress_signature true 0 connection_failed)" 'a machine that reaches nothing itself is a link problem'
    assert_eq 'true' "$(per_process_egress_signature true 5 timeout network_unreachable host_unreachable connection_failed)" 'probes need not fail identically, only without an answer'
    assert_eq 'false' "$(per_process_egress_signature true 5 connection_refused connection_refused)" 'a refusal means something answered'
    assert_eq 'false' "$(per_process_egress_signature true 5 socket_forbidden socket_forbidden)" 'a blocked socket has its own remedy'
    assert_eq 'false' "$(per_process_egress_signature true 5 connection_failed)" 'one failing probe is too little evidence'
    assert_eq 'false' "$(per_process_egress_signature false 5 connection_failed connection_failed)" 'a link that is down is not this signature'

    # fresh-process probe
    printf '%s\n' \
        "$(printf 'PROBE\tgateway.example.com\tok\t219')" \
        "$(printf 'PROBE\tregistry.example.com\tfail\t2')" \
        'Traceback (most recent call last):' '' >"$dir/probe.txt"
    assert_eq "gateway.example.com true 219
registry.example.com false 2" "$(select_fresh_probe_result "$dir/probe.txt")" 'only PROBE lines are parsed, noise is dropped'
    assert_eq 'false' "$(deny_window_open "$dir/probe.txt")" 'one target reached means a new process can still get out'
    printf 'PROBE\ta\tfail\t2\nPROBE\tb\tfail\t3\n' >"$dir/probe-denied.txt"
    assert_eq 'true' "$(deny_window_open "$dir/probe-denied.txt")" 'every target refused for a brand new process is the deny window'
    : >"$dir/probe-empty.txt"
    assert_eq 'false' "$(deny_window_open "$dir/probe-empty.txt")" 'no probe result is not evidence of a deny window'

    # inherited environment
    printf '%s\n' 'HTTPS_PROXY=http://proxy.corp:8080' 'NO_PROXY=localhost,127.0.0.1' 'CAIRNLY_HOME=/Users/someone/.cairnly' 'PATH=/usr/bin' 'USERNAME=someone' >"$dir/env.txt"
    assert_eq "CAIRNLY_HOME=/Users/someone/.cairnly
HTTPS_PROXY=http://proxy.corp:8080
NO_PROXY=localhost,127.0.0.1" "$(select_inherited_network_variable <"$dir/env.txt")" 'only the variables a client library acts on are collected, sorted by name'
    printf '%s\n' 'PATH=/usr/bin' >"$dir/env-plain.txt"
    assert_eq '' "$(select_inherited_network_variable <"$dir/env-plain.txt")" 'an ordinary environment reports nothing'

    # loopback bypass
    assert_eq 'true' "$(proxy_bypasses_loopback 'localhost,127.0.0.1')" 'loopback spared by NO_PROXY'
    assert_eq 'true' "$(proxy_bypasses_loopback '::1')" 'the IPv6 loopback counts'
    assert_eq 'false' "$(proxy_bypasses_loopback 'corp.internal')" 'a NO_PROXY without loopback does not spare it'
    assert_eq 'false' "$(proxy_bypasses_loopback '')" 'an empty NO_PROXY spares nothing'
    assert_eq 'false' "$(proxy_bypasses_loopback '127.0.0.1:8080')" 'an entry with a port is not the loopback address'

    # port ranges, from real netsh output
    printf '%s\n' \
        'Protocol tcp Port Exclusion Ranges' \
        '' \
        'Start Port    End Port' \
        '----------    --------' \
        '      1024        1123' \
        '      1124        1223' \
        '     50000       50059     *' \
        '' \
        '* - Administered port exclusions.' >"$dir/ranges.txt"
    assert_eq "1024 1123 false
1124 1223 false
50000 50059 true" "$(parse_excluded_port_range "$dir/ranges.txt")" 'exclusion ranges parse and administered ranges are flagged'
    assert_eq 'true' "$(port_in_range 1100 1024 1123)" 'a port inside a range is detected'
    assert_eq 'true' "$(port_in_range 1123 1024 1123)" 'the range end is inclusive'
    assert_eq 'false' "$(port_in_range 54321 1024 1123)" 'a port outside the range is free'
    printf '%s\n' 'Protocol tcp Dynamic Port Range' '---------------------------------' 'Start Port      : 49152' 'Number of Ports : 16384' >"$dir/dynamic.txt"
    assert_eq '49152 16384 65535' "$(parse_dynamic_port_range "$dir/dynamic.txt")" 'the dynamic range end is start plus count minus one'

    # JSON helpers
    assert_eq '42' "$(json_scalar '{"pid": 42, "port": 54321}' pid)" 'a number survives a compact document'
    assert_eq '54321' "$(json_scalar '{"pid": 42, "port": 54321}' port)" 'a later key is still found'
    assert_eq 'abc123' "$(json_scalar '{"token": "abc123", "port": 1}' token)" 'a string drops its quotes'
    assert_eq '54321' "$(json_scalar '{
  "pid": 4194304,
  "port": 54321,
  "version": "26.703.0"
}' port)" 'a pretty-printed document parses the same way'
    assert_eq '4194304' "$(json_scalar '{
  "pid": 4194304,
  "port": 54321
}' pid)" 'a large pid is not truncated'
    assert_eq 'true' "$(json_scalar '{"ok": true}' ok)" 'a boolean is returned as written'
    assert_eq '' "$(json_scalar '{"ok": true}' missing)" 'a missing key yields nothing'
    assert_eq 'gateway_reachable=connection_failed
auth_reachable=timeout' "$(json_str_object '{"connectivity":{"observed":{"reasons":{"gateway_reachable":"connection_failed","auth_reachable":"timeout"}}}}' reasons)" 'a flat object of strings becomes member lines'
    assert_eq 'gateway_reachable=connection_failed' "$(json_str_object '{
  "connectivity": {
    "observed": {
      "reasons": {
        "gateway_reachable": "connection_failed"
      }
    }
  }
}' reasons)" 'the same object parses when it is pretty-printed'
    assert_eq '' "$(json_str_object '{"a":1}' reasons)" 'a missing object yields nothing'
    assert_eq 'plain' "$(json_escape 'plain')" 'plain text needs no escaping'
    assert_eq 'quote\" and backslash\\ and tab\t' "$(json_escape "$(printf 'quote" and backslash\\ and tab\t')")" 'quotes, backslashes and tabs are escaped'
    assert_eq 'line1\nline2' "$(json_escape "$(printf 'line1\nline2')")" 'a newline becomes an escape, not a broken document'

    cairnly_say ""
    if [ "$CAIRNLY_TEST_FAILED" -eq 0 ]; then
        printf '  %s All %s self-tests passed.\n' "$(cairnly_c 32 '[+]')" "$CAIRNLY_TEST_TOTAL"
        return 0
    fi
    printf '  %s %s of %s self-tests failed.\n' "$(cairnly_c 31 '[X]')" "$CAIRNLY_TEST_FAILED" "$CAIRNLY_TEST_TOTAL"
    return 1
}

# ═══════════════════════════════════════════════════════════════════════════
#  Root causes, report and bundle
# ═══════════════════════════════════════════════════════════════════════════

CAIRNLY_M_TITLES=()
CAIRNLY_M_OUTCOMES=()
CAIRNLY_M_DETAILS=()
CAIRNLY_ARTIFACTS=()

register_mitigation() {
    local title="$1" outcome="$2" detail="${3:-}"
    CAIRNLY_M_TITLES[${#CAIRNLY_M_TITLES[@]}]="$title"
    CAIRNLY_M_OUTCOMES[${#CAIRNLY_M_OUTCOMES[@]}]="$outcome"
    CAIRNLY_M_DETAILS[${#CAIRNLY_M_DETAILS[@]}]="$detail"
    printf '       -> %s %s\n' "$outcome" "$detail"
}

# Findings that explain something, worst first. The index is kept so the report
# can print the finding itself rather than a copy of its text.
root_cause_rows() {
    local i=0
    while [ "$i" -lt "${#CAIRNLY_F_IDS[@]}" ]; do
        if [ -n "${CAIRNLY_F_CAUSES[$i]}" ]; then
            printf '%s\t%s\n' "$(severity_rank "${CAIRNLY_F_SEVS[$i]}")" "$i"
        fi
        i=$((i + 1))
    done | sort -n -k1,1
}

write_report() {
    local path="$1" body
    body="$(
        printf 'Cairnly POSIX doctor\n'
        printf 'Generated: %s\n' "$(date -u '+%Y-%m-%d %H:%M:%SZ')"
        printf 'Variant:   %s\n' "$CAIRNLY_OPT_VARIANT"
        printf 'Host:      %s (%s)\n' "$(uname -s)" "$(uname -r)"
        printf 'User:      %s\n' "$(id -un)"
        printf '\n== Findings ==\n'

        local i=0
        while [ "$i" -lt "${#CAIRNLY_F_IDS[@]}" ]; do
            printf '\n[%s] %s\n' "$(printf '%s' "${CAIRNLY_F_SEVS[$i]}" | tr '[:lower:]' '[:upper:]')" "${CAIRNLY_F_TITLES[$i]}"
            printf '  id: %s\n' "${CAIRNLY_F_IDS[$i]}"
            if [ -n "${CAIRNLY_F_DETAILS[$i]}" ]; then
                printf '%s\n' "${CAIRNLY_F_DETAILS[$i]}" | while IFS= read -r line; do printf '  %s\n' "$line"; done
            fi
            i=$((i + 1))
        done

        printf '\n== Root causes ==\n'
        local rows
        rows="$(root_cause_rows)"
        if [ -z "$rows" ]; then
            printf '\nNothing here explains a failure.\n'
        else
            while IFS="$(printf '\t')" read -r rank index; do
                [ -n "${index:-}" ] || continue
                printf '\n%s\n' "${CAIRNLY_F_TITLES[$index]}"
                printf '  cause  : %s\n' "${CAIRNLY_F_CAUSES[$index]}"
                printf '  remedy : %s\n' "${CAIRNLY_F_REMEDIES[$index]}"
            done <<EOF
$rows
EOF
        fi

        if [ "${#CAIRNLY_M_TITLES[@]}" -gt 0 ]; then
            printf '\n== Mitigations attempted ==\n'
            i=0
            while [ "$i" -lt "${#CAIRNLY_M_TITLES[@]}" ]; do
                printf '\n%s: %s\n' "${CAIRNLY_M_OUTCOMES[$i]}" "${CAIRNLY_M_TITLES[$i]}"
                if [ -n "${CAIRNLY_M_DETAILS[$i]}" ]; then
                    printf '  %s\n' "${CAIRNLY_M_DETAILS[$i]}"
                fi
                i=$((i + 1))
            done
        fi
        printf '\n'
    )"
    printf '%s' "$body" | redact >"$path"
    if [ "$CAIRNLY_OPT_JSON" = "1" ]; then
        write_json_report "$(dirname "$path")/report.json"
    fi
}

write_json_report() {
    local path="$1" i=0 first=1
    {
        printf '{\n'
        printf '  "generatedAt": "%s",\n' "$(json_escape "$(date -u '+%Y-%m-%dT%H:%M:%SZ')")"
        printf '  "variant": "%s",\n' "$(json_escape "$CAIRNLY_OPT_VARIANT")"
        printf '  "host": "%s",\n' "$(json_escape "$(uname -s) $(uname -r)")"
        printf '  "findings": [\n'
        while [ "$i" -lt "${#CAIRNLY_F_IDS[@]}" ]; do
            if [ "$first" = "0" ]; then printf ',\n'; fi
            first=0
            printf '    { "id": "%s", "severity": "%s", "title": "%s", "detail": "%s", "rootCause": "%s", "remedy": "%s" }' \
                "$(json_escape "${CAIRNLY_F_IDS[$i]}")" \
                "$(json_escape "${CAIRNLY_F_SEVS[$i]}")" \
                "$(json_escape "${CAIRNLY_F_TITLES[$i]}")" \
                "$(json_escape "${CAIRNLY_F_DETAILS[$i]}")" \
                "$(json_escape "${CAIRNLY_F_CAUSES[$i]}")" \
                "$(json_escape "${CAIRNLY_F_REMEDIES[$i]}")"
            i=$((i + 1))
        done
        printf '\n  ],\n'
        printf '  "summary": { "fail": %s, "warn": %s, "info": %s, "ok": %s }\n' \
            "$(count_severity fail)" "$(count_severity warn)" "$(count_severity info)" "$(count_severity ok)"
        printf '}\n'
    } | redact >"$path"
}

tail_file() {
    local source="$1" dest="$2" lines="${3:-200}"
    [ -f "$source" ] || return 0
    tail -n "$lines" "$source" | redact >"$dest"
}

collect_logs() {
    local root="$1"
    # Declared on its own line: in one `local` statement the expansions happen
    # before the assignments, so `logs_dir="$root/logs"` would read an unset root.
    local logs_dir="$root/logs" variant log_root
    mkdir -p "$logs_dir"
    for variant in $(selected_variants); do
        log_root="$(variant_log_root "$variant")"
        [ -d "$log_root" ] || continue
        local file base previous_launch=""
        # main.log is the running launch. Each earlier launch is
        # main.<YYYY-MM-DD_HH-MM-SS>.log, and the names sort by time, so the
        # last match is the launch before this one: where a crash before a
        # restart was recorded.
        for file in "$log_root"/desktop/main.[0-9][0-9][0-9][0-9]-*.log; do
            [ -f "$file" ] && previous_launch="$file"
        done
        for file in "$log_root"/desktop/main.log "$previous_launch"; do
            [ -f "$file" ] || continue
            base="$(printf '%s' "$file" | sed -e "s|$log_root/||" -e 's|/|--|g')"
            tail_file "$file" "$logs_dir/$variant--$base"
        done
        # Every log of this start in each runtime's folder: runtime.log,
        # server.log, access.log and any feature's own <name>.log. Earlier
        # starts' <name>.<YYYY-MM-DD_HH-MM-SS>.log files are not this start's.
        for file in "$log_root"/runtime/*/*.log; do
            [ -f "$file" ] || continue
            case "${file##*/}" in
                *.[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]_[0-9][0-9]-[0-9][0-9]-[0-9][0-9]*.log) continue ;;
            esac
            base="$(printf '%s' "$file" | sed -e "s|$log_root/||" -e 's|/|--|g')"
            tail_file "$file" "$logs_dir/$variant--$base"
        done
        # Each runtime also starts a new runtime.log on every start and keeps
        # the earlier ones as runtime.<YYYY-MM-DD_HH-MM-SS>.log: take the start
        # before this one, where a crash before a restart was recorded.
        local instance_dir previous_start
        for instance_dir in "$log_root"/runtime/*/; do
            [ -d "$instance_dir" ] || continue
            previous_start=""
            for file in "$instance_dir"runtime.[0-9][0-9][0-9][0-9]-*.log; do
                [ -f "$file" ] && previous_start="$file"
            done
            [ -n "$previous_start" ] || continue
            base="$(printf '%s' "$previous_start" | sed -e "s|$log_root/||" -e 's|/|--|g')"
            tail_file "$previous_start" "$logs_dir/$variant--$base"
        done
        # Lock files carry the transport token, so they are redacted like the rest.
        while IFS= read -r lock; do
            [ -n "$lock" ] || continue
            local lock_name
            lock_name="$(printf '%s' "$lock" | sed -e 's|.*instances/||' -e 's|/|--|g')"
            redact <"$lock" >"$logs_dir/$variant--$lock_name.json"
        done <<EOF
$(variant_instance_locks "$variant")
EOF
    done
}

collect_system() {
    local root="$1"
    local sys_dir="$root/system"
    mkdir -p "$sys_dir"
    local os
    os="$(uname -s)"
    {
        printf '## uname\n%s\n' "$(uname -a)"
        case "$os" in
            Darwin) printf '\n## sw_vers\n%s\n' "$(sw_vers 2>/dev/null || true)" ;;
            *) printf '\n## os-release\n%s\n' "$(cat /etc/os-release 2>/dev/null || true)" ;;
        esac
        printf '\n## disk\n%s\n' "$(df -h 2>/dev/null || true)"
        printf '\n## routes\n%s\n' "$(netstat -rn 2>/dev/null | head -60 || true)"
        printf '\n## listening sockets\n%s\n' "$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | head -60 || true)"
        printf '\n## processes\n%s\n' "$(ps -eo pid,ppid,command 2>/dev/null | head -80 || true)"
        printf '\n## interfaces\n%s\n' "$(ifconfig -a 2>/dev/null | head -80 || ip addr 2>/dev/null | head -80 || true)"
        case "$os" in
            Darwin)
                printf '\n## proxies\n%s\n' "$(scutil --proxy 2>/dev/null || true)"
                printf '\n## port range\nfirst=%s last=%s\n' \
                    "$(sysctl -n net.inet.ip.portrange.first 2>/dev/null || true)" \
                    "$(sysctl -n net.inet.ip.portrange.last 2>/dev/null || true)"
                ;;
            Linux)
                printf '\n## port range\n%s\n' "$(sysctl -n net.ipv4.ip_local_port_range 2>/dev/null || true)"
                printf '\n## reserved ports\n%s\n' "$(sysctl -n net.ipv4.ip_local_reserved_ports 2>/dev/null || true)"
                ;;
        esac
    } | redact >"$sys_dir/system.txt"
}

# The bundle is the session folder's sibling, exactly as on Windows: one file to
# attach, and the folder it came from stays readable on disk.
make_bundle() {
    local root="$1" bundle="$1.tar.gz" name
    if ! command -v tar >/dev/null 2>&1; then
        return 1
    fi
    name="$(basename "$root")"
    rm -f "$bundle"
    # session.log is left out on purpose: it is the transcript the launcher is still
    # writing, and this bundle is meant to carry what this script produced - report,
    # logs and system state. Excluded by its full member name rather than a leading
    # wildcard, so nothing else in the tree can be caught by accident.
    tar -czf "$bundle" -C "$(dirname "$root")" --exclude="$name/session.log" "$name" 2>/dev/null || return 1
    printf '%s' "$bundle"
}

# ═══════════════════════════════════════════════════════════════════════════
#  Mitigations
# ═══════════════════════════════════════════════════════════════════════════

# Request-Approval's counterpart: describe it, say whether it is reversible, then
# wait for a yes. No console means no, not a hang, and nothing is done without one.
request_approval() {
    local title="$1" what="$2" reversible="${3:-yes}"
    printf '\n  FIX: %s\n' "$(cairnly_c 36 "$title")"
    printf '%s\n' "$what" | while IFS= read -r line; do printf '       %s\n' "$line"; done
    printf '       reversible: %s\n' "$reversible"
    if [ "$CAIRNLY_OPT_YES" = "1" ]; then
        printf '       approved by --yes\n'
        return 0
    fi
    if [ ! -r /dev/tty ]; then
        printf '       no console to ask on; declining. Re-run with --yes to approve in advance.\n'
        return 1
    fi
    local answer=""
    printf '       Apply this fix? [y/N] '
    read -r answer </dev/tty || answer=""
    case "$answer" in
        y|Y|yes|YES|Yes) return 0 ;;
        *) return 1 ;;
    esac
}

invoke_mitigations() {
    [ "$CAIRNLY_OPT_FIX" = "1" ] || return 0
    cairnly_section "Mitigations"
    local i=0
    while [ "$i" -lt "${#CAIRNLY_F_IDS[@]}" ]; do
        case "${CAIRNLY_F_IDS[$i]}" in
            port.stale.*) repair_stale_lock "${CAIRNLY_F_IDS[$i]#port.stale.}" ;;
            env.orphan) repair_orphans ;;
            access.notwritable.*) repair_data_directory "${CAIRNLY_F_IDS[$i]#access.notwritable.}" ;;
            env.proxy.loopback) repair_proxy_bypass ;;
            app.session.*|net.egress.contrast.*) repair_restart_app ;;
        esac
        i=$((i + 1))
    done
    if [ "${#CAIRNLY_M_TITLES[@]}" -eq 0 ]; then
        cairnly_info 'Nothing found that this script can repair.'
    fi
}

repair_stale_lock() {
    local variant="$1" lock pid
    lock="$(newest_lock "$variant")"
    [ -n "$lock" ] || return 0
    pid="$(lock_pid "$lock")"
    # Re-resolve at the moment of the fix: by now an earlier fix may have removed
    # it, and the honest outcome is "skipped", not a failure to remove something
    # that is already gone.
    if [ ! -f "$lock" ]; then
        register_mitigation "Remove the stale $variant lock" skipped 'already gone'
        return 0
    fi
    if [ -n "$pid" ] && process_exists "$pid"; then
        register_mitigation "Remove the stale $variant lock" skipped "pid $pid is running again"
        return 0
    fi
    if ! request_approval "Remove the stale $variant runtime lock" \
        "$(printf 'Delete: %s\nIt points at pid %s, which is not running. The next launch writes a fresh one.\nThe file holds a transport token, so nothing is copied out of it.' "$lock" "${pid:-unknown}")"; then
        register_mitigation "Remove the stale $variant lock" declined
        return 0
    fi
    if rm -f "$lock" 2>/dev/null; then
        register_mitigation "Remove the stale $variant lock" applied "$lock"
    else
        register_mitigation "Remove the stale $variant lock" failed "could not remove $lock"
    fi
}

repair_orphans() {
    # Recomputed rather than reused from the finding: by the time the fixes run,
    # an earlier one may have released the process already.
    local processes orphans pid candidates serving variant
    processes="$(process_rows)"
    serving="$(serving_pids_all)"
    candidates="$CAIRNLY_WORK_DIR/orphan-recheck.txt"
    : >"$candidates"
    for variant in $(selected_variants); do
        for pid in $(variant_runtime_pids "$variant" "$processes"); do
            printf '%s\n' "$processes" | awk -v want="$pid" '$1 == want { print $1, $2 }' >>"$candidates"
        done
    done
    orphans="$(select_orphans "$(printf '%s\n' "$processes" | awk '{ print $1 }' | tr '\n' ',')" "$serving" <"$candidates")"
    if [ -z "$orphans" ]; then
        register_mitigation 'Stop the orphaned runtime' skipped 'none is left'
        return 0
    fi
    printf '%s\n' "$orphans" | while IFS= read -r row; do
        pid="$(printf '%s' "$row" | awk '{ print $1 }')"
        [ -n "$pid" ] || continue
        if ! request_approval "Stop the orphaned runtime (pid $pid)" \
            "Send TERM to pid $pid, a runtime whose parent is gone and which serves nobody. It holds a port and its database open."; then
            register_mitigation "Stop the orphaned runtime (pid $pid)" declined
            continue
        fi
        if kill -TERM "$pid" 2>/dev/null; then
            register_mitigation "Stop the orphaned runtime (pid $pid)" applied
        else
            register_mitigation "Stop the orphaned runtime (pid $pid)" failed 'the process refused to stop'
        fi
    done
}

repair_data_directory() {
    local variant="$1" data_dir
    data_dir="$(variant_data_dir "$variant")"
    [ -d "$data_dir" ] || return 0
    if [ -w "$data_dir" ]; then
        register_mitigation "Give $variant write access to its data directory" skipped 'already writable'
        return 0
    fi
    if ! request_approval "Give the current user write access to $data_dir" \
        "$(printf 'Run: chmod u+rwX %s\nOnly the permission bits of the owner change; nothing is widened to other users.' "$data_dir")"; then
        register_mitigation "Repair the $variant data directory permissions" declined
        return 0
    fi
    if chmod u+rwX "$data_dir" 2>/dev/null && [ -w "$data_dir" ]; then
        register_mitigation "Repair the $variant data directory permissions" applied "$data_dir"
    else
        register_mitigation "Repair the $variant data directory permissions" failed "$data_dir is still not writable"
    fi
}

repair_proxy_bypass() {
    local profile="$HOME/.zshrc"
    case "${SHELL:-}" in
        */bash) profile="$HOME/.bashrc" ;;
        */zsh) profile="$HOME/.zshrc" ;;
        */fish) profile="$HOME/.config/fish/config.fish" ;;
    esac
    if [ ! -f "$profile" ]; then
        profile="$HOME/.profile"
    fi
    if ! request_approval 'Exempt the loopback addresses from the proxy' \
        "$(printf "Append one line to: %s\n  export NO_PROXY=\"127.0.0.1,localhost,::1,\${NO_PROXY:-}\"\nIt affects new shells only, and only for programmes that read NO_PROXY." "$profile")"; then
        register_mitigation 'Set NO_PROXY for the loopback' declined
        return 0
    fi
    if printf '\n# Added by cairnly-doctor: keep the local runtime out of the proxy.\nexport NO_PROXY="127.0.0.1,localhost,::1,${NO_PROXY:-}"\n' >>"$profile" 2>/dev/null; then
        register_mitigation 'Set NO_PROXY for the loopback' applied "$profile (open a new terminal, then restart Cairnly)"
    else
        register_mitigation 'Set NO_PROXY for the loopback' failed "could not write to $profile"
    fi
}

repair_restart_app() {
    if [ "$(cairnly_platform_os)" != "macos" ]; then
        register_mitigation 'Restart Cairnly' skipped 'quit and start the app yourself; this script does not restart it on this platform'
        return 0
    fi
    local variant app_path running
    for variant in $(selected_variants); do
        app_path="/Applications/$(variant_app_name "$variant").app"
        [ -d "$app_path" ] || continue
        running="$(process_rows | awk -v needle="$(variant_app_name "$variant")" 'index($0, needle) > 0 { print $1 }' | head -1)"
        [ -n "$running" ] || continue
        if ! request_approval "Restart $(variant_app_name "$variant")" \
            "Quit the running app and start it again from $app_path. Unsent input and streaming output in the app are lost."; then
            register_mitigation "Restart $(variant_app_name "$variant")" declined
            continue
        fi
        if osascript -e "tell application \"$(variant_app_name "$variant")\" to quit" >/dev/null 2>&1; then
            sleep 4
            if open -a "$app_path" >/dev/null 2>&1; then
                register_mitigation "Restart $(variant_app_name "$variant")" applied 'relaunched; confirm with a second run of this script'
            else
                register_mitigation "Restart $(variant_app_name "$variant")" failed 'the app did not relaunch'
            fi
        else
            register_mitigation "Restart $(variant_app_name "$variant")" failed 'the app did not quit'
        fi
        break
    done
}

# ═══════════════════════════════════════════════════════════════════════════
#  Entry point
# ═══════════════════════════════════════════════════════════════════════════

usage() {
    awk 'NR > 1 { if (!/^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

parse_args() {
    while [ "$#" -gt 0 ]; do
        case "$1" in
            --variant)
                [ "$#" -ge 2 ] || { cairnly_say "cairnly-doctor: --variant needs a value"; exit 2; }
                CAIRNLY_OPT_VARIANT="$2"
                shift 2
                ;;
            --variant=*) CAIRNLY_OPT_VARIANT="${1#*=}"; shift ;;
            --fix) CAIRNLY_OPT_FIX=1; shift ;;
            --yes) CAIRNLY_OPT_YES=1; shift ;;
            --collect-logs) CAIRNLY_OPT_COLLECT=1; shift ;;
            --output-dir)
                [ "$#" -ge 2 ] || { cairnly_say "cairnly-doctor: --output-dir needs a value"; exit 2; }
                CAIRNLY_OPT_OUTPUT_DIR="$2"
                shift 2
                ;;
            --output-dir=*) CAIRNLY_OPT_OUTPUT_DIR="${1#*=}"; shift ;;
            --ping-count)
                [ "$#" -ge 2 ] || { cairnly_say "cairnly-doctor: --ping-count needs a value"; exit 2; }
                CAIRNLY_OPT_PING_COUNT="$2"
                shift 2
                ;;
            --ping-count=*) CAIRNLY_OPT_PING_COUNT="${1#*=}"; shift ;;
            --skip-network) CAIRNLY_OPT_SKIP_NETWORK=1; shift ;;
            --json) CAIRNLY_OPT_JSON=1; shift ;;
            --self-test) CAIRNLY_OPT_SELF_TEST=1; shift ;;
            --verbose) CAIRNLY_OPT_VERBOSE=1; shift ;;
            --help|-h) usage; exit 0 ;;
            *)
                cairnly_say "cairnly-doctor: unknown option $1"
                usage
                exit 2
                ;;
        esac
    done
}

main() {
    cairnly_platform_init
    parse_args "$@"

    if [ "$CAIRNLY_OPT_SELF_TEST" = "1" ]; then
        run_self_test
        exit $?
    fi

    if ! variant_is_valid "$CAIRNLY_OPT_VARIANT"; then
        cairnly_say "cairnly-doctor: --variant must be one of prod, beta, nightly, dev, all (got '$CAIRNLY_OPT_VARIANT')"
        exit 2
    fi

    case "$CAIRNLY_OPT_PING_COUNT" in
        ''|*[!0-9]*) cairnly_say "cairnly-doctor: --ping-count must be a positive integer"; exit 2 ;;
    esac
    if [ "$CAIRNLY_OPT_PING_COUNT" -lt 1 ]; then
        cairnly_say "cairnly-doctor: --ping-count must be a positive integer"
        exit 2
    fi

    if ! redact_available; then
        cairnly_warn "perl is missing, so nothing that could hold credentials will be written."
        cairnly_warn "The checks below still run; re-run on a machine with perl, which is part of"
        cairnly_warn "a stock macOS and Ubuntu install, to collect the report and the bundle."
    fi

    cairnly_say ""
    printf '  %s\n' "$(cairnly_c 1 'Cairnly POSIX doctor')"
    cairnly_say "  Offline diagnostics for the desktop app and its local runtime."
    cairnly_say ""

    # Every finding goes through add_finding, which is what the report, the
    # root-cause ranking and the fix list read.
    run_checks
    invoke_mitigations

    cairnly_section "Root causes"
    local rows
    rows="$(root_cause_rows)"
    if [ -z "$rows" ]; then
        cairnly_info 'Nothing found here explains a failure.'
    else
        while IFS="$(printf '\t')" read -r rank index; do
            [ -n "${index:-}" ] || continue
            case "${CAIRNLY_F_SEVS[$index]}" in
                fail) cairnly_failure "${CAIRNLY_F_TITLES[$index]}" ;;
                warn) cairnly_warn "${CAIRNLY_F_TITLES[$index]}" ;;
                *) cairnly_info "${CAIRNLY_F_TITLES[$index]}" ;;
            esac
            cairnly_detail "cause : ${CAIRNLY_F_CAUSES[$index]}"
            cairnly_detail "remedy: ${CAIRNLY_F_REMEDIES[$index]}"
        done <<EOF
$rows
EOF
    fi

    cairnly_section "Log bundle"
    local out_dir="$CAIRNLY_OPT_OUTPUT_DIR"
    if [ -z "$out_dir" ]; then
        out_dir="$(cairnly_temp_root)/cairnly-doctor-$(date '+%Y%m%d-%H%M%S')"
    fi
    local failures bundle=""
    failures="$(count_severity fail)"
    if [ "$failures" -gt 0 ] || [ "$CAIRNLY_OPT_COLLECT" = "1" ]; then
        if ! redact_available; then
            cairnly_warn "perl is missing, so no report or bundle was written: everything here would"
            cairnly_warn "have gone to disk unredacted, and the lock files carry a transport token."
        else
            mkdir -p "$out_dir"
            write_report "$out_dir/report.txt"
            collect_logs "$out_dir"
            collect_system "$out_dir"
            bundle="$(make_bundle "$out_dir")"
            if [ -z "$bundle" ]; then
                cairnly_warn "The bundle could not be written; attach the folder instead."
                cairnly_info "  $out_dir"
            else
                cairnly_ok "Report : $out_dir/report.txt"
                cairnly_ok "Bundle : $bundle"
                cairnly_info 'Attach the bundle, or the folder, to the support ticket.'
            fi
        fi
    else
        cairnly_info 'Nothing failed, so no bundle was written. Use --collect-logs to force one.'
    fi

    cairnly_section "Summary"
    cairnly_say "  $(count_severity ok) ok, $(count_severity info) info, $(count_severity warn) warning(s), $failures failure(s)"

    if [ "$failures" -gt 0 ]; then
        exit 1
    fi
    exit 0
}

# ═══════════════════════════════════════════════════════════════════════════
#  Platform helpers - where Cairnly keeps things, and reading the machine
# ═══════════════════════════════════════════════════════════════════════════

CAIRNLY_WORK_DIR=""
CAIRNLY_PS_CACHE=""
CAIRNLY_TARGETS=""
CAIRNLY_HAVE_LSOF=0
# Detected at source time, not in run_checks(): cairnly-fix.sh sources this file for
# the shared helpers and its runtime verdict calls http_get, whose first line is
# a guard on this switch. The restart scenario never runs the doctor's checks,
# so a switch left at its initial 0 meant every verdict was "no-answer" without
# the HTTP request ever being made - the restart loop then kept killing a
# healthy install. curl and lsof are both ordinary presence checks, but only
# curl is needed by a sourcing script, so only curl moves up here.
if command -v curl >/dev/null 2>&1; then CAIRNLY_HAVE_CURL=1; fi

# kill -0 fails with EPERM for another user's process, which is not "gone".
process_exists() {
    kill -0 "$1" 2>/dev/null || ps -p "$1" >/dev/null 2>&1
}

# process_matches_variant <command-line> <app-name> <runtime-command> [command-name] -> true|false
#
# Matching by substring is wrong here and dangerously so: the prod runtime is
# `cairnly-local-runtime` and the beta one is `cairnly-local-runtime-beta`, and the prod
# app is `Cairnly` while the beta app is `CairnlyBeta`. A substring test would have the
# prod repair stop the beta install, which is the exact cross-variant damage the
# pinned variant exists to prevent. So the app is matched on its bundle path
# (macOS), its binary name delimited by a slash or a space, or - on Linux,
# where the executable is the package name and not the display name - on
# variant_command_name delimited the same way, and the runtime on its binary
# name the same way, which `-beta` and `-dev` can never satisfy.
process_matches_variant() {
    local command_line="${1:-}" app_name="$2" runtime_command="$3" command_name="${4:-}"
    case "$command_line" in
        *"/$app_name.app/"*) printf 'true'; return 0 ;;
        "$app_name"|"$app_name "*|*"/$app_name"|*"/$app_name "*) printf 'true'; return 0 ;;
    esac
    if [ -n "$command_name" ]; then
        case "$command_line" in
            "$command_name"|"$command_name "*|*"/$command_name"|*"/$command_name "*) printf 'true'; return 0 ;;
        esac
    fi
    case "$command_line" in
        "$runtime_command"|"$runtime_command "*|*"/$runtime_command"|*"/$runtime_command "*) printf 'true'; return 0 ;;
    esac
    printf 'false'
    return 1
}

# Mirrors settings.py (_BUILTIN_VARIANTS) and variant.ts.
variant_app_name() {
    case "$1" in
        prod) printf 'Cairnly' ;;
        beta) printf 'CairnlyBeta' ;;
        nightly) printf 'Cairnly Nightly' ;;
        dev) printf 'Cairnly Dev' ;;
    esac
}

variant_runtime_command() {
    case "$1" in
        prod) printf 'cairnly-local-runtime' ;;
        beta) printf 'cairnly-local-runtime-beta' ;;
        nightly) printf 'cairnly-local-runtime-nightly' ;;
        dev) printf 'cairnly-local-runtime-dev' ;;
    esac
}

# The Linux package command name, mirroring electron-builder's desktopPackageName
# (desktopPackageName()): the packaged executable is /usr/bin/<name> and the
# .desktop file carries it too. NOT a mechanical munging of the display name -
# "CairnlyBeta" does not become "cairnlybeta", which is not a command anything installs.
variant_command_name() {
    case "$1" in
        prod) printf 'cairnly-desktop-client' ;;
        beta) printf 'cairnly-desktop-client-beta' ;;
        nightly) printf 'cairnly-desktop-client-nightly' ;;
        dev) printf 'cairnly-desktop-client-dev' ;;
    esac
}

selected_variants() {
    if [ "$CAIRNLY_OPT_VARIANT" = "all" ]; then
        printf '%s\n' $CAIRNLY_VARIANTS
    else
        printf '%s\n' "$CAIRNLY_OPT_VARIANT"
    fi
}

# The data dir for a variant: ~/.cairnly, ~/.cairnly-beta, ~/.cairnly-nightly or ~/.cairnly-dev.
# CAIRNLY_HOME and CAIRNLY_DATA_DIR override it the same way the runtime does, so a
# machine that moved its state is inspected where it actually lives.
variant_home() {
    if [ -n "${CAIRNLY_HOME:-}" ]; then
        printf '%s' "$CAIRNLY_HOME"
        return 0
    fi
    case "$1" in
        prod) printf '%s' "$HOME/.cairnly" ;;
        beta) printf '%s' "$HOME/.cairnly-beta" ;;
        nightly) printf '%s' "$HOME/.cairnly-nightly" ;;
        dev) printf '%s' "$HOME/.cairnly-dev" ;;
    esac
}

variant_data_dir() {
    if [ -n "${CAIRNLY_DATA_DIR:-}" ]; then
        printf '%s' "$CAIRNLY_DATA_DIR"
        return 0
    fi
    variant_home "$1"
}

variant_runtime_root() {
    if [ -n "${CAIRNLY_RUNTIME_HOME:-}" ]; then
        printf '%s' "$CAIRNLY_RUNTIME_HOME"
        return 0
    fi
    printf '%s' "$(variant_home "$1")/runtime"
}

variant_log_root() {
    if [ -n "${CAIRNLY_LOG_DIR:-}" ]; then
        printf '%s' "$CAIRNLY_LOG_DIR"
        return 0
    fi
    printf '%s' "$(variant_home "$1")/logs"
}

variant_desktop_log() { printf '%s' "$(variant_log_root "$1")/desktop/main.log"; }

variant_instance_locks() {
    local instances
    instances="$(variant_runtime_root "$1")/instances"
    [ -d "$instances" ] || return 0
    find "$instances" -type f -name runtime.lock 2>/dev/null || true
}

# stat is one of the few tools whose flags differ and whose difference is not
# merely cosmetic: BSD uses -f, GNU uses -c. Try both rather than sniffing the OS.
#
# Order matters, and so does treating a non-number as a failure. On GNU, `stat -f`
# does not refuse an unrecognised format - it reads '%m' as a path, cannot find it,
# and then prints the whole filesystem block anyway, exiting 0. So the BSD attempt
# "succeeds" with several lines of prose, and callers doing arithmetic on the
# result abort (the launcher's session sweep, under `set -u`). Only a bare number
# is accepted from either flavour, and a path that cannot be stat-ed reads as 0.
file_mtime() {
    local out
    for out in "$(stat -f '%m' "$1" 2>/dev/null)" "$(stat -c '%Y' "$1" 2>/dev/null)"; do
        case "$out" in
            ''|*[!0-9]*) continue ;;
            *) printf '%s' "$out"; return 0 ;;
        esac
    done
    printf '0'
}

newest_lock() {
    local locks
    locks="$(variant_instance_locks "$1")"
    [ -n "$locks" ] || return 0
    { printf '%s\n' "$locks" | while IFS= read -r lock; do
        printf '%s %s\n' "$(file_mtime "$lock")" "$lock"
    done | sort -rn | head -1 | sed -e 's/^[0-9]* //'; } || true
}

process_rows() {
    if [ -s "$CAIRNLY_PS_CACHE" ]; then
        cat "$CAIRNLY_PS_CACHE"
        return 0
    fi
    ps -eo pid=,ppid=,command= 2>/dev/null | sed -e 's/^[[:space:]]*//' >"$CAIRNLY_PS_CACHE" || true
    cat "$CAIRNLY_PS_CACHE"
}

# Pids of one variant's app, or of one variant's runtime, from `ps` rows of
# "pid ppid command". Both match exactly, for the reason in process_matches_variant.
# On Linux the app runs as the package executable (variant_command_name), whose
# basename shares nothing with the display name, so both rules are applied.
variant_app_pids() {
    local variant="$1" processes="$2" pid command_line app_name command_name row
    app_name="$(variant_app_name "$variant")"
    command_name="$(variant_command_name "$variant")"
    printf '%s\n' "$processes" | while IFS= read -r row; do
        [ -n "$row" ] || continue
        # GNU ps right-aligns the pid column: a row whose pid is narrower than
        # the table's widest starts with spaces, and the extractions below would
        # read that as an empty pid (every matched row printed a blank line, so
        # the stop loop's list came out empty while the processes kept running).
        while [ "${row# }" != "$row" ]; do row="${row# }"; done
        pid="${row%% *}"
        command_line="${row#* }"
        command_line="${command_line#* }"
        if process_matches_variant "$command_line" "$app_name" "$(variant_runtime_command "$variant")" "$command_name" >/dev/null; then
            printf '%s\n' "$pid"
        fi
    done
}

variant_runtime_pids() {
    local variant="$1" processes="$2" pid command_line runtime_command runtime_dir row
    runtime_command="$(variant_runtime_command "$variant")"
    # On POSIX the packaged runtime is started as "<pyapp>/bin/python3 -m
    # local_runtime serve", so the command name alone finds nothing: the variant's
    # own runtime directory is the reliable signal, and it is disjoint per variant.
    runtime_dir="$(basename "$(variant_home "$variant")")/runtime/"
    printf '%s\n' "$processes" | while IFS= read -r row; do
        [ -n "$row" ] || continue
        # Same right-aligned pid column as variant_app_pids: leading spaces
        # would otherwise read as an empty pid.
        while [ "${row# }" != "$row" ]; do row="${row# }"; done
        pid="${row%% *}"
        command_line="${row#* }"
        command_line="${command_line#* }"
        case "$command_line" in
            "$runtime_command"|"$runtime_command "*|*"/$runtime_command"|*"/$runtime_command "*) ;;
            *"/$runtime_dir"*) ;;
            *) continue ;;
        esac
        printf '%s\n' "$pid"
    done
}

# Ports the runtime publishes, with the pid each lock names. A lock is written
# before the daemon answers, so its port is trusted only after /health agrees.
lock_pid() { json_scalar "$(cat "$1")" pid; }
lock_port() { json_scalar "$(cat "$1")" port; }

serving_pid_for_lock() {
    local lock="$1" pid port body
    pid="$(lock_pid "$lock")"
    port="$(lock_port "$lock")"
    if [ -z "$port" ]; then
        return 0
    fi
    body="$(http_get "http://127.0.0.1:$port/health" 3)"
    if [ -n "$body" ] && [ "$(json_scalar "$body" pid)" = "$pid" ]; then
        printf '%s' "$pid"
    fi
}

serving_pids_all() {
    local variant lock
    { for variant in $(selected_variants); do
        while IFS= read -r lock; do
            [ -n "$lock" ] || continue
            serving_pid_for_lock "$lock"
            printf '\n'
        done <<EOF
$(variant_instance_locks "$variant")
EOF
    done | tr '\n' ' ' | sed -e 's/  */ /g' -e 's/^ //' -e 's/ $//'; } || true
}

http_get() {
    local url="$1" timeout="${2:-5}"
    [ "$CAIRNLY_HAVE_CURL" = "1" ] || return 0
    curl -sS -o - --connect-timeout "$timeout" --max-time "$((timeout + 4))" "$url" 2>/dev/null || true
}

# curl_probe <host> <port> <timeout> -> "exit-code|time_connect|stderr"
#
# One probe answers several questions at once: curl's exit code distinguishes DNS
# failure (6) from a refused or unreachable connection (7), a timeout (28) and a
# certificate problem (60); the connect time is the handshake measurement that
# predicts whether Cairnly can talk to the service, and the message says which of the
# two it was.
curl_probe() {
    local host="$1" port="$2" timeout="${3:-4}" err rc=0 connect=""
    [ "$CAIRNLY_HAVE_CURL" = "1" ] || { printf '127|-|curl is not installed'; return 0; }
    err="$(mktemp "$CAIRNLY_WORK_DIR/curl.XXXXXX")"
    connect="$(curl -sS -o /dev/null --connect-timeout "$timeout" --max-time "$((timeout + 4))" \
        -w '%{time_connect}' "https://$host:$port/" 2>"$err")" || rc=$?
    printf '%s|%s|%s' "$rc" "${connect:-0}" "$(tr '\n' ' ' <"$err" | tr -d '|' | sed -e 's/[[:space:]]*$//')"
    rm -f "$err"
}

# dns_lookup <host> -> the first address, or nothing. getent is the glibc tool,
# host the BSD one; neither is guaranteed on the other platform, so both are tried.
dns_lookup() {
    local host="$1" out=""
    if command -v getent >/dev/null 2>&1; then
        out="$(getent hosts "$host" 2>/dev/null | awk '{ print $1; exit }')" || true
    fi
    if [ -z "$out" ] && command -v host >/dev/null 2>&1; then
        out="$(host "$host" 2>/dev/null | awk '/has address/ { print $NF; exit }')" || true
    fi
    printf '%s' "$out"
}

http_date_to_epoch() {
    local stamp="$1"
    date -u -d "$stamp" '+%s' 2>/dev/null && return 0
    date -u -j -f '%a, %d %b %Y %H:%M:%S GMT' "$stamp" '+%s' 2>/dev/null && return 0
    return 1
}

free_space_kb() {
    { df -Pk "$1" 2>/dev/null | awk 'NR == 2 { print $4 }'; } || true
}

port_is_listening() {
    local port="$1"
    [ "$CAIRNLY_HAVE_LSOF" = "1" ] || return 1
    lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
}

port_listener_pids() {
    local port="$1"
    [ "$CAIRNLY_HAVE_LSOF" = "1" ] || return 0
    # lsof exits non-zero when it matches nothing, which is a normal answer here.
    # Under `set -e` with pipefail that would end the run mid-check.
    { lsof -nP -iTCP:"$port" -sTCP:LISTEN -F p 2>/dev/null | sed -n -e 's/^p//p' | sort -u | tr '\n' ' '; } || true
}

file_holders() {
    local path="$1"
    [ "$CAIRNLY_HAVE_LSOF" = "1" ] || return 0
    { lsof -t "$path" 2>/dev/null | sort -u | tr '\n' ' '; } || true
}

# ═══════════════════════════════════════════════════════════════════════════
#  Checks
# ═══════════════════════════════════════════════════════════════════════════

check_environment() {
    cairnly_section "Environment"
    local variant home runtime_root data_dir any=0 processes orphans
    processes="$(process_rows)"

    for variant in $(selected_variants); do
        home="$(variant_home "$variant")"
        runtime_root="$(variant_runtime_root "$variant")"
        data_dir="$(variant_data_dir "$variant")"
        app_name="$(variant_app_name "$variant")"
        runtime_command="$(variant_runtime_command "$variant")"

        if [ ! -d "$home" ]; then
            add_finding "env.absent.$variant" info "$(printf '%s is not installed (%s does not exist)' "$app_name" "$home")"
            continue
        fi
        any=$((any + 1))
        local disk
        disk="$(free_space_kb "$data_dir" 2>/dev/null || true)"
        if [ -z "$disk" ]; then
            disk="$(free_space_kb "$home" 2>/dev/null || true)"
        fi
        add_finding "env.present.$variant" info \
            "$(printf '%s is installed' "$app_name")" \
            "$(printf 'home:    %s\nruntime: %s\ndata:    %s' "$home" "$runtime_root" "$data_dir")"

        if [ -n "$disk" ] && [ "$disk" -lt 2097152 ]; then
            add_finding "env.disk.$variant" warn \
                "$(printf 'Less than 2 GB free where %s keeps its data' "$app_name")" \
                "$(printf '%s KB available on the volume holding %s' "$disk" "$data_dir")" \
                'A runtime that cannot write its database fails the same way as one that cannot start.' \
                'Free space on that volume, then restart Cairnly.'
        fi

        if [ ! -d "$data_dir" ]; then
            add_finding "env.datadir.$variant" info \
                "$(printf '%s has no data directory yet' "$app_name")" \
                "$(printf '%s does not exist, so the runtime has never finished a first start.' "$data_dir")"
        fi

        local app_pids runtime_pids
        app_pids="$(variant_app_pids "$variant" "$processes" | tr '\n' ' ')"
        runtime_pids="$(variant_runtime_pids "$variant" "$processes" | tr '\n' ' ')"
        if [ -z "$app_pids" ]; then
            add_finding "env.app.notrunning.$variant" info "$(printf '%s is not running' "$app_name")"
        else
            add_finding "env.app.running.$variant" ok \
                "$(printf '%s is running' "$app_name")" \
                "$(printf 'pid(s): %s' "$(printf '%s' "$app_pids" | sed -e 's/ $//')")"
        fi
        if [ -n "$runtime_pids" ]; then
            add_finding "env.runtime.running.$variant" ok \
                "$(printf 'A %s runtime is running' "$app_name")" \
                "$(printf 'pid(s): %s' "$(printf '%s' "$runtime_pids" | sed -e 's/ $//')")"
        fi
    done

    if [ "$any" -eq 0 ]; then
        add_finding 'env.none' fail 'No Cairnly install was found' \
            "$(printf 'Neither %s nor %s nor %s exists.' "$HOME/.cairnly" "$HOME/.cairnly-beta" "$HOME/.cairnly-dev")" \
            'The desktop app either was never installed for this user, or was installed for a different account.' \
            'Install Cairnly, or run this as the user who did.'
    fi

    # Inherited environment: a proxy without a loopback bypass here breaks the
    # runtime while a raw TCP test looks perfect, and nothing shows it in a UI.
    local inherited proxy_value no_proxy
    inherited="$(env | select_inherited_network_variable)"
    if [ -n "$inherited" ]; then
        add_finding 'env.inherited' info 'Network variables this script was handed' \
            "$inherited" \
            'The app inherits these from whatever started it, so they apply to the runtime too.' \
            'Unset the ones that should not apply, or start Cairnly from a shell that does not export them.'
    fi
    if [ "$(printf '%s\n' "$inherited" | grep -ci '_proxy=' || true)" -gt 0 ]; then
        proxy_value="$(printf '%s\n' "$inherited" | grep -i '_proxy=' | head -1 | sed -e 's/^[^=]*=//')"
        no_proxy="$(printf '%s\n' "$inherited" | grep -i '^no_proxy=' | head -1 | sed -e 's/^[^=]*=//')"
        if [ "$(proxy_bypasses_loopback "$no_proxy")" != "true" ]; then
            add_finding 'env.proxy.loopback' warn \
                'A proxy is set without a loopback bypass' \
                "$(printf 'proxy:    %s\nNO_PROXY: %s' "$proxy_value" "${no_proxy:-'(not set)'}")" \
                'Every client that honours these variables sends the request for the local runtime through the proxy. The runtime is healthy; the app then reports it as unreachable.' \
                'Set NO_PROXY to include 127.0.0.1, localhost and ::1 for the account that runs Cairnly, then restart it.'
        fi
    fi

    # Orphaned daemons: parent gone and serving nobody. A detached runtime has
    # always lost its parent, so the serving check is what decides - but the
    # candidates have to be runtimes. Every long-lived process whose parent exited
    # qualifies on POSIX (pid 1, for one), and the Windows original was handed the
    # runtime list to begin with.
    local live_pids serving candidates
    live_pids="$(printf '%s\n' "$processes" | awk '{ print $1 }' | tr '\n' ' ')"
    serving="$(serving_pids_all)"
    candidates="$CAIRNLY_WORK_DIR/runtime-candidates.txt"
    : >"$candidates"
    local candidate_variant lpid
    for candidate_variant in $(selected_variants); do
        for lpid in $(variant_runtime_pids "$candidate_variant" "$processes"); do
            printf '%s\n' "$processes" | awk -v want="$lpid" '$1 == want { print $1, $2 }' >>"$candidates"
        done
        while IFS= read -r lock; do
            [ -n "$lock" ] || continue
            lpid="$(lock_pid "$lock")"
            [ -n "$lpid" ] || continue
            printf '%s\n' "$processes" | awk -v want="$lpid" '$1 == want { print $1, $2 }' >>"$candidates"
        done <<EOF
$(variant_instance_locks "$candidate_variant")
EOF
    done
    sort -u "$candidates" >"$candidates.sorted"
    orphans="$(select_orphans "$(printf '%s' "$live_pids" | tr ' ' ',')" "$serving" <"$candidates.sorted")"
    if [ -n "$orphans" ]; then
        add_finding 'env.orphan' warn 'A detached runtime daemon is running but serving nobody' \
            "$(printf '%s\n' "$orphans" | awk '{ printf "pid %s (parent %s)\n", $1, $2 }')" \
            'A previous launch left its runtime behind. It holds a port and its database open, so the next launch can fail to take either.' \
            'Quit Cairnly, then stop that pid; or use --fix to have this script stop it.'
    fi
}

check_network() {
    if [ "$CAIRNLY_OPT_SKIP_NETWORK" = "1" ]; then
        cairnly_skip "Network"
        return 0
    fi
    cairnly_section "Network reachability"

    local line name host port why rc connect message ms
    while IFS='|' read -r name host port why; do
        [ -n "${name:-}" ] || continue
        local probe
        probe="$(curl_probe "$host" "$port" 4)"
        rc="$(printf '%s' "$probe" | cut -d'|' -f1)"
        connect="$(printf '%s' "$probe" | cut -d'|' -f2)"
        message="$(printf '%s' "$probe" | cut -d'|' -f3-)"

        case "$rc" in
            0)
                ms="$(printf '%s' "$connect" | awk '{ printf "%d", $1 * 1000 }')"
                if [ "$ms" -gt 2000 ]; then
                    add_finding "net.tcp.$name" warn "$(printf '%s answers slowly (%s ms)' "$name" "$ms")" \
                        "$(printf '%s:%s - TCP connect in %s ms\n%s' "$host" "$port" "$ms" "$why")" \
                        'A slow handshake to a service Cairnly needs delays every request that follows it.' \
                        'Check the route to the service; nothing on this machine is at fault.'
                else
                    add_finding "net.tcp.$name" ok "$(printf '%s is reachable (%s ms)' "$name" "$ms")"
                fi
                ;;
            6)
                add_finding "net.dns.$name" fail "$(printf '%s does not resolve' "$host")" \
                    "$(printf '%s - %s\n%s' "$host" "$message" "$why")" \
                    'DNS answered nothing for a host Cairnly needs, so no connection was ever attempted.' \
                    'Check the resolver in use and whether it can resolve this host.'
                ;;
            28)
                add_finding "net.tcp.$name" fail "$(printf '%s timed out' "$name")" \
                    "$(printf '%s:%s - no answer within 4s' "$host" "$port")" \
                    'The connection was neither refused nor answered: something on the path is dropping it.' \
                    'Check the route to the service.'
                ;;
            60|51|58)
                add_finding "net.tls.$name" warn "$(printf 'The %s certificate was rejected' "$name")" \
                    "$(printf '%s:%s - %s' "$host" "$port" "$message")" \
                    'The handshake reached a server that presented a certificate this machine does not trust, which is what an inspection proxy looks like. Python and Node do not read the macOS or system certificate store the way a browser does.' \
                    'Point SSL_CERT_FILE / REQUESTS_CA_BUNDLE / NODE_EXTRA_CA_CERTS at the corporate root, or exempt these hosts.'
                ;;
            *)
                add_finding "net.tcp.$name" fail "$(printf '%s is not reachable' "$name")" \
                    "$(printf '%s:%s - curl exit %s\n%s' "$host" "$port" "$rc" "$message")" \
                    'The connection did not complete.' \
                    'Check the network path to the service.'
                ;;
        esac
    done <<EOF
$CAIRNLY_TARGETS
EOF

    # ICMP is blocked on most corporate networks, so a failed ping proves nothing.
    # It is measured on the two targets that answer the useful questions - is the
    # gateway reachable, and is the public internet reachable - and the TCP
    # handshake above stays the measurement that matters.
    if command -v ping >/dev/null 2>&1; then
        local counted=0
        while IFS='|' read -r name host port why; do
            [ -n "${name:-}" ] || continue
            case "$name" in gateway|internet) ;; *) continue ;; esac
            counted=$((counted + 1))
            local ping_out stats replies loss avg max jitter
            ping_out="$(ping -c "$CAIRNLY_OPT_PING_COUNT" -i 1 "$host" 2>&1 || true)"
            printf '%s\n' "$ping_out" >"$CAIRNLY_WORK_DIR/ping-$name.txt"
            stats="$(parse_ping_output "$CAIRNLY_WORK_DIR/ping-$name.txt" | tr '\n' ' ')"
            # shellcheck disable=SC2086
            stats="$(ping_statistic "$CAIRNLY_OPT_PING_COUNT" $stats)"
            replies="$(printf '%s' "$stats" | awk '{ print $1 }')"
            loss="$(printf '%s' "$stats" | awk '{ print $2 }')"
            avg="$(printf '%s' "$stats" | awk '{ print $4 }')"
            jitter="$(printf '%s' "$stats" | awk '{ print $6 }')"
            if [ "$replies" = "0" ]; then
                add_finding "net.icmp.$name" info "$(printf '%s did not answer any echo request' "$name")" \
                    "$(printf '%s of %s echo requests unanswered. Companies commonly block ICMP, so this alone is not a fault.' "$CAIRNLY_OPT_PING_COUNT" "$CAIRNLY_OPT_PING_COUNT")"
            else
                add_finding "net.icmp.$name" ok "$(printf '%s echoes back (%s%% loss)' "$name" "$loss")" \
                    "$(printf 'replies %s of %s, average %s ms, jitter %s ms' "$replies" "$CAIRNLY_OPT_PING_COUNT" "$avg" "$jitter")"
            fi
        done <<EOF
$CAIRNLY_TARGETS
EOF
        [ "$counted" -gt 0 ] || true
    fi

    # Clock skew: a session token that is valid but "not yet valid" looks exactly
    # like a broken login, and only the clock explains it.
    local header server_date local_epoch server_epoch drift
    header="$(curl -sSI --connect-timeout 4 --max-time 8 "https://$(printf '%s\n' "$CAIRNLY_SERVICE_TARGETS" | grep '^gateway|' | cut -d'|' -f2)/" 2>/dev/null || true)"
    server_date="$(printf '%s\n' "$header" | awk 'tolower($1) == "date:" { $1 = ""; sub(/^ /, ""); sub(/\r$/, ""); print; exit }')"
    if [ -n "$server_date" ]; then
        local_epoch="$(date -u '+%s')"
        server_epoch="$(http_date_to_epoch "$server_date" || true)"
        if [ -n "${server_epoch:-}" ]; then
            drift=$((local_epoch - server_epoch))
            if [ "$drift" -lt 0 ]; then drift=$((-drift)); fi
            if [ "$drift" -gt 300 ]; then
                add_finding 'net.clock' warn 'This machine clock disagrees with the service' \
                    "$(printf 'local %s, service %s, difference %s s' "$(date -u '+%Y-%m-%d %H:%M:%S')" "$server_date" "$drift")" \
                    'A clock that is minutes off makes fresh session tokens look expired or not yet valid, which surfaces as a login that will not stick.' \
                    'Enable automatic date and time, then sign in again.'
            else
                add_finding 'net.clock' ok "$(printf 'The clock agrees with the service (%ss apart)' "$drift")"
            fi
        fi
    fi

    # A system proxy configured outside the environment is invisible to a shell.
    if [ "$(cairnly_platform_os)" = "macos" ] && command -v scutil >/dev/null 2>&1; then
        local proxy_dump https_enabled
        proxy_dump="$(scutil --proxy 2>/dev/null || true)"
        https_enabled="$(printf '%s\n' "$proxy_dump" | awk '/HTTPSEnable/ { print $3; exit }')"
        if [ "$https_enabled" = "1" ]; then
            local proxy_host proxy_port
            proxy_host="$(printf '%s\n' "$proxy_dump" | awk '/HTTPSProxy/ { print $3; exit }')"
            proxy_port="$(printf '%s\n' "$proxy_dump" | awk '/HTTPSPort/ { print $3; exit }')"
            add_finding 'net.proxy.system' info 'A system proxy is configured' \
                "$(printf 'HTTPSProxy %s:%s' "$proxy_host" "$proxy_port")" \
                'The desktop app follows the system proxy; command line tools follow the environment variables instead, so the two can disagree.' \
                'Add the loopback addresses to the proxy exceptions if local-runtime requests are failing.'
        fi
    fi
}

cairnly_skip() {
    cairnly_info "$1 checks skipped (--skip-network)"
}

check_ports() {
    cairnly_section "Runtime ports and health"
    local variant lock pid port body listeners
    for variant in $(selected_variants); do
        local found=0
        while IFS= read -r lock; do
            [ -n "$lock" ] || continue
            found=$((found + 1))
            pid="$(lock_pid "$lock")"
            port="$(lock_port "$lock")"
            if [ -z "$port" ]; then
                add_finding "port.lock.$variant" info "$(printf 'A lock file for %s has no port' "$variant")" "$lock"
                continue
            fi
            if [ -z "$pid" ]; then
                add_finding "port.lock.pid.$variant" warn "$(printf 'The %s runtime lock records no pid' "$variant")" "$lock"
                continue
            fi
            if ! process_exists "$pid"; then
                add_finding "port.stale.$variant" warn "$(printf 'A stale %s runtime lock points at a process that is gone' "$variant")" \
                    "$(printf 'lock: %s\npid %s is not running, port %s' "$lock" "$pid" "$port")" \
                    'The lock is read from the same folder the app reads, so a stale one can send a new launch looking for a daemon that does not exist.' \
                    'Quit Cairnly, then remove that lock; or use --fix.'
                continue
            fi
            if ! port_is_listening "$port"; then
                add_finding "port.notlistening.$variant" warn "$(printf 'The %s runtime is alive but not listening on its port' "$variant")" \
                    "$(printf 'pid %s, port %s, nothing listening' "$pid" "$port")" \
                    'The process exists but never bound its port, so every client request to it fails.' \
                    'Quit Cairnly and start it again; if it repeats, the runtime is failing during startup.'
                continue
            fi
            listeners="$(port_listener_pids "$port")"
            if [ -n "$listeners" ] && [ "$(printf '%s' "$listeners" | tr -d ' ')" != "$pid" ]; then
                add_finding "port.foreign.$variant" warn "$(printf 'Port %s is held by a different process than the lock names' "$port")" \
                    "$(printf 'lock pid %s, listening pid(s) %s' "$pid" "$listeners")" \
                    'Something else owns the port the clients are told to use.' \
                    'Stop that process, or remove the stale lock so the next launch picks a free port.'
                continue
            fi

            body="$(http_get "http://127.0.0.1:$port/health" 5)"
            if [ -z "$body" ]; then
                add_finding "port.health.$variant" fail "$(printf 'The %s runtime does not answer /health' "$variant")" \
                    "$(printf 'pid %s, port %s' "$pid" "$port")" \
                    'The daemon is listening but not serving, so it is alive without being usable.' \
                    'Quit Cairnly and start it again; the runtime log is the next place to look.'
                continue
            fi
            local gateway
            gateway="$(json_scalar "$body" gateway_reachable)"
            if [ "$gateway" = "true" ]; then
                add_finding "port.health.$variant" ok "$(printf 'The %s runtime reaches the gateway' "$variant")" \
                    "$(printf 'pid %s, port %s, gateway_reachable=true' "$pid" "$port")"
            elif [ "$gateway" = "false" ]; then
                add_finding "port.health.$variant" fail "$(printf 'The %s runtime says it cannot reach the gateway' "$variant")" \
                    "$(printf 'pid %s, port %s, gateway_reachable=false' "$pid" "$port")" \
                    'The runtime answered, so it is up. Its own probes to the service are failing.' \
                    'Compare with what this script reached above; if the script got through and the runtime did not, it is a per-process problem.'
            else
                add_finding "port.health.$variant" info "$(printf 'The %s runtime does not report gateway reachability' "$variant")" \
                    "$(printf 'pid %s, port %s' "$pid" "$port")"
            fi

            local ready
            ready="$(http_get "http://127.0.0.1:$port/ready" 5)"
            if [ -n "$ready" ] && [ "$(json_scalar "$ready" ready)" = "true" ]; then
                add_finding "port.ready.$variant" ok "$(printf 'The %s runtime reports ready' "$variant")"
            else
                add_finding "port.ready.$variant" warn "$(printf 'The %s runtime is not ready' "$variant")" \
                    "$(printf 'pid %s, port %s' "$pid" "$port")" \
                    'A runtime that is up but not ready has not finished wiring its storage, so the API refuses normal requests.' \
                    'Check the runtime log under the log root for the first error it hit.'
            fi
        done <<EOF
$(variant_instance_locks "$variant")
EOF
        if [ "$found" -eq 0 ]; then
            add_finding "port.nolock.$variant" info "$(printf 'No %s runtime lock was found' "$variant")" \
                "$(printf 'looked in %s/instances' "$(variant_runtime_root "$variant")")"
        fi
    done

    check_port_allocations
}

# The POSIX counterpart of the Windows reserved port ranges: on Linux the kernel
# hands out ephemeral ports from a range that a container or VM tool can shrink,
# and on macOS from the two portrange sysctls. A range that is too small is a real
# reason a listener cannot bind, and nothing in a connection log explains it.
check_port_allocations() {
    local first last number
    if [ "$(cairnly_platform_os)" = "linux" ] && command -v sysctl >/dev/null 2>&1; then
        local range reserved
        range="$(sysctl -n net.ipv4.ip_local_port_range 2>/dev/null || true)"
        reserved="$(sysctl -n net.ipv4.ip_local_reserved_ports 2>/dev/null || true)"
        first="$(printf '%s' "$range" | awk '{ print $1 }')"
        last="$(printf '%s' "$range" | awk '{ print $2 }')"
        if [ -n "$first" ] && [ -n "$last" ]; then
            number=$((last - first + 1))
            if [ "$number" -lt 10000 ]; then
                add_finding 'port.range.small' warn 'The ephemeral port range is unusually small' \
                    "$(printf 'net.ipv4.ip_local_port_range = %s %s (%s ports)' "$first" "$last" "$number")" \
                    'A service that needs a listening port is handed one from this range, and a range that has been narrowed can run out or avoid ports the runtime expects.' \
                    'Restore the default range, or reserve a port for Cairnly and pin it.'
            else
                add_finding 'port.range' info "$(printf 'Ephemeral ports %s-%s (%s available)' "$first" "$last" "$number")" \
                    "$(printf 'reserved: %s' "${reserved:-'(none)'}")"
            fi
        fi
    elif [ "$(cairnly_platform_os)" = "macos" ] && command -v sysctl >/dev/null 2>&1; then
        first="$(sysctl -n net.inet.ip.portrange.first 2>/dev/null || true)"
        last="$(sysctl -n net.inet.ip.portrange.last 2>/dev/null || true)"
        if [ -n "$first" ] && [ -n "$last" ]; then
            number=$((last - first + 1))
            add_finding 'port.range' info "$(printf 'Ephemeral ports %s-%s (%s available)' "$first" "$last" "$number")"
        fi
    fi
}

check_egress_contrast() {
    local variant lock
    for variant in $(selected_variants); do
        lock="$(newest_lock "$variant")"
        [ -n "$lock" ] || continue
        local pid port body reasons link_up reached signature reason_args
        pid="$(lock_pid "$lock")"
        port="$(lock_port "$lock")"
        [ -n "$port" ] || continue
        body="$(http_get "http://127.0.0.1:$port/health" 5)"
        [ -n "$body" ] || continue

        reasons="$(json_str_object "$body" reasons | sed -e 's/^[^=]*=//')"
        # Only the REMOTE facts matter: a link that is down is reported by every
        # process the same way and is not a per-process problem.
        reason_args=""
        if [ -n "$reasons" ]; then
            reason_args="$(printf '%s\n' "$reasons" | grep -v '^network_link_unavailable$' | tr '\n' ' ')"
        fi
        link_up="true"
        reached=0
        local probe_line name host tport why
        while IFS='|' read -r name host tport why; do
            [ -n "${name:-}" ] || continue
            case "$name" in gateway|internet) ;; *) continue ;; esac
            probe_line="$(curl_probe "$host" "$tport" 3)"
            if [ "$(printf '%s' "$probe_line" | cut -d'|' -f1)" = "0" ]; then
                reached=$((reached + 1))
            fi
        done <<EOF
$CAIRNLY_TARGETS
EOF

        # shellcheck disable=SC2086
        signature="$(per_process_egress_signature "$link_up" "$reached" $reason_args)"
        if [ "$signature" = "true" ]; then
            add_finding "net.egress.contrast.$variant" fail \
                "$(printf 'The %s runtime cannot reach anything while this script can' "$variant")" \
                "$(printf 'runtime pid %s answered /health but its probes failed: %s\nthis script reached %s of its targets over the same link, moments ago' "$pid" "$(printf '%s' "$reason_args" | sed -e 's/ $//')" "$reached")" \
                'The daemon fails every probe without an answer while a process started seconds later, on the same machine and the same link, gets through. Nothing about the network explains that: something local is refusing this process. The daemon inherits the fault from the app that started it, so restarting the daemon alone does not clear it.' \
                'Restart the desktop app, not just the runtime. If it keeps happening, cairnly_doctor_restart.sh retries the launch, and a per-process firewall rule covering the app and the runtime is the durable fix.'
        elif [ -n "$reason_args" ]; then
            add_finding "net.egress.mixed.$variant" warn "$(printf 'The %s runtime reports probe failures' "$variant")" \
                "$(printf 'reasons: %s' "$(printf '%s' "$reason_args" | sed -e 's/ $//')")" \
                'Some probes failed for a reason of their own - a refusal, DNS, TLS or a blocked socket - rather than the whole process being cut off.' \
                'Read the reason above; each names its own cause.'
        fi

    done
}

# The control for the daemon's failures: a process created now, on the same link.
# It is a machine-level question, not a per-variant one, so it runs once.
check_fresh_process_egress() {
    if [ "$CAIRNLY_OPT_SKIP_NETWORK" = "1" ]; then
        return 0
    fi
    [ "$CAIRNLY_HAVE_CURL" = "1" ] || return 0
    local any_variant=0 variant
    for variant in $(selected_variants); do
        if [ -n "$(newest_lock "$variant")" ]; then
            any_variant=1
            break
        fi
    done
    [ "$any_variant" = "1" ] || return 0

    fresh_process_probe >"$CAIRNLY_WORK_DIR/fresh-probe.txt"
    local rows reached deny
    rows="$(select_fresh_probe_result "$CAIRNLY_WORK_DIR/fresh-probe.txt")"
    [ -n "$rows" ] || return 0
    reached="$(printf '%s\n' "$rows" | awk '$2 == "true"' | wc -l | tr -d ' ')"
    deny="$(deny_window_open "$CAIRNLY_WORK_DIR/fresh-probe.txt")"
    if [ "$deny" = "true" ]; then
        add_finding 'net.egress.fresh' fail 'A brand new process cannot reach anything either' \
            "$(printf '%s\n' "$rows" | awk '{ printf "%s: %s\n", $1, ($2 == "true" ? "reached" : "refused") }')" \
            'Every target refused a process created just now, so the refusal is not attached to the daemon that is already running. This machine cannot get out at all right now.' \
            'Finish diagnosing the link before restarting Cairnly; another launch will not help.'
    else
        add_finding 'net.egress.fresh' info "$(printf 'A brand new process still reaches %s of its targets' "$reached")" \
            "$(printf '%s\n' "$rows" | awk '{ printf "%s: %s (%s ms)\n", $1, ($2 == "true" ? "reached" : "refused"), $3 }')"
    fi
}

# A process created now, on the same link, is the control for the daemon's
# failures. curl is used rather than the runtime's own interpreter: on POSIX the
# runtime is a single packaged binary, so unlike the Windows doctor there is no
# second copy of "the same binary" to start.
fresh_process_probe() {
    [ "$CAIRNLY_HAVE_CURL" = "1" ] || return 0
    local name host tport why probe rc connect ms
    while IFS='|' read -r name host tport why; do
        [ -n "${name:-}" ] || continue
        case "$name" in gateway|internet) ;; *) continue ;; esac
        probe="$(curl_probe "$host" "$tport" 3)"
        rc="$(printf '%s' "$probe" | cut -d'|' -f1)"
        connect="$(printf '%s' "$probe" | cut -d'|' -f2)"
        ms="$(printf '%s' "$connect" | awk '{ printf "%d", $1 * 1000 }')"
        if [ "$rc" = "0" ]; then
            printf 'PROBE\t%s\tok\t%s\n' "$host" "$ms"
        else
            printf 'PROBE\t%s\tfail\t%s\n' "$host" "$ms"
        fi
    done <<EOF
$CAIRNLY_TARGETS
EOF
}

check_desktop_log() {
    cairnly_section "Desktop app"
    local variant log errors verdict shown=0
    for variant in $(selected_variants); do
        log="$(variant_desktop_log "$variant")"
        if [ ! -f "$log" ]; then
            add_finding "app.log.missing.$variant" info "$(printf 'No desktop log for %s' "$variant")" "$log"
            continue
        fi
        shown=$((shown + 1))
        errors="$(desktop_network_error "$log")"
        if [ -n "$errors" ]; then
            local codes denied
            codes="$(printf '%s\n' "$errors" | grep -v '^last=' | tr '\n' ' ')"
            denied="$(printf '%s\n' "$errors" | awk '$1 == "ERR_NETWORK_ACCESS_DENIED" { print $2 }')"
            if [ -n "$denied" ]; then
                add_finding "app.errors.$variant" fail 'The desktop app was refused a socket in this launch' \
                    "$(printf 'Chromium codes since the current launch: %s\nlast seen: %s' "$(printf '%s' "$codes" | sed -e 's/ $//')" "$(printf '%s\n' "$errors" | awk -F= '/^last=/ { print $2 }')")" \
                    'ERR_NETWORK_ACCESS_DENIED is Chromium naming WSAEACCES-style access denial: an attempt to use a socket in a way the process is not permitted to. It is an access denial on the socket, not a dead route, which is why the runtime reports it only as connection_failed.' \
                    'Treat it as a local refusal of that process: restart the app, and if it repeats, look at per-process firewall rules.'
            else
                add_finding "app.errors.$variant" warn 'The desktop app logged network errors in this launch' \
                    "$(printf 'Chromium codes since the current launch: %s' "$(printf '%s' "$codes" | sed -e 's/ $//')")" \
                    'These are the codes the app itself recorded, which is the only place it says what it thought went wrong.' \
                    'Read them together with the runtime verdict above.'
            fi
        fi
        verdict="$(desktop_session_health "$log")"
        case "$verdict" in
            denied)
                add_finding "app.session.$variant" fail "$(printf 'The %s session is denied' "$variant")" \
                    "$(printf 'the current launch logged a refusal or an empty registry: %s' "$log")" \
                    'The app decided its own connectivity is broken.' \
                    'Restart Cairnly; if the refusal repeats, the app and the runtime both need to be allowed through whatever refuses them.'
                ;;
            healthy)
                add_finding "app.session.$variant" ok "$(printf 'The %s session reached the gateway' "$variant")"
                ;;
            *)
                add_finding "app.session.$variant" info "$(printf 'The %s session has no verdict yet' "$variant")" \
                    "$(printf 'nothing in the current launch of %s says whether it is connected' "$log")"
                ;;
        esac
    done
    if [ "$shown" -eq 0 ]; then
        cairnly_info 'No desktop log was found, so nothing here reflects what the app itself recorded.'
    fi
}

check_access() {
    cairnly_section "Files, locks and permissions"
    local variant data_dir db
    for variant in $(selected_variants); do
        data_dir="$(variant_data_dir "$variant")"
        [ -d "$data_dir" ] || continue

        db="$data_dir/cairnly.db"
        if [ ! -f "$db" ]; then
            add_finding "access.nodb.$variant" info "$(printf 'No database file yet for %s' "$variant")" "$db"
        else
            local holders foreign
            holders="$(file_holders "$db")"
            if [ -n "$holders" ]; then
                if [ "$(holder_is_serving_daemon "$(printf '%s' "$holders" | tr ' ' ',')" "$(serving_pids_all)")" = "true" ]; then
                    add_finding "access.dbheld.$variant" ok "$(printf 'The running %s runtime holds its own database' "$variant")" \
                        "$(printf '%s is open in pid(s) %s, which is the daemon serving clients' "$db" "$(printf '%s' "$holders" | sed -e 's/ $//')")"
                else
                    foreign="$holders"
                    add_finding "access.dbheld.foreign.$variant" warn "$(printf 'Something other than the %s runtime holds the database' "$variant")" \
                        "$(printf '%s is open in pid(s) %s' "$db" "$(printf '%s' "$foreign" | sed -e 's/ $//')")" \
                        'The runtime opens its database for its whole life, and it only blocks a rebuild when a different process holds it - a scanner, a backup agent or a second copy of Cairnly.' \
                        'Close that process, or exclude the data folder from the scanner, then start Cairnly again.'
                fi
            fi
        fi

        if [ ! -w "$data_dir" ]; then
            add_finding "access.notwritable.$variant" fail "$(printf '%s cannot write to its own data directory' "$variant")" \
                "$(printf '%s is not writable by %s' "$data_dir" "$(id -un)")" \
                'Nothing the runtime does - migrating, writing the database, dropping a lock - can succeed without write access here.' \
                "$(printf 'Fix the ownership or mode of %s.' "$data_dir")"
        else
            add_finding "access.writable.$variant" ok "$(printf 'The %s data directory is writable' "$variant")" "$data_dir"
        fi
    done

    # macOS quarantine is the POSIX counterpart of "the file arrived from the
    # network": an app bundle carrying it is refused by Gatekeeper, which has
    # nothing to do with the runtime.
    if [ "$(cairnly_platform_os)" = "macos" ] && command -v xattr >/dev/null 2>&1; then
        local app_path
        for variant in $(selected_variants); do
            app_path="/Applications/$(variant_app_name "$variant").app"
            [ -d "$app_path" ] || continue
            if xattr -p com.apple.quarantine "$app_path" >/dev/null 2>&1; then
                add_finding "access.quarantine.$variant" warn "$(printf '%s is quarantined' "$app_path")" \
                    'The bundle carries com.apple.quarantine, so Gatekeeper treats it as not yet approved.' \
                    'A quarantined bundle is held back by Gatekeeper regardless of what the runtime does, so this is a launch problem rather than a networking one.' \
                    'Approve it in System Settings under Privacy & Security, or reinstall it from the signed download.'
            fi
        done
    fi
}

run_checks() {
    CAIRNLY_WORK_DIR="$(mktemp -d "$(cairnly_temp_root)/cairnly-doctor.XXXXXX")"
    CAIRNLY_PS_CACHE="$CAIRNLY_WORK_DIR/ps.txt"
    # shellcheck disable=SC2064
    trap "rm -rf '$CAIRNLY_WORK_DIR'" EXIT
    if command -v lsof >/dev/null 2>&1; then CAIRNLY_HAVE_LSOF=1; fi
    # The blank lines in the table are stripped once, here, so every consumer can
    # feed a here-document without another pipeline that could fail under set -e.
    CAIRNLY_TARGETS="$(printf '%s\n' "$CAIRNLY_SERVICE_TARGETS" | grep -v '^[[:space:]]*$' || true)"

    check_environment
    check_network
    check_ports
    check_egress_contrast
    check_fresh_process_egress
    check_desktop_log
    check_access
}

# Only run when executed, so cairnly-fix.sh can source this file for the helpers it
# shares instead of keeping a second copy of the JSON, verdict and redaction code.
if [ "${BASH_SOURCE[0]:-$0}" = "$0" ]; then
    main "$@"
fi
