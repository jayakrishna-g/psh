"""Todo stream event helpers."""

from __future__ import annotations

from typing import Any

import structlog
from local_runtime.harness.capabilities.core.events import emit_stream_event
from pydantic_ai.capabilities.abstract import ValidatedToolArgs

logger = structlog.get_logger(__name__)

TODO_MUTATING_TOOL_NAMES = frozenset(
    {
        "write_todos",
        "add_todo",
        "update_todo_status",
        "remove_todo",
    }
)


async def run_with_todo_state_event(
    *,
    storage: Any,
    tool_name: str,
    args: ValidatedToolArgs,
    handler: Any,
) -> Any:
    """Run a todo tool and emit a live snapshot if it changed storage."""

    if tool_name not in TODO_MUTATING_TOOL_NAMES:
        return await handler(args)

    before = await _dump_storage_for_wire(storage)
    try:
        result = await handler(args)
    except Exception:
        after = await _dump_storage_for_wire(storage)
        if after != before:
            await _persist_storage_if_changed(storage, before)
            await emit_stream_event("todo_state", {"todos": after})
        raise

    after = await _dump_storage_for_wire(storage)
    if after != before:
        await _persist_storage_if_changed(storage, before)
        await emit_stream_event("todo_state", {"todos": after})
    return result


async def _dump_storage_for_wire(storage: Any) -> list[dict[str, Any]]:
    get_todos = getattr(storage, "get_todos", None)
    if callable(get_todos):
        todos = await get_todos()
    else:
        todos = getattr(storage, "todos", [])
    return _dump_todos_for_wire(todos)


async def _persist_storage_if_changed(
    storage: Any,
    previous_dump: list[dict[str, Any]],
) -> None:
    persist_if_changed = getattr(storage, "persist_if_changed", None)
    if callable(persist_if_changed):
        await persist_if_changed(previous_dump)


def _dump_todos_for_wire(todos: list[Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for todo in todos:
        dump = getattr(todo, "model_dump", None)
        if callable(dump):
            out.append(dump(mode="python"))
        elif isinstance(todo, dict):
            out.append(dict(todo))
        else:
            logger.warning(
                "Skipping malformed todo during wire dump",
                type=type(todo).__name__,
            )
    return out
