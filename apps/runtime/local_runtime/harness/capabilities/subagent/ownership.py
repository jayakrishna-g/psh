"""Ownership of a parent's asynchronous children.

A parent run owns the async children it starts. Before its final answer it
waits for them, so their events still reach the open turn stream, and it
cancels them when the run fails or is cancelled. A run that pauses for tool
approval leaves its children running: they belong to the turn, the resumed run
waits for them, and the turn cancels any that remain when it ends.

Rebuilding the parent during that pause creates a new upstream task manager.
It shares the registry of the turn's children, so ``check_subagent`` and
``answer_subagent`` still reach them.

Explicitly monitored children transfer to the chat's task registry before the
parent answers, and so does a child handed off from its ``subagent`` call (see
``foreground``). They keep running across turns, retain their questions, and
are cancelled through task controls or chat teardown. Other children that ask
after the parent answers receive an immediate fallback answer.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from local_runtime.harness.capabilities.subagent import foreground
from subagents_pydantic_ai.message_bus import TaskManager
from subagents_pydantic_ai.types import TaskStatus

if TYPE_CHECKING:
    from local_runtime.harness.task_listener import BackgroundTaskListener

# Matches the locked upstream ask_parent timeout.
ASK_PARENT_TIMEOUT_SECONDS = 300.0
# The locked upstream TaskManager keeps its whole registry in these mappings.
_TASK_REGISTRY_FIELDS = ("tasks", "handles", "_cancel_events", "_answer_futures")
PARENT_UNAVAILABLE_ANSWER = (
    "The parent agent has finished its response and cannot answer. Continue "
    "with your best judgment and state any assumptions in your result."
)


def share_task_registry(source: TaskManager, task_manager: TaskManager) -> None:
    """Make ``task_manager`` use ``source``'s registry of children.

    Only the registry mappings are shared; each manager keeps its own
    configuration and any other per-instance state.
    """
    for name in _TASK_REGISTRY_FIELDS:
        shared = getattr(source, name)
        own = getattr(task_manager, name)
        if own is not shared:
            shared.update(own)
            setattr(task_manager, name, shared)


@dataclass(eq=False)
class SubAgentChildren:
    tasks: dict[asyncio.Task, tuple[TaskManager, str]] = field(default_factory=dict)
    detached_task_ids: set[str] = field(default_factory=set)
    parent_finished: bool = False
    # Every registry a child was started in, including handed-off children's.
    registries: list[TaskManager] = field(default_factory=list)

    def track(self, task: asyncio.Task, task_manager: TaskManager, task_id: str) -> None:
        self.tasks[task] = (task_manager, task_id)
        if not any(registry is task_manager for registry in self.registries):
            self.registries.append(task_manager)

    def detach_monitored(
        self, listener: BackgroundTaskListener | None, chat_id: str | None
    ) -> None:
        if listener is None or chat_id is None:
            return
        for task, (manager, task_id) in list(self.tasks.items()):
            if listener.is_monitoring(chat_id, task_id, manager):
                self._detach(task, manager, task_id)

    def detach(self, task_id: str) -> None:
        """Hand one child to the chat: the turn neither waits for nor cancels it."""
        for task, (manager, owned_id) in list(self.tasks.items()):
            if owned_id == task_id:
                self._detach(task, manager, task_id)

    def _detach(self, task: asyncio.Task, manager: TaskManager, task_id: str) -> None:
        self.detached_task_ids.add(task_id)
        handle = manager.get_handle(task_id)
        if handle is not None:
            handle.detached = True
        del self.tasks[task]

    def share_registry(self, task_manager: TaskManager) -> None:
        """Let a rebuilt parent's task manager reach every child, handed off or not."""
        for source in list(self.registries):
            share_task_registry(source, task_manager)

    def finish_parent(self) -> None:
        self.parent_finished = True
        for task_manager, task_id in self.tasks.values():
            future = task_manager.get_answer_future(task_id)
            if future is not None and not future.done():
                future.set_result(PARENT_UNAVAILABLE_ANSWER)

    async def wait(self) -> None:
        # The upstream runner records child failures on its TaskHandle.
        await asyncio.gather(*self.tasks, return_exceptions=True)

    async def cancel(self) -> None:
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)

    async def ask(self, task_manager: TaskManager, task_id: str, question: str) -> str:
        """Upstream's async ask_parent, answered at once after the parent finishes."""
        handle = task_manager.get_handle(task_id)
        # The check and the future registration are not separated by an await,
        # so finish_parent() either sees this future or this check sees it.
        if handle is None or self.parent_finished and task_id not in self.detached_task_ids:
            return PARENT_UNAVAILABLE_ANSWER
        if not foreground.accepts_questions(task_id):
            # Its parent waits for the result and could never reply.
            return PARENT_UNAVAILABLE_ANSWER
        handle.pending_question = question
        # Identifies this question: a child may ask the same text again.
        handle.question_id = getattr(handle, "question_id", 0) + 1
        handle.status = TaskStatus.WAITING_FOR_ANSWER
        future: asyncio.Future[str] = asyncio.get_running_loop().create_future()
        task_manager.set_answer_future(task_id, future)
        # A parent still waiting in its ``subagent`` call gets the question now.
        foreground.notify_question(task_id)
        try:
            return await asyncio.wait_for(future, timeout=ASK_PARENT_TIMEOUT_SECONDS)
        except TimeoutError:
            return "Error: Parent did not respond in time"
        finally:
            task_manager.clear_answer_future(task_id)
            handle.pending_question = None
            handle.status = TaskStatus.RUNNING


# The children of the run whose tools are executing. Async children inherit it.
_run_children: ContextVar[SubAgentChildren | None] = ContextVar(
    "_run_subagent_children", default=None
)
# Bound for a chat turn so children survive its approval pauses.
_turn_children: ContextVar[SubAgentChildren | None] = ContextVar(
    "_turn_subagent_children", default=None
)


@asynccontextmanager
async def own_turn_subagents() -> AsyncGenerator[None]:
    """Cancel async children still running when the turn ends."""
    children = SubAgentChildren()
    token = _turn_children.set(children)
    try:
        yield
    finally:
        try:
            _turn_children.reset(token)
        except ValueError:
            # An abandoned turn generator is finalized in another context.
            pass
        await children.cancel()
