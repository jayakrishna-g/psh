"""Owner admission for Manager-created ordinary Runtime schedules."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any

from local_runtime.manager.context import is_manager_chat_id
from local_runtime.schemas.scheduler import ScheduledTaskRow

if TYPE_CHECKING:
    from cairnly_sdk.chat import Chat

    from local_runtime.chat.sessions import SessionManager
    from local_runtime.persistence.sql.scheduler_store import SchedulerTaskStore

_OWNER_UNAVAILABLE = "Skipped — this task's Manager owner is not available."


class _ManagerSourceUnavailable(PermissionError):
    """An account switch defers a Manager task instead of reassigning it."""


async def source_owner(runtime: SessionManager, task: ScheduledTaskRow) -> str | None:
    """The source account, independently of a possibly shared workspace ID."""
    if not task.source_chat_id or not is_manager_chat_id(task.source_chat_id):
        return None
    try:
        source = await runtime.store.get_chat_by_id(task.source_chat_id)
        user_id, _ = await runtime.auth.effective_identity()
        _, workspace_id = await runtime.store.get_chat_ownership(task.source_chat_id)
        workspace = await runtime.workspace_store.get(workspace_id)
        manager = runtime.manager_thread
        if (source.user_id != user_id or source.chat_id != manager.chat_id(user_id)
                or source.metadata.get("cairnly_internal_purpose") != "manager"
                or workspace.workspace_key != "cairnly-internal:manager"):
            raise _ManagerSourceUnavailable()
        await manager._exclusive_workspace(user_id, task.workspace_id, require_feature=False)
    except (KeyError, PermissionError):
        raise _ManagerSourceUnavailable() from None
    return user_id


async def defer_manager_source(
    runtime: SessionManager, store: SchedulerTaskStore, task: ScheduledTaskRow,
) -> bool:
    try:
        await source_owner(runtime, task)
    except _ManagerSourceUnavailable:
        await store.record_skip(task.id, error=_OWNER_UNAVAILABLE)
        return True
    return False


async def run_for_source_owner(
    runtime: SessionManager, store: SchedulerTaskStore, task: ScheduledTaskRow,
    run: Callable[[], Awaitable[None]],
) -> None:
    if await defer_manager_source(runtime, store, task):
        return
    try:
        await run()
    except _ManagerSourceUnavailable:
        await store.record_skip(task.id, error=_OWNER_UNAVAILABLE)


async def create_scheduled_chat(
    runtime: SessionManager, task: ScheduledTaskRow, workspace_id: str, preferences: dict[str, Any], title: str,
) -> Chat:
    owner = await source_owner(runtime, task)
    owner_args: dict[str, Any] = {}
    if owner is not None:
        async def admit_manager_source() -> None:
            if await source_owner(runtime, task) != owner:
                raise _ManagerSourceUnavailable()

        owner_args = {"user_id": owner, "admission_policy": admit_manager_source}
    return await runtime.chat_repository.create_chat(
        workspace_id=workspace_id, title=title, composer_preferences=preferences, **owner_args,
    )
