"""State every part of :class:`AppScheduler` shares."""

from __future__ import annotations

import asyncio
import threading
from typing import TYPE_CHECKING, Any

from apscheduler.schedulers.asyncio import AsyncIOScheduler

from local_runtime.scheduler.constants import DEFAULT_STARTUP_GRACE
from local_runtime.scheduler.contracts import _Declaration, _Run

if TYPE_CHECKING:
    from local_runtime.scheduler.session import _Session


class AppSchedulerBase:
    """The state every part of :class:`AppScheduler` shares: APScheduler, the
    declarations, the session and the watchdog's bookkeeping."""

    def __init__(self) -> None:
        # Built now, configured later: decorators run at import time, long
        # before the data dir and the user's timezone are known. Declarations
        # wait in ``_declarations`` and reach APScheduler in start().
        self._aps_options: dict[str, Any] = {"timezone": "UTC"}
        self._scheduler = AsyncIOScheduler(**self._aps_options)
        self._scheduler_used = False
        self._declarations: dict[str, _Declaration] = {}
        self._configured = False
        self._last_nudge: dict[str, float] = {}
        self._startup_grace = DEFAULT_STARTUP_GRACE
        #: Guards the session swap, the stuck list and the nudge debounce.
        self._lock = threading.Lock()
        self._session: _Session | None = None
        #: Sessions a blocking job froze: stopped, their thread still alive.
        self._stuck: list[_Session] = []
        self._stalled = False
        self._watchdog: asyncio.TimerHandle | None = None
        self._watching = False
        self._prune_orphans_at_start = True
        #: Whether the scheduler is meant to be running: set by start(),
        #: cleared by shutdown(), both under ``_lock``. What lets the watchdog
        #: tell a session that died from one that was stopped.
        self._wanted = False
        #: Sessions started in place of dead ones since one last started
        #: properly, and the earliest (monotonic) time for the next.
        self._revivals = 0
        self._revive_after = 0.0
        #: Runs abandoned with a session whose replacement could not start:
        #: their timeouts are recorded by the next session that does.
        self._carried_over: list[_Run] = []

    if TYPE_CHECKING:
        # Provided by the classes that compose the full service.
        @property
        def running(self) -> bool: ...
        def _add(self, job_id: str, declaration: _Declaration) -> bool: ...
        def _record_timeout(self, run: _Run, elapsed: float, *, log: bool = True) -> None: ...
        def _arm_watchdog(self) -> None: ...
        def _disarm_watchdog(self) -> None: ...
        def _start_session(
            self,
            *,
            grace_seconds: float,
            carried: list[_Run],
            queued: dict[str, tuple[float, bool]],
            unattended: bool = False,
            only_if_wanted: bool = False,
        ) -> _Session | None: ...
