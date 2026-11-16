"""Todo capability provider wiring."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from local_runtime.harness.capabilities.registry import harness_capability
from local_runtime.harness.capabilities.todo.capability import RuntimeTodoCapability
from local_runtime.harness.capabilities.todo.storage import ChatTodoStorage
from pydantic_ai.capabilities import AbstractCapability


@dataclass(frozen=True)
class TodoCapabilityContext:
    storage: ChatTodoStorage | None = None
    chat: Any | None = None
    chat_service: Any | None = None
    user_id: str | None = None
    enable_subtasks: bool = False
    descriptions: Mapping[str, str] | None = None

    @classmethod
    def from_chat(
        cls,
        *,
        chat: Any,
        chat_service: Any,
        user_id: str | None,
    ) -> TodoCapabilityContext:
        return cls(chat=chat, chat_service=chat_service, user_id=user_id)

    def build_storage(self) -> ChatTodoStorage:
        if self.storage is not None:
            return self.storage
        if self.chat is not None:
            return ChatTodoStorage.from_chat(
                self.chat,
                chat_service=self.chat_service,
                user_id=self.user_id,
            )
        return ChatTodoStorage()


@harness_capability("todo")
def build_todo_capabilities(
    ctx: TodoCapabilityContext,
) -> Sequence[AbstractCapability[Any]]:
    storage = ctx.build_storage()
    return [
        RuntimeTodoCapability(
            storage=storage,
            enable_subtasks=ctx.enable_subtasks,
            descriptions=ctx.descriptions,
        ),
    ]
