"""Per-mode configuration profiles.

A ``ModeProfile`` captures everything that varies between harness modes —
which Jinja2 prompt template to render, what console-toolset flags to pass,
whether to filter mutating tools, and whether to consult the permission
evaluator. The factory consults a profile rather than branching three ways
inside ``HarnessConsoleCapability``.

Three built-in profiles:

- ``EDIT_PROFILE``           — default. Writes / edits / exec require approval.
                                The permission evaluator runs (``.cairnly/permissions.json``
                                + global rules).
- ``PLAN_PROFILE``           — read-only. Mutating filesystem tools
                                (``write`` / ``edit``) are filtered
                                out pre-advertisement. ``execute`` is
                                advertised, but only safecmd-validated
                                read-only commands are allowed.
- ``DANGEROUS_EDIT_PROFILE`` — full access, no policy. Approval flags are off
                                and the permission evaluator is not loaded at
                                all. ``ToolErrorShield`` stays on as a safety net.
"""

from __future__ import annotations

from local_runtime.schemas.harness import HarnessMode, ModeProfile

EDIT_PROFILE = ModeProfile(
    name="edit",
    prompt_filename="edit.md.j2",
    include_execute=True,
    include_background=True,
    hide_mutating_tools=False,
    require_write_approval=True,
    require_execute_approval=True,
    use_permission_evaluator=True,
    expose_plan_writer=False,
)

PLAN_PROFILE = ModeProfile(
    name="plan",
    prompt_filename="plan.md.j2",
    include_execute=True,
    # Plan is read-only exploration; a long-lived background process is never
    # read-only, so hide the background tools rather than advertise ones the
    # read-only execute policy would always deny.
    include_background=False,
    hide_mutating_tools=True,
    require_write_approval=False,
    require_execute_approval=False,
    use_permission_evaluator=True,
    expose_plan_writer=True,
)

DANGEROUS_EDIT_PROFILE = ModeProfile(
    name="dangerous-edit",
    prompt_filename="dangerous-edit.md.j2",
    include_execute=True,
    include_background=True,
    hide_mutating_tools=False,
    require_write_approval=False,
    require_execute_approval=False,
    use_permission_evaluator=False,
    expose_plan_writer=False,
)


PROFILE_BY_MODE: dict[HarnessMode, ModeProfile] = {
    p.name: p
    for p in (EDIT_PROFILE, PLAN_PROFILE, DANGEROUS_EDIT_PROFILE)
}


def resolve_profile(mode: str | None) -> ModeProfile:
    """Look up a profile by mode name; fall back to ``edit`` for unknown values."""
    if mode in PROFILE_BY_MODE:
        return PROFILE_BY_MODE[mode]
    return EDIT_PROFILE
