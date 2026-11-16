"""``ModeProfile`` — Pydantic model + per-mode profile invariants."""

from __future__ import annotations

import pytest
from local_runtime.harness.modes import (
    DANGEROUS_EDIT_PROFILE,
    EDIT_PROFILE,
    PLAN_PROFILE,
    PROFILE_BY_MODE,
    ModeProfile,
    resolve_profile,
)
from pydantic import ValidationError


def test_three_profiles_are_registered() -> None:
    assert set(PROFILE_BY_MODE.keys()) == {"edit", "plan", "dangerous-edit"}
    assert PROFILE_BY_MODE["edit"] is EDIT_PROFILE
    assert PROFILE_BY_MODE["plan"] is PLAN_PROFILE
    assert PROFILE_BY_MODE["dangerous-edit"] is DANGEROUS_EDIT_PROFILE


def test_edit_profile_invariants() -> None:
    assert EDIT_PROFILE.include_execute is True
    assert EDIT_PROFILE.hide_mutating_tools is False
    assert EDIT_PROFILE.require_write_approval is True
    assert EDIT_PROFILE.require_execute_approval is True
    assert EDIT_PROFILE.use_permission_evaluator is True
    # Edit mode follows plans but doesn't author them.
    assert EDIT_PROFILE.expose_plan_writer is False


def test_plan_profile_invariants() -> None:
    assert PLAN_PROFILE.include_execute is True
    assert PLAN_PROFILE.hide_mutating_tools is True
    # Approval flags are off in plan because mutating tools are filtered and
    # execute is constrained by the read-only evaluator.
    assert PLAN_PROFILE.require_write_approval is False
    assert PLAN_PROFILE.require_execute_approval is False
    # Reads can still be denied via the evaluator.
    assert PLAN_PROFILE.use_permission_evaluator is True
    # Plan mode is the only mode that authors plans.
    assert PLAN_PROFILE.expose_plan_writer is True


def test_dangerous_edit_profile_invariants() -> None:
    """Dangerous-edit means *no policy*: no approval flags, no evaluator."""
    assert DANGEROUS_EDIT_PROFILE.include_execute is True
    assert DANGEROUS_EDIT_PROFILE.hide_mutating_tools is False
    assert DANGEROUS_EDIT_PROFILE.require_write_approval is False
    assert DANGEROUS_EDIT_PROFILE.require_execute_approval is False
    assert DANGEROUS_EDIT_PROFILE.use_permission_evaluator is False
    assert DANGEROUS_EDIT_PROFILE.expose_plan_writer is False


def test_profile_is_frozen() -> None:
    """Profiles are immutable — assigning to a field raises."""
    with pytest.raises(ValidationError):
        EDIT_PROFILE.include_execute = False


def test_profile_validation_rejects_unknown_mode() -> None:
    with pytest.raises(ValidationError):
        ModeProfile(
            name="bogus",
            prompt_filename="x.md.j2",
            include_execute=True,
            hide_mutating_tools=False,
            require_write_approval=False,
            require_execute_approval=False,
            use_permission_evaluator=False,
            expose_plan_writer=False,
        )


def test_resolve_profile_falls_back_to_edit() -> None:
    assert resolve_profile(None) is EDIT_PROFILE
    assert resolve_profile("") is EDIT_PROFILE
    assert resolve_profile("nonsense") is EDIT_PROFILE
    assert resolve_profile("plan") is PLAN_PROFILE
    assert resolve_profile("dangerous-edit") is DANGEROUS_EDIT_PROFILE
