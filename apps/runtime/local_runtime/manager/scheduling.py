"""Owner-scoped Manager access to the Runtime's ordinary scheduled tasks."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from sqlalchemy import select

from local_runtime.persistence.sql.models import ChatModel
from local_runtime.scheduled_tasks import operations
from local_runtime.schemas.scheduler import (
    ScheduledTaskCreate,
    ScheduledTaskRow,
    ScheduledTaskUpdate,
)

if TYPE_CHECKING:
    from local_runtime.manager.service import ManagerService
    from local_runtime.scheduled_tasks.service import SchedulerService

# An application scheduler job, not an agent-driven ScheduledTaskRow. Its
# identity is reserved even if an ordinary task row is supplied with that ID.
DAILY_JOB_ID = "manager.daily_rollover"


class ManagerSchedules:
    """The parent binds these methods to its receipt-tracked Manager tools.

    Scheduled tasks have no owner column. A source chat proves ownership;
    older UI-created tasks require an exclusively owned workspace. Unknown
    ownership is refused instead of exposing another account's prompts.
    """

    def __init__(self, manager: ManagerService, scheduler: SchedulerService) -> None:
        self.manager = manager
        self.scheduler = scheduler

    async def _workspace(self, user_id: str, workspace_id: str) -> None:
        await self.manager._exclusive_workspace(user_id, workspace_id)

    async def _task(self, user_id: str, task_id: str) -> ScheduledTaskRow:
        await self.manager.require_enabled(user_id)
        if task_id == DAILY_JOB_ID:
            raise PermissionError("The system daily rollover task is managed by Runtime")
        task = await operations.load_task(self.scheduler, task_id)
        await self._workspace(user_id, task.workspace_id)
        if task.source_chat_id:
            try:
                source = await self.manager.runtime.store.get_chat_by_id(task.source_chat_id)
                _, source_workspace = await self.manager.runtime.store.get_chat_ownership(task.source_chat_id)
            except KeyError:
                raise PermissionError("Scheduled task ownership cannot be verified") from None
            if source.user_id != user_id or (
                task.source_chat_id != self.manager.chat_id(user_id) and source_workspace != task.workspace_id
            ):
                raise PermissionError("Scheduled task belongs to another user or workspace")
        else:
            async with self.manager.runtime.session_factory() as session:
                owned = await session.scalar(select(ChatModel.id).where(
                    ChatModel.workspace_id == task.workspace_id, ChatModel.user_id == user_id,
                ).limit(1))
            if owned is None:
                raise PermissionError("Scheduled task ownership cannot be verified")
        await self.manager.require_enabled(user_id)
        return task

    async def list_tasks(
        self, user_id: str, *, workspace_id: str | None = None, limit: int = 50, offset: int = 0,
    ) -> dict[str, Any]:
        await self.manager.require_enabled(user_id)
        if not 1 <= limit <= 100 or offset < 0:
            raise ValueError("Task pages require limit 1 to 100 and a nonnegative offset")
        if workspace_id is not None:
            await self._workspace(user_id, workspace_id)
        visible = []
        for task in await self.scheduler.store.list(workspace_id=workspace_id):
            try:
                visible.append(await self._task(user_id, task.id))
            except (PermissionError, KeyError, operations.TaskNotFound):
                continue
        await self.manager.require_enabled(user_id)
        page = visible[offset:offset + limit]
        return {"tasks": [task.model_dump() for task in page],
                "next_offset": offset + limit if len(visible) > offset + limit else None}

    async def get_task(self, user_id: str, task_id: str) -> dict[str, Any]:
        return {"task": (await self._task(user_id, task_id)).model_dump()}

    async def create_task(self, user_id: str, body: ScheduledTaskCreate) -> dict[str, Any]:
        self.manager._mutating()
        await self._workspace(user_id, body.workspace_id)
        source = self.manager.chat_id(user_id)
        if body.source_chat_id not in {None, source}:
            raise PermissionError("Manager tasks must retain their authenticated source chat")
        # A durable source chat is required; creating a schedule must never
        # manufacture a Manager session or choose its model as a side effect.
        chat = await self.manager.runtime.store.get_chat_by_id(source)
        await self.manager.validate_manager_chat(chat)
        defaults: dict[str, Any] = {"source_chat_id": source}
        if "permission_mode" not in body.model_fields_set:
            defaults["permission_mode"] = "edit"
        mode = defaults.get("permission_mode", body.permission_mode)
        if "auto_mode" not in body.model_fields_set and mode == "edit":
            defaults["auto_mode"] = True
        task = await operations.create_task(self.scheduler, body.model_copy(update=defaults))
        await self.manager.require_enabled(user_id)
        return {"task": task.model_dump()}

    async def update_task(self, user_id: str, task_id: str, body: ScheduledTaskUpdate) -> dict[str, Any]:
        self.manager._mutating()
        await self._task(user_id, task_id)
        task = await operations.update_task(self.scheduler, task_id, body)
        await self.manager.require_enabled(user_id)
        return {"task": task.model_dump()}

    async def pause_task(self, user_id: str, task_id: str) -> dict[str, Any]:
        self.manager._mutating()
        await self._task(user_id, task_id)
        task = await operations.pause_task(self.scheduler, task_id)
        await self.manager.require_enabled(user_id)
        return {"task": task.model_dump()}

    async def resume_task(self, user_id: str, task_id: str) -> dict[str, Any]:
        self.manager._mutating()
        await self._task(user_id, task_id)
        task = await operations.resume_task(self.scheduler, task_id)
        await self.manager.require_enabled(user_id)
        return {"task": task.model_dump()}

    async def delete_task(self, user_id: str, task_id: str) -> dict[str, Any]:
        self.manager._mutating()
        await self._task(user_id, task_id)
        # Deleting automation never cascades through chats or workspace files.
        await operations.delete_task(self.scheduler, task_id)
        await self.manager.require_enabled(user_id)
        return {"task_id": task_id, "deleted": True}
