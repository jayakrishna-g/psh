"""Todo API routes."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from local_runtime.deps import ChatRepositoryDep
from local_runtime.harness.capabilities.todo.storage import ChatTodoStorage
from local_runtime.schemas.todo import TodoRecord
from cairnly_sdk.chat import ChatDomainError

router = APIRouter(
    prefix="/api/workspaces/{workspace_id}/chats",
    tags=["chats"],
)


def _todo_records_from_chat(chat: Any) -> list[TodoRecord]:
    storage = ChatTodoStorage.from_chat(chat)
    return [
        TodoRecord.model_validate(todo.model_dump(mode="python"))
        for todo in storage.todos
    ]


@router.get(
    "/{chat_id}/todos",
    response_model=list[TodoRecord],
    operation_id="get_chat_todos",
)
async def get_chat_todos(
    workspace_id: str,
    repo: ChatRepositoryDep,
    chat_id: str,
) -> list[TodoRecord]:
    try:
        chat = await repo.get_chat(chat_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Chat not found") from exc
    except ChatDomainError as exc:
        if isinstance(exc.__cause__, KeyError):
            raise HTTPException(status_code=404, detail="Chat not found") from exc
        raise
    return _todo_records_from_chat(chat)
