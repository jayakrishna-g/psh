"""Runtime-owned preferences for unattended questions: Auto mode and goal runs."""

from __future__ import annotations

from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, StrictBool

from local_runtime.customization.preferences_file import PreferencesFile


class AutoModePreferences(BaseModel):
    model_config = ConfigDict(extra="forbid")

    #: Off, as it was before this MR. A turn that runs unattended -- Auto mode,
    #: or a goal round -- arguably should not stop at a question nobody is
    #: there to answer, and turning this on is what makes that happen. But an
    #: off-to-on default for unattended questions is its own decision, and
    #: landing it inside a change about the command floor would leave neither
    #: attributable; it belongs in an MR that is about it.
    #:
    #: What this MR does change is the *scope*: `timeout_for` now applies to a
    #: goal round as well as an Auto-mode turn, so whoever flips the default
    #: gets both. Command approvals are unaffected and still wait.
    question_timeout_enabled: StrictBool = False
    question_timeout_seconds: int = Field(default=300, strict=True, ge=10, le=86400)

    def timeout_for(self, applies: bool) -> int | None:
        if applies and self.question_timeout_enabled:
            return self.question_timeout_seconds
        return None


class AutoModePreferencesStore(PreferencesFile[AutoModePreferences]):
    def __init__(self, data_root: Path) -> None:
        super().__init__(data_root / "auto-mode-preferences.json", AutoModePreferences)


def question_timeout_for(
    data_root: Path, *, auto_mode: bool, goal_running: bool = False
) -> int | None:
    """How long an agent question may wait before the turn carries on, or None.

    Two kinds of turn run without someone watching each step: an Auto-mode
    turn, and a turn a running goal takes. Either one uses the setting; a
    goal does not switch on Auto mode's permission behaviour to get it, so
    command approvals still wait for the user.
    """

    applies = auto_mode or goal_running
    if not applies:
        return None
    try:
        return AutoModePreferencesStore(data_root).read().timeout_for(applies)
    except (OSError, ValueError):
        # Invalid optional preferences must leave questions waiting for the user.
        return None
