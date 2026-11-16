"""The real SessionManager goal helpers, for test doubles of the session.

The goal tests drive the real loop and goal surface by copying those methods
onto small doubles. Those methods in turn call these helpers, so every double
inherits them from here rather than each copying its own list.
"""

from __future__ import annotations

import asyncio
from typing import Any

from local_runtime.chat.sessions import SessionManager
from local_runtime.customization.goal_mode import GoalModePreferences


class GoalSessionParts:
    # No server to start a turn: Resume only re-arms, as in the SDK.
    _start_runtime_turn: Any = None

    @property
    def _goal_disarmed(self) -> dict[str, asyncio.Event]:
        return self.__dict__.setdefault("_goal_disarmed_events", {})

    @property
    def _goal_turn_pending(self) -> set[str]:
        return self.__dict__.setdefault("_goal_turn_pending_chats", set())

    # The defaults a goal is created with. A stub has no Runtime data
    # directory, and these tests are not about what is on disk, so they get
    # the built-in defaults unless a test sets `goal_defaults` itself.
    goal_defaults: Any = None

    def _goal_defaults(self) -> Any:
        return self.goal_defaults or GoalModePreferences()

    def _goal_checkin_minutes(self) -> int:
        # The real one reads the Runtime's data directory; a double has none,
        # so the dial comes from the same defaults seam as everything else.
        # The environment override is tested directly against
        # `customization.goal_mode.goal_checkin_minutes`.
        return self._goal_defaults().checkin_minutes

    _resume_goal_on_attach = SessionManager._resume_goal_on_attach
    _arm_goal = SessionManager._arm_goal
    _disarm_goal = SessionManager._disarm_goal
    _while_armed = SessionManager._while_armed
    _goal_turn = SessionManager._goal_turn
    _goal_put = SessionManager._goal_put
    _goal_notice = SessionManager._goal_notice
    _pause_goal_quietly = SessionManager._pause_goal_quietly
    _start_goal_turn = SessionManager._start_goal_turn
    claim_pending_goal_turn = SessionManager.claim_pending_goal_turn
    goal_turn_owed = SessionManager.goal_turn_owed
    pause_goal = SessionManager.pause_goal
