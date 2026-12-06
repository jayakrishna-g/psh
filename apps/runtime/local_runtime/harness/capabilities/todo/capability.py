"""Runtime todo capability built on top of pydantic-ai-todo."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from local_runtime.harness.capabilities.todo.events import (
    TODO_MUTATING_TOOL_NAMES,
    run_with_todo_state_event,
)
from local_runtime.harness.capabilities.todo.rendering import (
    render_todo_list,
    render_unfinished_todos,
)
from local_runtime.harness.capabilities.todo.storage import ChatTodoStorage
from pydantic_ai.capabilities.abstract import ValidatedToolArgs
from pydantic_ai.messages import ToolCallPart
from pydantic_ai.tools import RunContext, ToolDefinition
from pydantic_ai_todo import (
    READ_TODO_DESCRIPTION,
    TODO_TOOL_DESCRIPTION,
    UPDATE_TODO_STATUS_DESCRIPTION,
    TodoCapability,
)

# Our own guidance, not upstream's TODO_SYSTEM_PROMPT: that lists the tools
# (their definitions already do), allows one task in progress at a time, and
# has the agent call read_todos after every task, which the list in each todo
# tool's result makes unnecessary.
TODO_INSTRUCTIONS = """## Task management

Track your work in the todo list; the user follows your progress there.
- Write the list before your first step on any task that takes more than one
  action, such as a change, an investigation, a fix, or several requests. Only
  a direct answer, or a single quick action, goes without one.
- Each task is something the user gets, in the order you will do it: a change,
  a fix, a finding. Reading code and running checks are part of a task, not
  tasks of their own.
- Requested work you are not doing now goes on the list as pending, such as
  steps the user left for later or the rest of a plan, so the list shows what
  remains.
- Mark a task `in_progress` when you start it and `completed` as soon as it is
  done, one task at a time with `update_todo_status` rather than rewriting the
  list. Several tasks can be in progress at once when you work on them
  together.
- Add tasks as you discover them, and remove one that turns out to be
  impossible or unneeded, saying why.
- Before your final response, bring the list up to date: only what still
  remains stays open, and your response names it.

Each todo tool's result shows the current list, so there is no need to read it
after an update; call `read_todos` only when it is no longer in view.
"""


def _edited(text: str, *edits: tuple[str, str]) -> str:
    """``text`` with each ``(old, new)`` applied; a test checks they all apply."""
    for old, new in edits:
        text = text.replace(old, new)
    return text


# Upstream's tool descriptions, with the same rules changed: when to keep a
# list (upstream skips anything under three steps, so most work went
# untracked), how many tasks can be in progress, and no re-reading.
TODO_DESCRIPTIONS: dict[str, str] = {
    "write_todos": _edited(
        TODO_TOOL_DESCRIPTION,
        (
            "- **Complex multi-step tasks** — When a task requires 3 or more distinct steps or actions",
            "- **Any task with more than one step** — a change, an investigation, a fix, or several requests\n"
            "- **Requested work left for later** — add it as pending, so the list shows what remains",
        ),
        (
            "Skip using this tool when:\n"
            "- There is only a single, straightforward task\n"
            "- The task is trivial and tracking it provides no organizational benefit\n"
            "- The task can be completed in less than 3 trivial steps\n"
            "- The task is purely conversational or informational\n\n"
            "NOTE: Do not use this tool if there is only one trivial task to do. Just do the task directly.\n",
            "Skip it only for a direct answer that needs no tools, or a single quick action.\n",
        ),
        (
            "- Exactly ONE task should be `in_progress` at any time",
            "- Several tasks can be `in_progress` at once when you work on them together",
        ),
    ),
    "update_todo_status": _edited(
        UPDATE_TODO_STATUS_DESCRIPTION,
        ("- After marking a task as completed, call read_todos to find the next task\n", ""),
        (
            "## Staleness\n\nMake sure to read the current todo list (read_todos) before "
            "updating to ensure you're updating the correct task.\n",
            "## Result\n\nThe result shows the current list, so there is no need to read it again.\n",
        ),
    ),
    "read_todos": _edited(
        READ_TODO_DESCRIPTION,
        ("- After completing a task, to find the next task to work on\n", ""),
        (
            "Use read_todos before starting any task to ensure you're working on the right "
            "thing and to avoid duplicating work.",
            "The other todo tools return the current list; read it only when their latest "
            "result is no longer in view.",
        ),
    ),
}


@dataclass(init=False)
class RuntimeTodoCapability(TodoCapability):
    """Cairnly runtime wrapper for the upstream todo capability.

    ``pydantic-ai-todo`` still owns the toolset. This subclass adds our runtime
    concerns: chat-bound persistence, live ``todo_state`` stream snapshots, and
    keeping the todo list out of the system prompt. Upstream renders the live
    list into the instructions, which changes the prompt prefix on every todo
    update; here the list travels in todo tool results and across compaction.
    """

    def __init__(
        self,
        storage: ChatTodoStorage,
        *,
        enable_subtasks: bool = False,
        descriptions: Mapping[str, str] | None = None,
    ) -> None:
        super().__init__(
            storage=storage,
            async_storage=storage,
            enable_subtasks=enable_subtasks,
            descriptions={**TODO_DESCRIPTIONS, **dict(descriptions or {})},
        )
        self._chat_storage = storage

    @classmethod
    def get_serialization_name(cls) -> str:
        # Keep YAML/runtime specs compatible with upstream pydantic-ai-todo.
        return "TodoCapability"

    def get_instructions(self) -> str:
        return TODO_INSTRUCTIONS

    async def wrap_tool_execute(
        self,
        ctx: RunContext[Any],
        *,
        call: ToolCallPart,
        tool_def: ToolDefinition,
        args: ValidatedToolArgs,
        handler: Any,
    ) -> Any:
        result = await run_with_todo_state_event(
            storage=self.storage,
            tool_name=tool_def.name,
            args=args,
            handler=handler,
        )
        if tool_def.name in TODO_MUTATING_TOOL_NAMES and isinstance(result, str):
            return f"{result}\n\n{render_todo_list(await self._chat_storage.get_todos())}"
        return result

    async def compaction_context(self) -> str | None:
        return render_unfinished_todos(await self._chat_storage.get_todos())
