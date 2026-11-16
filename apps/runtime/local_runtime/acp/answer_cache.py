"""Answers that take an agent start to get, kept so the composer never waits twice.

An agent's model list and settings change rarely, but asking for them starts
the agent (seconds). Once an answer is here it is served from then on: past
its age it is still served, and a fresh one is fetched in the background for
the next caller. Only the first ask for a key (or an explicit ``fresh`` one,
as Settings' check makes) waits for the agent.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable, Hashable
from typing import Any

import structlog

logger = structlog.get_logger(__name__)


class AnswerCache[T]:
    def __init__(self, max_age: float) -> None:
        self.max_age = max_age
        self._answers: dict[Hashable, tuple[float, T]] = {}
        # One load per key at a time: concurrent askers share it.
        self._loading: dict[Hashable, asyncio.Task[T]] = {}

    async def get(
        self, key: Hashable, load: Callable[[], Awaitable[T]], *, fresh: bool = False
    ) -> T:
        kept = self._answers.get(key)
        if kept is not None and not fresh:
            if time.monotonic() - kept[0] >= self.max_age:
                self._load(key, load)  # for the next caller; this one is not kept waiting
            return kept[1]
        return await asyncio.shield(self._load(key, load))

    def _load(self, key: Hashable, load: Callable[[], Awaitable[T]]) -> asyncio.Task[T]:
        task = self._loading.get(key)
        if task is not None:
            return task

        async def run() -> T:
            try:
                answer = await load()
                self._answers[key] = (time.monotonic(), answer)
                return answer
            finally:
                self._loading.pop(key, None)

        task = asyncio.create_task(run())
        task.add_done_callback(_quiet)
        self._loading[key] = task
        return task

    def forget(self, matches: Callable[[Any], bool]) -> None:
        for key in [key for key in self._answers if matches(key)]:
            self._answers.pop(key, None)


def _quiet(task: asyncio.Task[Any]) -> None:
    """A background refresh that failed keeps the last answer; note why."""
    if not task.cancelled() and (error := task.exception()) is not None:
        logger.info("acp_answer_refresh_failed", error=str(error) or type(error).__name__)
