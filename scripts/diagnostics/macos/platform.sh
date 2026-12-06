#!/usr/bin/env bash
#
# macOS platform hooks for the Cairnly diagnostics. Sourced by cairnly-doctor.sh's
# cairnly_platform_init, and only ever sourced - it defines overrides and returns.
#
# Packaged layout: this file sits beside the common scripts, flat, after
# desktop-diagnostics-payload.cjs stages the platform set into
# <resources>/diagnostics/macos. Repository layout: common/ sources it from
# ../macos/platform.sh, which cairnly_platform_init derives from uname.
#
# bash 3.2 dialect - macOS is the floor for everything in the diagnostics.

# hold_window_open stays the no-op: Terminal itself keeps the window of a
# .command open after the script exits, so a prompt here would be an extra
# keypress for nothing. The default from cairnly-doctor.sh already does nothing;
# restating it keeps this file the visible home of the decision.

# macOS launches by bundle, best effort. When nothing is found the user is told
# to start it themselves rather than the script silently claiming it
# relaunched something.
cairnlyf_launch() {
    local app_name
    app_name="$(variant_app_name "$CAIRNLYF_VARIANT")"
    if [ -d "/Applications/$app_name.app" ]; then
        open -a "/Applications/$app_name.app"
        return 0
    fi
    printf '  Cannot find /Applications/%s.app. Start Cairnly yourself.\n' "$app_name"
    return 1
}
