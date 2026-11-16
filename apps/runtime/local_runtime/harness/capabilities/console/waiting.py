"""Don't wait in the turn for a task the chat already watches.

A task subscribed with ``task_listen`` wakes the agent when it exits, so the
agent should end its turn. Models wait anyway: in a Beta chat the agent
subscribed to three commands, then slept 45 and 60 seconds in the shell and
read the output four times, and afterwards said it knew the rule. The tools
now say so at that moment: starting a background shell says how to be woken,
and reading a watched task that is still running comes with a reminder.
"""

from __future__ import annotations

from typing import Any


def wakes(ctx: Any) -> bool:
    """Whether ending the turn to be woken later is the way to wait here."""
    listener = getattr(ctx.deps, "task_listener", None)
    return (
        listener is not None
        and bool(getattr(ctx.deps, "chat_id", None))
        and getattr(listener, "available", False)
    )


def watched(ctx: Any) -> list[dict]:
    """The tasks this chat is subscribed to and not yet woken for."""
    if not wakes(ctx):
        return []
    return list(ctx.deps.task_listener.list_active(ctx.deps.chat_id))


def read_reminder(ctx: Any, shell_id: str, running: bool) -> str | None:
    """A reminder for reading a watched task that is still running."""
    if not running or shell_id not in {w["task_id"] for w in watched(ctx)}:
        return None
    return (
        f"You are watching {shell_id} and will be woken when it exits: end your turn "
        "now unless you have other work, rather than reading it again to wait."
    )


def listen_hint(ctx: Any, shell_id: str) -> str | None:
    """How to be told when a new background task finishes, when wakeups work."""
    if not wakes(ctx):
        return None
    return f"To be woken when it finishes, task_listen('{shell_id}') and end your turn."
