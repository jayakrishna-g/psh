"""Bounded foreground waits for delegated subagents, like ``execute``.

Every ``subagent`` call starts its child in the task registry, so the child has a
handle, a Tasks row and Stop from the start, and waits for it a bounded time.
The wait ends when:

- the child finishes: its result is the tool result;
- the user stops it: the parent hears that the user stopped it;
- the child asks the parent a question: the question is the tool result;
- the deadline passes, or the user sends it to the background.

In the last two cases the child is handed off: it leaves the turn and the
parent is subscribed, so the child's exit and any later question wake it.
"""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from typing import Literal

from local_runtime.harness.terminal_policy import FOREGROUND_TIMEOUT_SECONDS

# The same budget as a foreground command.
SUBAGENT_FOREGROUND_TIMEOUT_SECONDS = FOREGROUND_TIMEOUT_SECONDS

Outcome = Literal["finished", "question", "background"]


@dataclass(eq=False)
class ForegroundSubagent:
    """One child the parent is waiting for inside its ``subagent`` call."""

    task_id: str
    chat_id: str | None
    # Without a task listener nobody could be told when a handed-off child
    # ends or asks, so such a parent waits for the result instead.
    can_background: bool
    timeout: float | None
    started_at: float = field(default_factory=time.time)
    loop: asyncio.AbstractEventLoop = field(default_factory=asyncio.get_running_loop)
    background_requested: asyncio.Event = field(default_factory=asyncio.Event)
    question_asked: asyncio.Event = field(default_factory=asyncio.Event)
    finished: asyncio.Event = field(default_factory=asyncio.Event)
    handed_off: bool = False

    def background_in(self) -> float | None:
        if self.timeout is None:
            return None
        return max(0.0, self.timeout - (time.time() - self.started_at))


_waiting: dict[str, ForegroundSubagent] = {}


def begin(task_id: str, chat_id: str | None, *, can_background: bool) -> ForegroundSubagent:
    record = ForegroundSubagent(
        task_id=task_id,
        chat_id=chat_id,
        can_background=can_background,
        timeout=SUBAGENT_FOREGROUND_TIMEOUT_SECONDS if can_background else None,
    )
    _waiting[task_id] = record
    return record


def end(record: ForegroundSubagent) -> None:
    if _waiting.get(record.task_id) is record:
        del _waiting[record.task_id]
    record.finished.set()


def request_background(chat_id: str, task_id: str) -> ForegroundSubagent | None:
    """The user's "Send to background", for a child of this chat only."""
    record = _waiting.get(task_id)
    if record is None or record.chat_id != chat_id or not record.can_background:
        return None
    record.loop.call_soon_threadsafe(record.background_requested.set)
    return record


def accepts_questions(task_id: str) -> bool:
    """Whether the parent can answer: false while it waits with no handoff."""
    record = _waiting.get(task_id)
    return record is None or record.can_background


def notify_question(task_id: str) -> None:
    """A child's ``ask_parent`` ends its parent's foreground wait."""
    record = _waiting.get(task_id)
    if record is not None:
        record.loop.call_soon_threadsafe(record.question_asked.set)


async def wait_for_outcome(record: ForegroundSubagent, task: asyncio.Task) -> Outcome:
    """Wait for the child, a question, the deadline or a background request.

    The child is awaited through ``asyncio.wait``, so its cancellation (the
    user's Stop) never cancels the parent; the parent's own cancellation
    propagates and leaves the child to the turn's ownership.
    """
    events = {
        asyncio.ensure_future(record.background_requested.wait()): "background",
        asyncio.ensure_future(record.question_asked.wait()): "question",
    }
    try:
        done, _ = await asyncio.wait(
            {task, *events}, timeout=record.timeout, return_when=asyncio.FIRST_COMPLETED
        )
    finally:
        for waiter in events:
            waiter.cancel()
    if task in done:
        return "finished"
    if record.question_asked.is_set():
        return "question"
    return "background"
