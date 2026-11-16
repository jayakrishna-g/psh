"""Chat-backed todo storage for pydantic-ai-todo."""

from __future__ import annotations

import asyncio
from typing import Any, Literal

import structlog
from pydantic_ai_todo import Todo

logger = structlog.get_logger(__name__)

_CHAT_TODO_LOCKS: dict[tuple[int, str, str], asyncio.Lock] = {}


class ChatTodoStorage:
    """Chat-bound todo storage for ``pydantic-ai-todo``.

    The class intentionally implements both storage shapes from
    ``pydantic-ai-todo``:

    - sync ``todos`` property, used by dynamic instructions and simple tests;
    - async CRUD methods, used by the actual todo tools so writes persist
      immediately to ``chat.extra["todos"]``.
    """

    def __init__(
        self,
        initial: list[Todo] | None = None,
        *,
        chat_service: Any | None = None,
        chat_id: str | None = None,
        user_id: str | None = None,
    ) -> None:
        self._todos: list[Todo] = list(initial or [])
        self._chat_service = chat_service
        self._chat_id = chat_id
        self._user_id = user_id
        self._persist_lock = asyncio.Lock()
        self._last_persisted_dump = self.dump()

    @property
    def todos(self) -> list[Todo]:
        return self._todos

    @todos.setter
    def todos(self, value: list[Todo]) -> None:
        self._todos = list(value)

    @classmethod
    def from_chat_extra(
        cls,
        extra: dict[str, Any] | None,
        *,
        chat_service: Any | None = None,
        chat_id: str | None = None,
        user_id: str | None = None,
    ) -> ChatTodoStorage:
        raw = (extra or {}).get("todos")
        todos = _todos_from_raw(raw)
        return cls(
            todos,
            chat_service=chat_service,
            chat_id=chat_id,
            user_id=user_id,
        )

    @classmethod
    def from_chat(
        cls,
        chat: Any,
        *,
        chat_service: Any | None = None,
        user_id: str | None = None,
    ) -> ChatTodoStorage:
        return cls.from_chat_extra(
            getattr(chat, "extra", None),
            chat_service=chat_service,
            chat_id=getattr(chat, "chat_id", None),
            user_id=user_id,
        )

    def dump(self) -> list[dict[str, Any]]:
        """Serialize for persistence into ``chat.extra["todos"]``."""
        return [t.model_dump(mode="python") for t in self._todos]

    async def get_todos(self) -> list[Todo]:
        return list(self._todos)

    async def set_todos(self, todos: list[Todo]) -> None:
        async with self._shared_chat_lock():
            self._todos = list(todos)
            await self._persist_current_locked()

    async def get_todo(self, id: str) -> Todo | None:
        return next((todo for todo in self._todos if todo.id == id), None)

    async def add_todo(self, todo: Todo) -> Todo:
        async with self._shared_chat_lock():
            await self._refresh_from_chat_locked()
            self._todos = [*self._todos, todo]
            await self._persist_current_locked()
        return todo

    async def update_todo(
        self,
        id: str,
        *,
        content: str | None = None,
        status: Literal["pending", "in_progress", "completed", "blocked"] | None = None,
        active_form: str | None = None,
        parent_id: str | None = None,
        depends_on: list[str] | None = None,
    ) -> Todo | None:
        updates: dict[str, Any] = {}
        if content is not None:
            updates["content"] = content
        if status is not None:
            updates["status"] = status
        if active_form is not None:
            updates["active_form"] = active_form
        if parent_id is not None:
            updates["parent_id"] = parent_id
        if depends_on is not None:
            updates["depends_on"] = depends_on

        async with self._shared_chat_lock():
            await self._refresh_from_chat_locked()
            for index, todo in enumerate(self._todos):
                if todo.id != id:
                    continue
                updated = todo.model_copy(update=updates)
                self._todos = [
                    *self._todos[:index],
                    updated,
                    *self._todos[index + 1 :],
                ]
                await self._persist_current_locked()
                return updated
        return None

    async def remove_todo(self, id: str) -> bool:
        async with self._shared_chat_lock():
            await self._refresh_from_chat_locked()
            next_todos = [todo for todo in self._todos if todo.id != id]
            if len(next_todos) == len(self._todos):
                return False
            self._todos = next_todos
            await self._persist_current_locked()
            return True

    async def persist_if_changed(
        self,
        previous_dump: list[dict[str, Any]] | None = None,
    ) -> None:
        current_dump = self.dump()
        if previous_dump is not None and current_dump == previous_dump:
            return
        if current_dump == self._last_persisted_dump:
            return
        await self._persist_dump(current_dump)

    async def _persist_dump(self, current_dump: list[dict[str, Any]]) -> None:
        if self._chat_service is None or self._chat_id is None or self._user_id is None:
            self._last_persisted_dump = current_dump
            return
        async with self._shared_chat_lock():
            await self._persist_current_locked()

    def _shared_chat_lock(self) -> asyncio.Lock:
        if self._chat_id is None or self._user_id is None:
            return self._persist_lock
        loop = asyncio.get_running_loop()
        key = (id(loop), self._chat_id, self._user_id)
        lock = _CHAT_TODO_LOCKS.get(key)
        if lock is None:
            lock = asyncio.Lock()
            _CHAT_TODO_LOCKS[key] = lock
        return lock

    async def _refresh_from_chat_locked(self) -> None:
        if self._chat_service is None or self._chat_id is None or self._user_id is None:
            return
        get_chat = getattr(self._chat_service, "get_chat", None)
        if not callable(get_chat):
            return
        chat = await get_chat(self._chat_id, self._user_id)
        self._todos = _todos_from_raw((getattr(chat, "extra", None) or {}).get("todos"))
        self._last_persisted_dump = self.dump()

    async def _persist_current_locked(self) -> None:
        latest_dump = self.dump()
        if latest_dump == self._last_persisted_dump:
            return
        if self._chat_service is None or self._chat_id is None or self._user_id is None:
            self._last_persisted_dump = latest_dump
            return
        await self._chat_service.update_chat(
            self._chat_id,
            self._user_id,
            extra_updates={"todos": latest_dump},
        )
        self._last_persisted_dump = latest_dump


def _todos_from_raw(raw: Any) -> list[Todo]:
    todos: list[Todo] = []
    if isinstance(raw, list):
        for entry in raw:
            if not isinstance(entry, dict):
                logger.warning("Skipping malformed todo row", reason="not_dict")
                continue
            try:
                todos.append(Todo.model_validate(entry))
            except Exception as exc:
                logger.warning("Skipping malformed todo row", error=str(exc))
    return todos
