"""Cooperative limits for saved-history retrieval, including its thread lifetime."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field
from threading import Event
from time import monotonic
from typing import Any

from local_runtime.runtime.cancellation import join_owned_task

SEARCH_SECONDS = 5.0


class TranscriptQueryError(ValueError):
    """A query or ref the model can correct."""


class TranscriptTimeLimit(TranscriptQueryError):
    """The cooperative deadline passed; matches found so far may still be shown."""


@dataclass
class SearchWork:
    cancelled: Event = field(default_factory=Event)
    deadline: float = field(default_factory=lambda: monotonic() + SEARCH_SECONDS)

    def interrupted(self) -> bool:
        return self.cancelled.is_set() or monotonic() >= self.deadline

    def check_cancelled(self) -> None:
        if self.cancelled.is_set():
            raise TranscriptQueryError("Transcript retrieval was cancelled.")

    def check(self) -> None:
        self.check_cancelled()
        if monotonic() >= self.deadline:
            raise TranscriptTimeLimit(
                "Transcript retrieval reached its time limit; narrow the search."
            )


async def run_retrieval(function: Callable[..., str], *args: Any, **kwargs: Any) -> str:
    """Stop and join the worker before a cancelled tool call returns.

    Cancelling to_thread alone only abandons its result. The same work token
    reaches file reads, matching and SQLite so cleanup actually drains it.
    """
    work = SearchWork()
    task = asyncio.create_task(asyncio.to_thread(function, *args, _work=work, **kwargs))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError as cancelled:
        work.cancelled.set()
        try:
            # The shared join shields AnyIO's repeated cancellation as well as
            # Task.cancel(), so waiting for the worker suspends rather than spins.
            await join_owned_task(task)
        except BaseException as error:
            raise cancelled from error
        raise
