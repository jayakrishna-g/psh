"""The trigger engine's own thread and event loop.

Why the scheduler does not tick on the runtime's loop
-----------------------------------------------------

APScheduler's asyncio scheduler runs on whatever loop it is started on. Left
on the runtime's loop it competes with every chat for the same scheduling
quantum: its wake-ups, its due checks and its job dispatch all queue behind
whatever a turn is doing, and a turn that blocks the loop delays the trigger
with it. The application scheduler (MR !714) measured the inverse direction
of the same problem and reached the same answer -- give the scheduler a
thread with a loop of its own.

What that buys here is timing, not isolation. A scheduled run is an agent
turn: it drives ``SessionManager``, the workspace pools and the chat stream,
all of which belong to the runtime's loop and cannot move. So the split is:

* this loop decides **when** -- triggers, the wake tick, the startup grace;
* the runtime's loop does **the work**, dispatched with
  :func:`asyncio.run_coroutine_threadsafe`.

Nothing here touches the database or the session manager, so there is no
second connection and no cross-loop sharing to get wrong.

The wake tick
-------------

APScheduler sleeps until its next firing in one timed wait. On a host that
suspends, that wait may not count the time asleep, so a job whose moment
passed during sleep can sit unnoticed until the original wait would have
expired -- minutes or hours after the machine is back. Ticking the scheduler
awake once a minute bounds that to one tick, which is what makes a
``misfire_grace_time`` of *none* safe: the firing is late, but it happens.
"""

from __future__ import annotations

import asyncio
import threading
from collections.abc import Callable, Coroutine
from typing import Any

import structlog

logger = structlog.get_logger(__name__)

#: How often the trigger loop wakes APScheduler. One minute is the shortest
#: schedule a task can have, so a tick never delays a fire by a whole cadence.
TICK_SECONDS = 60.0


class TriggerLoop:
    """A daemon thread running an asyncio loop for the trigger engine."""

    __slots__ = ("_loop", "_ready", "_thread")

    def __init__(self) -> None:
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._ready = threading.Event()

    @property
    def loop(self) -> asyncio.AbstractEventLoop | None:
        return self._loop

    @property
    def running(self) -> bool:
        return self._loop is not None and not self._loop.is_closed()

    def start(self, *, timeout: float = 5.0) -> asyncio.AbstractEventLoop:
        """Start the thread and return its loop, once the loop is running.

        Waits for the loop rather than handing back one that has not started:
        a caller that immediately schedules work on it would otherwise have
        its call silently dropped.
        """
        if self.running:
            assert self._loop is not None
            return self._loop
        self._ready.clear()
        self._thread = threading.Thread(
            target=self._run, name="cairnly-task-scheduler", daemon=True
        )
        self._thread.start()
        if not self._ready.wait(timeout):
            raise RuntimeError("Scheduler trigger loop did not start")
        assert self._loop is not None
        return self._loop

    def _run(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        self._loop = loop
        loop.call_soon(self._ready.set)
        try:
            loop.run_forever()
        finally:
            # Let whatever was cancelled at stop() finish unwinding, then go.
            try:
                loop.run_until_complete(loop.shutdown_asyncgens())
            except Exception:  # pragma: no cover - defensive
                logger.debug("Trigger loop shutdown was not clean", exc_info=True)
            loop.close()
            self._loop = None

    def call(self, fn: Callable[[], Any]) -> None:
        """Run ``fn`` on the trigger loop. Returns at once; never raises."""
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(fn)
        except RuntimeError:  # loop closed between the check and the call
            logger.debug("Trigger loop went away before the call")

    def run_soon(self, coro: Coroutine[Any, Any, Any], *, timeout: float = 5.0) -> Any:
        """Run a coroutine on the trigger loop and wait for its result.

        For the few lifecycle calls that must happen *on* that loop, such as
        starting APScheduler itself.
        """
        loop = self._loop
        if loop is None or loop.is_closed():
            coro.close()
            raise RuntimeError("Scheduler trigger loop is not running")
        return asyncio.run_coroutine_threadsafe(coro, loop).result(timeout)

    def stop(self, *, timeout: float = 5.0) -> None:
        loop = self._loop
        thread = self._thread
        if loop is None or loop.is_closed():
            return
        loop.call_soon_threadsafe(loop.stop)
        if thread is not None:
            thread.join(timeout)
        self._thread = None
