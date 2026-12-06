"""The budget a new goal starts with.

A Runtime-wide preference (one per Space), kept in the Runtime's data
directory. Until now the only way to change a goal's bounds was to type them
on the command that created it (``/goal --rounds 40 --tokens 2M``), which
means remembering the flags every time and leaves a chat with no goal no way
to say what the next one should allow. These are the defaults a goal is
created with; the flags still win for one goal, and Resume still takes its own
``max_tokens`` for the case where a run needs more than it was given.

Nothing here can make a goal unbounded. ``max_rounds`` has a ceiling, and a
token budget that is set has a floor, because the point of the budget is that
the user gets the chat back rather than discovering the spend later.
"""

from __future__ import annotations

import os
from pathlib import Path

import structlog
from pydantic import BaseModel, ConfigDict, Field

from local_runtime.chat.goal.models import CHECKIN_MINUTES, DEFAULT_MAX_ROUNDS
from local_runtime.customization.preferences_file import PreferencesFile

logger = structlog.get_logger(__name__)

MIN_MAX_ROUNDS = 1
# A ceiling rather than a limit anyone will reach: 200 rounds is already far
# past the point where a goal that is not converging is going to.
MAX_MAX_ROUNDS = 200
# A budget below this cannot cover a single round's context, so setting it
# would produce a goal that stops before it starts.
MIN_MAX_TOKENS = 10_000
MAX_MAX_TOKENS = 100_000_000
MIN_CHECKIN_MINUTES = 1
MAX_CHECKIN_MINUTES = 600


class GoalModePreferences(BaseModel):
    """What a goal is created with when the command does not say."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    max_rounds: int = Field(
        default=DEFAULT_MAX_ROUNDS,
        strict=True,
        ge=MIN_MAX_ROUNDS,
        le=MAX_MAX_ROUNDS,
    )
    #: ``None`` is "no token budget", which is the default and what every goal
    #: had before this file existed. The round budget still bounds the run.
    max_tokens: int | None = Field(
        default=None,
        strict=True,
        ge=MIN_MAX_TOKENS,
        le=MAX_MAX_TOKENS,
    )
    checkin_minutes: int = Field(
        default=CHECKIN_MINUTES,
        strict=True,
        ge=MIN_CHECKIN_MINUTES,
        le=MAX_CHECKIN_MINUTES,
    )


class GoalModePreferencesStore(PreferencesFile[GoalModePreferences]):
    def __init__(self, data_root: Path) -> None:
        super().__init__(
            data_root / "goal-mode-preferences.json",
            GoalModePreferences,
        )


def load_goal_mode_preferences(data_root: Path) -> GoalModePreferences:
    """The saved preferences, or the defaults when the file cannot be used.

    A goal must still be creatable when this file is unreadable, so a bad file
    is one warning line and the built-in defaults -- never an error the user
    meets while trying to start work.
    """

    try:
        return GoalModePreferencesStore(data_root).read()
    except (OSError, ValueError) as exc:
        logger.warning("goal_mode_preferences_unreadable", error=str(exc)[:200])
        return GoalModePreferences()


def goal_checkin_minutes(data_root: Path) -> int:
    """Minutes of waiting before a goal's first check-in. 0 turns them off.

    The environment variable wins, because it is the explicit per-process
    override and Claude Code exposes the same dial as
    CLAUDE_CODE_GOAL_CHECKIN_MINUTES; zero means the same thing there, no
    check-ins. Otherwise Settings decides, and the built-in default is what
    applies when neither says anything.
    """

    raw = os.environ.get("CAIRNLY_GOAL_CHECKIN_MINUTES")
    if raw is None or not raw.strip():
        return load_goal_mode_preferences(data_root).checkin_minutes
    try:
        return max(0, int(raw))
    except ValueError:
        logger.warning("goal.bad_checkin_minutes", value=raw)
        return CHECKIN_MINUTES
