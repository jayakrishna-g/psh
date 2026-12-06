#!/usr/bin/env bash
#
# Linux platform hooks for the Cairnly diagnostics. Sourced by cairnly-doctor.sh's
# cairnly_platform_init, and only ever sourced - it defines overrides and returns.
#
# Packaged layout: this file sits beside the common scripts, flat, after
# desktop-diagnostics-payload.cjs stages the platform set into
# <resources>/diagnostics/linux. Repository layout: common/ sources it from
# ../linux/platform.sh, which cairnly_platform_init derives from uname.
#
# bash 3.2 dialect (macOS is the floor even for the linux file: the same suite
# runs the linux probes on a mac CI box).

# The Linux terminal emulators close their window the moment the script exits,
# which is the whole reason a run appears to "flash and vanish". Prompt for a
# key before returning, so the report stays readable.
#
# Gated on stdin being a terminal: a pipeline, a CI job or the test suite has
# no terminal, so this prints nothing and returns immediately rather than
# blocking on a prompt nobody can answer. Reads from /dev/tty for the same
# reason the other prompts do - the launcher is writing its transcript through
# a pipe by then.
hold_window_open() {
    [ -t 0 ] || return 0
    printf '\n  Press Enter to close this window.\n'
    read -r _ </dev/tty 2>/dev/null || true
    return 0
}

# The relaunch must not die with the window the script ran in. nohup alone is
# not enough: the app stays in the terminal's session and foreground process
# group, so a closing window HUPs it, and whether it survives depends on the
# signal disposition surviving exec - Electron installs its own SIGHUP
# handling and quits gracefully (observed: render-process-gone clean-exit at
# window close), so the nohup shield is gone by then. setsid puts the app in a
# new session with no controlling terminal, where the terminal's hangup cannot
# reach it at all. nohup+disown stays as the floor for a box without setsid.
cairnlyf_launch_detached() {
    if command -v setsid >/dev/null 2>&1; then
        setsid "$@" >/dev/null 2>&1 &
    else
        nohup "$@" >/dev/null 2>&1 &
        disown
    fi
    return 0
}

# Linux launches by command name, best effort. When nothing is found the user
# is told to start it themselves rather than the script silently claiming it
# relaunched something. The packaged executable is the electron-builder package
# name (variant_command_name), which lives at /usr/bin/<name> and in the
# .desktop file - not a munging of the display name.
cairnlyf_launch() {
    local command_name
    command_name="$(variant_command_name "$CAIRNLYF_VARIANT")"
    if command -v "$command_name" >/dev/null 2>&1; then
        cairnlyf_launch_detached "$command_name"
        return 0
    fi
    if command -v gtk-launch >/dev/null 2>&1 && gtk-launch "$command_name" >/dev/null 2>&1; then
        return 0
    fi
    printf '  Cannot find a %s launcher. Start Cairnly yourself.\n' "$command_name"
    return 1
}
