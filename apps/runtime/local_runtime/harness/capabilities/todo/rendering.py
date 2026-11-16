"""Model-facing text for the chat todo list.

The list reaches the model through todo tool results and compaction
carry-over, not the system prompt: a system prompt that changes on every todo
update shifts the cached prompt prefix, so the provider re-reads the whole
conversation on the next request.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

_STATUS_ICONS = {
    "pending": "[ ]",
    "in_progress": "[*]",
    "completed": "[x]",
    "blocked": "[!]",
}


def render_todo_list(todos: Sequence[Any], *, heading: str = "Current todos:") -> str:
    """Render todos in ``read_todos``' numbered format, with a status summary."""
    if not todos:
        return f"{heading} none."
    counts = {"completed": 0, "in_progress": 0, "pending": 0}
    lines = [heading]
    for index, todo in enumerate(todos, 1):
        counts[todo.status] = counts.get(todo.status, 0) + 1
        icon = _STATUS_ICONS.get(todo.status, "[ ]")
        lines.append(f"{index}. {icon} [{todo.id}] {todo.content}")
    lines.append("")
    lines.append(
        f"Summary: {counts['completed']} completed, "
        f"{counts['in_progress']} in progress, {counts['pending']} pending"
    )
    return "\n".join(lines)


def render_unfinished_todos(todos: Sequence[Any]) -> str | None:
    """Render the list to carry across compaction; ``None`` once nothing is left to do."""
    if all(todo.status == "completed" for todo in todos):
        return None
    return render_todo_list(todos, heading="Todo list (still in effect):")
